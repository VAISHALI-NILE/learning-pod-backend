const mongoose = require("mongoose");

// Pod discussion posts. Owners can publish announcements (pinned to the top).
const postSchema = new mongoose.Schema(
  {
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod", required: true },
    author: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["discussion", "announcement"], default: "discussion" },
    body: { type: String, required: true, trim: true, maxlength: 2000 },
    hidden: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "pod_posts" },
);

postSchema.index({ pod: 1, created_at: -1 });

module.exports = mongoose.model("Post", postSchema);
