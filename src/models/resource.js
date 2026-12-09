const mongoose = require("mongoose");

const resourceSchema = new mongoose.Schema(
  {
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod", required: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    note: { type: String, trim: true, maxlength: 400, default: "" },
    folder: { type: String, trim: true, maxlength: 40, default: "General" },
    kind: { type: String, enum: ["link", "file"], required: true },
    url: { type: String, trim: true, maxlength: 2000 },
    file: { type: mongoose.Schema.Types.ObjectId, ref: "StoredFile" },
    file_name: { type: String },
    file_size: { type: Number },
    content_type: { type: String },
    uploaded_by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "resources" },
);

resourceSchema.index({ pod: 1, created_at: -1 });

module.exports = mongoose.model("Resource", resourceSchema);
