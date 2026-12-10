const mongoose = require("mongoose");

// In-app notifications. Uses a new collection: the legacy `notifications`
// collection held join requests and is migrated into `join_requests`.
const notificationSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: {
      type: String,
      enum: [
        "join_request", "request_approved", "request_declined", "invite",
        "member_joined", "session_scheduled", "session_updated", "session_cancelled", "announcement",
      ],
      required: true,
    },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod" },
    session: { type: mongoose.Schema.Types.ObjectId, ref: "StudySession" },
    join_request: { type: mongoose.Schema.Types.ObjectId, ref: "JoinRequest" },
    text: { type: String, maxlength: 300, default: "" },
    read: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: "created_at", updatedAt: false }, collection: "user_notifications" },
);

notificationSchema.index({ user: 1, created_at: -1 });
notificationSchema.index({ user: 1, read: 1 });

module.exports = mongoose.model("Notification", notificationSchema);
