const mongoose = require("mongoose");
const crypto = require("crypto");

const SUBJECTS = [
  "Computer Science", "Mathematics", "Physics", "Chemistry", "Biology", "Medicine",
  "Engineering", "Economics", "Business", "Law", "Languages", "Literature",
  "History", "Psychology", "Arts & Design", "Exam Prep", "Other",
];

function newInviteCode() {
  // 10 url-safe characters, ~60 bits of entropy.
  return crypto.randomBytes(8).toString("base64url").slice(0, 10);
}

// Existing collection: `pods`. Original fields are preserved.
const podSchema = new mongoose.Schema({
  pod_name: { type: String, required: true, trim: true, maxlength: 80 },
  pod_description: { type: String, trim: true, maxlength: 1000, default: "" },
  is_public: { type: Boolean, default: true },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  unique_code: { type: String, index: true },
  members: [
    {
      _id: false,
      user_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
      role: { type: String }, // legacy: account role at time of joining
      pod_role: { type: String, enum: ["owner", "member"], default: "member" },
      joined_at: { type: Date, default: Date.now },
    },
  ],
  // Legacy embedded resources. New resources live in the `resources` collection.
  resources: { type: Array, default: undefined, select: false },

  subject: { type: String, enum: [...SUBJECTS, ""], default: "" },
  tags: { type: [String], default: [] },
  goals: { type: [String], default: [] },
  max_members: { type: Number, min: 2, max: 200, default: 30 },
  join_policy: { type: String, enum: ["open", "approval"], default: "approval" },
  schedule: { type: String, trim: true, maxlength: 120, default: "" },
  member_count: { type: Number, default: 0 },

  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now },
});

podSchema.index({ is_public: 1, subject: 1, created_at: -1 });
podSchema.index({ is_public: 1, tags: 1 });
podSchema.index({ "members.user_id": 1 });

podSchema.pre("save", function syncCounts(next) {
  if (!this.unique_code) this.unique_code = newInviteCode();
  this.member_count = this.members.length;
  this.updated_at = new Date();
  next();
});

podSchema.methods.isOwner = function isOwner(userId) {
  return String(this.created_by) === String(userId);
};
podSchema.methods.isMember = function isMember(userId) {
  return this.members.some((m) => String(m.user_id) === String(userId));
};

const Pod = mongoose.model("Pod", podSchema);
module.exports = Pod;
module.exports.SUBJECTS = SUBJECTS;
module.exports.newInviteCode = newInviteCode;
