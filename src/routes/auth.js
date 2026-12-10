const express = require("express");
const User = require("../models/users");
const S = require("../lib/schemas");
const { validate } = require("../middleware/validate");
const { requireAuth } = require("../middleware/auth");
const { authLimiter } = require("../middleware/rateLimit");
const { asyncHandler, badRequest, conflict, unauthorized } = require("../lib/errors");
const { signAccessToken, createResetToken, hashToken } = require("../services/tokens");
const { selfUser } = require("../services/serialize");
const { sendMail, mailConfigured } = require("../services/mailer");
const { config } = require("../config/env");

const router = express.Router();

router.post("/signup", authLimiter, validate(S.signup), asyncHandler(async (req, res) => {
  const { first_name, last_name, email, password } = req.body;
  if (await User.exists({ email })) throw conflict("An account with this email already exists. Try signing in.");
  const user = await User.create({ first_name, last_name, email, password, role: "student" });
  res.status(201).json({ token: signAccessToken(user), user: selfUser(user) });
}));

router.post("/login", authLimiter, validate(S.login), asyncHandler(async (req, res) => {
  const { email, password } = req.body;
  const user = await User.findOne({ email }).select("+password");
  // Same message for unknown email and wrong password to avoid account enumeration.
  if (!user || !(await user.comparePassword(password))) throw unauthorized("Incorrect email or password.");
  res.json({ token: signAccessToken(user), user: selfUser(user) });
}));

router.get("/me", requireAuth, (req, res) => {
  res.json({ user: selfUser(req.user) });
});

router.post("/forgot-password", authLimiter, validate(S.forgot), asyncHandler(async (req, res) => {
  const user = await User.findOne({ email: req.body.email });
  if (user) {
    const { token, hash, expires } = createResetToken();
    user.reset_token_hash = hash;
    user.reset_token_expires = expires;
    await user.save();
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
  const user = await User.findOne({
    reset_token_hash: hashToken(req.body.token),
    reset_token_expires: { $gt: new Date() },
  }).select("+reset_token_hash +reset_token_expires");
  if (!user) throw badRequest("This reset link is invalid or has expired. Please request a new one.");
  user.password = req.body.password;
  user.reset_token_hash = undefined;
  user.reset_token_expires = undefined;
  user.token_version = (user.token_version || 0) + 1; // sign out other sessions
  await user.save();
  res.json({ message: "Password updated. You can sign in now." });
}));

router.post("/change-password", requireAuth, authLimiter, validate(S.changePassword), asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select("+password");
  if (!(await user.comparePassword(req.body.current_password))) {
    throw badRequest("Your current password is incorrect.", { current_password: "Incorrect password" });
  }
  user.password = req.body.new_password;
  user.token_version = (user.token_version || 0) + 1;
  await user.save();
  res.json({ message: "Password changed.", token: signAccessToken(user) });
}));

// Revoke all existing tokens for this account ("sign out everywhere").
router.post("/logout-all", requireAuth, asyncHandler(async (req, res) => {
  await User.updateOne({ _id: req.user._id }, { $inc: { token_version: 1 } });
  res.json({ message: "Signed out on all devices." });
}));

module.exports = router;
