const express = require("express");
const { db } = require("../db");
const { POD_SELECT, loadPodRow } = require("../db/queries");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { writeLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, conflict, forbidden, notFound } = require("../lib/errors");
const { assertId } = require("../lib/ids");
const { likePattern } = require("../lib/text");
const { SUBJECTS, newInviteCode } = require("../lib/constants");
const { loadPod } = require("../services/access");
const { notify, recordActivity } = require("../services/notify");
const { podSummary, publicUser, profileUser } = require("../services/serialize");

const router = express.Router();
router.use(requireAuth);

const POD_COLUMNS = ["name", "description", "subject", "tags", "goals", "max_members", "is_public", "join_policy", "schedule"];
const PROFILE_COLUMNS = "u.id, u.first_name, u.last_name, u.avatar_file_id, u.bio, u.interests, u.academic_level, u.institution, u.show_institution, u.created_at";

// Add a member atomically: the pod row is locked so capacity can't be exceeded
// by concurrent joins. Also closes any open request/invite for the pair.
async function addMember(podId, userId, decidedBy = null) {
  await db.tx(async (c) => {
    const pod = await c.one("select id, max_members from pods where id = $1 for update", [podId]);
    if (!pod) throw notFound("Pod not found.");
    if (await c.one("select 1 from pod_members where pod_id = $1 and user_id = $2", [podId, userId])) {
      throw conflict("You're already a member of this pod.");
    }
    const { n } = await c.one("select count(*)::int as n from pod_members where pod_id = $1", [podId]);
    if (n >= pod.max_members) throw conflict("This pod is full.");
    await c.query("insert into pod_members (pod_id, user_id) values ($1, $2)", [podId, userId]);
    await c.query(
      `update join_requests set status = 'approved', decided_at = now(), decided_by = coalesce($3, decided_by), updated_at = now()
       where pod_id = $1 and user_id = $2 and status = 'pending'`,
      [podId, userId, decidedBy],
    );
    await c.query("update pods set updated_at = now() where id = $1", [podId]);
  });
}

async function afterJoin(pod, user) {
  await recordActivity({ user: user.id, pod: pod.id, type: "joined_pod", label: `Joined ${pod.name}` });
  await notify(pod.created_by, { type: "member_joined", actor: user.id, pod: pod.id, text: `${user.first_name} joined ${pod.name}` });
}

const markRequestNotificationsRead = (requestId) =>
  db.query("update notifications set read = true where join_request_id = $1", [requestId]);

// ---- Discovery -----------------------------------------------------------
router.get("/pods", validate(S.podQuery, "query"), asyncHandler(async (req, res) => {
  const { q, subject, tag, sort, page, limit, open_only } = req.validatedQuery;
  const params = [req.user.id];
  // `$1 is not null` keeps the viewer parameter referenced in the count query too.
  const where = ["$1::uuid is not null", "p.is_public"];
  if (subject) { params.push(subject); where.push(`p.subject = $${params.length}`); }
  if (tag) { params.push(tag); where.push(`$${params.length} = any(p.tags)`); }
  if (open_only === "true") where.push("p.join_policy = 'open'");
  if (q) {
    params.push(likePattern(q));
    const n = params.length;
    where.push(`(p.name ilike $${n} or p.description ilike $${n} or p.subject ilike $${n}
                 or exists (select 1 from unnest(p.tags) t where t ilike $${n}))`);
  }
  const whereSql = where.join(" and ");
  const orderBy = {
    newest: "p.created_at desc",
    popular: "member_count desc, p.created_at desc",
    name: "lower(p.name) asc",
  }[sort];
  const [pods, count] = await Promise.all([
    db.query(`${POD_SELECT} where ${whereSql} order by ${orderBy} limit ${limit} offset ${(page - 1) * limit}`, params),
    db.one(`select count(*)::int as n from pods p where ${whereSql}`, params),
  ]);
  res.json({ items: pods.map((p) => podSummary(p, req.user.id)), page, limit, total: count.n, pages: Math.ceil(count.n / limit) });
}));

// Filter facets backed by real data.
router.get("/pods/facets", asyncHandler(async (_req, res) => {
  const [subjects, tags] = await Promise.all([
    db.query(`select subject as name, count(*)::int as count from pods
              where is_public and subject <> '' group by subject order by count desc, subject`),
    db.query(`select t as name, count(*)::int as count from pods, unnest(tags) as t
              where is_public group by t order by count desc, t limit 20`),
  ]);
  res.json({ subjects, tags, all_subjects: SUBJECTS });
}));

