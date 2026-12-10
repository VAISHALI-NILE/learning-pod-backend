const express = require("express");
const mongoose = require("mongoose");
const Pod = require("../models/pods");
const User = require("../models/users");
const JoinRequest = require("../models/joinRequest");
const StudySession = require("../models/session");
const Post = require("../models/post");
const Resource = require("../models/resource");
const StoredFile = require("../models/storedFile");
const Notification = require("../models/notification");
const Report = require("../models/report");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, conflict, forbidden, notFound } = require("../lib/errors");
const { assertId } = require("../lib/objectId");
const { escapeRegex } = require("../lib/text");
const { loadPod } = require("../services/access");
const { notify, recordActivity } = require("../services/notify");
const { podSummary, publicUser, profileUser } = require("../services/serialize");
const { newInviteCode } = require("../models/pods");

const router = express.Router();
router.use(requireAuth);

const OWNER_FIELDS = "first_name last_name avatar_file";

function toPodDoc(body) {
  const map = { name: "pod_name", description: "pod_description" };
  const out = {};
  for (const [k, v] of Object.entries(body)) out[map[k] || k] = v;
  return out;
}

async function pendingFor(userId, podIds) {
  const reqs = await JoinRequest.find({ user: userId, pod: { $in: podIds }, status: "pending" }, "pod type");
  const requested = new Set(reqs.filter((r) => r.type === "request").map((r) => String(r.pod)));
  const invited = new Set(reqs.filter((r) => r.type === "invite").map((r) => String(r.pod)));
  return (pod) => ({ pendingRequest: requested.has(String(pod._id)), pendingInvite: invited.has(String(pod._id)) });
}

// Add a member atomically, respecting capacity and avoiding duplicates.
async function addMember(pod, userId, accountRole) {
  const updated = await Pod.findOneAndUpdate(
    {
      _id: pod._id,
      "members.user_id": { $ne: userId },
      $expr: { $lt: [{ $size: "$members" }, { $ifNull: ["$max_members", 30] }] },
    },
    {
      $push: { members: { user_id: userId, role: accountRole || "student", pod_role: "member", joined_at: new Date() } },
      $inc: { member_count: 1 },
      $set: { updated_at: new Date() },
    },
    { new: true },
  );
  if (!updated) {
    const fresh = await Pod.findById(pod._id);
    if (fresh && fresh.isMember(userId)) throw conflict("You're already a member of this pod.");
    throw conflict("This pod is full.");
  }
  // Close any other open requests/invites for this pair.
  await JoinRequest.updateMany({ pod: pod._id, user: userId, status: "pending" }, { status: "approved", decided_at: new Date() });
  return updated;
}

async function afterJoin(pod, user) {
  await recordActivity({ user: user._id, pod: pod._id, type: "joined_pod", label: `Joined ${pod.pod_name}` });
  await notify(pod.created_by, { type: "member_joined", actor: user._id, pod: pod._id, text: `${user.first_name} joined ${pod.pod_name}` });
}

// ---- Discovery -----------------------------------------------------------
router.get("/pods", validate(S.podQuery, "query"), asyncHandler(async (req, res) => {
  const { q, subject, tag, sort, page, limit, open_only } = req.validatedQuery;
  const filter = { is_public: true };
  if (subject) filter.subject = subject;
  if (tag) filter.tags = tag;
  if (open_only === "true") filter.join_policy = "open";
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ pod_name: rx }, { pod_description: rx }, { tags: rx }, { subject: rx }];
  }
  const sortBy = { newest: { created_at: -1 }, popular: { member_count: -1, created_at: -1 }, name: { pod_name: 1 } }[sort];
  const [pods, total] = await Promise.all([
    Pod.find(filter).sort(sortBy).skip((page - 1) * limit).limit(limit).populate("created_by", OWNER_FIELDS),
    Pod.countDocuments(filter),
  ]);
  const flags = await pendingFor(req.user._id, pods.map((p) => p._id));
  res.json({ items: pods.map((p) => podSummary(p, req.user._id, flags(p))), page, limit, total, pages: Math.ceil(total / limit) });
}));

