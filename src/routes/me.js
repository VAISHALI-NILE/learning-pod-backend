const express = require("express");
const { db } = require("../db");
const { POD_SELECT, SESSION_SELECT, person } = require("../db/queries");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, notFound, badRequest } = require("../lib/errors");
const { assertId } = require("../lib/ids");
const { recordActivity } = require("../services/notify");
const { publicUser, podSummary, sessionView, activityView } = require("../services/serialize");

const router = express.Router();
router.use(requireAuth);

// ---- Notifications -------------------------------------------------------
router.get("/notifications", validate(S.pagination, "query"), asyncHandler(async (req, res) => {
  const { page, limit } = req.validatedQuery;
  const [items, counts] = await Promise.all([
    db.query(
      `select n.id, n.type, n.text, n.read, n.created_at, n.session_id, n.pod_id, p.name as pod_name,
              case when a.id is not null then ${person("a")} end as actor,
              j.id as request_id, j.status as request_status
       from notifications n
       left join users a on a.id = n.actor_id
       left join pods p on p.id = n.pod_id
       left join join_requests j on j.id = n.join_request_id
       where n.user_id = $1 order by n.created_at desc limit ${limit} offset ${(page - 1) * limit}`,
      [req.user.id],
    ),
    db.one(
      "select count(*)::int as total, count(*) filter (where not read)::int as unread from notifications where user_id = $1",
      [req.user.id],
    ),
  ]);
  res.json({
    items: items.map((n) => ({
      id: n.id, type: n.type, text: n.text, read: n.read, created_at: n.created_at,
      actor: publicUser(n.actor),
      pod: n.pod_id ? { id: n.pod_id, name: n.pod_name } : null,
      session_id: n.session_id || null,
      join_request: n.request_id ? { id: n.request_id, status: n.request_status } : null,
    })),
    unread: counts.unread, page, limit, total: counts.total, pages: Math.ceil(counts.total / limit),
  });
}));

router.get("/notifications/unread-count", asyncHandler(async (req, res) => {
  const row = await db.one("select count(*)::int as n from notifications where user_id = $1 and not read", [req.user.id]);
  res.json({ unread: row.n });
}));

router.post("/notifications/read-all", asyncHandler(async (req, res) => {
  await db.query("update notifications set read = true where user_id = $1 and not read", [req.user.id]);
  res.json({ unread: 0 });
}));

router.post("/notifications/:id/read", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Notification");
  const n = await db.one("update notifications set read = true where id = $1 and user_id = $2 returning id", [req.params.id, req.user.id]);
  if (!n) throw notFound("Notification not found.");
  res.json({ ok: true });
}));

// ---- Goals ---------------------------------------------------------------
const goalView = (g) => ({ id: g.id, title: g.title, done: g.done, done_at: g.done_at, created_at: g.created_at });

router.get("/goals", asyncHandler(async (req, res) => {
  const goals = await db.query("select * from study_goals where user_id = $1 order by done, created_at desc limit 100", [req.user.id]);
  res.json({ items: goals.map(goalView) });
}));

router.post("/goals", writeLimiter, validate(S.goal), asyncHandler(async (req, res) => {
  const open = await db.one("select count(*)::int as n from study_goals where user_id = $1 and not done", [req.user.id]);
  if (open.n >= 20) throw badRequest("You have 20 open goals. Finish or remove some first.");
  const g = await db.one("insert into study_goals (user_id, title) values ($1, $2) returning *", [req.user.id, req.body.title]);
  res.status(201).json({ goal: goalView(g) });
}));

router.patch("/goals/:id", validate(S.goalUpdate), asyncHandler(async (req, res) => {
  assertId(req.params.id, "Goal");
  const g = await db.one("select * from study_goals where id = $1 and user_id = $2", [req.params.id, req.user.id]);
  if (!g) throw notFound("Goal not found.");
  const title = req.body.title ?? g.title;
  const done = req.body.done ?? g.done;
  const completedNow = done && !g.done;
  const updated = await db.one(
    `update study_goals set title = $2, done = $3,
       done_at = case when $3 then coalesce(done_at, now()) else null end, updated_at = now()
     where id = $1 returning *`,
    [g.id, title, done],
  );
  if (completedNow) await recordActivity({ user: req.user.id, type: "completed_goal", label: "Completed a study goal" });
  res.json({ goal: goalView(updated) });
}));

