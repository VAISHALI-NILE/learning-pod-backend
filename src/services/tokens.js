const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { config } = require("../config/env");

function signAccessToken(user) {
  return jwt.sign({ sub: String(user._id), tv: user.token_version || 0 }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
    algorithm: "HS256",
  });
}

function verifyAccessToken(token) {
  return jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
}

// Password reset tokens: random value emailed to the user, only a SHA-256 hash is stored.
function createResetToken() {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token), expires: new Date(Date.now() + 60 * 60 * 1000) };
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

module.exports = { signAccessToken, verifyAccessToken, createResetToken, hashToken };
