const mongoose = require("mongoose");

// Small binary files (avatars, shared study files) stored in MongoDB so the
// app has no extra storage dependency. Size limits are enforced on upload.
const storedFileSchema = new mongoose.Schema(
  {
    data: { type: Buffer, required: true, select: false },
    content_type: { type: String, required: true },
    size: { type: Number, required: true },
    file_name: { type: String, default: "file" },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    purpose: { type: String, enum: ["avatar", "resource"], required: true },
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod" },
  },
  { timestamps: { createdAt: "created_at", updatedAt: false }, collection: "stored_files" },
);

module.exports = mongoose.model("StoredFile", storedFileSchema);
