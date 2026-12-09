const mongoose = require("mongoose");
const { notFound } = require("./errors");

function assertId(id, what = "Item") {
  if (!mongoose.isValidObjectId(id)) throw notFound(`${what} not found.`);
  return id;
}

module.exports = { assertId };
