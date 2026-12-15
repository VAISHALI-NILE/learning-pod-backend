// Pure unit tests: no database required.
process.env.NODE_ENV = "test";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const S = require("../src/lib/schemas");
const { checkFile, AVATAR_TYPES, RESOURCE_TYPES, safeFileName } = require("../src/services/uploads");
const { profileUser, selfUser, podSummary } = require("../src/services/serialize");
const { sanitize } = require("../src/middleware/sanitize");
const { createResetToken, hashToken, signAccessToken, verifyAccessToken } = require("../src/services/tokens");

test("signup schema enforces password strength and normalises email", () => {
  assert.equal(S.signup.safeParse({ first_name: "A", last_name: "B", email: "x@y.com", password: "short1" }).success, false);
  assert.equal(S.signup.safeParse({ first_name: "A", last_name: "B", email: "x@y.com", password: "lettersonly" }).success, false);
  const ok = S.signup.parse({ first_name: " Ada ", last_name: "L", email: "ADA@Example.com ", password: "abcdefg1" });
  assert.equal(ok.email, "ada@example.com");
  assert.equal(ok.first_name, "Ada");
});

test("pod schema validates and dedupes tags", () => {
  const bad = S.podCreate.safeParse({ name: "ab", description: "short", subject: "Nope" });
  assert.equal(bad.success, false);
  const ok = S.podCreate.parse({ name: "Organic Chem", description: "Reaction mechanisms practice", subject: "Chemistry", tags: ["Orgo", "orgo"] });
  assert.deepEqual(ok.tags, ["orgo"]);
  assert.equal(ok.join_policy, "approval");
});

test("session schema rejects past dates and javascript: links", () => {
  assert.equal(S.sessionCreate.safeParse({ title: "Review", starts_at: "2000-01-01T10:00:00Z" }).success, false);
  const future = new Date(Date.now() + 86400000).toISOString();
  assert.equal(S.sessionCreate.safeParse({ title: "Review", starts_at: future }).success, true);
  assert.equal(S.linkResource.safeParse({ title: "x", url: "javascript:alert(1)" }).success, false);
  assert.equal(S.linkResource.safeParse({ title: "x", url: "https://example.com/notes" }).success, true);
});

test("upload sniffing trusts file bytes, not names", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  assert.equal(checkFile({ buffer: png, originalname: "a.png" }, AVATAR_TYPES), "image/png");
  const fakePng = Buffer.from("<script>alert(1)</script>");
  assert.throws(() => checkFile({ buffer: fakePng, originalname: "evil.png" }, AVATAR_TYPES));
  assert.throws(() => checkFile({ buffer: Buffer.from("<html></html>"), originalname: "x.html" }, RESOURCE_TYPES));
  assert.equal(checkFile({ buffer: Buffer.from("plain notes"), originalname: "n.txt" }, RESOURCE_TYPES), "text/plain; charset=utf-8");
  assert.equal(checkFile({ buffer: Buffer.from("%PDF-1.7 ..."), originalname: "x.pdf" }, RESOURCE_TYPES), "application/pdf");
  assert.equal(safeFileName('../../etc/"passwd'), ".._.._etc_passwd");
});

test("public profile never exposes email or hidden institution", () => {
  const u = { id: "8f0c6a51-2d1e-4c39-9a57-1b2f3c4d5e6f", first_name: "Ada", last_name: "L", email: "ada@x.com", institution: "MIT", show_institution: false, password_hash: "hash" };
  const p = profileUser(u);
  assert.equal(p.email, undefined);
  assert.equal(p.password_hash, undefined);
  assert.equal(selfUser(u).password_hash, undefined);
  assert.equal(p.institution, "");
  assert.equal(selfUser(u).email, "ada@x.com");
});

test("pod summary does not leak the invite code and reports membership", () => {
  const pod = { id: "p1", name: "X", invite_code: "SECRET", created_by: "u1", member_count: 2, is_public: true };
  assert.equal(podSummary(pod, "u1").membership, "owner");
  assert.equal(podSummary({ ...pod, viewer_is_member: true }, "u2").membership, "member");
  assert.equal(podSummary({ ...pod, viewer_requested: true }, "u3").membership, "requested");
  assert.equal(podSummary({ ...pod, viewer_invited: true }, "u3").membership, "invited");
  assert.equal(podSummary(pod, "u3").membership, "none");
  assert.equal(JSON.stringify(podSummary(pod, "u1")).includes("SECRET"), false);
});

test("sanitize strips operator-like keys from input", () => {
  const req = { body: { email: { $gt: "" }, nested: { "a.b": 1, ok: 2 } }, params: {}, query: { q: "x", $where: "1" } };
  sanitize(req, {}, () => {});
  assert.deepEqual(req.body, { email: {}, nested: { ok: 2 } });
  assert.deepEqual(req.query, { q: "x" });
});

test("token helpers", () => {
  const { token, hash } = createResetToken();
  assert.equal(hashToken(token), hash);
  assert.notEqual(token, hash);
  const jwt = signAccessToken({ id: "abc", token_version: 3 });
  assert.equal(verifyAccessToken(jwt).tv, 3);
  assert.equal(verifyAccessToken(jwt).sub, "abc");
});

test("public assets can be embedded by a frontend on another site", async () => {
  const request = require("supertest");
  const { createApp } = require("../src/server");
  const res = await request(createApp()).get("/");
  assert.equal(res.headers["cross-origin-resource-policy"], "cross-origin");
  assert.equal(res.headers["x-powered-by"], undefined);
});

test("ids must be UUIDs and like-patterns escape wildcards", () => {
  const { isId } = require("../src/lib/ids");
  const { likePattern } = require("../src/lib/text");
  assert.equal(isId("8f0c6a51-2d1e-4c39-9a57-1b2f3c4d5e6f"), true);
  assert.equal(isId("64b000000000000000000001"), false);
  assert.equal(isId("'; drop table users; --"), false);
  assert.equal(likePattern("50%_off\\"), "%50\\%\\_off\\\\%");
});

test("validation messages are written for people", () => {
  const pod = S.podCreate.safeParse({ name: "abc", description: "0123456789x", subject: "Nope" });
  assert.equal(pod.error.issues.find((i) => i.path[0] === "subject").message, "Choose a subject");
  const session = S.sessionCreate.safeParse({ title: "Review", starts_at: "not a date" });
  assert.equal(session.error.issues.find((i) => i.path[0] === "starts_at").message, "Pick a valid date and time");
});

test("CORS allowlist supports exact origins and per-project preview patterns", () => {
  const { compileOrigins } = require("../src/lib/origins");
  const ok = compileOrigins(["https://learningpod.app", "https://lp-frontend-*-team.vercel.app"]);
  assert.equal(ok("https://learningpod.app"), true);
  assert.equal(ok("https://learningpod.app/"), true);
  assert.equal(ok("https://lp-frontend-abc123-team.vercel.app"), true);
  assert.equal(ok("https://lp-frontend-git-feature-x-team.vercel.app"), true);
  assert.equal(ok("https://lp-frontend-x.evil.com-team.vercel.app"), false); // * never matches a dot
  assert.equal(ok("https://lp-frontend-abc-team.vercel.app.evil.com"), false);
  assert.equal(ok("https://other-abc-team.vercel.app"), false);
  assert.equal(ok("http://lp-frontend-abc-team.vercel.app"), false);
  assert.equal(ok("https://evil.example"), false);
});
