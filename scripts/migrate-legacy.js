/*
 * One-off, non-destructive migration of data written by the original app.
 *
 *   npm run migrate            # dry run: report what would change
 *   npm run migrate -- --apply # write changes
 *
 * - pods: repairs `members` entries that were stored as bare ObjectIds by the
 *   old accept-join route, makes sure the creator is a member, fills in new
 *   defaults (subject, tags, join_policy, member_count).
 * - notifications (old join requests) -> join_requests
 * - messages (old chat) -> pod_posts
 * - pods.resources (embedded, Firebase links) -> resources (as links)
 * - users: lowercases emails.
 * Legacy collections are left untouched so the migration can be re-run or reverted.
 */
require("dotenv").config();
const mongoose = require("mongoose");

const APPLY = process.argv.includes("--apply");
const log = (...a) => console.log(APPLY ? "[apply]" : "[dry-run]", ...a);

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("Set MONGODB_URI");
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const pods = db.collection("pods");
  const counts = { pods: 0, joinRequests: 0, posts: 0, resources: 0, users: 0 };

  for await (const pod of pods.find({})) {
    const members = [];
    const seen = new Set();
    for (const m of pod.members || []) {
      const uid = m && m.user_id ? m.user_id : m instanceof mongoose.Types.ObjectId ? m : null;
      if (!uid || seen.has(String(uid))) continue;
      seen.add(String(uid));
      members.push({ user_id: uid, role: m.role || "student", pod_role: String(uid) === String(pod.created_by) ? "owner" : "member", joined_at: m.joined_at || pod.created_at || new Date() });
    }
    if (pod.created_by && !seen.has(String(pod.created_by))) {
      members.unshift({ user_id: pod.created_by, role: "student", pod_role: "owner", joined_at: pod.created_at || new Date() });
    }
    const set = {
      members,
      member_count: members.length,
      subject: pod.subject ?? "",
      tags: pod.tags ?? [],
      goals: pod.goals ?? [],
      join_policy: pod.join_policy ?? "approval",
      max_members: pod.max_members ?? Math.max(30, members.length),
      schedule: pod.schedule ?? "",
    };
    counts.pods++;
    if (APPLY) await pods.updateOne({ _id: pod._id }, { $set: set });

    for (const r of pod.resources || []) {
      if (!r || !r.resource_url) continue;
      const exists = await db.collection("resources").findOne({ pod: pod._id, url: r.resource_url });
      if (exists) continue;
      counts.resources++;
      if (APPLY) {
        await db.collection("resources").insertOne({
          pod: pod._id, title: (r.resource_name || "Shared file").slice(0, 120), note: "Imported from the previous version",
          folder: (r.folder_name || "General").trim().slice(0, 40), kind: "link", url: r.resource_url,
          uploaded_by: r.uploaded_by || pod.created_by, created_at: r.uploaded_at || new Date(), updated_at: new Date(),
        });
      }
    }
  }

  for await (const n of db.collection("notifications").find({})) {
    if (!n.userId || !n.podId) continue;
    const exists = await db.collection("join_requests").findOne({ pod: n.podId, user: n.userId, legacy_id: n._id });
    if (exists) continue;
    const pod = await pods.findOne({ _id: n.podId }, { projection: { members: 1 } });
    const isMember = pod && (pod.members || []).some((m) => String(m.user_id || m) === String(n.userId));
    const status = n.isAccepted || isMember ? "approved" : "pending";
    if (status === "pending") {
      const pending = await db.collection("join_requests").findOne({ pod: n.podId, user: n.userId, status: "pending" });
      if (pending) continue;
    }
    counts.joinRequests++;
    if (APPLY) {
      await db.collection("join_requests").insertOne({
        pod: n.podId, user: n.userId, type: "request", message: (n.message || "").slice(0, 300), status,
        legacy_id: n._id, created_at: n.created_at || new Date(), updated_at: new Date(),
      });
    }
  }

  for await (const m of db.collection("messages").find({})) {
    if (!m.pod || !m.sender || !m.text) continue;
    if (await db.collection("pod_posts").findOne({ legacy_id: m._id })) continue;
    counts.posts++;
    if (APPLY) {
      await db.collection("pod_posts").insertOne({
        pod: m.pod, author: m.sender, kind: "discussion", body: String(m.text).slice(0, 2000), hidden: false,
        legacy_id: m._id, created_at: m.created_at || new Date(), updated_at: new Date(),
      });
    }
  }

  for await (const u of db.collection("users").find({})) {
    if (u.email && u.email !== u.email.toLowerCase().trim()) {
      counts.users++;
      if (APPLY) await db.collection("users").updateOne({ _id: u._id }, { $set: { email: u.email.toLowerCase().trim() } });
    }
  }

  log("pods normalised:", counts.pods, "| join requests:", counts.joinRequests, "| posts from chat:", counts.posts, "| resources:", counts.resources, "| emails lowercased:", counts.users);
  if (APPLY) {
    // Build indexes declared on the models.
    require("../src/models/users"); require("../src/models/pods"); require("../src/models/joinRequest");
    require("../src/models/session"); require("../src/models/post"); require("../src/models/resource");
    require("../src/models/notification"); require("../src/models/activity"); require("../src/models/goal"); require("../src/models/report");
    await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes().catch((e) => console.warn(m.modelName, e.message))));
    log("indexes synced");
  }
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
