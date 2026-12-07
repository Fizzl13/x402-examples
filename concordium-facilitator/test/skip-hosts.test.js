// Sellers that took the buying agent's payment and brought nothing back are skipped from then on (src/skip-hosts.js,
// src/discover.js skipHosts; Frits, 7 Dec 2026: "niet-leverende verkopers overslaan"). Nothing pays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sellerHost, readSkip, activeHosts, withUndelivered } from '../src/skip-hosts.js';
import { discoverOffers } from '../src/discover.js';

const PAY = 'https://pay.example/v1/pay';
const IDX = 'https://idx.example';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const offer = (payTo) => ({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: '10000', payTo, maxTimeoutSeconds: 60 }] });

test('sellerHost: the seller behind a Fizzl Pay call, else the URL\'s own host', () => {
  const via = 'https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fx402-factory.com%2Fv1%2Falerts%2Ffire-weather%3Flat%3D33.4&method=GET';
  assert.equal(sellerHost(via), 'x402-factory.com');
  assert.equal(sellerHost('https://Seller.Example/api'), 'seller.example');
  assert.equal(sellerHost('not a url'), null);
});

test('readSkip: the file\'s hosts plus SKIP_HOSTS; a missing or broken file is an empty list; odd hosts left out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skip-'));
  const f = join(dir, 'skip.json');
  assert.deepEqual(readSkip(f), []);
  writeFileSync(f, '{broken');
  assert.deepEqual(readSkip(f), []);
  writeFileSync(f, JSON.stringify({ hosts: [{ host: 'a.example', at: '2026-12-01T00:00:00Z' }, { host: 'c.example', at: 'x' }, { host: 'bad host/x' }, null] }));
  const now = Date.parse('2026-12-07T06:00:00Z');
  const list = readSkip(f, 'B.example, a.example,,../x', now);
  assert.deepEqual(list.map((h) => h.host), ['a.example', 'c.example', 'b.example']);
  assert.equal(list[0].at, '2026-12-01T00:00:00Z', 'a SKIP_HOSTS host already in the file keeps its own date');
  assert.equal(list[1].at, '2026-12-07T06:00:00.000Z', 'no readable date: the wait starts now');
  assert.equal(list[2].at, '2026-12-07T06:00:00.000Z');
});

test('activeHosts: a host is skipped for 7 days from its last failure, then tried again', () => {
  const list = [{ host: 'old.example', at: '2026-11-30T05:59:00Z' }, { host: 'recent.example', at: '2026-12-01T06:01:00Z' }];
  const now = Date.parse('2026-12-07T06:00:00Z');
  assert.deepEqual(activeHosts(list, 7, now), ['recent.example']);
  assert.deepEqual(activeHosts(list, 3, now), []);
  assert.deepEqual(activeHosts(list, 10, now), ['old.example', 'recent.example']);
});

test('withUndelivered: a not-delivered seller is added once; delivered, refused and Fizzl\'s own hosts are not', () => {
  const via = (u) => `https://buy.fizzl.eu/v1/pay?url=${encodeURIComponent(u)}&method=GET`;
  const results = [
    { status: 'not-delivered', url: via('https://x402-factory.com/v1/alerts/fire-weather'), tx: 'aa' },
    { status: 'not-delivered', url: via('https://x402-factory.com/v1/other') },
    { status: 'delivered', url: via('https://good.example/api') },
    { status: 'refused-by-guard', url: via('https://dear.example/api') },
    { status: 'not-delivered', url: 'https://buy.fizzl.eu/v1/pay' },
  ];
  const out = withUndelivered([{ host: 'old.example' }], results, '2026-12-07T02:25:00Z');
  assert.deepEqual(out.map((h) => h.host), ['old.example', 'x402-factory.com']);
  assert.equal(out[1].tx, 'aa');
  assert.equal(out[1].at, '2026-12-07T02:25:00Z');
  const again = withUndelivered(out, results, '2026-12-15T02:25:00Z');
  assert.deepEqual(again.map((h) => h.host), ['old.example', 'x402-factory.com'], 'never twice');
  assert.equal(again[1].at, '2026-12-15T02:25:00Z', 'a retry that fails again restarts the wait');
  assert.equal(again[1].failures, 2);
  assert.equal(out[1].at, '2026-12-07T02:25:00Z', 'the list given is not changed');
});

test('discoverOffers: a skipped host is never asked, in the Trust Index or the registry, and the handful is drawn without it', async () => {
  const G = 'g'.repeat(30);
  const rows = [
    { url: 'https://x402-factory.com/v1/alerts/fire-weather', host: 'x402-factory.com', payable: true, verdict: 'go', history: G, price_usd: 0.01 },
    { url: 'https://good.example/price', host: 'good.example', payable: true, verdict: 'go', history: G, price_usd: 0.01 },
  ];
  const asked = [];
  const touched = [];
  const logs = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    touched.push(u.host);
    if (u.origin === IDX) return reply(200, { total: 1, agents: [{ token_id: 9, status: 'Active', agent_uri: 'https://card.example/card.json' }] });
    if (u.hostname === 'card.example') return reply(200, { name: 'C', services: [{ endpoint: 'https://x402-factory.com/v1/registry-route' }] });
    if (u.pathname.startsWith('/ti/')) return reply(200, rows);
    if (url.startsWith(PAY)) return reply(402, { x402Version: 2, accepts: [{ scheme: 'exact', network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', asset: 'CCD', amount: '24000000', payTo: '3h5F' }] });
    if (u.pathname === '/openapi.json') return reply(404, {});
    asked.push(`${u.host}${u.pathname}`);
    return reply(402, offer('0xSeller'));
  };
  const out = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, maxCcd: 30, catalogUrls: ['https://ti.example/ti/part0.json'], catalogSeed: 1, catalogPick: 1, skipHosts: ['X402-Factory.com'], log: (m) => logs.push(m) });
  assert.ok(!touched.includes('x402-factory.com'), 'the skipped host is never asked, not even for its OpenAPI');
  assert.deepEqual(out.offers.map((o) => o.url), ['https://good.example/price'], 'the one Trust Index pick is the other host');
  assert.equal(out.seen.catalog.steady, 1);
  // Without the list, the same world asks it.
  const before = touched.length;
  await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, maxCcd: 30, catalogUrls: ['https://ti.example/ti/part0.json'], catalogSeed: 1, catalogPick: 2 });
  assert.ok(asked.some((a) => a.startsWith('x402-factory.com')));
  assert.ok(touched.slice(before).includes('x402-factory.com'));
});
