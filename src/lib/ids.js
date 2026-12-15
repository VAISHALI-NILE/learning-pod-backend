const { notFound } = require("./errors");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (id) => typeof id === "string" && UUID.test(id);

// Malformed ids are treated like ids that don't exist.
function assertId(id, what = "Item") {
  if (!isId(id)) throw notFound(`${what} not found.`);
  return id;
}

module.exports = { assertId, isId, UUID };
