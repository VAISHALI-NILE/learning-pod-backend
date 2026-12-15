const express = require("express");
const { db } = require("../db");
const { SESSION_SELECT, loadSessionRow } = require("../db/queries");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, forbidden, notFound, conflict } = require("../lib/errors");
const { assertId } = require("../lib/ids");
const { loadPod } = require("../services/access");
const { notify, recordActivity } = require("../services/notify");
const { sessionView } = require("../services/serialize");

const router = express.Router();
router.use(requireAuth);

const SESSION_COLUMNS = ["title", "topic", "description", "starts_at", "duration_minutes", "location"];
// Sessions stay listed as "upcoming" for 3 hours after they start.
const RUNNING_WINDOW = "interval '3 hours'";

const podMemberIds = async (podId) => (await db.query("select user_id from pod_members where pod_id = $1", [podId])).map((r) => r.user_id);
const attendeeIds = async (sessionId) => (await db.query("select user_id from session_attendees where session_id = $1", [sessionId])).map((r) => r.user_id);

async function loadSession(id, user, level = "member") {
  assertId(id, "Session");
  const session = await db.one("select * from study_sessions where id = $1", [id]);
  if (!session) throw notFound("Session not found.");
  const pod = await loadPod(session.pod_id, user, level === "manage" ? "member" : level);
  if (level === "manage" && !pod.is_owner && session.created_by !== user.id) {
    throw forbidden("Only the pod owner or the session host can change this session.");
  }
  return { session, pod };
}

const view = async (sessionId, viewerId) => sessionView(await loadSessionRow(db, sessionId), viewerId);

router.get("/pods/:id/sessions", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  const past = req.query.scope === "past";
  const items = await db.query(
    `${SESSION_SELECT} where s.pod_id = $1 and s.starts_at ${past ? "<" : ">="} now() - ${RUNNING_WINDOW}
     order by s.starts_at ${past ? "desc" : "asc"} limit 50`,
    [pod.id],
  );
  res.json({ items: items.map((s) => {
    const v = sessionView(s, req.user.id);
    // Non-members of public pods see when sessions happen, not where or who.
    if (!pod.is_member) { v.location = ""; v.attendees = []; v.checkins = []; }
    return v;
  }) });
}));

router.post("/pods/:id/sessions", writeLimiter, validate(S.sessionCreate), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const b = req.body;
  const session = await db.tx(async (c) => {
    const s = await c.one(
      `insert into study_sessions (pod_id, title, topic, description, starts_at, duration_minutes, location, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, title`,
      [pod.id, b.title, b.topic ?? "", b.description ?? "", b.starts_at, b.duration_minutes ?? 60, b.location ?? "", req.user.id],
    );
    await c.query("insert into session_attendees (session_id, user_id) values ($1, $2)", [s.id, req.user.id]);
    return s;
  });
  await recordActivity({ user: req.user.id, pod: pod.id, session: session.id, type: "scheduled_session", label: `Scheduled “${session.title}”` });
  await notify(await podMemberIds(pod.id), { type: "session_scheduled", actor: req.user.id, pod: pod.id, session: session.id, text: `New session in ${pod.name}: ${session.title}` });
  res.status(201).json({ session: await view(session.id, req.user.id) });
}));

// All sessions across the viewer's pods.
router.get("/me/sessions", asyncHandler(async (req, res) => {
  const past = req.query.scope === "past";
  const items = await db.query(
    `${SESSION_SELECT}
     where s.pod_id in (select pod_id from pod_members where user_id = $1)
       and s.starts_at ${past ? "<" : ">="} now() - ${RUNNING_WINDOW}
       ${past ? "" : "and s.status = 'scheduled'"}
     order by s.starts_at ${past ? "desc" : "asc"} limit 50`,
    [req.user.id],
  );
  res.json({ items: items.map((s) => sessionView(s, req.user.id)) });
}));

router.get("/sessions/:id", asyncHandler(async (req, res) => {
  const { session } = await loadSession(req.params.id, req.user, "member");
  res.json({ session: await view(session.id, req.user.id) });
}));

