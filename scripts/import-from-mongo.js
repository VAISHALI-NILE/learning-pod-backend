/*
 * Copy data from the original MongoDB database into PostgreSQL.
 *
 *   LEGACY_MONGODB_URI=mongodb+srv://... DATABASE_URL=postgres://... npm run import-legacy
 *   ... npm run import-legacy -- --apply
 *
 * Without --apply everything runs inside a transaction that is rolled back, so
 * the dry run checks every row against the real schema and prints the counts
 * without writing anything. MongoDB is only read, never modified.
 *
 * Imported: users (bcrypt password hashes are kept, so people sign in with
 * their existing password), pods and their members, pending join requests
 * (old `notifications`), chat messages (as discussion posts) and shared links.
 * Re-running is safe: rows are matched by their original Mongo id.
 */
require("dotenv").config();
const bcrypt = require("bcryptjs");
const { connectDatabase, closeDatabase, db } = require("../src/db");
const { SUBJECTS, ACADEMIC_LEVELS, newInviteCode } = require("../src/lib/constants");

const APPLY = process.argv.includes("--apply");
const ROLLBACK = new Error("dry run: rolled back");
const str = (v, max) => (v == null ? "" : String(v).trim().slice(0, max));
const hex = (v) => (v && typeof v === "object" && v.user_id ? String(v.user_id) : v ? String(v) : "");
const date = (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v : new Date());
const strings = (a, max, n) => (Array.isArray(a) ? [...new Set(a.map((x) => str(x, max)).filter(Boolean))].slice(0, n) : []);

const newCounts = () => ({ users: 0, users_merged_by_email: 0, users_skipped: 0, pods: 0, pods_skipped: 0, members: 0, join_requests: 0, posts: 0, links: 0 });

