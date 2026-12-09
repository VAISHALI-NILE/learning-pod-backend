const express = require("express");
const Notification = require("../models/notification");
const JoinRequest = require("../models/joinRequest");
const Pod = require("../models/pods");
const StudySession = require("../models/session");
const Activity = require("../models/activity");
const Goal = require("../models/goal");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, notFound, badRequest } = require("../lib/errors");
const { assertId } = require("../lib/objectId");
const { recordActivity } = require("../services/notify");
const { publicUser, podSummary, sessionView } = require("../services/serialize");

const router = express.Router();
router.use(requireAuth);
const PEOPLE = "first_name last_name avatar_file";

// ---- Notifications -------------------------------------------------------
router.get("/notifications", validate(S.pagination, "query"), asyncHandler(async (req, res) => {
  const { page, limit } = req.validatedQuery;
  const filter = { user: req.user._id };
  const [items, total, unread] = await Promise.all([
    Notification.find(filter).sort({ created_at: -1 }).skip((page - 1) * limit).limit(limit)
      .populate("actor", PEOPLE).populate("pod", "pod_name").populate("join_request", "status type"),
    Notification.countDocuments(filter),
    Notification.countDocuments({ ...filter, read: false }),
  ]);
  res.json({
    items: items.map((n) => ({
      id: String(n._id), type: n.type, text: n.text, read: n.read, created_at: n.created_at,
      actor: publicUser(n.actor),
      pod: n.pod ? { id: String(n.pod._id), name: n.pod.pod_name } : null,
      session_id: n.session ? String(n.session) : null,
      join_request: n.join_request ? { id: String(n.join_request._id), status: n.join_request.status } : null,
    })),
    unread, page, limit, total, pages: Math.ceil(total / limit),
  });
}));

router.get("/notifications/unread-count", asyncHandler(async (req, res) => {
  res.json({ unread: await Notification.countDocuments({ user: req.user._id, read: false }) });
}));

router.post("/notifications/read-all", asyncHandler(async (req, res) => {
  await Notification.updateMany({ user: req.user._id, read: false }, { read: true });
  res.json({ unread: 0 });
}));

router.post("/notifications/:id/read", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Notification");
  const n = await Notification.findOneAndUpdate({ _id: req.params.id, user: req.user._id }, { read: true });
  if (!n) throw notFound("Notification not found.");
  res.json({ ok: true });
}));

// ---- Goals ---------------------------------------------------------------
const goalView = (g) => ({ id: String(g._id), title: g.title, done: g.done, done_at: g.done_at, created_at: g.created_at });

router.get("/goals", asyncHandler(async (req, res) => {
  const goals = await Goal.find({ user: req.user._id }).sort({ done: 1, created_at: -1 }).limit(100);
  res.json({ items: goals.map(goalView) });
}));

router.post("/goals", writeLimiter, validate(S.goal), asyncHandler(async (req, res) => {
  if ((await Goal.countDocuments({ user: req.user._id, done: false })) >= 20) throw badRequest("You have 20 open goals. Finish or remove some first.");
  const g = await Goal.create({ user: req.user._id, title: req.body.title });
  res.status(201).json({ goal: goalView(g) });
}));

router.patch("/goals/:id", validate(S.goalUpdate), asyncHandler(async (req, res) => {
  assertId(req.params.id, "Goal");
  const g = await Goal.findOne({ _id: req.params.id, user: req.user._id });
  if (!g) throw notFound("Goal not found.");
  if (req.body.title !== undefined) g.title = req.body.title;
  if (req.body.done !== undefined && req.body.done !== g.done) {
    g.done = req.body.done;
    g.done_at = g.done ? new Date() : undefined;
    if (g.done) await recordActivity({ user: req.user._id, type: "completed_goal", label: "Completed a study goal" });
  }
  await g.save();
  res.json({ goal: goalView(g) });
}));

router.delete("/goals/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Goal");
  const r = await Goal.deleteOne({ _id: req.params.id, user: req.user._id });
  if (!r.deletedCount) throw notFound("Goal not found.");
  res.json({ message: "Goal removed." });
}));

// ---- Dashboard -----------------------------------------------------------
router.get("/dashboard", asyncHandler(async (req, res) => {
  const uid = req.user._id;
  const myPods = await Pod.find({ "members.user_id": uid }).sort({ updated_at: -1 }).populate("created_by", PEOPLE);
  const podIds = myPods.map((p) => p._id);
  const weekAgo = new Date(Date.now() - 7 * 86400000);
  const now = new Date(Date.now() - 60 * 60000);

  const [upcoming, invites, ownerRequests, activity, attendedWeek, goals, suggested] = await Promise.all([
    StudySession.find({ pod: { $in: podIds }, status: "scheduled", starts_at: { $gte: now } }).sort({ starts_at: 1 }).limit(5)
      .populate("pod", "pod_name").populate("created_by", PEOPLE).populate("attendees", PEOPLE),
    JoinRequest.find({ user: uid, type: "invite", status: "pending" }).populate({ path: "pod", populate: { path: "created_by", select: PEOPLE } }).populate("invited_by", PEOPLE),
    JoinRequest.countDocuments({ pod: { $in: myPods.filter((p) => p.isOwner(uid)).map((p) => p._id) }, type: "request", status: "pending" }),
    Activity.find({ user: uid }).sort({ created_at: -1 }).limit(8).populate("pod", "pod_name"),
    Activity.countDocuments({ user: uid, type: "attended_session", created_at: { $gte: weekAgo } }),
    Goal.find({ user: uid, done: false }).sort({ created_at: -1 }).limit(5),
    // Suggestions: public pods the user isn't in, matching their interests when possible.
    Pod.find({
      is_public: true,
      "members.user_id": { $ne: uid },
      ...(req.user.interests?.length ? { $or: [{ tags: { $in: req.user.interests } }, { subject: { $in: req.user.interests.map((i) => new RegExp(`^${i.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")) } }] } : {}),
    }).sort({ member_count: -1, created_at: -1 }).limit(3).populate("created_by", PEOPLE),
  ]);

  let suggestions = suggested;
  if (!suggestions.length) {
    suggestions = await Pod.find({ is_public: true, "members.user_id": { $ne: uid } }).sort({ member_count: -1, created_at: -1 }).limit(3).populate("created_by", PEOPLE);
  }

  res.json({
    pods: myPods.map((p) => podSummary(p, uid)),
    upcoming_sessions: upcoming.map((s) => sessionView(s, uid)),
    invites: invites.filter((i) => i.pod).map((i) => ({ id: String(i._id), pod: podSummary(i.pod, uid, { pendingInvite: true }), invited_by: publicUser(i.invited_by), created_at: i.created_at })),
    pending_requests_to_review: ownerRequests,
    activity: activity.map((a) => ({ id: String(a._id), type: a.type, label: a.label, created_at: a.created_at, pod: a.pod ? { id: String(a.pod._id), name: a.pod.pod_name } : null })),
    sessions_attended_this_week: attendedWeek,
    open_goals: goals.map(goalView),
    suggested_pods: suggestions.map((p) => podSummary(p, uid)),
  });
}));

module.exports = router;
