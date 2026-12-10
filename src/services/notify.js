const Notification = require("../models/notification");
const Activity = require("../models/activity");

// Fan-out helpers. Failures are logged and never break the main action.
async function notify(userIds, data) {
  const ids = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).map(String))].filter(
    (id) => !data.actor || id !== String(data.actor),
  );
  if (!ids.length) return;
  try {
    await Notification.insertMany(ids.map((user) => ({ ...data, user })));
  } catch (err) {
    console.error("[notify] failed", err.message);
  }
}

async function recordActivity(data) {
  try {
    await Activity.create(data);
  } catch (err) {
    console.error("[activity] failed", err.message);
  }
}

module.exports = { notify, recordActivity };
