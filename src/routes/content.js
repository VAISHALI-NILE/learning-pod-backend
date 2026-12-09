const express = require("express");
const Post = require("../models/post");
const Resource = require("../models/resource");
const StoredFile = require("../models/storedFile");
const Report = require("../models/report");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, forbidden, notFound, conflict } = require("../lib/errors");
const { assertId } = require("../lib/objectId");
const { loadPod } = require("../services/access");
const { notify, recordActivity } = require("../services/notify");
const { publicUser } = require("../services/serialize");
const { resourceUpload, checkFile, RESOURCE_TYPES, safeFileName } = require("../services/uploads");

const router = express.Router();
router.use(requireAuth);
const PEOPLE = "first_name last_name avatar_file";

const postView = (p, viewer, pod) => ({
  id: String(p._id),
  kind: p.kind,
  body: p.body,
  created_at: p.created_at,
  author: publicUser(p.author),
  can_delete: String(p.author?._id || p.author) === String(viewer) || pod.isOwner(viewer),
});

const resourceView = (r, viewer, pod) => ({
  id: String(r._id),
  title: r.title,
  note: r.note,
  folder: r.folder,
  kind: r.kind,
  url: r.kind === "link" ? r.url : `/api/resources/${r._id}/file`,
  file_name: r.file_name,
  file_size: r.file_size,
  content_type: r.content_type,
  created_at: r.created_at,
  uploaded_by: publicUser(r.uploaded_by),
  can_delete: String(r.uploaded_by?._id || r.uploaded_by) === String(viewer) || pod.isOwner(viewer),
});

// ---- Discussion ----------------------------------------------------------
router.get("/pods/:id/posts", validate(S.pagination, "query"), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const { page, limit } = req.validatedQuery;
  const filter = { pod: pod._id, hidden: { $ne: true } };
  const [announcements, items, total] = await Promise.all([
    page === 1 ? Post.find({ ...filter, kind: "announcement" }).sort({ created_at: -1 }).limit(3).populate("author", PEOPLE) : [],
    Post.find(filter).sort({ created_at: -1 }).skip((page - 1) * limit).limit(limit).populate("author", PEOPLE),
    Post.countDocuments(filter),
  ]);
  res.json({
    pinned: announcements.map((p) => postView(p, req.user._id, pod)),
    items: items.map((p) => postView(p, req.user._id, pod)),
    page, limit, total, pages: Math.ceil(total / limit),
  });
}));

router.post("/pods/:id/posts", writeLimiter, validate(S.post), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  if (req.body.kind === "announcement" && !pod.isOwner(req.user._id)) throw forbidden("Only the pod owner can post announcements.");
  const post = await Post.create({ pod: pod._id, author: req.user._id, kind: req.body.kind, body: req.body.body });
  await recordActivity({ user: req.user._id, pod: pod._id, type: "posted", label: `Posted in ${pod.pod_name}` });
  if (post.kind === "announcement") {
    await notify(pod.members.map((m) => m.user_id), { type: "announcement", actor: req.user._id, pod: pod._id, text: `Announcement in ${pod.pod_name}: ${post.body.slice(0, 80)}` });
  }
  await post.populate("author", PEOPLE);
  res.status(201).json({ post: postView(post, req.user._id, pod) });
}));

router.delete("/posts/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Post");
  const post = await Post.findById(req.params.id);
  if (!post) throw notFound("Post not found.");
  const pod = await loadPod(post.pod, req.user, "member");
  if (String(post.author) !== String(req.user._id) && !pod.isOwner(req.user._id)) throw forbidden();
  await Post.deleteOne({ _id: post._id });
  await Report.updateMany({ target_id: post._id }, { status: "resolved" });
  res.json({ message: "Post deleted." });
}));

// ---- Resources -----------------------------------------------------------
router.get("/pods/:id/resources", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const items = await Resource.find({ pod: pod._id }).sort({ created_at: -1 }).limit(200).populate("uploaded_by", PEOPLE);
  res.json({ items: items.map((r) => resourceView(r, req.user._id, pod)) });
}));

router.post("/pods/:id/resources/link", writeLimiter, validate(S.linkResource), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const r = await Resource.create({ ...req.body, kind: "link", pod: pod._id, uploaded_by: req.user._id });
  await recordActivity({ user: req.user._id, pod: pod._id, type: "shared_resource", label: `Shared “${r.title}”` });
  await r.populate("uploaded_by", PEOPLE);
  res.status(201).json({ resource: resourceView(r, req.user._id, pod) });
}));

