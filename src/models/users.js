const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const ACADEMIC_LEVELS = ["high_school", "undergraduate", "postgraduate", "doctoral", "self_learner", "other"];

// Existing collection: `users`. Original fields are preserved; new profile
// fields are optional so legacy documents keep working.
const userSchema = new mongoose.Schema({
  first_name: { type: String, required: true, trim: true, maxlength: 60 },
  last_name: { type: String, required: true, trim: true, maxlength: 60 },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  password: { type: String, required: true, select: false },
  role: { type: String, enum: ["student", "teacher"], default: "student" },
  profile_picture: { type: String }, // legacy URL field
  avatar_file: { type: mongoose.Schema.Types.ObjectId, ref: "StoredFile" },

  institution: { type: String, trim: true, maxlength: 120, default: "" },
  academic_level: { type: String, enum: [...ACADEMIC_LEVELS, ""], default: "" },
  bio: { type: String, trim: true, maxlength: 400, default: "" },
  interests: { type: [String], default: [] },
  show_institution: { type: Boolean, default: true },
  discoverable: { type: Boolean, default: true },
  onboarded: { type: Boolean, default: false },

  // Incremented on password reset / change so older tokens stop working.
  token_version: { type: Number, default: 0 },
  reset_token_hash: { type: String, select: false },
  reset_token_expires: { type: Date, select: false },

  created_at: { type: Date, default: Date.now },
  updated_at: { type: Date, default: Date.now },
});

userSchema.index({ discoverable: 1, interests: 1 });

userSchema.pre("save", async function hashPassword(next) {
  if (this.isModified("password")) {
    this.password = await bcrypt.hash(this.password, 12);
  }
  this.updated_at = new Date();
  next();
});

userSchema.methods.comparePassword = function comparePassword(candidate) {
  return bcrypt.compare(candidate, this.password);
};

userSchema.virtual("full_name").get(function fullName() {
  return `${this.first_name} ${this.last_name}`.trim();
});

const User = mongoose.model("User", userSchema);
module.exports = User;
module.exports.ACADEMIC_LEVELS = ACADEMIC_LEVELS;