router.delete("/goals/:id", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Goal");
  const r = await db.one("delete from study_goals where id = $1 and user_id = $2 returning id", [req.params.id, req.user.id]);
  if (!r) throw notFound("Goal not found.");
  res.json({ message: "Goal removed." });
}));

// ---- Dashboard -----------------------------------------------------------
router.get("/dashboard", asyncHandler(async (req, res) => {
  const uid = req.user.id;
  const interests = req.user.interests || [];
  const notMember = "p.is_public and not exists (select 1 from pod_members m where m.pod_id = p.id and m.user_id = $1)";

  const [myPods, upcoming, inviteRows, ownerRequests, activity, attendedWeek, goals, matched] = await Promise.all([
    db.query(`${POD_SELECT} where p.id in (select pod_id from pod_members where user_id = $1) order by p.updated_at desc`, [uid]),
    db.query(
      `${SESSION_SELECT}
       where s.pod_id in (select pod_id from pod_members where user_id = $1)
         and s.status = 'scheduled' and s.starts_at >= now() - interval '1 hour'
       order by s.starts_at limit 5`,
      [uid],
    ),
    db.query(
      `select j.id, j.pod_id, j.created_at, case when ib.id is not null then ${person("ib")} end as invited_by
       from join_requests j left join users ib on ib.id = j.invited_by
       where j.user_id = $1 and j.type = 'invite' and j.status = 'pending' order by j.created_at desc`,
      [uid],
    ),
    db.one(
      `select count(*)::int as n from join_requests j join pods p on p.id = j.pod_id
       where p.created_by = $1 and j.type = 'request' and j.status = 'pending'`,
      [uid],
    ),
    db.query(
      `select a.*, p.name as pod_name from activities a left join pods p on p.id = a.pod_id
       where a.user_id = $1 order by a.created_at desc limit 8`,
      [uid],
    ),
    db.one(
      "select count(*)::int as n from activities where user_id = $1 and type = 'attended_session' and created_at >= now() - interval '7 days'",
      [uid],
    ),
    db.query("select * from study_goals where user_id = $1 and not done order by created_at desc limit 5", [uid]),
    // Suggestions: public pods the user isn't in, matching their interests when possible.
    interests.length
      ? db.query(
        `${POD_SELECT} where ${notMember} and (p.tags && $2::text[] or lower(p.subject) = any($3::text[]))
         order by member_count desc, p.created_at desc limit 3`,
        [uid, interests, interests.map((i) => i.toLowerCase())],
      )
      : [],
  ]);

  const suggestions = matched.length
    ? matched
    : await db.query(`${POD_SELECT} where ${notMember} order by member_count desc, p.created_at desc limit 3`, [uid]);

  const invitePods = inviteRows.length
    ? await db.query(`${POD_SELECT} where p.id = any($2::uuid[])`, [uid, inviteRows.map((i) => i.pod_id)])
    : [];
  const podsById = new Map(invitePods.map((p) => [p.id, p]));

  res.json({
    pods: myPods.map((p) => podSummary(p, uid)),
    upcoming_sessions: upcoming.map((s) => sessionView(s, uid)),
    invites: inviteRows.filter((i) => podsById.has(i.pod_id)).map((i) => ({
      id: i.id, pod: podSummary(podsById.get(i.pod_id), uid), invited_by: publicUser(i.invited_by), created_at: i.created_at,
    })),
    pending_requests_to_review: ownerRequests.n,
    activity: activity.map(activityView),
    sessions_attended_this_week: attendedWeek.n,
    open_goals: goals.map(goalView),
    suggested_pods: suggestions.map((p) => podSummary(p, uid)),
  });
}));

module.exports = router;