// Filter facets backed by real data.
router.get("/pods/facets", asyncHandler(async (_req, res) => {
  const [subjects, tags] = await Promise.all([
    Pod.aggregate([{ $match: { is_public: true, subject: { $nin: ["", null] } } }, { $group: { _id: "$subject", count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
    Pod.aggregate([{ $match: { is_public: true } }, { $unwind: "$tags" }, { $group: { _id: "$tags", count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 20 }]),
  ]);
  res.json({ subjects: subjects.map((s) => ({ name: s._id, count: s.count })), tags: tags.map((t) => ({ name: t._id, count: t.count })), all_subjects: Pod.SUBJECTS });
}));

router.get("/me/pods", asyncHandler(async (req, res) => {
  const pods = await Pod.find({ "members.user_id": req.user._id }).sort({ updated_at: -1 }).populate("created_by", OWNER_FIELDS);
  res.json({ items: pods.map((p) => podSummary(p, req.user._id)) });
}));

// ---- Create / read / update / delete ------------------------------------
router.post("/pods", writeLimiter, validate(S.podCreate), asyncHandler(async (req, res) => {
  const owned = await Pod.countDocuments({ created_by: req.user._id });
  if (owned >= 25) throw badRequest("You've reached the limit of 25 pods you can own.");
  const pod = await Pod.create({
    ...toPodDoc(req.body),
    created_by: req.user._id,
    unique_code: newInviteCode(),
    members: [{ user_id: req.user._id, role: req.user.role || "student", pod_role: "owner" }],
  });
  await recordActivity({ user: req.user._id, pod: pod._id, type: "created_pod", label: `Created ${pod.pod_name}` });
  await pod.populate("created_by", OWNER_FIELDS);
  res.status(201).json({ pod: { ...podSummary(pod, req.user._id), invite_code: pod.unique_code } });
}));

router.get("/pods/:id", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  await pod.populate([{ path: "created_by", select: OWNER_FIELDS }, { path: "members.user_id", select: `${OWNER_FIELDS} bio interests academic_level institution show_institution created_at` }]);
  const flags = await pendingFor(req.user._id, [pod._id]);
  const summary = podSummary(pod, req.user._id, flags(pod));
  const isMember = summary.membership === "owner" || summary.membership === "member";
  const out = {
    ...summary,
    members: pod.members.filter((m) => m.user_id).map((m) => ({
      ...publicUser(m.user_id),
      is_owner: String(m.user_id._id) === String(pod.created_by._id),
      joined_at: m.joined_at,
    })),
  };
  if (summary.membership === "owner") {
    out.invite_code = pod.unique_code;
    out.pending_request_count = await JoinRequest.countDocuments({ pod: pod._id, type: "request", status: "pending" });
    out.open_report_count = await Report.countDocuments({ pod: pod._id, status: "open" });
  }
  if (!isMember) {
    // Non-members of public pods see a preview: no member list beyond count.
    out.members = out.members.filter((m) => m.is_owner);
  }
  res.json({ pod: out });
}));

router.patch("/pods/:id", writeLimiter, validate(S.podUpdate), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const updates = toPodDoc(req.body);
  if (updates.max_members !== undefined && updates.max_members < pod.members.length) {
    throw badRequest(`This pod already has ${pod.members.length} members.`, { max_members: `Must be at least ${pod.members.length}` });
  }
  Object.assign(pod, updates);
  await pod.save();
  await pod.populate("created_by", OWNER_FIELDS);
  res.json({ pod: { ...podSummary(pod, req.user._id), invite_code: pod.unique_code } });
}));

router.post("/pods/:id/invite-code", writeLimiter, asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  pod.unique_code = newInviteCode();
  await pod.save();
  res.json({ invite_code: pod.unique_code });
}));

router.delete("/pods/:id", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const session = await mongoose.startSession();
  const work = async (s) => {
    const opts = s ? { session: s } : {};
    await Promise.all([
      StudySession.deleteMany({ pod: pod._id }, opts),
      Post.deleteMany({ pod: pod._id }, opts),
      Resource.deleteMany({ pod: pod._id }, opts),
      StoredFile.deleteMany({ pod: pod._id, purpose: "resource" }, opts),
      JoinRequest.deleteMany({ pod: pod._id }, opts),
      Notification.deleteMany({ pod: pod._id }, opts),
      Report.deleteMany({ pod: pod._id }, opts),
    ]);
    await Pod.deleteOne({ _id: pod._id }, opts);
  };
  try {
    // Use a transaction when the deployment supports it (replica sets / Atlas).
    await session.withTransaction(() => work(session));
  } catch (err) {
    if (/Transaction numbers|replica set|not supported/i.test(err.message)) await work(null);
    else throw err;
  } finally {
    await session.endSession();
  }
  res.json({ message: "Pod deleted." });
}));

