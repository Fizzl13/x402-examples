// The procurement agent finds its sellers in Concordium's Agent Registry (src/discover.js): the services other agents'
// cards name, their OpenAPI operations, the ones that ask an x402 payment in USDC on Base, priced in CCD by Fizzl Pay.
// Against a fake registry, fake sellers and a fake Fizzl Pay; nothing pays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverOffers } from '../src/discover.js';

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const OURS = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const IDX = 'https://idx.example';
const PAY = 'https://pay.example/v1/pay';
const offer = (amount, payTo, extensions) => ({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC, amount, payTo, maxTimeoutSeconds: 60 }], ...(extensions ? { extensions } : {}) });
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function world({ manyOps = 0 } = {}) {
  const calls = [];
  const agents = [
    { token_id: 1, status: 'Active', agent_uri: 'https://seller.example/.well-known/card.json' },
    { token_id: 2, status: 'Active', agent_uri: 'https://shop.fizzl.eu/card.json' },
    { token_id: 3, status: 'Inactive', agent_uri: 'https://gone.example/card.json' },
    { token_id: 4, status: 'Active', agent_uri: 'https://other.example/card.json' },
    { token_id: 5, status: 'Active', agent_uri: 'https://seller.example/.well-known/card-2.json' },
  ];
  const sellerPaths = {
    '/api/check': { post: { requestBody: { content: { 'application/json': { example: { text: 'hello' } } } } } },
    '/api/grant': { post: { requestBody: { content: { 'application/json': { example: { grant: 'SYNTHETIC-NON-USABLE-GRANT' } } } } } },
    '/api/dear': { post: { requestBody: { content: { 'application/json': { example: { n: 1 } } } } } },
    '/api/item/{id}': { get: {} },
    '/api/free': { get: {} },
    '/api/needs-q': { get: { parameters: [{ name: 'q', in: 'query', required: true }] } },
  };
  for (let i = 0; i < manyOps; i++) sellerPaths[`/api/more${i}`] = { get: {} };
  const otherPaths = { '/v1/badge': { post: { requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } } } }, '/v1/ours': { get: {} } };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push(`${method} ${u.origin}${u.pathname}`);
    if (u.origin === IDX) return reply(200, { total: agents.length, agents });
    if (u.pathname.endsWith('.json') && u.pathname.includes('card')) {
      const card = u.hostname === 'seller.example' ? { name: 'S', skills: [{ description: 'Published contract: https://seller.example/api/check' }], services: [{ endpoint: 'https://docs.example/x' }] }
        : { name: 'O', services: [{ endpoint: 'https://other.example/v1/badge' }] };
      return reply(200, card);
    }
    if (u.pathname === '/openapi.json') return u.hostname === 'seller.example' ? reply(200, { paths: sellerPaths }) : u.hostname === 'other.example' ? reply(200, { paths: otherPaths }) : reply(404, {});
    if (url.startsWith(PAY)) {
      const target = u.searchParams.get('url');
      calls.push(`  body ${init.body}`);
      if (target.endsWith('/v1/badge')) return reply(422, { error: "Fizzl Pay doesn't pay this endpoint: the preflight says no_go (payto_mismatch). Nothing was charged." });
      const ccd = target.endsWith('/api/dear') ? '45000000' : '20000000';
      return reply(402, { x402Version: 2, accepts: [{ scheme: 'exact', network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', asset: 'CCD', amount: ccd, payTo: '3h5F' }] });
    }
    if (u.hostname === 'seller.example' && u.pathname === '/api/free') return reply(200, { free: true });
    if (u.hostname === 'seller.example') return reply(402, offer(u.pathname === '/api/dear' ? '400000' : '40000', '0xSeller'));
    if (u.pathname === '/v1/badge') return reply(402, offer('10000', '0xOther', { bazaar: { info: { input: { body: { agent_name: 'someone' } } } } }));
    if (u.pathname === '/v1/ours') return reply(402, offer('10000', OURS));
    return reply(404, {});
  };
  return { calls, fetchImpl };
}

test('discoverOffers: other agents\' x402 services, priced in CCD by Fizzl Pay, within the limit; ours and unusable examples left out', async () => {
  const w = world();
  const { offers, refused, seen } = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl: w.fetchImpl, ownPayTo: [OURS], maxCcd: 30 });
  assert.deepEqual(offers.map((o) => [o.agent, o.method, o.url, o.usd, o.ccd]), [[1, 'POST', 'https://seller.example/api/check', 0.04, 20]]);
  assert.equal(offers[0].body, '{"text":"hello"}', 'the example the seller published');
  assert.equal(offers[0].via, `${PAY}?url=${encodeURIComponent('https://seller.example/api/check')}&method=POST`);
  assert.ok(!w.calls.some((c) => c.includes('fizzl.eu')), 'Fizzl\'s own hosts are never asked');
  assert.ok(!w.calls.some((c) => c.includes('gone.example')), 'inactive agents are skipped');
  assert.ok(!w.calls.some((c) => c.includes('/api/grant')), 'an example that says it is unusable is never sent');
  assert.ok(!w.calls.some((c) => c.includes('/api/needs-q') || c.includes('/api/item')), 'no guessing parameters');
  assert.ok(!w.calls.some((c) => c.startsWith('POST https://pay.example') && c.includes('ours')), 'our own payee is not priced');
  assert.equal(w.calls.filter((c) => c === 'GET https://seller.example/.well-known/card.json' || c === 'GET https://seller.example/.well-known/card-2.json').length, 1, 'one card per host');
  assert.deepEqual(refused.map((r) => [r.agent, r.url, r.status]), [[4, 'https://other.example/v1/badge', 422]]);
  assert.match(refused[0].reason, /no_go/);
  assert.ok(w.calls.includes('  body {"agent_name":"someone"}'), 'the 402\'s own input example is what is sent on');
  assert.equal(seen.agents, 5);
  assert.equal(seen.x402, 3, 'check, dear (over the limit) and the other seller\'s badge');
});

test('discoverOffers: one seller with many operations does not crowd out the others', async () => {
  const w = world({ manyOps: 30 });
  const { refused } = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl: w.fetchImpl, ownPayTo: [OURS], maxCcd: 30, maxOperations: 6, maxPerService: 4 });
  assert.ok(w.calls.includes('POST https://other.example/v1/badge'), 'the second seller is still asked');
  assert.equal(refused.length, 1);
});

test('discoverOffers: Fizzl Pay out of quotes stops the pricing, nothing is bought', async () => {
  const w = world();
  const fetchImpl = async (url, init) => (url.startsWith(PAY) ? reply(429, { error: 'too many' }) : w.fetchImpl(url, init));
  const { offers, refused } = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, ownPayTo: [OURS], maxCcd: 30 });
  assert.deepEqual([offers.length, refused.length], [0, 0]);
});
