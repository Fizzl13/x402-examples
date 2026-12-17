// Two things in front of every route (server.js wraps the app with them last, so they also cover /mandate and
// Checkout):
//
// 1. Security headers on every response, the same set x402 Doctor, presign-guard, Fizzl Buy and the wallet send:
//    no MIME sniffing, no framing (clickjacking on the pay and mandate pages), HTTPS only, no full URLs in the
//    Referer. A page that sends its own Content-Security-Policy keeps it (its writeHead wins over these defaults).
// 2. Browsers on a platform's default address (*.up.railway.app, *.onrender.com) are sent to the service's own
//    address (CANONICAL_URL), so a person lands on checkout.fizzl.eu, not on the Railway name. Only page views move:
//    GET or HEAD asking for HTML. Programs keep the old address working as it is (an x402 client, a /prepare, the
//    procurement agent), and so do the agent cards Concordium's badge check reads from there (/a/<id>/agent-card.json,
//    pinned on chain) and the mandate schema an issued credential names.
export const SECURITY_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  'strict-transport-security': 'max-age=31536000',
  'referrer-policy': 'strict-origin-when-cross-origin',
});

const PLATFORM_HOST = /\.(up\.railway\.app|onrender\.com)$/;
const KEEP = [/^\/a\/[^/]+\/agent-card\.json$/, /^\/mandate\/schema\.json$/, /^\/exam-credential\/schema\.json$/, /^\/\.well-known\//, /^\/health$/];

// The canonical origin from CANONICAL_URL (https only, no path), or null: then nothing is redirected.
export function canonicalOrigin(value) {
  const v = String(value ?? '').trim();
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(v)) return null;
  return new URL(v).origin;
}

// Where this request should go instead, or null to serve it here.
export function redirectTarget(req, origin) {
  if (!origin) return null;
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  if (!PLATFORM_HOST.test(host) || host === new URL(origin).hostname) return null;
  if (!/text\/html/.test(String(req.headers.accept ?? ''))) return null;
  const url = String(req.url ?? '/');
  if (!url.startsWith('/') || url.startsWith('//')) return null;
  const path = url.split('?')[0];
  if (KEEP.some((re) => re.test(path))) return null;
  const to = new URL(url, origin);
  return to.origin === origin ? to.href : null;
}

export function withWebGuard(app, { canonical = null, headers = true } = {}) {
  const origin = canonicalOrigin(canonical);
  const [handler] = app.listeners('request');
  app.removeAllListeners('request');
  app.on('request', (req, res) => {
    if (headers) for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const to = redirectTarget(req, origin);
    if (to) {
      res.writeHead(301, { location: to, 'cache-control': 'public, max-age=3600', 'content-type': 'text/plain; charset=utf-8' });
      return res.end(`Moved to ${to}\n`);
    }
    return handler(req, res);
  });
  return app;
}
