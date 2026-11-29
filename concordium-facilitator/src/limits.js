// Per-client limits against floods (Fizzl, 29 Nov 2026, after another team's directory was flooded with fake visits):
// every request to a route that makes this service do real work (ask the Concordium node, sign as sponsor, build a
// proof request) counts against its client, and past the limit it gets 429 before any of that work happens.
//
// The client is the address our host's proxy saw: the LAST entry of X-Forwarded-For, which the proxy appends. The
// first entries are whatever the client itself sent, so a flood can't pick a fresh identity per request by writing
// that header. Without the header (local runs, tests): the socket's address.

export function clientOf(req) {
  const hops = String(req.headers?.['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return hops.length ? hops[hops.length - 1] : (req.socket?.remoteAddress || 'unknown');
}

// A fixed-window limiter: at most `limit` hits per client in each `windowMs`. allow(client) -> true, or false when
// over (that hit is not counted). Keeps at most `maxClients` windows; the oldest go first.
export function createLimiter({ limit, windowMs = 60_000, maxClients = 20_000, now = () => Date.now() }) {
  const seen = new Map(); // client -> { start, n }
  return function allow(client) {
    const t = now();
    let w = seen.get(client);
    if (!w || t - w.start >= windowMs) {
      if (w) seen.delete(client);
      if (seen.size >= maxClients) seen.delete(seen.keys().next().value);
      w = { start: t, n: 0 };
      seen.set(client, w);
    }
    if (w.n >= limit) return false;
    w.n += 1;
    return true;
  };
}

// The limits per route, a minute each. Generous for real use: a shop's server settling its buyers' payments, a person
// paying from a phone, a seller making links.
export const ROUTE_LIMITS = {
  'POST /verify': 120,
  'POST /settle': 120,
  'POST /prepare': 30,
  'POST /receipt': 60,
  'POST /refund': 60,
  'POST /buyer-proof/check': 60,
  'GET /identity': 60,
  'GET /statement': 60,
  'POST /checkout/new': 10,
  'GET /checkout/request': 30,
  'GET /checkout/payments': 30,
};

// One limiter per limited route. check(req, path) -> null, or the seconds to wait when the client is over its limit.
export function createRouteLimits({ limits = ROUTE_LIMITS, windowMs = 60_000, now = () => Date.now() } = {}) {
  const per = Object.fromEntries(Object.entries(limits).map(([k, limit]) => [k, createLimiter({ limit, windowMs, now })]));
  return function check(req, path) {
    const allow = per[`${req.method} ${path}`];
    if (!allow || allow(clientOf(req))) return null;
    return Math.ceil(windowMs / 1000);
  };
}

// The answer names the address the limit counted, the client's own as our proxy saw it, so a client (and we) can see
// what is counted.
export const tooMany = (res, retryAfter, req = null) => {
  res.writeHead(429, { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': String(retryAfter) });
  res.end(JSON.stringify({ error: 'rate_limited', message: `too many requests from your address; try again in ${retryAfter} s`, ...(req ? { counted_as: clientOf(req) } : {}) }));
};
