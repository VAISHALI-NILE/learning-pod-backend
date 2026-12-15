const { db } = require("../db");

// Fan-out helpers. Failures are logged and never break the main action.
// data: { type, actor, pod, session, join_request, text }
async function notify(userIds, data) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean).map(String))].filter(
    (id) => !data.actor || id !== String(data.actor),
  );
  if (!ids.length) return;
  try {
    await db.query(
      `insert into notifications (user_id, type, actor_id, pod_id, session_id, join_request_id, text)
       select u, $2, $3, $4, $5, $6, $7 from unnest($1::uuid[]) as u`,
      [ids, data.type, data.actor || null, data.pod || null, data.session || null, data.join_request || null, (data.text || "").slice(0, 300)],
    );
  } catch (err) {
    console.error("[notify] failed", err.message);
  }
}

// data: { user, pod, session, type, label }
async function recordActivity(data) {
  try {
    await db.query(
      "insert into activities (user_id, pod_id, session_id, type, label) values ($1, $2, $3, $4, $5)",
      [data.user, data.pod || null, data.session || null, data.type, (data.label || "").slice(0, 160)],
    );
  } catch (err) {
    console.error("[activity] failed", err.message);
  }
}

module.exports = { notify, recordActivity };
