process.env.NODE_ENV = "test";
const mongoose = require("mongoose");
const request = require("supertest");

let memoryServer = null;
let app = null;

// Integration tests need a real MongoDB: MONGODB_URI_TEST (CI uses a service
// container) or mongodb-memory-server when its binary can be downloaded.
async function setup() {
  let uri = process.env.MONGODB_URI_TEST;
  if (!uri) {
    const { MongoMemoryReplSet } = require("mongodb-memory-server");
    memoryServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    uri = memoryServer.getUri();
  }
  const dbName = `lp_test_${process.pid}_${Date.now()}`;
  await mongoose.connect(uri, { dbName });
  const { createApp } = require("../src/server");
  app = createApp();
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  return app;
}

async function teardown() {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  }
  if (memoryServer) await memoryServer.stop();
}

let counter = 0;
async function signup(overrides = {}) {
  counter += 1;
  const body = {
    first_name: overrides.first_name || `Student${counter}`,
    last_name: "Tester",
    email: overrides.email || `student${counter}.${Date.now()}@example.com`,
    password: overrides.password || "studyHard123",
  };
  const res = await request(app).post("/api/auth/signup").send(body).expect(201);
  return { token: res.body.token, user: res.body.user, email: body.email, password: body.password };
}

function api(token) {
  const wrap = (method) => (url) => {
    const r = request(app)[method](url);
    return token ? r.set("Authorization", `Bearer ${token}`) : r;
  };
  return { get: wrap("get"), post: wrap("post"), patch: wrap("patch"), put: wrap("put"), delete: wrap("delete") };
}

const podPayload = (o = {}) => ({
  name: "Linear Algebra Night Owls",
  description: "Weekly problem sets and exam prep for MATH 201.",
  subject: "Mathematics",
  tags: ["linear algebra", "exam prep"],
  goals: ["Finish problem set 4"],
  max_members: 10,
  is_public: true,
  join_policy: "open",
  schedule: "Tuesdays 7pm",
  ...o,
});

module.exports = { setup, teardown, signup, api, podPayload, getApp: () => app };
