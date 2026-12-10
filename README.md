# Learning Pod API

REST API for **Learning Pod**, a collaborative learning app where students find study pods, meet in scheduled sessions and share resources.

Stack: Node.js 20+, Express 4, MongoDB (Mongoose 8), JWT auth, zod validation.

## Quick start

```bash
cp .env.example .env      # fill in MONGODB_URI and JWT_SECRET
npm install
npm run dev               # http://localhost:8000
```

Health check: `GET /api/health` returns `{"status":"ok","db":"up"}` when the database is reachable.

## Configuration

All configuration comes from environment variables. Nothing secret lives in the repository.

| Variable | Required | Purpose |
| --- | --- | --- |
| `MONGODB_URI` | yes | MongoDB connection string (Atlas or MongoDB 6+) |
| `JWT_SECRET` | yes in production | 32+ random characters used to sign access tokens |
| `CORS_ORIGINS` | yes in production | Comma-separated frontend origins, e.g. `https://learningpod.app` |
| `APP_URL` | recommended | Public frontend URL, used in password reset links |
| `SMTP_URL` | optional | SMTP connection string for password reset emails (see below) |
| `MAIL_FROM` | optional | Sender address for emails |
| `JWT_EXPIRES_IN` | optional | Token lifetime, default `7d` |
| `TRUST_PROXY` | optional | Proxy hops to trust (default `1` in production, for Render/Heroku-style hosts) |
| `AUTH_RATE_LIMIT`, `WRITE_RATE_LIMIT` | optional | Per-IP limits (default 20 auth attempts / 15 min, 60 writes / min) |

In production the server refuses to start if `MONGODB_URI`, a strong `JWT_SECRET` or `CORS_ORIGINS` is missing.

**Email:** without `SMTP_URL`, the forgot-password endpoint still responds normally but no email is sent (in development the reset link is printed to the console). Any SMTP provider works, e.g. Resend, Postmark, SendGrid or Amazon SES, most of which have free tiers.

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Start the API (`src/app.js`, unchanged entry point for existing hosts) |
| `npm run dev` | Start with file watching |
| `npm test` | Unit + integration tests (needs MongoDB, see below) |
| `npm run migrate` | Dry run of the legacy data migration; add `-- --apply` to write |

### Tests

`npm test` runs pure unit tests plus integration tests that exercise the real API against a real MongoDB:

- set `MONGODB_URI_TEST=mongodb://127.0.0.1:27017` to use an existing server, or
- leave it unset and `mongodb-memory-server` downloads a temporary MongoDB binary.

CI (`.github/workflows/ci.yml`) runs everything against a `mongo:7` service container on every push and pull request.

## Project layout

```
src/
  app.js              entry point: config check, DB connect, listen
  server.js           express app (helmet, CORS allowlist, sanitising, routes, errors)
  config/             env parsing, Mongo connection
  middleware/         auth, validation, rate limits, sanitising, error handler
  models/             Mongoose schemas
  routes/             auth, users, pods, sessions, content (posts/resources/reports), me (dashboard, goals, notifications)
  services/           tokens, serializers, access control, notifications, mailer, uploads
  lib/                zod schemas, errors, helpers
scripts/migrate-legacy.js
test/
```

## Data model

| Collection | Notes |
| --- | --- |
| `users` | Existing collection. Original fields kept; adds profile (institution, level, bio, interests), privacy flags, avatar, token version, hashed reset token |
| `pods` | Existing collection. Adds subject, tags, goals, max members, join policy (`open`/`approval`), schedule, member count. `unique_code` is the invite code |
| `join_requests` | Join requests and owner invitations, with a unique index preventing duplicate pending requests |
| `study_sessions` | Scheduled sessions (UTC), attendees (RSVP), check-ins |
| `pod_posts` | Discussion posts and owner announcements |
| `resources` | Shared links and files (files in `stored_files`) |
| `stored_files` | Small binary files (avatars up to 1 MB, resources up to 8 MB, 100 MB per pod) |
| `user_notifications` | In-app notifications |
| `activities` | Real learning actions for dashboards and profiles |
| `study_goals` | Personal goals |
| `reports` | Abuse reports, reviewed by the pod owner |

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
- Input validated with zod; `$`/dotted keys stripped (NoSQL injection); search input regex-escaped.
- helmet security headers, CORS allowlist, JSON body limit (100 KB), per-IP rate limits on auth and writes.
- Uploads are checked by file signature (not by name or client MIME type), size-limited, served with `nosniff`, a restrictive CSP and `Content-Disposition: attachment`.

## Migrating existing data

The previous version stored join requests in `notifications`, chat in `messages`, and resources inside pods. To carry them over:

```bash
MONGODB_URI=... npm run migrate            # dry run, prints counts
MONGODB_URI=... npm run migrate -- --apply # writes changes and builds indexes
```

The migration is idempotent and does not delete or modify the legacy collections. Back up the database first (Atlas: take an on-demand snapshot).

## Deployment

### Render (Blueprint)

`render.yaml` defines a **new** web service, `learning-pod-api` (free plan, Node 22, health check `/api/health`). It does not change any existing Render service.

1. Rotate the leaked Atlas password first (see below), then copy the new connection string. Use a separate database name for a preview (e.g. `.../learning_pod_preview?...`) so production data is untouched.
2. In Atlas → Network Access, allow connections from Render (Render's outbound IPs, or `0.0.0.0/0` with a strong password).
3. In Render: **New → Blueprint**, pick this repository and the branch to deploy.
4. Fill in the prompted values:
   - `MONGODB_URI`: the new connection string
   - `CORS_ORIGINS`: the frontend origin(s), comma separated, e.g. `https://learning-pod-frontend2-git-<branch>-<team>.vercel.app`
   - `APP_URL`: the frontend URL (used in password reset links)

   `JWT_SECRET` is generated by Render.
5. After the first deploy, open `https://<service>.onrender.com/api/health`. It should return `{"status":"ok","db":"up"}`.
6. In the frontend's host, set `VITE_API_URL=https://<service>.onrender.com` (no `/api`, no trailing slash) and redeploy.

Optional: add `SMTP_URL` and `MAIL_FROM` in the service's Environment tab to send password reset emails.

Costs: Render's free plan spins down after 15 minutes idle (the first request then takes ~30–60 s). The paid Starter plan is a recurring monthly cost. The Atlas M0 tier is free.

### Manual settings (any Node host)

- Build command: `npm ci --omit=dev`
- Start command: `npm start`
- Environment: the variables above, with `NODE_ENV=production`
- Health check path: `/api/health`

The original API ran on Render at `https://learning-pod-backend.onrender.com` and is used by the old frontend. The new frontend uses only the `/api` routes; the old unauthenticated routes (`/signup`, `/login`, `/create`, `/join`, `/notification`, ...) were removed. Don't point the existing service at this code until the new frontend replaces the old one.

## Important: rotate leaked credentials

Earlier commits contained a MongoDB Atlas username and password, a Google Gemini API key and a hardcoded JWT secret. They are removed from the code but **remain in git history**, so treat them as compromised:

1. In MongoDB Atlas, change the database user's password (or create a new user and delete the old one), then put the new connection string in `MONGODB_URI` on the host.
2. In Google AI Studio / Google Cloud, delete the exposed Gemini API key (it is no longer used).
3. Set a new random `JWT_SECRET`.

Earlier commits also contained uploaded PDFs (including a personal résumé) under `src/files/`. They are deleted from the code; to purge them from history, rewrite it with `git filter-repo` and force-push (this coordination step is left to the repository owner).
