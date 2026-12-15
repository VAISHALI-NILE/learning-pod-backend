process.env.NODE_ENV = "test";
const request = require("supertest");
const { connectDatabase, closeDatabase, db } = require("../src/db");

let app = null;

// Integration tests use DATABASE_URL_TEST (CI runs a PostgreSQL service) or,
// when it is unset, an in-memory PGlite database.
async function setup() {
  const url = process.env.DATABASE_URL_TEST || "pglite://memory";
  if (!url.startsWith("pglite:")) {
    // Start from an empty schema so re-runs are deterministic.
    const { Client } = require("pg");
    const c = new Client({ connectionString: url });
    await c.connect();
    await c.query("drop schema public cascade; create schema public;");
    await c.end();
  }
  await connectDatabase(url);
  const { createApp } = require("../src/server");
  app = createApp();
  return app;
}

async function teardown() {
  await closeDatabase();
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

module.exports = { setup, teardown, signup, api, podPayload, db, getApp: () => app };