router.post("/pods/:id/resources/file", writeLimiter, resourceUpload.single("file"), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const parsed = S.fileResource.safeParse(req.body || {});
  if (!parsed.success) throw badRequest("Please check the highlighted fields.", Object.fromEntries(parsed.error.issues.map((i) => [i.path.join("."), i.message])));
  const type = checkFile(req.file, RESOURCE_TYPES);
  const used = await StoredFile.aggregate([{ $match: { pod: pod._id, purpose: "resource" } }, { $group: { _id: null, total: { $sum: "$size" } } }]);
  if ((used[0]?.total || 0) + req.file.size > 100 * 1024 * 1024) throw badRequest("This pod has reached its 100 MB file storage limit. Share a link instead.");
  const file = await StoredFile.create({
    data: req.file.buffer, content_type: type, size: req.file.size, file_name: safeFileName(req.file.originalname),
    owner: req.user._id, purpose: "resource", pod: pod._id,
  });
  const r = await Resource.create({
    ...parsed.data, kind: "file", pod: pod._id, uploaded_by: req.user._id,
    file: file._id, file_name: file.file_name, file_size: file.size, content_type: type,
  });
  await recordActivity({ user: req.user._id, pod: pod._id, type: "shared_resource", label: `Shared “${r.title}”` });
  await r.populate("uploaded_by", PEOPLE);
  res.status(201).json({ resource: resourceView(r, req.user._id, pod) });
}));

// File downloads require membership. The client fetches with the bearer token.
router.get("/resources/:id/file", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Resource");
  const r = await Resource.findById(req.params.id);
  if (!r || r.kind !== "file") throw notFound("File not found.");
  await loadPod(r.pod, req.user, "member");
  const file = await StoredFile.findById(r.file).select("+data");
  if (!file) throw notFound("File not found.");
  res.set({
    "Content-Type": file.content_type,
    "Content-Disposition": `attachment; filename="${file.file_name.replace(/"/g, "")}"`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
    "Cache-Control": "private, no-store",
  });
  res.send(file.data);
}));

router.delete("/resources/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Resource");
  const r = await Resource.findById(req.params.id);
  if (!r) throw notFound("Resource not found.");
  const pod = await loadPod(r.pod, req.user, "member");
  if (String(r.uploaded_by) !== String(req.user._id) && !pod.isOwner(req.user._id)) throw forbidden();
  if (r.file) await StoredFile.deleteOne({ _id: r.file });
  await Resource.deleteOne({ _id: r._id });
  await Report.updateMany({ target_id: r._id }, { status: "resolved" });
  res.json({ message: "Resource removed." });
}));

// ---- Reports (basic moderation) -----------------------------------------
router.post("/reports/:type(post|resource)/:id", writeLimiter, validate(S.report), asyncHandler(async (req, res) => {
  assertId(req.params.id, "Item");
  const Model = req.params.type === "post" ? Post : Resource;
  const item = await Model.findById(req.params.id);
  if (!item) throw notFound("Item not found.");
  await loadPod(item.pod, req.user, "member");
  try {
    await Report.create({ target_type: req.params.type, target_id: item._id, pod: item.pod, reporter: req.user._id, reason: req.body.reason });
  } catch (err) {
    if (err.code === 11000) throw conflict("You've already reported this.");
    throw err;
  }
  res.status(201).json({ message: "Thanks. The pod owner will review this." });
}));

router.get("/pods/:id/reports", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const reports = await Report.find({ pod: pod._id, status: "open" }).sort({ created_at: -1 }).populate("reporter", PEOPLE);
  const posts = await Post.find({ _id: { $in: reports.filter((r) => r.target_type === "post").map((r) => r.target_id) } }).populate("author", PEOPLE);
  const resources = await Resource.find({ _id: { $in: reports.filter((r) => r.target_type === "resource").map((r) => r.target_id) } });
  const byId = new Map([...posts, ...resources].map((d) => [String(d._id), d]));
  res.json({
    items: reports.map((r) => {
      const t = byId.get(String(r.target_id));
      return {
        id: String(r._id), reason: r.reason, created_at: r.created_at, reporter: publicUser(r.reporter),
        target_type: r.target_type, target_id: String(r.target_id),
        preview: t ? (t.body || t.title || "").slice(0, 200) : "(already removed)",
        author: t && t.author ? publicUser(t.author) : null,
      };
    }),
  });
}));

router.post("/reports/:id/resolve", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Report");
  const report = await Report.findById(req.params.id);
  if (!report) throw notFound("Report not found.");
  await loadPod(report.pod, req.user, "owner");
  report.status = "resolved";
  await report.save();
  res.json({ message: "Report dismissed." });
}));

module.exports = router;
module.exports.notify = notify;