// m: a MongoDB Db (only collection().find() and listCollections() are used).
// c: a transaction client from src/db.
async function importLegacy(m, c, counts = newCounts()) {
  const userIds = new Map(); // mongo hex -> uuid
  const podIds = new Map();
  // ---- users
  for await (const u of m.collection("users").find({})) {
    const legacy = String(u._id);
    const email = str(u.email, 254).toLowerCase();
    if (!email || !u.password) { counts.users_skipped++; continue; }
    const existing = await c.one("select id, legacy_id from users where legacy_id = $1 or email = $2 order by (legacy_id = $1) desc nulls last limit 1", [legacy, email]);
    if (existing) {
      userIds.set(legacy, existing.id);
      if (existing.legacy_id !== legacy) counts.users_merged_by_email++;
      continue;
    }
    const hash = /^\$2[aby]\$/.test(u.password) ? u.password : await bcrypt.hash(String(u.password), 12);
    const row = await c.one(
      `insert into users (first_name, last_name, email, password_hash, role, institution, academic_level, bio, interests,
         show_institution, discoverable, onboarded, legacy_id, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) returning id`,
      [
        str(u.first_name, 60) || "Student", str(u.last_name, 60) || "-", email, hash,
        u.role === "teacher" ? "teacher" : "student",
        str(u.institution, 120), ACADEMIC_LEVELS.includes(u.academic_level) ? u.academic_level : "",
        str(u.bio, 400), strings(u.interests, 30, 12).map((s) => s.toLowerCase()),
        u.show_institution !== false, u.discoverable !== false, Boolean(u.onboarded),
        legacy, date(u.created_at), date(u.updated_at || u.created_at),
      ],
    );
    userIds.set(legacy, row.id);
    counts.users++;
  }

  // ---- pods and members
  for await (const p of m.collection("pods").find({})) {
    const legacy = String(p._id);
    const owner = userIds.get(hex(p.created_by));
    if (!owner) { counts.pods_skipped++; continue; }
    let pod = await c.one("select id from pods where legacy_id = $1", [legacy]);
    const memberHexes = [...new Set((p.members || []).map(hex).filter(Boolean))];
    if (!pod) {
      let code = /^[\w-]{6,16}$/.test(p.unique_code || "") ? p.unique_code : newInviteCode();
      if (await c.one("select 1 from pods where invite_code = $1", [code])) code = newInviteCode();
      pod = await c.one(
        `insert into pods (name, description, subject, tags, goals, is_public, join_policy, schedule, max_members,
           invite_code, created_by, legacy_id, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) returning id`,
        [
          str(p.pod_name, 80) || "Study pod", str(p.pod_description, 1000), SUBJECTS.includes(p.subject) ? p.subject : "",
          strings(p.tags, 30, 8).map((s) => s.toLowerCase()), strings(p.goals, 140, 6), Boolean(p.is_public),
          p.join_policy === "open" ? "open" : "approval", str(p.schedule, 120),
          Math.min(200, Math.max(30, memberHexes.length + 1)), code, owner, legacy,
          date(p.created_at), date(p.updated_at || p.created_at),
        ],
      );
      counts.pods++;
    }
    podIds.set(legacy, pod.id);
    const added = await c.query(
      "insert into pod_members (pod_id, user_id, pod_role, joined_at) values ($1, $2, 'owner', $3) on conflict do nothing returning user_id",
      [pod.id, owner, date(p.created_at)],
    );
    counts.members += added.length;
    for (const mh of memberHexes) {
      const uid = userIds.get(mh);
      if (!uid || uid === owner) continue;
      const entry = (p.members || []).find((x) => hex(x) === mh);
      const r = await c.query(
        "insert into pod_members (pod_id, user_id, joined_at) values ($1, $2, $3) on conflict do nothing returning user_id",
        [pod.id, uid, date(entry && entry.joined_at)],
      );
      counts.members += r.length;
    }

    // Shared links that were embedded in the pod document.
    for (const [i, r] of (p.resources || []).entries()) {
      if (!r || !/^https?:\/\//i.test(r.resource_url || "")) continue;
      const added2 = await c.query(
        `insert into resources (pod_id, title, note, folder, kind, url, uploaded_by, legacy_key, created_at, updated_at)
         values ($1, $2, 'Imported from the previous version', $3, 'link', $4, $5, $6, $7, $7)
         on conflict (legacy_key) do nothing returning id`,
        [pod.id, str(r.resource_name, 120) || "Shared link", str(r.folder_name, 40) || "General", str(r.resource_url, 2000),
          userIds.get(hex(r.uploaded_by)) || owner, `${legacy}:${i}`, date(r.uploaded_at)],
      );
      counts.links += added2.length;
    }
  }

  // ---- pending join requests (old `notifications` collection)
  if (await m.listCollections({ name: "notifications" }).hasNext()) {
    for await (const n of m.collection("notifications").find({ isAccepted: { $ne: true } })) {
      if (n.isAccepted) continue;
      const uid = userIds.get(hex(n.userId));
      const pid = podIds.get(hex(n.podId));
      if (!uid || !pid) continue;
      if (await c.one("select 1 from pod_members where pod_id = $1 and user_id = $2", [pid, uid])) continue;
      const r = await c.query(
        `insert into join_requests (pod_id, user_id, type, message, legacy_id, created_at)
         values ($1, $2, 'request', $3, $4, $5) on conflict do nothing returning id`,
        [pid, uid, str(n.message, 300), String(n._id), date(n.created_at)],
      );
      counts.join_requests += r.length;
    }
  }

  // ---- chat messages -> discussion posts
  if (await m.listCollections({ name: "messages" }).hasNext()) {
    for await (const msg of m.collection("messages").find({})) {
      const pid = podIds.get(hex(msg.pod));
      const uid = userIds.get(hex(msg.sender));
      const body = str(msg.text, 2000);
      if (!pid || !uid || !body) continue;
      const r = await c.query(
        `insert into pod_posts (pod_id, author_id, body, legacy_id, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $5) on conflict (legacy_id) do nothing returning id`,
        [pid, uid, body, String(msg._id), date(msg.created_at)],
      );
      counts.posts += r.length;
    }
  }
  return counts;
}

async function main() {
  const mongoUri = process.env.LEGACY_MONGODB_URI;
  if (!mongoUri) throw new Error("Set LEGACY_MONGODB_URI to the old MongoDB connection string");
  if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to the PostgreSQL connection string");

  let MongoClient;
  try {
    ({ MongoClient } = require("mongodb"));
  } catch {
    throw new Error("The `mongodb` package is needed for the import: run `npm install mongodb` first");
  }
  const mongo = new MongoClient(mongoUri, { readPreference: "secondaryPreferred" });
  await mongo.connect();
  const m = mongo.db();
  await connectDatabase(process.env.DATABASE_URL);

  const counts = newCounts();

  try {
    await db.tx(async (c) => {
      await importLegacy(m, c, counts);
      console.log(APPLY ? "[apply]" : "[dry-run]", counts);
      if (!APPLY) throw ROLLBACK;
    });
    console.log("Import committed.");
  } catch (err) {
    if (err !== ROLLBACK) throw err;
    console.log("Dry run finished: nothing was written. Re-run with --apply to import.");
  } finally {
    await mongo.close();
    await closeDatabase();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}

module.exports = { importLegacy };
