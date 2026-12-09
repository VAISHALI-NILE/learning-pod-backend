const mongoose = require("mongoose");
const { HttpError } = require("../lib/errors");
const { config } = require("../config/env");

function notFoundHandler(req, res) {
  res.status(404).json({ message: `No route for ${req.method} ${req.path}` });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ message: err.message, fields: err.details });
  }
  if (err instanceof mongoose.Error.CastError) {
    return res.status(404).json({ message: "Not found." });
  }
  if (err instanceof mongoose.Error.ValidationError) {
    const fields = Object.fromEntries(Object.entries(err.errors).map(([k, v]) => [k, v.message]));
    return res.status(400).json({ message: "Please check the highlighted fields.", fields });
  }
  if (err && err.code === 11000) {
    return res.status(409).json({ message: "That already exists." });
  }
  if (err && err.name === "MulterError") {
    const message = err.code === "LIMIT_FILE_SIZE" ? "That file is too large." : "Upload failed.";
    return res.status(400).json({ message });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ message: "Request is too large." });
  }
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Malformed JSON body." });
  }
  if (!config.isTest) console.error("[unhandled]", err);
  res.status(500).json({ message: "Something went wrong on our side. Please try again." });
}

module.exports = { notFoundHandler, errorHandler };
