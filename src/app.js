// Entry point (kept at src/app.js so existing hosting start commands keep working).
const { config, assertConfig } = require("./config/env");
const { connectDatabase, closeDatabase } = require("./db");
const { createApp } = require("./server");

async function main() {
  assertConfig();
  await connectDatabase(config.databaseUrl);
  console.log("Database connected and migrated");
  const app = createApp();
  const server = app.listen(config.port, () => console.log(`Learning Pod API listening on :${config.port}`));
  const shutdown = () => server.close(() => closeDatabase().finally(() => process.exit(0)));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("Failed to start:", err.message);
  process.exit(1);
});
