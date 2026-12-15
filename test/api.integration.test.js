// Integration tests against a real PostgreSQL database (or embedded PGlite). See test/helpers.js.
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setup, teardown, signup, api, podPayload, db } = require("./helpers");
const { outbox } = require("../src/services/mailer");

before(setup);
after(teardown);

const future = (hours = 24) => new Date(Date.now() + hours * 3600000).toISOString();

describe("authentication", () => {
  test("signup, login, me and duplicate email", async () => {
    const s = await signup({ email: "ada@example.com" });
    assert.ok(s.token);
    assert.equal(s.user.email, "ada@example.com");
    assert.equal(s.user.onboarded, false);
    await api().post("/api/auth/signup").send({ first_name: "A", last_name: "B", email: "ADA@example.com", password: "studyHard123" }).expect(409);
    const login = await api().post("/api/auth/login").send({ email: "Ada@Example.com", password: "studyHard123" }).expect(200);
    const me = await api(login.body.token).get("/api/auth/me").expect(200);
    assert.equal(me.body.user.id, s.user.id);
    assert.equal(me.body.user.password, undefined);
  });

  test("wrong password and unknown email give the same error", async () => {
    await signup({ email: "bob@example.com" });
    const a = await api().post("/api/auth/login").send({ email: "bob@example.com", password: "nope12345" }).expect(401);
    const b = await api().post("/api/auth/login").send({ email: "nobody@example.com", password: "nope12345" }).expect(401);
    assert.equal(a.body.message, b.body.message);
  });

  test("validation errors return field messages", async () => {
    const r = await api().post("/api/auth/signup").send({ first_name: "", last_name: "x", email: "bad", password: "short" }).expect(400);
    assert.ok(r.body.fields.email);
    assert.ok(r.body.fields.password);
    assert.ok(r.body.fields.first_name);
  });

  test("protected routes need a valid token", async () => {
    await api().get("/api/dashboard").expect(401);
    await api("garbage").get("/api/dashboard").expect(401);
  });

  test("NoSQL operator injection on login is rejected", async () => {
    await api().post("/api/auth/login").send({ email: { $gt: "" }, password: { $gt: "" } }).expect(400);
  });

  test("password reset flow revokes old tokens", async () => {
    const s = await signup({ email: "reset@example.com" });
    outbox.length = 0;
    const r = await api().post("/api/auth/forgot-password").send({ email: "reset@example.com" }).expect(200);
    const unknown = await api().post("/api/auth/forgot-password").send({ email: "missing@example.com" }).expect(200);
    assert.equal(r.body.message, unknown.body.message);
    assert.equal(outbox.length, 1);
    const token = decodeURIComponent(outbox[0].text.match(/token=([^\s]+)/)[1]);
    await api().post("/api/auth/reset-password").send({ token: "x".repeat(40), password: "newPass123" }).expect(400);
    await api().post("/api/auth/reset-password").send({ token, password: "newPass123" }).expect(200);
    await api().post("/api/auth/reset-password").send({ token, password: "newPass456" }).expect(400); // single use
    await api(s.token).get("/api/auth/me").expect(401); // old session revoked
    await api().post("/api/auth/login").send({ email: "reset@example.com", password: "newPass123" }).expect(200);
  });

  test("change password requires the current password", async () => {
    const s = await signup();
    await api(s.token).post("/api/auth/change-password").send({ current_password: "wrong", new_password: "another123" }).expect(400);
    const r = await api(s.token).post("/api/auth/change-password").send({ current_password: s.password, new_password: "another123" }).expect(200);
    await api(r.body.token).get("/api/auth/me").expect(200);
    await api(s.token).get("/api/auth/me").expect(401);
  });
});

