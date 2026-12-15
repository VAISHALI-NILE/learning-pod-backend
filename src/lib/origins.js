// CORS allowlist matching. Entries are exact origins, or patterns where `*`
// stands for one or more of [a-z0-9-] inside the host, e.g.
// https://learning-pod-frontend2-*-myteam.vercel.app (every preview build of
// one Vercel project). A `*` can never match a dot, so it can't reach into
// another domain.
function compileOrigins(entries) {
  const exact = new Set();
  const patterns = [];
  for (const raw of entries) {
    const entry = raw.trim().replace(/\/$/, "").toLowerCase();
    if (!entry) continue;
    if (!entry.includes("*")) { exact.add(entry); continue; }
    const rx = entry.split("*").map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[a-z0-9-]+");
    patterns.push(new RegExp(`^${rx}$`));
  }
  return (origin) => {
    const o = String(origin).replace(/\/$/, "").toLowerCase();
    return exact.has(o) || patterns.some((rx) => rx.test(o));
  };
}

module.exports = { compileOrigins };
