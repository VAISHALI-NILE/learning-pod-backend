// The MongoDB -> PostgreSQL import, run against legacy-shaped documents.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const bcrypt = require("bcryptjs");
const { setup, teardown, api, db } = require("./helpers");
const { importLegacy } = require("../scripts/import-from-mongo");

before(setup);
after(teardown);

class ObjectId {
  constructor(hex) { this.hex = hex; }
  toString() { return this.hex; }
}
const oid = (n) => new ObjectId(String(n).padStart(24, "0"));

function fakeMongo(collections) {
  return {
    collection: (name) => ({
      find: () => ({
        async *[Symbol.asyncIterator]() { for (const d of collections[name] || []) yield d; },
      }),
    }),
    listCollections: ({ name }) => ({ hasNext: async () => name in collections }),
  };
}

test("imports legacy users, pods, members, requests, chat and links; re-running is a no-op", async () => {
  const [u1, u2, u3, u4, u5, ghost, p1, p2] = [1, 2, 3, 4, 5, 6, 101, 102].map(oid);
  const legacy = fakeMongo({
    users: [
      { _id: u1, first_name: "Ada", last_name: "Lovelace", email: "ada@old.example", password: await bcrypt.hash("oldPass123", 10), role: "teacher", created_at: new Date("2024-09-01") },
      { _id: u2, first_name: "Bo", last_name: "Plain", email: "bo@old.example", password: "plain1234" },
      { _id: u3, first_name: "Cy", last_name: "Upper", email: "CY@Old.Example ", password: await bcrypt.hash("cyPass123", 10) },
      { _id: u4, first_name: "No", last_name: "Password", email: "nopass@old.example" },
      { _id: u5, first_name: "Di", last_name: "Waiting", email: "di@old.example", password: await bcrypt.hash("diPass123", 10) },
    ],
    pods: [
      {
        _id: p1, pod_name: "Organic Chemistry", pod_description: "Reaction mechanisms", is_public: true, created_by: u1,
        unique_code: "ABCDEF12", created_at: new Date("2024-09-02"),
        members: [{ user_id: u1, role: "teacher" }, u2, { user_id: u3, joined_at: new Date("2024-09-03") }, { user_id: ghost }],
        resources: [
          { resource_name: "Mechanisms deck", resource_url: "https://example.com/deck", folder_name: "Slides", uploaded_by: u2 },
          { resource_name: "Bad", resource_url: "javascript:alert(1)" },
        ],
      },
      { _id: p2, pod_name: "Orphan", created_by: ghost, members: [] },
    ],
    notifications: [
      { _id: oid(201), userId: u3, podId: p1, podAdminId: u1, message: "already in", isAccepted: false },
      { _id: oid(202), userId: u5, podId: p1, podAdminId: u1, message: "Can I join?", isAccepted: false },
      { _id: oid(203), userId: u4, podId: p1, podAdminId: u1, message: "accepted", isAccepted: true },
    ],
    messages: [
      { _id: oid(301), pod: p1, sender: u2, text: "Has anyone finished set 3?", created_at: new Date("2024-09-04") },
      { _id: oid(302), pod: p2, sender: u2, text: "orphan pod" },
    ],
  });

  const counts = await db.tx((c) => importLegacy(legacy, c));
  assert.deepEqual(counts, {
    users: 4, users_merged_by_email: 0, users_skipped: 1, pods: 1, pods_skipped: 1,
    members: 3, join_requests: 1, posts: 1, links: 1,
  });

  // Existing passwords keep working; plaintext legacy passwords were hashed.
  const ada = await api().post("/api/auth/login").send({ email: "ada@old.example", password: "oldPass123" }).expect(200);
  await api().post("/api/auth/login").send({ email: "bo@old.example", password: "plain1234" }).expect(200);
  await api().post("/api/auth/login").send({ email: "cy@old.example", password: "cyPass123" }).expect(200);
  const stored = await db.one("select password_hash from users where email = 'bo@old.example'");
  assert.match(stored.password_hash, /^\$2[aby]\$/);

  // The owner sees the pod with its members, pending request, chat and link.
  const mine = await api(ada.body.token).get("/api/me/pods").expect(200);
  assert.equal(mine.body.items.length, 1);
  const pod = mine.body.items[0];
  assert.equal(pod.name, "Organic Chemistry");
  assert.equal(pod.member_count, 3);
  assert.equal(pod.membership, "owner");
  const detail = await api(ada.body.token).get(`/api/pods/${pod.id}`).expect(200);
  assert.equal(detail.body.pod.invite_code, "ABCDEF12");
  assert.equal(detail.body.pod.pending_request_count, 1);
  const posts = await api(ada.body.token).get(`/api/pods/${pod.id}/posts`).expect(200);
  assert.equal(posts.body.items[0].body, "Has anyone finished set 3?");
  const resources = await api(ada.body.token).get(`/api/pods/${pod.id}/resources`).expect(200);
  assert.deepEqual(resources.body.items.map((r) => r.url), ["https://example.com/deck"]);

  // Idempotent.
  const again = await db.tx((c) => importLegacy(legacy, c));
  assert.equal(again.users + again.pods + again.members + again.join_requests + again.posts + again.links, 0);
});

test("a legacy account whose email already signed up in the new app is merged, not duplicated", async () => {
  await api().post("/api/auth/signup").send({ first_name: "New", last_name: "Signup", email: "dup@old.example", password: "newPass123" }).expect(201);
  const legacy = fakeMongo({
    users: [{ _id: oid(900), first_name: "Old", last_name: "Account", email: "Dup@old.example", password: await bcrypt.hash("oldPass999", 10) }],
    pods: [],
  });
  const counts = await db.tx((c) => importLegacy(legacy, c));
  assert.equal(counts.users, 0);
  assert.equal(counts.users_merged_by_email, 1);
  // The new account's password is untouched.
  await api().post("/api/auth/login").send({ email: "dup@old.example", password: "newPass123" }).expect(200);
});
