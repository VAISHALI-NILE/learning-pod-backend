// Escape user input for safe use inside a RegExp.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
module.exports = { escapeRegex };
