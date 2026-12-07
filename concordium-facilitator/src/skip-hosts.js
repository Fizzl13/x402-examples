// Sellers that took the buying agent's payment and brought nothing back (Fizzl Pay refunded it, 4 and 7 Dec 2026:
// x402-trust.com, x402-factory.com). scripts/procure.mjs keeps them in a small JSON file (SKIP_FILE) between runs and
// discovery never asks their host again (src/discover.js skipHosts). Frits, 7 Dec 2026: "niet-leverende verkopers
// overslaan".
//   { "hosts": [ { "host": "x402-factory.com", "url": "https://x402-factory.com/v1/alerts/…", "at": "…", "tx": "…" } ] }
import { readFileSync, existsSync } from 'node:fs';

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

// The list in the file (missing, empty or broken: an empty list), plus hosts named in `extra` ("a.com,b.org").
export function readSkip(path, extra = '') {
  let hosts = [];
  try {
    const j = path && existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
    if (Array.isArray(j?.hosts)) hosts = j.hosts.filter((h) => h && typeof h.host === 'string' && /^[a-z0-9.-]+$/i.test(h.host));
  } catch {}
  for (const h of String(extra || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (/^[a-z0-9.-]+$/.test(h) && !hosts.some((x) => x.host === h)) hosts.push({ host: h, note: 'SKIP_HOSTS' });
  }
  return hosts;
}

// The list with every seller this run paid that delivered nothing added once (never one of Fizzl's own hosts).
export function withUndelivered(hosts, results, at = new Date().toISOString()) {
  const out = [...hosts];
  for (const r of results) {
    if (r?.status !== 'not-delivered') continue;
    const host = sellerHost(r.url);
    if (!host || /(^|\.)fizzl\.eu$/.test(host) || out.some((h) => h.host === host)) continue;
    out.push({ host, url: r.url, at, ...(r.tx ? { tx: r.tx } : {}) });
  }
  return out;
}