describe("profiles and onboarding", () => {
  test("update profile, privacy of email and institution", async () => {
    const a = await signup();
    const b = await signup();
    const r = await api(a.token).patch("/api/users/me").send({
      institution: "State University", academic_level: "undergraduate", bio: "CS sophomore",
      interests: ["Algorithms", "algorithms", "databases"], show_institution: false, onboarded: true,
    }).expect(200);
    assert.deepEqual(r.body.user.interests, ["algorithms", "databases"]);
    assert.equal(r.body.user.onboarded, true);
    const view = await api(b.token).get(`/api/users/${a.user.id}`).expect(200);
    assert.equal(view.body.user.email, undefined);
    assert.equal(view.body.user.institution, "");
    assert.equal(view.body.user.bio, "CS sophomore");
  });

  test("avatar upload accepts real images only", async () => {
    const a = await signup();
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5b1b06d0000000049454e44ae426082", "hex");
    const r = await api(a.token).put("/api/users/me/avatar").attach("avatar", png, "me.png").expect(200);
    assert.ok(r.body.user.avatar_url);
    const img = await api().get(`/api/users/${a.user.id}/avatar`).expect(200);
    assert.equal(img.headers["content-type"], "image/png");
    await api(a.token).put("/api/users/me/avatar").attach("avatar", Buffer.from("<svg onload=alert(1)>"), "x.png").expect(400);
  });

  test("hidden students are not listed in the directory", async () => {
    const hidden = await signup({ first_name: "Hiddenperson" });
    const viewer = await signup();
    await api(hidden.token).patch("/api/users/me").send({ discoverable: false }).expect(200);
    const list = await api(viewer.token).get("/api/people?q=Hiddenperson").expect(200);
    assert.equal(list.body.total, 0);
    await api(viewer.token).get(`/api/users/${hidden.user.id}`).expect(404);
  });
});

describe("pods: create, discover, permissions", () => {
  test("create pod persists and appears in discovery with filters", async () => {
    const owner = await signup();
    const r = await api(owner.token).post("/api/pods").send(podPayload({ name: "Quantum Club", subject: "Physics", tags: ["quantum"] })).expect(201);
    assert.equal(r.body.pod.membership, "owner");
    assert.equal(r.body.pod.member_count, 1);
    assert.ok(r.body.pod.invite_code);
    const viewer = await signup();
    const found = await api(viewer.token).get("/api/pods?q=quantum&subject=Physics").expect(200);
    assert.equal(found.body.items.length, 1);
    assert.equal(found.body.items[0].membership, "none");
    assert.equal(found.body.items[0].invite_code, undefined);
    const byTag = await api(viewer.token).get("/api/pods?tag=quantum").expect(200);
    assert.equal(byTag.body.total, 1);
    const none = await api(viewer.token).get("/api/pods?subject=Law&q=quantum").expect(200);
    assert.equal(none.body.total, 0);
    const facets = await api(viewer.token).get("/api/pods/facets").expect(200);
    assert.ok(facets.body.subjects.some((s) => s.name === "Physics"));
  });

  test("search input is treated literally (no regex injection)", async () => {
    const u = await signup();
    await api(u.token).get("/api/pods?q=" + encodeURIComponent("(a+)+$")).expect(200);
  });

  test("create pod validation", async () => {
    const u = await signup();
    const r = await api(u.token).post("/api/pods").send({ name: "x" }).expect(400);
    assert.ok(r.body.fields.name && r.body.fields.subject && r.body.fields.description);
  });

  test("private pods are hidden from non-members and discovery", async () => {
    const owner = await signup();
    const other = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload({ name: "Secret Study", is_public: false })).expect(201);
    const list = await api(other.token).get("/api/pods?q=Secret").expect(200);
    assert.equal(list.body.total, 0);
    await api(other.token).get(`/api/pods/${body.pod.id}`).expect(404);
    await api(other.token).post(`/api/pods/${body.pod.id}/join`).expect(404);
    await api(other.token).get(`/api/pods/${body.pod.id}/posts`).expect(404);
    // invite code works
    const j = await api(other.token).post("/api/pods/join-by-code").send({ code: body.pod.invite_code }).expect(200);
    assert.equal(j.body.pod_id, body.pod.id);
    await api(other.token).get(`/api/pods/${body.pod.id}`).expect(200);
  });

  test("only the owner can update or delete a pod", async () => {
    const owner = await signup();
    const member = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    await api(member.token).post(`/api/pods/${body.pod.id}/join`).expect(200);
    await api(member.token).patch(`/api/pods/${body.pod.id}`).send({ name: "Hijacked" }).expect(403);
    await api(member.token).delete(`/api/pods/${body.pod.id}`).expect(403);
    await api(member.token).get(`/api/pods/${body.pod.id}/requests`).expect(403);
    const upd = await api(owner.token).patch(`/api/pods/${body.pod.id}`).send({ name: "Renamed Pod", schedule: "Mondays" }).expect(200);
    assert.equal(upd.body.pod.name, "Renamed Pod");
    await api(owner.token).patch(`/api/pods/${body.pod.id}`).send({ max_members: 1 }).expect(400);
    const member2 = await api(member.token).get(`/api/pods/${body.pod.id}`).expect(200);
    assert.equal(member2.body.pod.invite_code, undefined);
    await api(owner.token).delete(`/api/pods/${body.pod.id}`).expect(200);
    await api(owner.token).get(`/api/pods/${body.pod.id}`).expect(404);
  });
});

