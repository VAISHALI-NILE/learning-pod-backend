const mongoose = require("mongoose");

// A scheduled study session inside a pod. Times are stored in UTC and
// rendered in each viewer's local time zone by the client.
const sessionSchema = new mongoose.Schema(
  {
    pod: { type: mongoose.Schema.Types.ObjectId, ref: "Pod", required: true },
    title: { type: String, required: true, trim: true, maxlength: 100 },
    topic: { type: String, trim: true, maxlength: 80, default: "" },
    description: { type: String, trim: true, maxlength: 1000, default: "" },
    starts_at: { type: Date, required: true },
    duration_minutes: { type: Number, min: 15, max: 480, default: 60 },
    location: { type: String, trim: true, maxlength: 300, default: "" }, // room or meeting link
    created_by: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["scheduled", "cancelled"], default: "scheduled" },
    attendees: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    checkins: [
      {
        _id: false,
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        note: { type: String, trim: true, maxlength: 280, default: "" },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, collection: "study_sessions" },
);

sessionSchema.index({ pod: 1, starts_at: 1 });
sessionSchema.index({ attendees: 1, starts_at: 1 });

sessionSchema.virtual("ends_at").get(function endsAt() {
  return new Date(this.starts_at.getTime() + this.duration_minutes * 60000);
});

module.exports = mongoose.model("StudySession", sessionSchema);
