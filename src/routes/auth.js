const express = require("express");
const bcrypt = require("bcryptjs");
const { db } = require("../db");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth, USER_COLUMNS } = require("../middleware/auth");
const { authLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, conflict, unauthorized } = require("../lib/errors");
const { signAccessToken, createResetToken, hashToken } = require("../services/tokens");
const { selfUser } = require("../services/serialize");
const { sendMail, mailConfigured } = require("../services/mailer");
const { config } = require("../config/env");

const router = express.Router();
const hashPassword = (p) => bcrypt.hash(p, 12);

router.post("/signup", authLimiter, validate(S.signup), asyncHandler(async (req, res) => {
  const { first_name, last_name, email, password } = req.body;
  if (await db.one("select 1 from users where email = $1", [email])) {
    throw conflict("An account with this email already exists. Try signing in.");
  }
  let user;
  try {
    user = await db.one(
      `insert into users (first_name, last_name, email, password_hash) values ($1, $2, $3, $4) returning ${USER_COLUMNS}`,
      [first_name, last_name, email, await hashPassword(password)],
    );
  } catch (err) {
    if (err.code === "23505") throw conflict("An account with this email already exists. Try signing in.");
    throw err;
  }
  res.status(201).json({ token: signAccessToken(user), user: selfUser(user) });
}));

router.post("/login", authLimiter, validate(S.login), asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const user = await db.one(`select ${USER_COLUMNS}, password_hash from users where email = $1`, [email]);
  // Same message for unknown email and wrong password to avoid account enumeration.
  if (!user || !(await bcrypt.compare(password, user.password_hash))) throw unauthorized("Incorrect email or password.");
  res.json({ token: signAccessToken(user), user: selfUser(user) });
}));

router.get("/me", requireAuth, (req, res) => {
  res.json({ user: selfUser(req.user) });
});

router.post("/forgot-password", authLimiter, validate(S.forgot), asyncHandler(async (req, res) => {
  const user = await db.one("select id, email, first_name from users where email = $1", [req.body.email]);
  if (user) {
    const { token, hash, expires } = createResetToken();
    await db.query("update users set reset_token_hash = $2, reset_token_expires = $3 where id = $1", [user.id, hash, expires]);
    const link = `${config.appUrl}/reset-password?token=${encodeURIComponent(token)}`;
    await sendMail({
      to: user.email,
      subject: "Reset your Learning Pod password",
      text: `Hi ${user.first_name},\n\nUse this link to choose a new password. It expires in 1 hour:\n${link}\n\nIf you didn't ask for this, you can ignore this email.`,
    });
  }
  // Always the same response, whether or not the email exists.
  res.json({
    message: "If an account exists for that email, we've sent a reset link.",
    email_enabled: mailConfigured() || !config.isProd,
  });
}));

router.post("/reset-password", authLimiter, validate(S.reset), asyncHandler(async (req, res) => {
  // Single use: clearing the hash and bumping token_version signs out other sessions.
  const updated = await db.one(
    `update users set password_hash = $2, reset_token_hash = null, reset_token_expires = null,
       token_version = token_version + 1, updated_at = now()
     where reset_token_hash = $1 and reset_token_expires > now() returning id`,
    [hashToken(req.body.token), await hashPassword(req.body.password)],
  );
  if (!updated) throw badRequest("This reset link is invalid or has expired. Please request a new one.");
  res.json({ message: "Password updated. You can sign in now." });
}));

router.post("/change-password", requireAuth, authLimiter, validate(S.changePassword), asyncHandler(async (req, res) => {
  const row = await db.one("select password_hash from users where id = $1", [req.user.id]);
  if (!(await bcrypt.compare(req.body.current_password, row.password_hash))) {
    throw badRequest("Your current password is incorrect.", { current_password: "Incorrect password" });
  }
  const user = await db.one(
    `update users set password_hash = $2, token_version = token_version + 1, updated_at = now()
     where id = $1 returning ${USER_COLUMNS}`,
    [req.user.id, await hashPassword(req.body.new_password)],
  );
  res.json({ message: "Password changed.", token: signAccessToken(user) });
}));

// Revoke all existing tokens for this account ("sign out everywhere").
router.post("/logout-all", requireAuth, asyncHandler(async (req, res) => {
  await db.query("update users set token_version = token_version + 1 where id = $1", [req.user.id]);
  res.json({ message: "Signed out on all devices." });
}));

module.exports = router;