describe("membership workflows", () => {
  test("open pod: join, duplicate join, leave, owner cannot leave", async () => {
    const owner = await signup();
    const s = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    await api(s.token).post(`/api/pods/${body.pod.id}/join`).expect(200);
    await api(s.token).post(`/api/pods/${body.pod.id}/join`).expect(409);
    const detail = await api(s.token).get(`/api/pods/${body.pod.id}`).expect(200);
    assert.equal(detail.body.pod.membership, "member");
    assert.equal(detail.body.pod.member_count, 2);
    assert.equal(detail.body.pod.members.length, 2);
    await api(owner.token).post(`/api/pods/${body.pod.id}/leave`).expect(400);
    await api(s.token).post(`/api/pods/${body.pod.id}/leave`).expect(200);
    const mine = await api(s.token).get("/api/me/pods").expect(200);
    assert.equal(mine.body.items.length, 0);
  });

  test("capacity is enforced", async () => {
    const owner = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload({ max_members: 2 })).expect(201);
    const a = await signup();
    const b = await signup();
    await api(a.token).post(`/api/pods/${body.pod.id}/join`).expect(200);
    const full = await api(b.token).post(`/api/pods/${body.pod.id}/join`).expect(409);
    assert.match(full.body.message, /full/);
  });

  test("approval pod: request, owner approves, notifications", async () => {
    const owner = await signup();
    const s = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload({ join_policy: "approval" })).expect(201);
    await api(s.token).post(`/api/pods/${body.pod.id}/join`).expect(403);
    await api(s.token).post(`/api/pods/${body.pod.id}/requests`).send({ message: "I'm in MATH 201 too" }).expect(201);
    await api(s.token).post(`/api/pods/${body.pod.id}/requests`).send({}).expect(409);
    const preview = await api(s.token).get(`/api/pods/${body.pod.id}`).expect(200);
    assert.equal(preview.body.pod.membership, "requested");
    const notes = await api(owner.token).get("/api/notifications").expect(200);
    assert.equal(notes.body.items[0].type, "join_request");
    assert.equal(notes.body.unread, 1);
    const reqs = await api(owner.token).get(`/api/pods/${body.pod.id}/requests`).expect(200);
    assert.equal(reqs.body.items.length, 1);
    assert.equal(reqs.body.items[0].user.email, undefined);
    await api(s.token).post(`/api/pods/${body.pod.id}/requests/${reqs.body.items[0].id}/approve`).expect(403);
    await api(owner.token).post(`/api/pods/${body.pod.id}/requests/${reqs.body.items[0].id}/approve`).expect(200);
    await api(owner.token).post(`/api/pods/${body.pod.id}/requests/${reqs.body.items[0].id}/approve`).expect(409);
    const after = await api(s.token).get(`/api/pods/${body.pod.id}`).expect(200);
    assert.equal(after.body.pod.membership, "member");
    const sn = await api(s.token).get("/api/notifications").expect(200);
    assert.equal(sn.body.items[0].type, "request_approved");
    await api(s.token).post("/api/notifications/read-all").expect(200);
    const count = await api(s.token).get("/api/notifications/unread-count").expect(200);
    assert.equal(count.body.unread, 0);
  });

  test("decline and withdraw requests", async () => {
    const owner = await signup();
    const s = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload({ join_policy: "approval" })).expect(201);
    await api(s.token).post(`/api/pods/${body.pod.id}/requests`).send({}).expect(201);
    await api(s.token).delete(`/api/pods/${body.pod.id}/requests/mine`).expect(200);
    await api(s.token).post(`/api/pods/${body.pod.id}/requests`).send({}).expect(201);
    const reqs = await api(owner.token).get(`/api/pods/${body.pod.id}/requests`).expect(200);
    await api(owner.token).post(`/api/pods/${body.pod.id}/requests/${reqs.body.items[0].id}/decline`).expect(200);
    const view = await api(s.token).get(`/api/pods/${body.pod.id}`).expect(200);
    assert.equal(view.body.pod.membership, "none");
  });

  test("owner invites a student who accepts; owner removes a member", async () => {
    const owner = await signup();
    const s = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload({ is_public: false })).expect(201);
    await api(s.token).post(`/api/pods/${body.pod.id}/invites`).send({ user_id: owner.user.id }).expect(404); // not visible to s
    await api(owner.token).post(`/api/pods/${body.pod.id}/invites`).send({ user_id: s.user.id }).expect(201);
    await api(owner.token).post(`/api/pods/${body.pod.id}/invites`).send({ user_id: s.user.id }).expect(409);
    const dash = await api(s.token).get("/api/dashboard").expect(200);
    assert.equal(dash.body.invites.length, 1);
    const stranger = await signup();
    await api(stranger.token).post(`/api/invites/${dash.body.invites[0].id}/accept`).expect(404);
    await api(s.token).post(`/api/invites/${dash.body.invites[0].id}/accept`).expect(200);
    await api(s.token).get(`/api/pods/${body.pod.id}`).expect(200);
    await api(s.token).delete(`/api/pods/${body.pod.id}/members/${owner.user.id}`).expect(403);
    await api(owner.token).delete(`/api/pods/${body.pod.id}/members/${s.user.id}`).expect(200);
    await api(s.token).get(`/api/pods/${body.pod.id}`).expect(404);
  });
});

