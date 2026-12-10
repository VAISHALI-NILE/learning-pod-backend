const mongoose = require("mongoose");

// Abuse reports on user generated content, reviewed by the pod owner.
const reportSchema = new mongoose.Schema(
  {
    target_type: { type: String, enum: ["post", "resource"], required: true },
    target_id: { type: mongoose.Schema.Types.ObjectId, required: true },
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod", required: true },
    reporter: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reason: { type: String, trim: true, maxlength: 300, required: true },
    status: { type: String, enum: ["open", "resolved"], default: "open" },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "reports" },
);

reportSchema.index({ pod: 1, status: 1 });
reportSchema.index({ target_id: 1, reporter: 1 }, { unique: true });

module.exports = mongoose.model("Report", reportSchema);
