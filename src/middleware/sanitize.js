// Defence in depth: strip operator-like keys ($gt, $where, a.b) from user input.
// All SQL is parameterised, and zod schemas reject unexpected types.
function clean(value) {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object" && !(value instanceof Buffer)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith("$") || k.includes(".")) continue;
      out[k] = clean(v);
    }
    return out;
  }
  return value;
}

function sanitize(req, _res, next) {
  if (req.body) req.body = clean(req.body);
  if (req.params) req.params = clean(req.params);
  // req.query is a getter in Express 5; in Express 4 it is a plain object.
  if (req.query) {
    const q = clean(req.query);
    for (const key of Object.keys(req.query)) if (!(key in q)) delete req.query[key];
  }
  next();
}

module.exports = { sanitize };