describe("study sessions", () => {
  test("schedule, RSVP, reschedule, cancel with permissions", async () => {
    const owner = await signup();
    const m = await signup();
    const outsider = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    const podId = body.pod.id;
    await api(m.token).post(`/api/pods/${podId}/join`).expect(200);
    await api(outsider.token).post(`/api/pods/${podId}/sessions`).send({ title: "Crash", starts_at: future() }).expect(403);
    await api(m.token).post(`/api/pods/${podId}/sessions`).send({ title: "Past", starts_at: "2001-01-01T00:00:00Z" }).expect(400);
    const created = await api(owner.token).post(`/api/pods/${podId}/sessions`).send({
      title: "Eigenvalues review", topic: "Chapter 5", starts_at: future(48), duration_minutes: 90, location: "https://meet.example.com/abc",
    }).expect(201);
    const sid = created.body.session.id;
    assert.equal(created.body.session.going, true);
    const note = await api(m.token).get("/api/notifications").expect(200);
    assert.equal(note.body.items[0].type, "session_scheduled");

    const rsvp = await api(m.token).post(`/api/sessions/${sid}/attend`).expect(200);
    assert.equal(rsvp.body.session.going, true);
    assert.equal(rsvp.body.session.attendee_count, 2);
    const mine = await api(m.token).get("/api/me/sessions").expect(200);
    assert.equal(mine.body.items[0].id, sid);
    // Outsider sees a public pod's sessions without location details
    const pub = await api(outsider.token).get(`/api/pods/${podId}/sessions`).expect(200);
    assert.equal(pub.body.items[0].location, "");
    await api(outsider.token).post(`/api/sessions/${sid}/attend`).expect(403);

    await api(m.token).patch(`/api/sessions/${sid}`).send({ title: "Mine now" }).expect(403);
    const moved = await api(owner.token).patch(`/api/sessions/${sid}`).send({ starts_at: future(72) }).expect(200);
    assert.ok(new Date(moved.body.session.starts_at) > new Date(Date.now() + 70 * 3600000));
    const rn = await api(m.token).get("/api/notifications").expect(200);
    assert.equal(rn.body.items[0].type, "session_updated");

    // check-in is not open yet
    await api(m.token).post(`/api/sessions/${sid}/checkin`).send({}).expect(400);
    await api(m.token).delete(`/api/sessions/${sid}/attend`).expect(200);
    const cancelled = await api(owner.token).post(`/api/sessions/${sid}/cancel`).expect(200);
    assert.equal(cancelled.body.session.status, "cancelled");
    await api(m.token).post(`/api/sessions/${sid}/attend`).expect(400);
  });

  test("check-in during a session records attendance activity", async () => {
    const owner = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    const created = await api(owner.token).post(`/api/pods/${body.pod.id}/sessions`).send({ title: "Live now", starts_at: new Date(Date.now() + 60000).toISOString(), duration_minutes: 60 }).expect(201);
    const r = await api(owner.token).post(`/api/sessions/${created.body.session.id}/checkin`).send({ note: "Finished 5 problems" }).expect(200);
    assert.equal(r.body.session.checked_in, true);
    assert.equal(r.body.session.checkins[0].note, "Finished 5 problems");
    await api(owner.token).post(`/api/sessions/${created.body.session.id}/checkin`).send({}).expect(409);
    const dash = await api(owner.token).get("/api/dashboard").expect(200);
    assert.equal(dash.body.sessions_attended_this_week, 1);
    assert.ok(dash.body.activity.some((a) => a.type === "attended_session"));
  });
});

