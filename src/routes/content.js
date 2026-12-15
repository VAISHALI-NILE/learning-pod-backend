const express = require("express");
const { db } = require("../db");
const { person } = require("../db/queries");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, forbidden, notFound, conflict } = require("../lib/errors");
const { assertId } = require("../lib/ids");
const { loadPod } = require("../services/access");
const { notify, recordActivity } = require("../services/notify");
const { publicUser } = require("../services/serialize");
const { resourceUpload, checkFile, RESOURCE_TYPES, safeFileName } = require("../services/uploads");

const router = express.Router();
router.use(requireAuth);

const POD_FILE_QUOTA = 100 * 1024 * 1024;

const POST_SELECT = `select p.id, p.pod_id, p.kind, p.body, p.created_at, p.author_id, ${person("u")} as author
  from pod_posts p join users u on u.id = p.author_id`;
const RESOURCE_SELECT = `select r.id, r.pod_id, r.title, r.note, r.folder, r.kind, r.url, r.file_id, r.file_name, r.file_size,
  r.content_type, r.created_at, r.uploaded_by, ${person("u")} as uploader
  from resources r join users u on u.id = r.uploaded_by`;

const postView = (p, viewer, pod) => ({
  id: p.id,
  kind: p.kind,
  body: p.body,
  created_at: p.created_at,
  author: publicUser(p.author),
  can_delete: p.author_id === viewer || pod.is_owner,
});

const resourceView = (r, viewer, pod) => ({
  id: r.id,
  title: r.title,
  note: r.note,
  folder: r.folder,
  kind: r.kind,
  url: r.kind === "link" ? r.url : `/api/resources/${r.id}/file`,
  file_name: r.file_name,
  file_size: r.file_size,
  content_type: r.content_type,
  created_at: r.created_at,
  uploaded_by: publicUser(r.uploader),
  can_delete: r.uploaded_by === viewer || pod.is_owner,
});

// ---- Discussion ----------------------------------------------------------
router.get("/pods/:id/posts", validate(S.pagination, "query"), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const { page, limit } = req.validatedQuery;
  const [pinned, items, count] = await Promise.all([
    page === 1
      ? db.query(`${POST_SELECT} where p.pod_id = $1 and not p.hidden and p.kind = 'announcement' order by p.created_at desc limit 3`, [pod.id])
      : [],
    db.query(`${POST_SELECT} where p.pod_id = $1 and not p.hidden order by p.created_at desc limit ${limit} offset ${(page - 1) * limit}`, [pod.id]),
    db.one("select count(*)::int as n from pod_posts where pod_id = $1 and not hidden", [pod.id]),
  ]);
  res.json({
    pinned: pinned.map((p) => postView(p, req.user.id, pod)),
    items: items.map((p) => postView(p, req.user.id, pod)),
    page, limit, total: count.n, pages: Math.ceil(count.n / limit),
  });
}));

router.post("/pods/:id/posts", writeLimiter, validate(S.post), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  if (req.body.kind === "announcement" && !pod.is_owner) throw forbidden("Only the pod owner can post announcements.");
  const created = await db.one(
    "insert into pod_posts (pod_id, author_id, kind, body) values ($1, $2, $3, $4) returning id",
    [pod.id, req.user.id, req.body.kind || "discussion", req.body.body],
  );
  const post = await db.one(`${POST_SELECT} where p.id = $1`, [created.id]);
  await recordActivity({ user: req.user.id, pod: pod.id, type: "posted", label: `Posted in ${pod.name}` });
  if (post.kind === "announcement") {
    const members = await db.query("select user_id from pod_members where pod_id = $1", [pod.id]);
    await notify(members.map((m) => m.user_id), { type: "announcement", actor: req.user.id, pod: pod.id, text: `Announcement in ${pod.name}: ${post.body.slice(0, 80)}` });
  }
  res.status(201).json({ post: postView(post, req.user.id, pod) });
}));

router.delete("/posts/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Post");
  const post = await db.one("select id, pod_id, author_id from pod_posts where id = $1", [req.params.id]);
  if (!post) throw notFound("Post not found.");
  const pod = await loadPod(post.pod_id, req.user, "member");
  if (post.author_id !== req.user.id && !pod.is_owner) throw forbidden();
  await db.query("delete from pod_posts where id = $1", [post.id]);
  await db.query("update reports set status = 'resolved', updated_at = now() where target_id = $1", [post.id]);
  res.json({ message: "Post deleted." });
}));

// ---- Resources -----------------------------------------------------------
router.get("/pods/:id/resources", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const items = await db.query(`${RESOURCE_SELECT} where r.pod_id = $1 order by r.created_at desc limit 200`, [pod.id]);
  res.json({ items: items.map((r) => resourceView(r, req.user.id, pod)) });
}));

router.post("/pods/:id/resources/link", writeLimiter, validate(S.linkResource), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const b = req.body;
  const created = await db.one(
    `insert into resources (pod_id, title, note, folder, kind, url, uploaded_by)
     values ($1, $2, $3, $4, 'link', $5, $6) returning id`,
    [pod.id, b.title, b.note ?? "", b.folder || "General", b.url, req.user.id],
  );
  const r = await db.one(`${RESOURCE_SELECT} where r.id = $1`, [created.id]);
  await recordActivity({ user: req.user.id, pod: pod.id, type: "shared_resource", label: `Shared “${r.title}”` });
  res.status(201).json({ resource: resourceView(r, req.user.id, pod) });
}));