// ---- Membership ----------------------------------------------------------
router.post("/pods/:id/join", writeLimiter, asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  if (pod.isMember(req.user._id)) throw conflict("You're already a member of this pod.");
  const invite = await JoinRequest.findOne({ pod: pod._id, user: req.user._id, type: "invite", status: "pending" });
  if (!invite && (!pod.is_public || pod.join_policy !== "open")) {
    throw forbidden("This pod needs approval. Send a request to join instead.");
  }
  const updated = await addMember(pod, req.user._id, req.user.role);
  await afterJoin(updated, req.user);
  res.json({ message: `You joined ${pod.pod_name}.`, membership: "member" });
}));

router.post("/pods/join-by-code", writeLimiter, asyncHandler(async (req, res) => {
  const code = String(req.body?.code || "").trim();
  if (!/^[\w-]{6,16}$/.test(code)) throw badRequest("Enter a valid invite code.", { code: "Invalid code" });
  const pod = await Pod.findOne({ unique_code: code });
  if (!pod) throw notFound("No pod matches that invite code.");
  if (pod.isMember(req.user._id)) return res.json({ pod_id: String(pod._id), message: "You're already a member.", membership: "member" });
  const updated = await addMember(pod, req.user._id, req.user.role);
  await afterJoin(updated, req.user);
  res.json({ pod_id: String(pod._id), message: `You joined ${pod.pod_name}.`, membership: "member" });
}));

router.post("/pods/:id/leave", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  if (pod.isOwner(req.user._id)) throw badRequest("Owners can't leave their own pod. Delete it or keep managing it.");
  await Pod.updateOne({ _id: pod._id }, { $pull: { members: { user_id: req.user._id } }, $inc: { member_count: -1 } });
  await StudySession.updateMany({ pod: pod._id, starts_at: { $gt: new Date() } }, { $pull: { attendees: req.user._id } });
  res.json({ message: `You left ${pod.pod_name}.`, membership: "none" });
}));

router.delete("/pods/:id/members/:userId", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  assertId(req.params.userId, "Member");
  if (pod.isOwner(req.params.userId)) throw badRequest("You can't remove yourself as owner.");
  if (!pod.isMember(req.params.userId)) throw notFound("Member not found.");
  await Pod.updateOne({ _id: pod._id }, { $pull: { members: { user_id: req.params.userId } }, $inc: { member_count: -1 } });
  res.json({ message: "Member removed." });
}));

// ---- Join requests -------------------------------------------------------
router.post("/pods/:id/requests", writeLimiter, validate(S.joinRequest), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  if (pod.isMember(req.user._id)) throw conflict("You're already a member of this pod.");
  if (!pod.is_public) throw forbidden("Private pods can only be joined with an invite.");
  if (pod.join_policy === "open") throw badRequest("This pod is open. You can join directly.");
  if (pod.members.length >= (pod.max_members || 30)) throw conflict("This pod is full.");
  const existing = await JoinRequest.findOne({ pod: pod._id, user: req.user._id, status: "pending" });
  if (existing) throw conflict(existing.type === "invite" ? "You already have an invite to this pod." : "Your request is already pending.");
  const jr = await JoinRequest.create({ pod: pod._id, user: req.user._id, type: "request", message: req.body.message });
  await notify(pod.created_by, { type: "join_request", actor: req.user._id, pod: pod._id, join_request: jr._id, text: `${req.user.first_name} asked to join ${pod.pod_name}` });
  res.status(201).json({ message: "Request sent. The pod owner will review it.", membership: "requested" });
}));

router.delete("/pods/:id/requests/mine", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Pod");
  const r = await JoinRequest.findOneAndUpdate({ pod: req.params.id, user: req.user._id, type: "request", status: "pending" }, { status: "cancelled" });
  if (!r) throw notFound("No pending request.");
  res.json({ message: "Request withdrawn.", membership: "none" });
}));