describe("collaboration", () => {
  test("posts, announcements, deletion rights and reports", async () => {
    const owner = await signup();
    const m = await signup();
    const outsider = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    const podId = body.pod.id;
    await api(m.token).post(`/api/pods/${podId}/join`).expect(200);
    await api(outsider.token).get(`/api/pods/${podId}/posts`).expect(403);
    await api(m.token).post(`/api/pods/${podId}/posts`).send({ body: "Important!", kind: "announcement" }).expect(403);
    const p = await api(m.token).post(`/api/pods/${podId}/posts`).send({ body: "Anyone solved Q3?" }).expect(201);
    await api(owner.token).post(`/api/pods/${podId}/posts`).send({ body: "Exam moved to Friday", kind: "announcement" }).expect(201);
    const list = await api(m.token).get(`/api/pods/${podId}/posts`).expect(200);
    assert.equal(list.body.items.length, 2);
    assert.equal(list.body.pinned.length, 1);
    const reported = await api(owner.token).post(`/api/reports/post/${p.body.post.id}`).send({ reason: "Off topic spam" }).expect(201);
    assert.ok(reported.body.message);
    await api(owner.token).post(`/api/reports/post/${p.body.post.id}`).send({ reason: "Again" }).expect(409);
    const reports = await api(owner.token).get(`/api/pods/${podId}/reports`).expect(200);
    assert.equal(reports.body.items.length, 1);
    await api(m.token).get(`/api/pods/${podId}/reports`).expect(403);
    await api(owner.token).delete(`/api/posts/${p.body.post.id}`).expect(200);
    const ownPost = await api(owner.token).post(`/api/pods/${podId}/posts`).send({ body: "Owner note" }).expect(201);
    await api(m.token).delete(`/api/posts/${ownPost.body.post.id}`).expect(403);
  });

  test("link and file resources with membership-gated download", async () => {
    const owner = await signup();
    const outsider = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    const podId = body.pod.id;
    await api(owner.token).post(`/api/pods/${podId}/resources/link`).send({ title: "Notes", url: "javascript:alert(1)" }).expect(400);
    await api(owner.token).post(`/api/pods/${podId}/resources/link`).send({ title: "3Blue1Brown", url: "https://www.youtube.com/watch?v=PFDu9oVAE-g", folder: "Videos" }).expect(201);
    const f = await api(owner.token).post(`/api/pods/${podId}/resources/file`).field("title", "Week 1 notes").attach("file", Buffer.from("%PDF-1.4 fake but signed"), "week1.pdf").expect(201);
    await api(owner.token).post(`/api/pods/${podId}/resources/file`).field("title", "Bad").attach("file", Buffer.from("<html><script>"), "x.html").expect(400);
    const list = await api(owner.token).get(`/api/pods/${podId}/resources`).expect(200);
    assert.equal(list.body.items.length, 2);
    const dl = await api(owner.token).get(`/api/resources/${f.body.resource.id}/file`).expect(200);
    assert.equal(dl.headers["content-type"], "application/pdf");
    assert.match(dl.headers["content-disposition"], /attachment/);
    await api(outsider.token).get(`/api/resources/${f.body.resource.id}/file`).expect(403);
    await api(outsider.token).delete(`/api/resources/${f.body.resource.id}`).expect(403);
    await api(owner.token).delete(`/api/resources/${f.body.resource.id}`).expect(200);
  });

  test("goals CRUD is private to the owner", async () => {
    const a = await signup();
    const b = await signup();
    const g = await api(a.token).post("/api/goals").send({ title: "Read chapter 4" }).expect(201);
    await api(b.token).patch(`/api/goals/${g.body.goal.id}`).send({ done: true }).expect(404);
    const done = await api(a.token).patch(`/api/goals/${g.body.goal.id}`).send({ done: true }).expect(200);
    assert.equal(done.body.goal.done, true);
    const list = await api(b.token).get("/api/goals").expect(200);
    assert.equal(list.body.items.length, 0);
    await api(a.token).delete(`/api/goals/${g.body.goal.id}`).expect(200);
  });
});

