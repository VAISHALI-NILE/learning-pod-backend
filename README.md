# Learning Pod API

REST API for **Learning Pod**, a collaborative learning app where students find study pods, meet in scheduled sessions and share resources.

Stack: Node.js 20+, Express 4, PostgreSQL 13+ (`pg`), JWT auth, zod validation.

## Quick start

```bash
cp .env.example .env      # works as-is: an embedded Postgres (PGlite) in ./.data
npm install
npm run dev               # http://localhost:8000
```

Health check: `GET /api/health` returns `{"status":"ok","db":"up"}` when the database is reachable.

## Configuration

All configuration comes from environment variables. Nothing secret lives in the repository.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes in production | PostgreSQL connection string, e.g. from Neon (`postgresql://user:pass@host/db?sslmode=require`). In development it defaults to `pglite://./.data/dev`, an embedded Postgres that needs no server |
| `JWT_SECRET` | yes in production | 32+ random characters used to sign access tokens |
| `CORS_ORIGINS` | yes in production | Comma-separated frontend origins, e.g. `https://learningpod.app`. A `*` matches one host label part (letters, digits, `-`, never a dot), e.g. `https://myapp-*-myteam.vercel.app` for every Vercel preview of one project |
| `APP_URL` | recommended | Public frontend URL, used in password reset links |
| `SMTP_URL` | optional | SMTP connection string for password reset emails (see below) |
| `MAIL_FROM` | optional | Sender address for emails |
| `JWT_EXPIRES_IN` | optional | Token lifetime, default `7d` |
| `TRUST_PROXY` | optional | Proxy hops to trust (default `1` in production, for Render/Heroku-style hosts) |
| `AUTH_RATE_LIMIT`, `WRITE_RATE_LIMIT` | optional | Per-IP limits (default 20 auth attempts / 15 min, 60 writes / min) |

In production the server refuses to start if `DATABASE_URL` (a real PostgreSQL URL), a strong `JWT_SECRET` or `CORS_ORIGINS` is missing.

The schema is created and upgraded automatically on startup from `src/db/migrations/*.sql` (each file runs once, in a transaction, recorded in `schema_migrations`).

**Email:** without `SMTP_URL`, the forgot-password endpoint still responds normally but no email is sent (in development the reset link is printed to the console). Any SMTP provider works, e.g. Resend, Postmark, SendGrid or Amazon SES, most of which have free tiers.

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Start the API (`src/app.js`, unchanged entry point for existing hosts) |
| `npm run dev` | Start with file watching |
| `npm test` | Unit + integration tests (no setup needed, see below) |
| `npm run import-legacy` | Dry run of copying the old MongoDB data into PostgreSQL; add `-- --apply` to write |

### Tests

`npm test` runs unit tests plus integration tests that exercise the real API end to end:

- by default against an in-memory PGlite database (the real Postgres engine compiled to WebAssembly, no server needed), or
- against a PostgreSQL server: set `DATABASE_URL_TEST=postgres://...` (the test run drops and recreates the `public` schema of that database, so use a throwaway one).

CI (`.github/workflows/ci.yml`) runs the suite twice on every push and pull request: against a `postgres:16` service container and against PGlite.

## Project layout

```
src/
  app.js              entry point: config check, DB connect, listen
  server.js           express app (helmet, CORS allowlist, sanitising, routes, errors)
  config/             env parsing
  db/                 connection (pg or PGlite), migration runner, shared SQL
  db/migrations/      schema, one .sql file per change
  middleware/         auth, validation, rate limits, sanitising, error handler
  routes/             auth, users, pods, sessions, content (posts/resources/reports), me (dashboard, goals, notifications)
  services/           tokens, serializers, access control, notifications, mailer, uploads
  lib/                zod schemas, errors, helpers
scripts/import-from-mongo.js
test/
```

## Data model

All ids are UUIDs. Times are `timestamptz` (UTC); the client renders them in each viewer's time zone.

