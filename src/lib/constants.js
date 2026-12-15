const crypto = require("crypto");

const SUBJECTS = [
  "Computer Science", "Mathematics", "Physics", "Chemistry", "Biology", "Medicine",
  "Engineering", "Economics", "Business", "Law", "Languages", "Literature",
  "History", "Psychology", "Arts & Design", "Exam Prep", "Other",
];

const ACADEMIC_LEVELS = ["high_school", "undergraduate", "postgraduate", "doctoral", "self_learner", "other"];

function newInviteCode() {
  // 10 url-safe characters, ~60 bits of entropy.
  return crypto.randomBytes(8).toString("base64url").slice(0, 10);
}

module.exports = { SUBJECTS, ACADEMIC_LEVELS, newInviteCode };
