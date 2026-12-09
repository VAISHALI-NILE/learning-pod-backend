const express = require("express");
const User = require("../models/users");
const Pod = require("../models/pods");
const StoredFile = require("../models/storedFile");
const Activity = require("../models/activity");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, notFound } = require("../lib/errors");
const { assertId } = require("../lib/objectId");
const { escapeRegex } = require("../lib/text");
const { selfUser, profileUser, podSummary, publicUser } = require("../services/serialize");
const { avatarUpload, checkFile, AVATAR_TYPES } = require("../services/uploads");

const router = express.Router();

// Avatars are served without auth so they can be used in <img> tags.
router.get("/users/:id/avatar", asyncHandler(async (req, res) => {
  assertId(req.params.id, "User");
  const user = await User.findById(req.params.id, "avatar_file");
  if (!user || !user.avatar_file) throw notFound("No avatar.");
  const file = await StoredFile.findById(user.avatar_file).select("+data");
  if (!file) throw notFound("No avatar.");
  res.set({
    "Content-Type": file.content_type,
    "Cache-Control": "public, max-age=86400",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    "Cross-Origin-Resource-Policy": "cross-origin",
  });
  res.send(file.data);
}));

router.use(requireAuth);

router.patch("/users/me", writeLimiter, validate(S.profile), asyncHandler(async (req, res) => {
  Object.assign(req.user, req.body);
  await req.user.save();
  res.json({ user: selfUser(req.user) });
}));

router.put("/users/me/avatar", writeLimiter, avatarUpload.single("avatar"), asyncHandler(async (req, res) => {
  const type = checkFile(req.file, AVATAR_TYPES);
  const previous = req.user.avatar_file;
  const file = await StoredFile.create({
    data: req.file.buffer, content_type: type, size: req.file.size,
    file_name: "avatar", owner: req.user._id, purpose: "avatar",
  });
  req.user.avatar_file = file._id;
  await req.user.save();
  if (previous) await StoredFile.deleteOne({ _id: previous, purpose: "avatar" });
  res.json({ user: selfUser(req.user) });
}));

router.delete("/users/me/avatar", asyncHandler(async (req, res) => {
  if (req.user.avatar_file) {
    await StoredFile.deleteOne({ _id: req.user.avatar_file, purpose: "avatar" });
    req.user.avatar_file = undefined;
    await req.user.save();
  }
  res.json({ user: selfUser(req.user) });
}));

// Student directory: only students who opted in to being discoverable.
router.get("/people", validate(S.peopleQuery, "query"), asyncHandler(async (req, res) => {
  const { q, interest, page, limit } = req.validatedQuery;
  const filter = { discoverable: { $ne: false }, _id: { $ne: req.user._id } };
  if (interest) filter.interests = interest;
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    filter.$or = [{ first_name: rx }, { last_name: rx }, { interests: rx }];
  }
  const [items, total] = await Promise.all([
    User.find(filter).sort({ created_at: -1 }).skip((page - 1) * limit).limit(limit),
    User.countDocuments(filter),
  ]);
  const mine = new Set((req.user.interests || []).map(String));
  res.json({
    items: items.map((u) => ({ ...profileUser(u), shared_interests: (u.interests || []).filter((i) => mine.has(i)) })),
    page, limit, total, pages: Math.ceil(total / limit),
  });
}));

router.get("/users/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "User");
  const user = await User.findById(req.params.id);
  if (!user) throw notFound("Student not found.");
  const self = String(user._id) === String(req.user._id);
  const memberPods = await Pod.find({ "members.user_id": user._id }).populate("created_by", "first_name last_name avatar_file");
  const sharesPod = memberPods.some((p) => p.isMember(req.user._id));
  // Hidden profiles are only visible to themselves and to people they study with.
  if (!self && user.discoverable === false && !sharesPod) throw notFound("Student not found.");

  // Show public pods, plus private pods the viewer is also in.
  const visiblePods = memberPods.filter((p) => p.is_public || p.isMember(req.user._id));
  const activity = await Activity.find({
    user: user._id,
    $or: [{ pod: { $in: visiblePods.map((p) => p._id) } }, { pod: null }],
    type: { $in: ["created_pod", "joined_pod", "attended_session", "shared_resource", "completed_goal"] },
  }).sort({ created_at: -1 }).limit(10).populate("pod", "pod_name");
  const attended = await Activity.countDocuments({ user: user._id, type: "attended_session" });

  res.json({
    user: self ? selfUser(user) : profileUser(user),
    is_self: self,
    created_pods: visiblePods.filter((p) => p.isOwner(user._id)).map((p) => podSummary(p, req.user._id)),
    joined_pods: visiblePods.filter((p) => !p.isOwner(user._id)).map((p) => podSummary(p, req.user._id)),
    stats: { pods: visiblePods.length, sessions_attended: attended },
    activity: activity.map((a) => ({
      id: String(a._id), type: a.type, label: a.label, created_at: a.created_at,
      pod: a.pod ? { id: String(a.pod._id), name: a.pod.pod_name } : null,
    })),
  });
}));

module.exports = router;
module.exports.publicUser = publicUser;