| Table | Notes |
| --- | --- |
| `users` | Account, profile (institution, level, bio, interests), privacy flags, avatar, token version, hashed reset token. Unique email |
| `pods` | Name, description, subject, tags, goals, max members, join policy (`open`/`approval`), schedule, unique invite code |
| `pod_members` | Who is in which pod (owner included). Joins lock the pod row so capacity can't be exceeded |
| `join_requests` | Join requests and owner invitations; a partial unique index allows one pending request per user and pod |
| `study_sessions`, `session_attendees`, `session_checkins` | Scheduled sessions, RSVPs and check-ins |
| `pod_posts` | Discussion posts and owner announcements |
| `resources` | Shared links and files |
| `stored_files` | Small binary files (avatars up to 1 MB, resources up to 8 MB, 100 MB per pod) |
| `notifications` | In-app notifications |
| `activities` | Real learning actions for dashboards and profiles |
| `study_goals` | Personal goals |
| `reports` | Abuse reports, reviewed by the pod owner |

Deleting a pod removes its members, sessions, posts, resources, files, requests, notifications and reports in one statement (`ON DELETE CASCADE`).

## API overview

All routes are under `/api`, return JSON, and (except auth, health and avatars) require `Authorization: Bearer <token>`. Validation errors return `400` with `{ message, fields: { field: message } }`.

**Auth:** `POST /auth/signup`, `POST /auth/login`, `GET /auth/me`, `POST /auth/forgot-password`, `POST /auth/reset-password`, `POST /auth/change-password`, `POST /auth/logout-all`

**Profiles:** `PATCH /users/me`, `PUT|DELETE /users/me/avatar`, `GET /users/:id`, `GET /users/:id/avatar`, `GET /people?q=&interest=&page=`

**Pods:** `GET /pods?q=&subject=&tag=&sort=&open_only=&page=`, `GET /pods/facets`, `GET /me/pods`, `POST /pods`, `GET|PATCH|DELETE /pods/:id`, `POST /pods/:id/invite-code`

**Membership:** `POST /pods/:id/join`, `POST /pods/join-by-code`, `POST /pods/:id/leave`, `DELETE /pods/:id/members/:userId`, `POST /pods/:id/requests`, `DELETE /pods/:id/requests/mine`, `GET /pods/:id/requests`, `POST /pods/:id/requests/:rid/approve|decline`, `POST /pods/:id/invites`, `POST /invites/:rid/accept|decline`

**Sessions:** `GET|POST /pods/:id/sessions?scope=upcoming|past`, `GET /me/sessions`, `GET|PATCH /sessions/:id`, `POST /sessions/:id/cancel`, `POST|DELETE /sessions/:id/attend`, `POST /sessions/:id/checkin`

**Collaboration:** `GET|POST /pods/:id/posts`, `DELETE /posts/:id`, `GET /pods/:id/resources`, `POST /pods/:id/resources/link`, `POST /pods/:id/resources/file`, `GET /resources/:id/file`, `DELETE /resources/:id`, `POST /reports/post|resource/:id`, `GET /pods/:id/reports`, `POST /reports/:id/resolve`

**Me:** `GET /dashboard`, `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/read-all`, `POST /notifications/:id/read`, `GET|POST /goals`, `PATCH|DELETE /goals/:id`

## Security model

- Passwords hashed with bcrypt (cost 12); never returned by the API.
- JWT (HS256) with a per-user `token_version`, so password reset, password change and "sign out everywhere" revoke old tokens.
- Password reset tokens are random, single use, expire in 1 hour, and only their SHA-256 hash is stored. Responses don't reveal whether an email exists.
- Every permission is enforced on the server: private pods return 404 to non-members; owner-only actions (edit, delete, approve, remove, invite, moderate) return 403 otherwise; files download only for members.
- Public profile shapes never include email; school is hidden when the user opts out; students can hide themselves from the directory.
- Input validated with zod; every SQL statement is parameterised (no string-built values); search input has `%`/`_` escaped; ids must be UUIDs.
- helmet security headers, CORS allowlist, JSON body limit (100 KB), per-IP rate limits on auth and writes.
- Uploads are checked by file signature (not by name or client MIME type), size-limited, served with `nosniff`, a restrictive CSP and `Content-Disposition: attachment`.

