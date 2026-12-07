// Sellers that took the buying agent's payment and brought nothing back (Fizzl Pay refunded it, 4 and 7 Dec 2026:
// x402-trust.com, x402-factory.com). scripts/procure.mjs keeps them in a small JSON file (SKIP_FILE) between runs and
// discovery doesn't ask their host (src/discover.js skipHosts). Frits, 7 Dec 2026: "niet-leverende verkopers
// overslaan", then "Vaste wachttijd klinkt goed": a host is skipped for SKIP_DAYS (default 7) from its last failure,
// then gets one new chance; failing again starts a new wait.
//   { "hosts": [ { "host": "x402-factory.com", "url": "https://x402-factory.com/v1/alerts/…", "at": "…", "tx": "…" } ] }
import { readFileSync, existsSync } from 'node:fs';

const DAY = 86_400_000;
const validHost = (h) => typeof h === 'string' && /^[a-z0-9.-]+$/i.test(h);

// The seller's host for a result: a Fizzl Pay call (…/v1/pay?url=<seller URL>) is the seller behind it.
export function sellerHost(url) {
  try {
    const u = new URL(url);
    const inner = /(^|\.)fizzl\.eu$/i.test(u.hostname) && u.pathname === '/v1/pay' ? u.searchParams.get('url') : null;
    return new URL(inner || url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

// The whole list in the file (missing, empty or broken: an empty list), plus hosts named in `extra` ("a.com,b.org")
// that the file doesn't hold yet, dated `now` (their wait starts on the first run that sees them). An entry without
// a readable date gets `now` too. Expired entries stay in the list (inactive), so `extra` doesn't restart them.
export function readSkip(path, extra = '', now = Date.now()) {
  const stamp = new Date(now).toISOString();
  let hosts = [];
  try {
    const j = path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
    if (Array.isArray(j?.hosts)) hosts = j.hosts.filter((h) => h && validHost(h.host)).map((h) => ({ ...h, host: h.host.toLowerCase(), at: Number.isFinite(Date.parse(h.at)) ? h.at : stamp }));
  } catch {}
  for (const h of String(extra || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (validHost(h) && !hosts.some((x) => x.host === h)) hosts.push({ host: h, at: stamp, note: 'SKIP_HOSTS' });
  }
  return hosts;
}

// The hosts still in their wait: last failure less than `days` ago.
export function activeHosts(hosts, days = 7, now = Date.now()) {
  return hosts.filter((h) => now - Date.parse(h.at) < days * DAY).map((h) => h.host);
}

// The list after this run: every seller paid that delivered nothing is added, or its wait restarts if it was on the
// list already (a retry that failed again). Never one of Fizzl's own hosts.
export function withUndelivered(hosts, results, at = new Date().toISOString()) {
  const out = hosts.map((h) => ({ ...h }));
  const seen = new Set(); // one failure a run per host, however many of its calls failed
  for (const r of results) {
    if (r?.status !== 'not-delivered') continue;
    const host = sellerHost(r.url);
    if (!host || /(^|\.)fizzl\.eu$/.test(host) || seen.has(host)) continue;
    seen.add(host);
    const entry = { host, url: r.url, at, ...(r.tx ? { tx: r.tx } : {}) };
    const i = out.findIndex((h) => h.host === host);
    if (i < 0) out.push(entry);
    else out[i] = { ...out[i], ...entry, failures: (out[i].failures || 1) + 1 };
  }
  return out;
}