describe("dashboard", () => {
  test("new user dashboard is empty, not faked", async () => {
    const u = await signup();
    const d = await api(u.token).get("/api/dashboard").expect(200);
    assert.deepEqual(d.body.pods, []);
    assert.deepEqual(d.body.upcoming_sessions, []);
    assert.deepEqual(d.body.activity, []);
    assert.equal(d.body.sessions_attended_this_week, 0);
  });

  test("unknown and malformed ids return 404", async () => {
    const u = await signup();
    await api(u.token).get("/api/pods/not-an-id").expect(404);
    await api(u.token).get("/api/pods/64b000000000000000000001").expect(404);
    await api(u.token).get("/api/pods/8f0c6a51-2d1e-4c39-9a57-1b2f3c4d5e6f").expect(404);
    await api(u.token).get("/api/sessions/8f0c6a51-2d1e-4c39-9a57-1b2f3c4d5e6f").expect(404);
    await api(u.token).get("/api/nope").expect(404);
  });
});

describe("database integrity", () => {
  test("concurrent joins never exceed pod capacity", async () => {
    const owner = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload({ max_members: 3 })).expect(201);
    const students = await Promise.all([1, 2, 3, 4, 5].map(() => signup()));
    const results = await Promise.all(students.map((s) => api(s.token).post(`/api/pods/${body.pod.id}/join`)));
    const ok = results.filter((r) => r.status === 200).length;
    assert.equal(ok, 2); // owner + 2 = capacity of 3
    assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409));
    const pod = await api(owner.token).get(`/api/pods/${body.pod.id}`).expect(200);
    assert.equal(pod.body.pod.member_count, 3);
  });

  test("deleting a pod removes everything that belongs to it", async () => {
    const owner = await signup();
    const { body } = await api(owner.token).post("/api/pods").send(podPayload()).expect(201);
    const id = body.pod.id;
    await api(owner.token).post(`/api/pods/${id}/sessions`).send({ title: "Review", starts_at: new Date(Date.now() + 86400000).toISOString(), duration_minutes: 60 }).expect(201);
    await api(owner.token).post(`/api/pods/${id}/posts`).send({ body: "Welcome everyone" }).expect(201);
    await api(owner.token).post(`/api/pods/${id}/resources/file`).field("title", "Notes").attach("file", Buffer.from("plain notes"), { filename: "n.txt", contentType: "text/plain" }).expect(201);
    await api(owner.token).delete(`/api/pods/${id}`).expect(200);
    for (const table of ["pod_members", "study_sessions", "pod_posts", "resources", "stored_files", "join_requests", "notifications", "reports"]) {
      const row = await db.one(`select count(*)::int as n from ${table} where pod_id = $1`, [id]);
      assert.equal(row.n, 0, `${table} still has rows`);
    }
    // Activity history survives without a dangling reference.
    const act = await db.one("select count(*)::int as n from activities where user_id = $1 and pod_id is null", [owner.user.id]);
    assert.ok(act.n >= 1);
  });

  test("search treats wildcards literally", async () => {
    const owner = await signup();
    await api(owner.token).post("/api/pods").send(podPayload({ name: "100% Calculus" })).expect(201);
    const all = await api(owner.token).get("/api/pods?q=%25").expect(200);
    assert.ok(all.body.items.every((p) => p.name.includes("%") || p.description.includes("%") || p.tags.some((t) => t.includes("%"))));
    const under = await api(owner.token).get("/api/pods?q=_").expect(200);
    assert.ok(under.body.items.every((p) => `${p.name}${p.description}${p.tags.join("")}${p.subject}`.includes("_")));
  });
});
