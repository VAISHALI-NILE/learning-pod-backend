const mongoose = require("mongoose");

// A record of real learning actions, used for the dashboard and profiles.
const activitySchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod" },
    type: {
      type: String,
      enum: ["created_pod", "joined_pod", "scheduled_session", "attended_session", "shared_resource", "posted", "completed_goal"],
      required: true,
    },
    session: { type: mongoose.Schema.Types.ObjectId, ref: "StudySession" },
    label: { type: String, maxlength: 160, default: "" },
  },
  { timestamps: { createdAt: "created_at", updatedAt: false }, collection: "activities" },
);

activitySchema.index({ user: 1, created_at: -1 });

module.exports = mongoose.model("Activity", activitySchema);
