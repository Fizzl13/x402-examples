// Security headers on every response, and browsers on the Railway default address sent to the service's own address
// (src/web-guard.js), while programs and the pinned agent cards keep working there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { withWebGuard, redirectTarget, canonicalOrigin, SECURITY_HEADERS } from '../src/web-guard.js';

const HTML = 'text/html,application/xhtml+xml';
async function serve(options) {
  const app = http.createServer((req, res) => {
    if (req.url === '/own-csp') { res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src 'self'" }); return res.end('page'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ path: req.url, method: req.method }));
  });
  withWebGuard(app, options);
  await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
  const port = app.address().port;
  const ask = (path, { host = 'concordium-preview-mainnet-production.up.railway.app', accept = HTML, method = 'GET' } = {}) => new Promise((ok, no) => {
    const r = http.request({ host: '127.0.0.1', port, path, method, headers: { host, accept } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body }));
    });
    r.on('error', no);
    r.end();
  });
  return { ask, close: () => app.close() };
}

test('every response carries the security headers; a page with its own CSP keeps it', async () => {
  const s = await serve({ canonical: null });
  try {
    const r = await s.ask('/supported', { host: 'checkout.fizzl.eu', accept: 'application/json' });
    assert.equal(r.status, 200);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[k], v, k);
    const own = await s.ask('/own-csp', { host: 'checkout.fizzl.eu' });
    assert.equal(own.headers['content-security-policy'], "default-src 'self'");
    assert.equal(own.headers['x-frame-options'], 'DENY');
  } finally { s.close(); }
  const off = await serve({ canonical: null, headers: false });
  try { assert.equal((await off.ask('/x')).headers['strict-transport-security'], undefined); } finally { off.close(); }
});

test('a browser on the Railway name goes to the canonical address, path and query kept', async () => {
  const s = await serve({ canonical: 'https://checkout.fizzl.eu' });
  try {
    const r = await s.ask('/checkout/kassa?x=1');
    assert.equal(r.status, 301);
    assert.equal(r.headers.location, 'https://checkout.fizzl.eu/checkout/kassa?x=1');
    assert.equal(r.headers['strict-transport-security'], 'max-age=31536000');
    assert.equal((await s.ask('/', { method: 'HEAD' })).status, 301);
  } finally { s.close(); }
});

test('programs, the pinned agent cards, the mandate schema and the canonical host itself stay where they are', async () => {
  const s = await serve({ canonical: 'https://checkout.fizzl.eu' });
  try {
    assert.equal((await s.ask('/supported', { accept: 'application/json' })).status, 200, 'an x402 client');
    assert.equal((await s.ask('/prepare', { method: 'POST' })).status, 200, 'a POST is never moved');
    assert.equal((await s.ask('/a/5jPVocboGQncDbpE/agent-card.json')).status, 200, 'the card Concordium check_badge reads');
    assert.equal((await s.ask('/mandate/schema.json')).status, 200);
    assert.equal((await s.ask('/.well-known/agent-card.json')).status, 200);
    assert.equal((await s.ask('/checkout', { host: 'checkout.fizzl.eu' })).status, 200, 'already there');
    assert.equal((await s.ask('/checkout', { host: 'example.com' })).status, 200, 'not a platform name');
  } finally { s.close(); }
  const none = await serve({ canonical: null });
  try { assert.equal((await none.ask('/checkout')).status, 200, 'no CANONICAL_URL: nothing moves'); } finally { none.close(); }
});

test('only an https origin counts, and a request can never send the browser to another host', () => {
  assert.equal(canonicalOrigin('https://checkout.fizzl.eu/'), 'https://checkout.fizzl.eu');
  assert.equal(canonicalOrigin('http://checkout.fizzl.eu'), null);
  assert.equal(canonicalOrigin('https://checkout.fizzl.eu/path'), null);
  assert.equal(canonicalOrigin(''), null);
  const req = (url, host = 'x.up.railway.app') => ({ method: 'GET', url, headers: { host, accept: HTML } });
  const o = 'https://checkout.fizzl.eu';
  assert.equal(redirectTarget(req('//evil.example/x'), o), null);
  assert.equal(redirectTarget(req('http://evil.example/x'), o), null);
  assert.equal(redirectTarget(req('/a?b=//evil.example'), o), 'https://checkout.fizzl.eu/a?b=//evil.example');
  assert.equal(redirectTarget(req('/x', 'srv.onrender.com'), o), 'https://checkout.fizzl.eu/x');
  assert.equal(redirectTarget(req('/x', 'x.up.railway.app:443'), o), 'https://checkout.fizzl.eu/x');
});
