const { db } = require("../db");
const { verifyAccessToken } = require("../services/tokens");
const { unauthorized } = require("../lib/errors");
const { isId } = require("../lib/ids");

// Resolve the bearer token to a user. Sets req.user (a users row without the
// password hash or reset token) or responds 401.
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
    const user = isId(payload.sub) ? await db.one(`select ${USER_COLUMNS} from users where id = $1`, [payload.sub]) : null;
    if (!user || user.token_version !== payload.tv) {
      throw unauthorized("Your session has expired. Please sign in again.");
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

// Every users column except secrets.
const USER_COLUMNS = `id, first_name, last_name, email, role, avatar_file_id, institution, academic_level, bio,
  interests, show_institution, discoverable, onboarded, token_version, created_at, updated_at`;

module.exports = { requireAuth, USER_COLUMNS };
