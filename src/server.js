const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const { config } = require("./config/env");
const { compileOrigins } = require("./lib/origins");
const { sanitize } = require("./middleware/sanitize");
const { notFoundHandler, errorHandler } = require("./middleware/errors");

function createApp() {
  const allowedOrigin = compileOrigins(config.corsOrigins);
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  // The frontend is served from a different site (e.g. vercel.app vs onrender.com), so
  // public assets such as avatars must be embeddable cross-site. Access to private
  // data is still enforced by auth and the CORS allowlist.
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(cors({
    origin(origin, cb) {
      // Allow non-browser clients (no Origin) and configured frontends only.
      if (!origin || allowedOrigin(origin)) return cb(null, true);
      return cb(null, false);
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
    maxAge: 600,
  }));
  app.use(compression());
  app.use(express.json({ limit: "100kb" }));
  app.use(sanitize);

  app.get("/", (_req, res) => res.send("Server is Up"));
  app.get("/api/health", async (_req, res) => {
    const { db } = require("./db");
    const up = db.isConnected() && (await db.one("select 1 as ok").catch(() => null)) !== null;
    res.status(up ? 200 : 503).json({ status: up ? "ok" : "degraded", db: up ? "up" : "down" });
  });

  app.use("/api/auth", require("./routes/auth"));
  app.use("/api", require("./routes/users"));
  app.use("/api", require("./routes/pods"));
  app.use("/api", require("./routes/sessions"));
  app.use("/api", require("./routes/content"));
  app.use("/api", require("./routes/me"));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