router.get("/pods/:id/requests", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const reqs = await JoinRequest.find({ pod: pod._id, type: "request", status: "pending" })
    .sort({ created_at: 1 })
    .populate("user", `${OWNER_FIELDS} bio interests academic_level institution show_institution created_at`);
  res.json({ items: reqs.filter((r) => r.user).map((r) => ({ id: String(r._id), message: r.message, created_at: r.created_at, user: profileUser(r.user) })) });
}));

router.post("/pods/:id/requests/:requestId/:decision(approve|decline)", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  assertId(req.params.requestId, "Request");
  const jr = await JoinRequest.findOne({ _id: req.params.requestId, pod: pod._id, type: "request" });
  if (!jr) throw notFound("Request not found.");
  if (jr.status !== "pending") throw conflict(`This request was already ${jr.status}.`);
  const approve = req.params.decision === "approve";
  if (approve) {
    const user = await User.findById(jr.user);
    if (!user) throw notFound("That student no longer exists.");
    const updated = await addMember(pod, user._id, user.role);
    await recordActivity({ user: user._id, pod: pod._id, type: "joined_pod", label: `Joined ${pod.pod_name}` });
    await notify(user._id, { type: "request_approved", actor: req.user._id, pod: pod._id, text: `You're in! Welcome to ${updated.pod_name}` });
  } else {
    jr.status = "declined";
    jr.decided_by = req.user._id;
    jr.decided_at = new Date();
    await jr.save();
    await notify(jr.user, { type: "request_declined", actor: req.user._id, pod: pod._id, text: `Your request to join ${pod.pod_name} wasn't approved` });
  }
  await Notification.updateMany({ join_request: jr._id }, { read: true });
  res.json({ message: approve ? "Request approved." : "Request declined." });
}));

// ---- Invitations ---------------------------------------------------------
router.post("/pods/:id/invites", writeLimiter, validate(S.invite), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const invitee = await User.findById(req.body.user_id);
  if (!invitee) throw notFound("Student not found.");
  if (pod.isMember(invitee._id)) throw conflict(`${invitee.first_name} is already a member.`);
  const existing = await JoinRequest.findOne({ pod: pod._id, user: invitee._id, status: "pending" });
  if (existing && existing.type === "request") {
    // They already asked: inviting them is the same as approving.
    await addMember(pod, invitee._id, invitee.role);
    await recordActivity({ user: invitee._id, pod: pod._id, type: "joined_pod", label: `Joined ${pod.pod_name}` });
    await notify(invitee._id, { type: "request_approved", actor: req.user._id, pod: pod._id, text: `You're in! Welcome to ${pod.pod_name}` });
    return res.json({ message: `${invitee.first_name} had already requested to join and has been added.` });
  }
  if (existing) throw conflict(`${invitee.first_name} already has a pending invite.`);
  const jr = await JoinRequest.create({ pod: pod._id, user: invitee._id, type: "invite", invited_by: req.user._id });
  await notify(invitee._id, { type: "invite", actor: req.user._id, pod: pod._id, join_request: jr._id, text: `${req.user.first_name} invited you to join ${pod.pod_name}` });
  res.status(201).json({ message: `Invite sent to ${invitee.first_name}.` });
}));

router.post("/invites/:requestId/:decision(accept|decline)", asyncHandler(async (req, res) => {
  assertId(req.params.requestId, "Invite");
  const jr = await JoinRequest.findOne({ _id: req.params.requestId, user: req.user._id, type: "invite" });
  if (!jr) throw notFound("Invite not found.");
  if (jr.status !== "pending") throw conflict("This invite is no longer active.");
  const pod = await Pod.findById(jr.pod);
  if (!pod) throw notFound("That pod no longer exists.");
  if (req.params.decision === "accept") {
    const updated = await addMember(pod, req.user._id, req.user.role);
    await afterJoin(updated, req.user);
  } else {
    jr.status = "declined";
    jr.decided_at = new Date();
    await jr.save();
  }
  await Notification.updateMany({ join_request: jr._id }, { read: true });
  res.json({ pod_id: String(pod._id), message: req.params.decision === "accept" ? `You joined ${pod.pod_name}.` : "Invite declined." });
}));

module.exports = router;
