const express = require("express");
const { db } = require("../db");
const { POD_SELECT } = require("../db/queries");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth, USER_COLUMNS } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, notFound } = require("../lib/errors");
const { assertId } = require("../lib/ids");
const { likePattern } = require("../lib/text");
const { selfUser, profileUser, podSummary, activityView } = require("../services/serialize");
const { avatarUpload, checkFile, AVATAR_TYPES } = require("../services/uploads");

const router = express.Router();

const PROFILE_FIELDS = ["first_name", "last_name", "institution", "academic_level", "bio", "interests", "show_institution", "discoverable", "onboarded"];

// Avatars are served without auth so they can be used in <img> tags.
router.get("/users/:id/avatar", asyncHandler(async (req, res) => {
  assertId(req.params.id, "User");
  const file = await db.one(
    `select f.data, f.content_type from users u join stored_files f on f.id = u.avatar_file_id where u.id = $1`,
    [req.params.id],
  );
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
  const keys = PROFILE_FIELDS.filter((k) => req.body[k] !== undefined);
  let user = req.user;
  if (keys.length) {
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
    user = await db.one(
      `update users set ${sets}, updated_at = now() where id = $1 returning ${USER_COLUMNS}`,
      [req.user.id, ...keys.map((k) => req.body[k])],
    );
  }
  res.json({ user: selfUser(user) });
}));

router.put("/users/me/avatar", writeLimiter, avatarUpload.single("avatar"), asyncHandler(async (req, res) => {
  const type = checkFile(req.file, AVATAR_TYPES);
  const user = await db.tx(async (c) => {
    const previous = req.user.avatar_file_id;
    const file = await c.one(
      `insert into stored_files (data, content_type, size, file_name, owner_id, purpose)
       values ($1, $2, $3, 'avatar', $4, 'avatar') returning id`,
      [req.file.buffer, type, req.file.size, req.user.id],
    );
    const updated = await c.one(
      `update users set avatar_file_id = $2, updated_at = now() where id = $1 returning ${USER_COLUMNS}`,
      [req.user.id, file.id],
    );
    if (previous) await c.query("delete from stored_files where id = $1 and purpose = 'avatar'", [previous]);
    return updated;
  });
  res.json({ user: selfUser(user) });
}));

router.delete("/users/me/avatar", asyncHandler(async (req, res) => {
  let user = req.user;
  if (user.avatar_file_id) {
    // The foreign key clears users.avatar_file_id.
    await db.query("delete from stored_files where id = $1 and purpose = 'avatar'", [user.avatar_file_id]);
    user = { ...user, avatar_file_id: null };
  }
  res.json({ user: selfUser(user) });
}));

// Student directory: only students who opted in to being discoverable.
router.get("/people", validate(S.peopleQuery, "query"), asyncHandler(async (req, res) => {
  const { q, interest, page, limit } = req.validatedQuery;
  const params = [req.user.id];
  const where = ["u.discoverable", "u.id <> $1"];
  if (interest) {
    params.push(interest);
    where.push(`$${params.length} = any(u.interests)`);
  }
  if (q) {
    params.push(likePattern(q));
    const n = params.length;
    where.push(`(u.first_name ilike $${n} or u.last_name ilike $${n} or exists (select 1 from unnest(u.interests) i where i ilike $${n}))`);
  }
  const whereSql = where.join(" and ");
  const [items, count] = await Promise.all([
    db.query(
      `select ${USER_COLUMNS} from users u where ${whereSql} order by u.created_at desc limit ${limit} offset ${(page - 1) * limit}`,
      params,
    ),
    db.one(`select count(*)::int as n from users u where ${whereSql}`, params),
  ]);
  const mine = new Set(req.user.interests || []);
  res.json({
    items: items.map((u) => ({ ...profileUser(u), shared_interests: (u.interests || []).filter((i) => mine.has(i)) })),
    page, limit, total: count.n, pages: Math.ceil(count.n / limit),
  });
}));

router.get("/users/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "User");
  const user = await db.one(`select ${USER_COLUMNS} from users where id = $1`, [req.params.id]);
  if (!user) throw notFound("Student not found.");
  const self = user.id === req.user.id;
  const memberPods = await db.query(
    `${POD_SELECT} where exists (select 1 from pod_members m where m.pod_id = p.id and m.user_id = $2)
     order by p.updated_at desc`,
    [req.user.id, user.id],
  );
  const sharesPod = memberPods.some((p) => p.viewer_is_member);
  // Hidden profiles are only visible to themselves and to people they study with.
  if (!self && !user.discoverable && !sharesPod) throw notFound("Student not found.");

  // Show public pods, plus private pods the viewer is also in.
  const visiblePods = memberPods.filter((p) => p.is_public || p.viewer_is_member);
  const visibleIds = visiblePods.map((p) => p.id);
  const [activity, attended] = await Promise.all([
    db.query(
      `select a.*, p.name as pod_name from activities a left join pods p on p.id = a.pod_id
       where a.user_id = $1
         and a.type in ('created_pod', 'joined_pod', 'attended_session', 'shared_resource', 'completed_goal')
         and (a.pod_id = any($2::uuid[]) or (a.pod_id is null and a.type = 'completed_goal'))
       order by a.created_at desc limit 10`,
      [user.id, visibleIds],
    ),
    db.one("select count(*)::int as n from activities where user_id = $1 and type = 'attended_session'", [user.id]),
  ]);

  res.json({
    user: self ? selfUser(user) : profileUser(user),
    is_self: self,
    created_pods: visiblePods.filter((p) => p.created_by === user.id).map((p) => podSummary(p, req.user.id)),
    joined_pods: visiblePods.filter((p) => p.created_by !== user.id).map((p) => podSummary(p, req.user.id)),
    stats: { pods: visiblePods.length, sessions_attended: attended.n },
    activity: activity.map(activityView),
  });
}));

module.exports = router;
