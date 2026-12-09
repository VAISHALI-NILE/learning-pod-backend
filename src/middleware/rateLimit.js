const rateLimit = require("express-rate-limit");
const { config } = require("../config/env");

const skip = () => config.isTest && !process.env.TEST_RATE_LIMIT;
const common = { standardHeaders: "draft-7", legacyHeaders: false, skip };

// Brute force protection for credential endpoints.
const authLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: 20,
  message: { message: "Too many attempts. Please wait a few minutes and try again." },
});

// Generic write limiter for user generated content.
const writeLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: 60,
  message: { message: "You're doing that a bit too fast. Please slow down." },
});

module.exports = { authLimiter, writeLimiter };
