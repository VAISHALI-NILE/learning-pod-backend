// Centralised, validated runtime configuration. Nothing secret is hardcoded.
require("dotenv").config();

const NODE_ENV = process.env.NODE_ENV || "development";
const isProd = NODE_ENV === "production";
const isTest = NODE_ENV === "test";

function list(value) {
  return (value || "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

const config = {
  env: NODE_ENV,
  isProd,
  isTest,
  port: Number(process.env.PORT) || 8000,
  // postgres://... in production; pglite://memory or pglite://./.data for local use.
  databaseUrl: process.env.DATABASE_URL || (isProd ? "" : "pglite://./.data/dev"),
  jwtSecret: process.env.JWT_SECRET || (isProd ? "" : "dev-only-insecure-secret-change-me"),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "7d",
  // Comma separated list of allowed browser origins, e.g. https://learningpod.app
  corsOrigins: list(process.env.CORS_ORIGINS || (isProd ? "" : "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173")),
  // Public URL of the frontend, used to build password reset links.
  appUrl: (process.env.APP_URL || "http://localhost:5173").replace(/\/$/, ""),
  smtpUrl: process.env.SMTP_URL || "",
  mailFrom: process.env.MAIL_FROM || "Learning Pod <no-reply@learningpod.local>",
  trustProxy: process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : isProd ? 1 : 0,
};

function assertConfig() {
  const missing = [];
  if (!config.databaseUrl) missing.push("DATABASE_URL");
  if (isProd && config.databaseUrl.startsWith("pglite:")) missing.push("DATABASE_URL (a PostgreSQL connection string)");
  if (isProd && (!config.jwtSecret || config.jwtSecret.length < 32)) missing.push("JWT_SECRET (min 32 chars)");
  if (isProd && config.corsOrigins.length === 0) missing.push("CORS_ORIGINS");
  if (missing.length) {
    throw new Error(`Missing required configuration: ${missing.join(", ")}`);
  }
}

module.exports = { config, assertConfig };
