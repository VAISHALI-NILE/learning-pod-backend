// Build a case-insensitive "contains" pattern for ILIKE, escaping wildcards.
const likePattern = (s) => `%${String(s).replace(/[\\%_]/g, "\\$&")}%`;
module.exports = { likePattern };
