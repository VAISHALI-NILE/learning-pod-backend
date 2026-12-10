const express = require("express");
const StudySession = require("../models/session");
const Pod = require("../models/pods");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, forbidden, notFound, conflict } = require("../lib/errors");
const { assertId } = require("../lib/objectId");
const { loadPod } = require("../services/access");
const { notify, recordActivity } = require("../services/notify");
const { sessionView } = require("../services/serialize");

const router = express.Router();
router.use(requireAuth);

const PEOPLE = "first_name last_name avatar_file";
const SESSION_POPULATE = [
  { path: "pod", select: "pod_name" },
  { path: "created_by", select: PEOPLE },
  { path: "attendees", select: PEOPLE },
  { path: "checkins.user", select: PEOPLE },
];
// Works for both queries and documents (document.populate returns a promise).
const populateSession = (q) => q.populate(SESSION_POPULATE);

const memberIds = (pod) => pod.members.map((m) => m.user_id);

async function loadSession(id, user, level = "member") {
  assertId(id, "Session");
  const session = await StudySession.findById(id);
  if (!session) throw notFound("Session not found.");
  const pod = await loadPod(session.pod, user, level === "manage" ? "member" : level);
  if (level === "manage" && !pod.isOwner(user._id) && String(session.created_by) !== String(user._id)) {
    throw forbidden("Only the pod owner or the session host can change this session.");
  }
  return { session, pod };
}

router.get("/pods/:id/sessions", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  const scope = req.query.scope === "past" ? "past" : "upcoming";
  const now = new Date(Date.now() - 3 * 60 * 60 * 1000); // keep sessions visible while they run
  const filter = { pod: pod._id, starts_at: scope === "past" ? { $lt: now } : { $gte: now } };
  const items = await populateSession(StudySession.find(filter).sort({ starts_at: scope === "past" ? -1 : 1 }).limit(50));
  const member = pod.isMember(req.user._id);
  res.json({ items: items.map((s) => {
    const v = sessionView(s, req.user._id);
    if (!member) { v.location = ""; v.attendees = []; v.checkins = []; }
    return v;
  }) });
}));

router.post("/pods/:id/sessions", writeLimiter, validate(S.sessionCreate), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const session = await StudySession.create({ ...req.body, pod: pod._id, created_by: req.user._id, attendees: [req.user._id] });
  await recordActivity({ user: req.user._id, pod: pod._id, session: session._id, type: "scheduled_session", label: `Scheduled “${session.title}”` });
  await notify(memberIds(pod), { type: "session_scheduled", actor: req.user._id, pod: pod._id, session: session._id, text: `New session in ${pod.pod_name}: ${session.title}` });
  await populateSession(session);
  res.status(201).json({ session: sessionView(session, req.user._id) });
}));

// All upcoming sessions across the viewer's pods.
router.get("/me/sessions", asyncHandler(async (req, res) => {
  const pods = await Pod.find({ "members.user_id": req.user._id }, "_id");
  const scope = req.query.scope === "past" ? "past" : "upcoming";
  const cutoff = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const filter = { pod: { $in: pods.map((p) => p._id) }, starts_at: scope === "past" ? { $lt: cutoff } : { $gte: cutoff } };
  if (scope === "upcoming") filter.status = "scheduled";
  const items = await populateSession(StudySession.find(filter).sort({ starts_at: scope === "past" ? -1 : 1 }).limit(50));
  res.json({ items: items.map((s) => sessionView(s, req.user._id)) });
}));

router.get("/sessions/:id", asyncHandler(async (req, res) => {
  const { session } = await loadSession(req.params.id, req.user, "member");
  await populateSession(session);
  res.json({ session: sessionView(session, req.user._id) });
}));

router.patch("/sessions/:id", writeLimiter, validate(S.sessionUpdate), asyncHandler(async (req, res) => {
  const { session, pod } = await loadSession(req.params.id, req.user, "manage");
  if (session.status === "cancelled") throw badRequest("This session was cancelled.");
  if (req.body.starts_at && req.body.starts_at.getTime() < Date.now() - 5 * 60000) {
    throw badRequest("Sessions must be scheduled in the future", { starts_at: "Choose a future time" });
  }
  const moved = req.body.starts_at && req.body.starts_at.getTime() !== session.starts_at.getTime();
  Object.assign(session, req.body);
  await session.save();
  if (moved) {
    await notify(session.attendees, { type: "session_updated", actor: req.user._id, pod: pod._id, session: session._id, text: `“${session.title}” in ${pod.pod_name} was rescheduled` });
  }
  await populateSession(session);
  res.json({ session: sessionView(session, req.user._id) });
}));

router.post("/sessions/:id/cancel", asyncHandler(async (req, res) => {
  const { session, pod } = await loadSession(req.params.id, req.user, "manage");
  if (session.status === "cancelled") throw conflict("Already cancelled.");
  session.status = "cancelled";
  await session.save();
  await notify(session.attendees, { type: "session_cancelled", actor: req.user._id, pod: pod._id, session: session._id, text: `“${session.title}” in ${pod.pod_name} was cancelled` });
  await populateSession(session);
  res.json({ session: sessionView(session, req.user._id) });
}));

// RSVP: "I'm going" / "Not going".
router.post("/sessions/:id/attend", asyncHandler(async (req, res) => {
  const { session } = await loadSession(req.params.id, req.user, "member");
  if (session.status === "cancelled") throw badRequest("This session was cancelled.");
  await StudySession.updateOne({ _id: session._id }, { $addToSet: { attendees: req.user._id } });
  const fresh = await populateSession(StudySession.findById(session._id));
  res.json({ session: sessionView(fresh, req.user._id) });
}));

router.delete("/sessions/:id/attend", asyncHandler(async (req, res) => {
  const { session } = await loadSession(req.params.id, req.user, "member");
  await StudySession.updateOne({ _id: session._id }, { $pull: { attendees: req.user._id } });
  const fresh = await populateSession(StudySession.findById(session._id));
  res.json({ session: sessionView(fresh, req.user._id) });
}));

// Check-in: available from 15 minutes before start until 3 hours after the end.
router.post("/sessions/:id/checkin", writeLimiter, validate(S.checkin), asyncHandler(async (req, res) => {
  const { session, pod } = await loadSession(req.params.id, req.user, "member");
  if (session.status === "cancelled") throw badRequest("This session was cancelled.");
  const start = session.starts_at.getTime();
  const end = start + session.duration_minutes * 60000;
  const now = Date.now();
  if (now < start - 15 * 60000) throw badRequest("Check-in opens 15 minutes before the session starts.");
  if (now > end + 3 * 60 * 60000) throw badRequest("Check-in for this session has closed.");
  const result = await StudySession.updateOne(
    { _id: session._id, "checkins.user": { $ne: req.user._id } },
    { $push: { checkins: { user: req.user._id, note: req.body.note, at: new Date() } }, $addToSet: { attendees: req.user._id } },
  );
  if (!result.modifiedCount) throw conflict("You've already checked in.");
  await recordActivity({ user: req.user._id, pod: pod._id, session: session._id, type: "attended_session", label: `Attended “${session.title}”` });
  const fresh = await populateSession(StudySession.findById(session._id));
  res.json({ session: sessionView(fresh, req.user._id) });
}));

module.exports = router;