router.get("/me/pods", asyncHandler(async (req, res) => {
  const pods = await db.query(`${POD_SELECT} where p.id in (select pod_id from pod_members where user_id = $1) order by p.updated_at desc`, [req.user.id]);
  res.json({ items: pods.map((p) => podSummary(p, req.user.id)) });
}));

// ---- Create / read / update / delete ------------------------------------
router.post("/pods", writeLimiter, validate(S.podCreate), asyncHandler(async (req, res) => {
  const { n } = await db.one("select count(*)::int as n from pods where created_by = $1", [req.user.id]);
  if (n >= 25) throw badRequest("You've reached the limit of 25 pods you can own.");
  const b = req.body;
  const id = await db.tx(async (c) => {
    const pod = await c.one(
      `insert into pods (name, description, subject, tags, goals, max_members, is_public, join_policy, schedule, invite_code, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
      [b.name, b.description, b.subject, b.tags, b.goals, b.max_members, b.is_public, b.join_policy, b.schedule, newInviteCode(), req.user.id],
    );
    await c.query("insert into pod_members (pod_id, user_id, pod_role) values ($1, $2, 'owner')", [pod.id, req.user.id]);
    return pod.id;
  });
  const pod = await loadPodRow(db, id, req.user.id);
  await recordActivity({ user: req.user.id, pod: pod.id, type: "created_pod", label: `Created ${pod.name}` });
  res.status(201).json({ pod: { ...podSummary(pod, req.user.id), invite_code: pod.invite_code } });
}));

router.get("/pods/:id", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  const summary = podSummary(pod, req.user.id);
  const members = await db.query(
    `select u.id, u.first_name, u.last_name, u.avatar_file_id, m.joined_at
     from pod_members m join users u on u.id = m.user_id where m.pod_id = $1 order by m.joined_at`,
    [pod.id],
  );
  const out = {
    ...summary,
    members: members.map((m) => ({ ...publicUser(m), is_owner: m.id === pod.created_by, joined_at: m.joined_at })),
  };
  if (pod.is_owner) {
    const counts = await db.one(
      `select (select count(*)::int from join_requests where pod_id = $1 and type = 'request' and status = 'pending') as requests,
              (select count(*)::int from reports where pod_id = $1 and status = 'open') as reports`,
      [pod.id],
    );
    out.invite_code = pod.invite_code;
    out.pending_request_count = counts.requests;
    out.open_report_count = counts.reports;
  }
  if (!pod.is_member) {
    // Non-members of public pods see a preview: no member list beyond the owner.
    out.members = out.members.filter((m) => m.is_owner);
  }
  res.json({ pod: out });
}));

router.patch("/pods/:id", writeLimiter, validate(S.podUpdate), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  if (req.body.max_members !== undefined && req.body.max_members < pod.member_count) {
    throw badRequest(`This pod already has ${pod.member_count} members.`, { max_members: `Must be at least ${pod.member_count}` });
  }
  const keys = POD_COLUMNS.filter((k) => req.body[k] !== undefined);
  if (keys.length) {
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
    await db.query(`update pods set ${sets}, updated_at = now() where id = $1`, [pod.id, ...keys.map((k) => req.body[k])]);
  }
  const fresh = await loadPodRow(db, pod.id, req.user.id);
  res.json({ pod: { ...podSummary(fresh, req.user.id), invite_code: fresh.invite_code } });
}));

router.post("/pods/:id/invite-code", writeLimiter, asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const row = await db.one("update pods set invite_code = $2, updated_at = now() where id = $1 returning invite_code", [pod.id, newInviteCode()]);
  res.json({ invite_code: row.invite_code });
}));

router.delete("/pods/:id", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  // Sessions, posts, resources, files, requests, notifications and reports are
  // removed by ON DELETE CASCADE in one statement.
  await db.query("delete from pods where id = $1", [pod.id]);
  res.json({ message: "Pod deleted." });
}));

// ---- Membership ----------------------------------------------------------
router.post("/pods/:id/join", writeLimiter, asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  if (pod.is_member) throw conflict("You're already a member of this pod.");
  const invite = await db.one(
    "select id from join_requests where pod_id = $1 and user_id = $2 and type = 'invite' and status = 'pending'",
    [pod.id, req.user.id],
  );
  if (!invite && (!pod.is_public || pod.join_policy !== "open")) {
    throw forbidden("This pod needs approval. Send a request to join instead.");
  }
  await addMember(pod.id, req.user.id);
  await afterJoin(pod, req.user);
  res.json({ message: `You joined ${pod.name}.`, membership: "member" });
}));

router.post("/pods/join-by-code", writeLimiter, asyncHandler(async (req, res) => {
  const code = String(req.body?.code || "").trim();
  if (!/^[\w-]{6,16}$/.test(code)) throw badRequest("Enter a valid invite code.", { code: "Invalid code" });
  const found = await db.one("select id from pods where invite_code = $1", [code]);
  if (!found) throw notFound("No pod matches that invite code.");
  const pod = await loadPodRow(db, found.id, req.user.id);
  if (pod.viewer_is_member) return res.json({ pod_id: pod.id, message: "You're already a member.", membership: "member" });
  await addMember(pod.id, req.user.id);
  await afterJoin(pod, req.user);
  res.json({ pod_id: pod.id, message: `You joined ${pod.name}.`, membership: "member" });
}));

async function removeMember(podId, userId) {
  return db.tx(async (c) => {
    const removed = await c.one("delete from pod_members where pod_id = $1 and user_id = $2 returning user_id", [podId, userId]);
    if (removed) {
      // Drop their RSVPs for sessions that haven't happened yet.
      await c.query(
        `delete from session_attendees a using study_sessions s
         where a.session_id = s.id and s.pod_id = $1 and a.user_id = $2 and s.starts_at > now()`,
        [podId, userId],
      );
    }
    return removed;
  });
}

router.post("/pods/:id/leave", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "member");
  if (pod.is_owner) throw badRequest("Owners can't leave their own pod. Delete it or keep managing it.");
  await removeMember(pod.id, req.user.id);
  res.json({ message: `You left ${pod.name}.`, membership: "none" });
}));

router.delete("/pods/:id/members/:userId", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  assertId(req.params.userId, "Member");
  if (req.params.userId === pod.created_by) throw badRequest("You can't remove yourself as owner.");
  if (!(await removeMember(pod.id, req.params.userId))) throw notFound("Member not found.");
  res.json({ message: "Member removed." });
}));

// ---- Join requests -------------------------------------------------------
router.post("/pods/:id/requests", writeLimiter, validate(S.joinRequest), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "view");
  if (pod.is_member) throw conflict("You're already a member of this pod.");
  if (!pod.is_public) throw forbidden("Private pods can only be joined with an invite.");
  if (pod.join_policy === "open") throw badRequest("This pod is open. You can join directly.");
  if (pod.member_count >= pod.max_members) throw conflict("This pod is full.");
  const existing = await db.one("select type from join_requests where pod_id = $1 and user_id = $2 and status = 'pending'", [pod.id, req.user.id]);
  if (existing) throw conflict(existing.type === "invite" ? "You already have an invite to this pod." : "Your request is already pending.");
  let jr;
  try {
    jr = await db.one(
      "insert into join_requests (pod_id, user_id, type, message) values ($1, $2, 'request', $3) returning id",
      [pod.id, req.user.id, req.body.message],
    );
  } catch (err) {
    if (err.code === "23505") throw conflict("Your request is already pending.");
    throw err;
  }
  await notify(pod.created_by, { type: "join_request", actor: req.user.id, pod: pod.id, join_request: jr.id, text: `${req.user.first_name} asked to join ${pod.name}` });
  res.status(201).json({ message: "Request sent. The pod owner will review it.", membership: "requested" });
}));

router.delete("/pods/:id/requests/mine", asyncHandler(async (req, res) => {
  assertId(req.params.id, "Pod");
  const r = await db.one(
    `update join_requests set status = 'cancelled', updated_at = now()
     where pod_id = $1 and user_id = $2 and type = 'request' and status = 'pending' returning id`,
    [req.params.id, req.user.id],
  );
  if (!r) throw notFound("No pending request.");
  res.json({ message: "Request withdrawn.", membership: "none" });
}));

router.get("/pods/:id/requests", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const rows = await db.query(
    `select j.id as request_id, j.message, j.created_at as requested_at, ${PROFILE_COLUMNS}
     from join_requests j join users u on u.id = j.user_id
     where j.pod_id = $1 and j.type = 'request' and j.status = 'pending' order by j.created_at`,
    [pod.id],
  );
  res.json({ items: rows.map((r) => ({ id: r.request_id, message: r.message, created_at: r.requested_at, user: profileUser(r) })) });
}));

router.post("/pods/:id/requests/:requestId/:decision(approve|decline)", asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  assertId(req.params.requestId, "Request");
  const jr = await db.one("select * from join_requests where id = $1 and pod_id = $2 and type = 'request'", [req.params.requestId, pod.id]);
  if (!jr) throw notFound("Request not found.");
  if (jr.status !== "pending") throw conflict(`This request was already ${jr.status}.`);
  const approve = req.params.decision === "approve";
  if (approve) {
    await addMember(pod.id, jr.user_id, req.user.id);
    await recordActivity({ user: jr.user_id, pod: pod.id, type: "joined_pod", label: `Joined ${pod.name}` });
    await notify(jr.user_id, { type: "request_approved", actor: req.user.id, pod: pod.id, text: `You're in! Welcome to ${pod.name}` });
  } else {
    await db.query(
      "update join_requests set status = 'declined', decided_by = $2, decided_at = now(), updated_at = now() where id = $1",
      [jr.id, req.user.id],
    );
    await notify(jr.user_id, { type: "request_declined", actor: req.user.id, pod: pod.id, text: `Your request to join ${pod.name} wasn't approved` });
  }
  await markRequestNotificationsRead(jr.id);
  res.json({ message: approve ? "Request approved." : "Request declined." });
}));

// ---- Invitations ---------------------------------------------------------
router.post("/pods/:id/invites", writeLimiter, validate(S.invite), asyncHandler(async (req, res) => {
  const pod = await loadPod(req.params.id, req.user, "owner");
  const invitee = await db.one("select id, first_name from users where id = $1", [req.body.user_id]);
  if (!invitee) throw notFound("Student not found.");
  if (await db.one("select 1 from pod_members where pod_id = $1 and user_id = $2", [pod.id, invitee.id])) {
    throw conflict(`${invitee.first_name} is already a member.`);
  }
  const existing = await db.one("select type from join_requests where pod_id = $1 and user_id = $2 and status = 'pending'", [pod.id, invitee.id]);
  if (existing && existing.type === "request") {
    // They already asked: inviting them is the same as approving.
    await addMember(pod.id, invitee.id, req.user.id);
    await recordActivity({ user: invitee.id, pod: pod.id, type: "joined_pod", label: `Joined ${pod.name}` });
    await notify(invitee.id, { type: "request_approved", actor: req.user.id, pod: pod.id, text: `You're in! Welcome to ${pod.name}` });
    return res.json({ message: `${invitee.first_name} had already requested to join and has been added.` });
  }
  if (existing) throw conflict(`${invitee.first_name} already has a pending invite.`);
  const jr = await db.one(
    "insert into join_requests (pod_id, user_id, type, invited_by) values ($1, $2, 'invite', $3) returning id",
    [pod.id, invitee.id, req.user.id],
  );
  await notify(invitee.id, { type: "invite", actor: req.user.id, pod: pod.id, join_request: jr.id, text: `${req.user.first_name} invited you to join ${pod.name}` });
  res.status(201).json({ message: `Invite sent to ${invitee.first_name}.` });
}));

router.post("/invites/:requestId/:decision(accept|decline)", asyncHandler(async (req, res) => {
  assertId(req.params.requestId, "Invite");
  const jr = await db.one("select * from join_requests where id = $1 and user_id = $2 and type = 'invite'", [req.params.requestId, req.user.id]);
  if (!jr) throw notFound("Invite not found.");
  if (jr.status !== "pending") throw conflict("This invite is no longer active.");
  const pod = await loadPodRow(db, jr.pod_id, req.user.id);
  if (!pod) throw notFound("That pod no longer exists.");
  if (req.params.decision === "accept") {
    await addMember(pod.id, req.user.id);
    await afterJoin(pod, req.user);
  } else {
    await db.query("update join_requests set status = 'declined', decided_at = now(), updated_at = now() where id = $1", [jr.id]);
  }
  await markRequestNotificationsRead(jr.id);
  res.json({ pod_id: pod.id, message: req.params.decision === "accept" ? `You joined ${pod.name}.` : "Invite declined." });
}));

module.exports = router;
