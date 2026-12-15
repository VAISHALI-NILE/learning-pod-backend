// Database access. Production uses PostgreSQL through `pg`. For tests and local
// development without a server, DATABASE_URL=pglite://memory (or a folder path,
// pglite://./.data) runs an embedded Postgres via PGlite.
const fs = require("fs");
const path = require("path");

let driver = null; // { query(text, params), transaction(fn), close() }

function normaliseRow(row) {
  // PGlite returns bytea as Uint8Array; pg returns Buffer. Use Buffer everywhere.
  for (const k of Object.keys(row)) {
    const v = row[k];
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) row[k] = Buffer.from(v);
  }
  return row;
}

function makeClient(run) {
  const query = async (text, params = []) => (await run(text, params)).rows.map(normaliseRow);
  return {
    query,
    one: async (text, params) => (await query(text, params))[0] || null,
  };
}

async function connectPg(url) {
  const { Pool, types } = require("pg");
  types.setTypeParser(20, (v) => Number(v)); // bigint counts -> number
  // TLS is controlled by the connection string (hosted providers add ?sslmode=require).
  const pool = new Pool({ connectionString: url, max: Number(process.env.DATABASE_POOL_MAX) || 5 });
  await pool.query("select 1");
  return {
    query: (text, params) => pool.query(text, params),
    async transaction(fn) {
      const conn = await pool.connect();
      try {
        await conn.query("begin");
        const result = await fn(makeClient((t, p) => conn.query(t, p)));
        await conn.query("commit");
        return result;
      } catch (err) {
        await conn.query("rollback").catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },
    close: () => pool.end(),
  };
}

async function connectPglite(url) {
  const { PGlite } = require("@electric-sql/pglite");
  const where = url.replace(/^pglite:\/\//, "");
  const db = where === "memory" || where === "" ? new PGlite() : new PGlite(path.resolve(where));
  await db.waitReady;
  return {
    query: (text, params) => db.query(text, params),
    transaction: (fn) => db.transaction((tx) => fn(makeClient((t, p) => tx.query(t, p)))),
    close: () => db.close(),
  };
}

async function connectDatabase(url) {
  if (!url) throw new Error("DATABASE_URL is not set");
  driver = url.startsWith("pglite:") ? await connectPglite(url) : await connectPg(url);
  await migrate();
  return driver;
}

function current() {
  if (!driver) throw new Error("Database not connected");
  return driver;
}

const db = {
  ...makeClient((text, params) => current().query(text, params)),
  // Run fn(client) in a transaction. Inside it, use only the given client.
  tx: (fn) => current().transaction(fn),
  isConnected: () => Boolean(driver),
};

// Apply pending SQL files from ./migrations in order, each in its own transaction.
async function migrate() {
  const dir = path.join(__dirname, "migrations");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  await db.query("create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())");
  for (const file of files) {
    await db.tx(async (c) => {
      // Serialise concurrent starts (several instances booting at once).
      await c.query("select pg_advisory_xact_lock(4242001)");
      if (await c.one("select 1 from schema_migrations where id = $1", [file])) return;
      const sql = fs.readFileSync(path.join(dir, file), "utf8");
      for (const statement of splitSql(sql)) await c.query(statement);
      await c.query("insert into schema_migrations (id) values ($1)", [file]);
    });
  }
}

// Split a migration file into statements (no functions/$$ blocks are used).
function splitSql(sql) {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

async function closeDatabase() {
  if (driver) await driver.close();
  driver = null;
}

module.exports = { db, connectDatabase, closeDatabase, migrate };
