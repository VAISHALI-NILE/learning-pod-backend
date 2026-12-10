const mongoose = require("mongoose");

// Personal study goals ("Finish chapter 4 of Linear Algebra").
const goalSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    done: { type: Boolean, default: false },
    done_at: { type: Date },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "study_goals" },
);

goalSchema.index({ user: 1, done: 1, created_at: -1 });

module.exports = mongoose.model("Goal", goalSchema);