## Importing data from the old MongoDB database

The previous version stored everything in MongoDB. `scripts/import-from-mongo.js` copies it into PostgreSQL: users (existing bcrypt password hashes are kept, so people sign in with their current password), pods and members, pending join requests (old `notifications`), chat (`messages`, as discussion posts) and shared links.

```bash
LEGACY_MONGODB_URI='mongodb+srv://...' DATABASE_URL='postgresql://...' npm run import-legacy            # dry run
LEGACY_MONGODB_URI='mongodb+srv://...' DATABASE_URL='postgresql://...' npm run import-legacy -- --apply # write
```

- The dry run does the whole import inside a transaction and rolls it back, so it checks every row against the real schema without writing anything.
- MongoDB is only read. Re-running is safe: rows are matched by their original Mongo id, and an old account whose email already signed up in the new app is linked to it rather than duplicated.
- It can run from any machine with Node 20+, or from the Render service's Shell tab.
- Once the import is verified, the MongoDB database is no longer needed by this API.

## Deployment

### Database: Neon (free)

Any PostgreSQL 13+ works. [Neon](https://neon.com)'s free plan is a good fit: no card needed, enough storage for this app at student scale, and the database sleeps when idle and wakes on the next query (it isn't paused for inactivity).

1. Create a Neon project (pick a region near your Render region).
2. Copy the connection string from **Connect** (it ends with `?sslmode=require`). That is `DATABASE_URL`.

The tables are created automatically the first time the API starts.

### Render (Blueprint)

`render.yaml` defines a **new** web service, `learning-pod-api` (free plan, Node 22, health check `/api/health`). It does not change any existing Render service.

1. In Render: **New → Blueprint**, pick this repository and the branch to deploy.
2. Fill in the prompted values:
   - `DATABASE_URL`: the Neon connection string
   - `CORS_ORIGINS`: the frontend origin(s), comma separated, e.g. `https://learning-pod-frontend2-git-<branch>-<team>.vercel.app`
   - `APP_URL`: the frontend URL (used in password reset links)

   `JWT_SECRET` is generated by Render.
3. After the first deploy, open `https://<service>.onrender.com/api/health`. It should return `{"status":"ok","db":"up"}`.
4. In the frontend's host, set `VITE_API_URL=https://<service>.onrender.com` (no `/api`, no trailing slash) and redeploy.
5. Optional: import the old data (see above).

Optional: add `SMTP_URL` and `MAIL_FROM` in the service's Environment tab to send password reset emails.

Costs: all free. Render's free plan spins down after 15 minutes idle (the first request then takes ~30–60 s); its paid Starter plan is a monthly cost. Neon's free plan has a storage cap; paid plans are usage-based.

### Manual settings (any Node host)

- Build command: `npm ci --omit=dev`
- Start command: `npm start`
- Environment: the variables above, with `NODE_ENV=production`
- Health check path: `/api/health`

The original API ran on Render at `https://learning-pod-backend.onrender.com` and is used by the old frontend. The new frontend uses only the `/api` routes; the old unauthenticated routes (`/signup`, `/login`, `/create`, `/join`, `/notification`, ...) were removed. Don't point the existing service at this code until the new frontend replaces the old one.

## Important: rotate leaked credentials

Earlier commits contained a MongoDB Atlas username and password, a Google Gemini API key and a hardcoded JWT secret. They are removed from the code but **remain in git history**, so treat them as compromised:

1. In MongoDB Atlas, change the database user's password (or create a new user and delete the old one). Use the new connection string only for the one-off import, and delete the Atlas database user (or the cluster) once the import is done.
2. In Google AI Studio / Google Cloud, delete the exposed Gemini API key (it is no longer used).
3. Set a new random `JWT_SECRET`.

Earlier commits also contained uploaded PDFs (including a personal résumé) under `src/files/`. They are deleted from the code; to purge them from history, rewrite it with `git filter-repo` and force-push (this coordination step is left to the repository owner).
