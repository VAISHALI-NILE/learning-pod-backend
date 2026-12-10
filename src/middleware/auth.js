const User = require("../models/users");
const { verifyAccessToken } = require("../services/tokens");
const { unauthorized } = require("../lib/errors");

// Resolve the bearer token to a user. Sets req.user or responds 401.
async function requireAuth(req, _res, next) {
  try {
    const header = req.get("authorization") || "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) throw unauthorized();
    let payload;
    try {
      payload = verifyAccessToken(token);
    } catch {
      throw unauthorized("Your session has expired. Please sign in again.");
    }
    const user = await User.findById(payload.sub);
    if (!user || (user.token_version || 0) !== payload.tv) {
      throw unauthorized("Your session has expired. Please sign in again.");
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireAuth };
