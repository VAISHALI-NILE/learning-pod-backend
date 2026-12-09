const mongoose = require("mongoose");

// A request from a student to join a pod (type "request"), or an invitation
// from a pod owner to a student (type "invite").
const joinRequestSchema = new mongoose.Schema(
  {
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod", required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: ["request", "invite"], default: "request" },
    invited_by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    message: { type: String, trim: true, maxlength: 300, default: "" },
    status: { type: String, enum: ["pending", "approved", "declined", "cancelled"], default: "pending" },
    decided_by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    decided_at: { type: Date },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "join_requests" },
);

joinRequestSchema.index({ pod: 1, status: 1 });
joinRequestSchema.index({ user: 1, status: 1 });
// Only one open request/invite per user+pod at a time.
joinRequestSchema.index(
  { pod: 1, user: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } },
);

module.exports = mongoose.model("JoinRequest", joinRequestSchema);