router.patch("/sessions/:id", writeLimiter, validate(S.sessionUpdate), asyncHandler(async (req, res) => {
  const { session, pod } = await loadSession(req.params.id, req.user, "manage");
  if (session.status === "cancelled") throw badRequest("This session was cancelled.");
  if (req.body.starts_at && req.body.starts_at.getTime() < Date.now() - 5 * 60000) {
    throw badRequest("Sessions must be scheduled in the future", { starts_at: "Choose a future time" });
  }
  const moved = req.body.starts_at && req.body.starts_at.getTime() !== new Date(session.starts_at).getTime();
  const keys = SESSION_COLUMNS.filter((k) => req.body[k] !== undefined);
  if (keys.length) {
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
    await db.query(`update study_sessions set ${sets}, updated_at = now() where id = $1`, [session.id, ...keys.map((k) => req.body[k])]);
  }
  const title = req.body.title ?? session.title;
  if (moved) {
    await notify(await attendeeIds(session.id), { type: "session_updated", actor: req.user.id, pod: pod.id, session: session.id, text: `“${title}” in ${pod.name} was rescheduled` });
  }
  res.json({ session: await view(session.id, req.user.id) });
}));

router.post("/sessions/:id/cancel", asyncHandler(async (req, res) => {
  const { session, pod } = await loadSession(req.params.id, req.user, "manage");
  if (session.status === "cancelled") throw conflict("Already cancelled.");
  await db.query("update study_sessions set status = 'cancelled', updated_at = now() where id = $1", [session.id]);
  await notify(await attendeeIds(session.id), { type: "session_cancelled", actor: req.user.id, pod: pod.id, session: session.id, text: `“${session.title}” in ${pod.name} was cancelled` });
  res.json({ session: await view(session.id, req.user.id) });
}));

// RSVP: "I'm going" / "Not going".
router.post("/sessions/:id/attend", asyncHandler(async (req, res) => {
  const { session } = await loadSession(req.params.id, req.user, "member");
  if (session.status === "cancelled") throw badRequest("This session was cancelled.");
  await db.query("insert into session_attendees (session_id, user_id) values ($1, $2) on conflict do nothing", [session.id, req.user.id]);
  res.json({ session: await view(session.id, req.user.id) });
}));

router.delete("/sessions/:id/attend", asyncHandler(async (req, res) => {
  const { session } = await loadSession(req.params.id, req.user, "member");
  await db.query("delete from session_attendees where session_id = $1 and user_id = $2", [session.id, req.user.id]);
  res.json({ session: await view(session.id, req.user.id) });
}));

// Check-in: available from 15 minutes before start until 3 hours after the end.
router.post("/sessions/:id/checkin", writeLimiter, validate(S.checkin), asyncHandler(async (req, res) => {
  const { session, pod } = await loadSession(req.params.id, req.user, "member");
  if (session.status === "cancelled") throw badRequest("This session was cancelled.");
  const start = new Date(session.starts_at).getTime();
  const end = start + session.duration_minutes * 60000;
  const now = Date.now();
  if (now < start - 15 * 60000) throw badRequest("Check-in opens 15 minutes before the session starts.");
  if (now > end + 3 * 60 * 60000) throw badRequest("Check-in for this session has closed.");
  const inserted = await db.tx(async (c) => {
    const row = await c.one(
      "insert into session_checkins (session_id, user_id, note) values ($1, $2, $3) on conflict do nothing returning user_id",
      [session.id, req.user.id, req.body.note],
    );
    if (row) await c.query("insert into session_attendees (session_id, user_id) values ($1, $2) on conflict do nothing", [session.id, req.user.id]);
    return row;
  });
  if (!inserted) throw conflict("You've already checked in.");
  await recordActivity({ user: req.user.id, pod: pod.id, session: session.id, type: "attended_session", label: `Attended “${session.title}”` });
  res.json({ session: await view(session.id, req.user.id) });
}));

module.exports = router;
