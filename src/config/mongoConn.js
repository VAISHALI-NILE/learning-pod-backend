const mongoose = require("mongoose");

mongoose.set("strictQuery", true);

async function connectDatabase(uri) {
  if (!uri) throw new Error("MONGODB_URI is not set");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000 });
  return mongoose.connection;
}

module.exports = { connectDatabase };