router.post("/pods/:id/resources/file", writeLimiter, resourceUpload.single("file"), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  const parsed = S.fileResource.safeParse(req.body || {});
  if (!parsed.success) throw badRequest("Please check the highlighted fields.", Object.fromEntries(parsed.error.issues.map((i) => [i.path.join("."), i.message])));
  const type = checkFile(req.file, RESOURCE_TYPES);
  const b = parsed.data;
  const id = await db.tx(async (c) => {
    // Lock the pod row so concurrent uploads can't overshoot the quota.
    await c.query("select id from pods where id = $1 for update", [pod.id]);
    const used = await c.one("select coalesce(sum(size), 0)::bigint as total from stored_files where pod_id = $1 and purpose = 'resource'", [pod.id]);
    if (Number(used.total) + req.file.size > POD_FILE_QUOTA) {
      throw badRequest("This pod has reached its 100 MB file storage limit. Share a link instead.");
    }
    const fileName = safeFileName(req.file.originalname);
    const file = await c.one(
      `insert into stored_files (data, content_type, size, file_name, owner_id, purpose, pod_id)
       values ($1, $2, $3, $4, $5, 'resource', $6) returning id`,
      [req.file.buffer, type, req.file.size, fileName, req.user.id, pod.id],
    );
    const r = await c.one(
      `insert into resources (pod_id, title, note, folder, kind, file_id, file_name, file_size, content_type, uploaded_by)
       values ($1, $2, $3, $4, 'file', $5, $6, $7, $8, $9) returning id`,
      [pod.id, b.title, b.note ?? "", b.folder || "General", file.id, fileName, req.file.size, type, req.user.id],
    );
    return r.id;
  });
  const r = await db.one(`${RESOURCE_SELECT} where r.id = $1`, [id]);
  await recordActivity({ user: req.user.id, pod: pod.id, type: "shared_resource", label: `Shared “${r.title}”` });
  res.status(201).json({ resource: resourceView(r, req.user.id, pod) });
}));

// File downloads require membership. The client fetches with the bearer token.
router.get("/resources/:id/file", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Resource");
  const r = await db.one("select pod_id, kind, file_id from resources where id = $1", [req.params.id]);
  if (!r || r.kind !== "file" || !r.file_id) throw notFound("File not found.");
  await loadPod(r.pod_id, req.user, "member");
  const file = await db.one("select data, content_type, file_name from stored_files where id = $1", [r.file_id]);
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
  const r = await db.one("select id, pod_id, uploaded_by, file_id from resources where id = $1", [req.params.id]);
  if (!r) throw notFound("Resource not found.");
  const pod = await loadPod(r.pod_id, req.user, "member");
  if (r.uploaded_by !== req.user.id && !pod.is_owner) throw forbidden();
  await db.tx(async (c) => {
    await c.query("delete from resources where id = $1", [r.id]);
    if (r.file_id) await c.query("delete from stored_files where id = $1", [r.file_id]);
    await c.query("update reports set status = 'resolved', updated_at = now() where target_id = $1", [r.id]);
  });
  res.json({ message: "Resource removed." });
}));

// ---- Reports (basic moderation) -----------------------------------------
router.post("/reports/:type(post|resource)/:id", writeLimiter, validate(S.report), asyncHandler(async (req, res) => {
  assertId(req.params.id, "Item");
  const table = req.params.type === "post" ? "pod_posts" : "resources";
  const item = await db.one(`select id, pod_id from ${table} where id = $1`, [req.params.id]);
  if (!item) throw notFound("Item not found.");
  await loadPod(item.pod_id, req.user, "member");
  try {
    await db.query(
      "insert into reports (target_type, target_id, pod_id, reporter_id, reason) values ($1, $2, $3, $4, $5)",
      [req.params.type, item.id, item.pod_id, req.user.id, req.body.reason],
    );
  } catch (err) {
    if (err.code === "23505") throw conflict("You've already reported this.");
    throw err;
  }
  res.status(201).json({ message: "Thanks. The pod owner will review this." });
}));

router.get("/pods/:id/reports", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const reports = await db.query(
    `select r.id, r.reason, r.created_at, r.target_type, r.target_id, ${person("u")} as reporter,
            coalesce(left(p.body, 200), left(res.title, 200)) as preview,
            case when p.id is not null then ${person("a")} end as author
     from reports r
     join users u on u.id = r.reporter_id
     left join pod_posts p on r.target_type = 'post' and p.id = r.target_id
     left join users a on a.id = p.author_id
     left join resources res on r.target_type = 'resource' and res.id = r.target_id
     where r.pod_id = $1 and r.status = 'open' order by r.created_at desc`,
    [pod.id],
  );
  res.json({
    items: reports.map((r) => ({
      id: r.id, reason: r.reason, created_at: r.created_at, reporter: publicUser(r.reporter),
      target_type: r.target_type, target_id: r.target_id,
      preview: r.preview ?? "(already removed)",
      author: r.author ? publicUser(r.author) : null,
    })),
  });
}));

router.post("/reports/:id/resolve", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Report");
  const report = await db.one("select id, pod_id from reports where id = $1", [req.params.id]);
  if (!report) throw notFound("Report not found.");
  await loadPod(report.pod_id, req.user, "owner");
  await db.query("update reports set status = 'resolved', updated_at = now() where id = $1", [report.id]);
  res.json({ message: "Report dismissed." });
}));

module.exports = router;
