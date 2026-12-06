// The procurement agent finds its sellers in Concordium's Agent Registry (src/discover.js): the services other agents'
// cards name, their OpenAPI operations, the ones that ask an x402 payment in USDC on Base, priced in CCD by Fizzl Pay.
// Against a fake registry, fake sellers and a fake Fizzl Pay; nothing pays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverOffers, fillSchema, tokenPrefs } from '../src/discover.js';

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

test('discoverOffers direct (testnet): CCD offers on that network with the seller\'s sponsor; a card URL with an MCP tool\'s schema as the body', async () => {
  const TN = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const ccdOffer = (amount, extra) => ({ x402Version: 2, resource: { url: 'https://mm.example/x402/review' }, accepts: [{ scheme: 'exact', network: TN, asset: 'CCD', amount, payTo: '4J2SFgeVrLHVqPkb3dczpYKP99wFMm7FDFp3fEPwXMff3ieLi2', maxTimeoutSeconds: 300, extra }] });
  const agents = [
    { token_id: 990, status: 'Active', agent_uri: 'https://mm.example/.well-known/agent-card.json' },
    { token_id: 1268, status: 'Active', agent_uri: 'https://vet.example/card.json' },
    { token_id: 7, status: 'Active', agent_uri: 'https://dear.example/card.json' },
  ];
  const sentBodies = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === IDX) return reply(200, { total: agents.length, agents });
    if (u.pathname.endsWith('card.json')) {
      if (u.hostname === 'mm.example') return reply(200, { capabilities: { extensions: [{ params: { services: { x402: 'https://mm.example/x402/review', mcp: 'https://mm.example/mcp' } } }] } });
      if (u.hostname === 'vet.example') return reply(200, { services: [{ endpoint: 'https://vet.example/judge?badge=x' }] });
      return reply(200, { services: [{ endpoint: 'https://dear.example/buy' }] });
    }
    if (u.pathname === '/mcp') return reply(200, { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'free' }, { name: 'review_answer', inputSchema: { type: 'object', properties: { question: { type: 'string' }, answer: { type: 'string' }, marks: { type: 'number', enum: [10, 15, 20] }, payment: { type: 'string' } }, required: ['question', 'answer'] } }] } });
    if (u.pathname === '/x402/review') {
      if (init.method === 'POST') { sentBodies.push(init.body); const b = JSON.parse(init.body); if (!(b.answer?.length >= 30)) return reply(400, { error: 'answer too short' }); }
      return reply(402, ccdOffer('500000', { feePayer: '3p6DTnSwRwczJL5JxmB89jveUFJq6x6npc1azREG7bzXvQiP6c' }));
    }
    if (u.pathname === '/judge') return reply(402, ccdOffer('10000', { feePayer: '3ZXi', sponsorScope: 'allowlist_only' }));
    if (u.pathname === '/buy') return reply(402, ccdOffer('5000000', { feePayer: '3p6D' }));
    if (u.pathname === '/openapi.json') return reply(404, {});
    return reply(404, {});
  };
  const { offers, seen } = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, direct: TN, maxCcd: 1, network: 'testnet' });
  assert.deepEqual(offers.map((o) => [o.agent, o.method, o.url, o.ccd]), [[990, 'POST', 'https://mm.example/x402/review', 0.5]], 'the POST with a body, not the GET quote; allow-list sponsors and prices over the limit left out');
  const body = JSON.parse(offers[0].body);
  assert.deepEqual(Object.keys(body).sort(), ['answer', 'marks', 'question']);
  assert.equal(body.marks, 10);
  assert.ok(body.answer.length >= 30);
  assert.equal(offers[0].sponsor, '3p6DTnSwRwczJL5JxmB89jveUFJq6x6npc1azREG7bzXvQiP6c');
  assert.equal(offers[0].via, undefined, 'no Fizzl Pay on testnet');
  assert.ok(sentBodies.length >= 1);
  assert.equal(seen.x402, 3);
});

test('fillSchema: required strings, enums and numbers; the payment argument left out', () => {
  const b = JSON.parse(fillSchema({ properties: { topic: { type: 'string' }, text: { type: 'string' }, n: { type: 'integer', minimum: 3 }, flag: { type: 'boolean' }, mode: { enum: ['cloud', 'private'] }, payment: { type: 'string' } }, required: ['topic', 'text', 'n', 'flag', 'payment'] }));
  assert.match(b.topic, /registry/);
  assert.ok(b.text.length > 100);
  assert.deepEqual([b.n, b.flag, b.mode, b.payment], [3, false, 'cloud', undefined]);
  assert.equal(fillSchema({ properties: {} }), null);
});

test('discoverOffers catalog (Trust Index): steady, cheap Base endpoints of other hosts, a seeded handful; example query parameters bought with', async () => {
  const G = 'g'.repeat(30);
  const rows = [
    { url: 'https://a.example/price', host: 'a.example', payable: true, verdict: 'go', history: G, price_usd: 0.01 },
    { url: 'https://a.example/other', host: 'a.example', payable: true, verdict: 'go', history: G, price_usd: 0.01 },
    { url: 'https://b.example/search', host: 'b.example', payable: true, verdict: 'go', history: G, price_usd: 0.02 },
    { url: 'https://c.example/flaky', host: 'c.example', payable: true, verdict: 'go', history: 'g'.repeat(29) + 'n', price_usd: 0.01 },
    { url: 'https://d.example/dear', host: 'd.example', payable: true, verdict: 'go', history: G, price_usd: 0.5 },
    { url: 'https://x.fizzl.eu/ours', host: 'x.fizzl.eu', payable: true, verdict: 'go', history: G, price_usd: 0.01 },
  ];
  const asked = [];
  const priced = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin === IDX) return reply(200, { total: 0, agents: [] });
    if (u.pathname.startsWith('/ti/')) return reply(200, u.pathname.endsWith('part0.json') ? rows.slice(0, 3) : rows.slice(3));
    if (url.startsWith(PAY)) { priced.push(u.searchParams.get('url')); return reply(402, { x402Version: 2, accepts: [{ scheme: 'exact', network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', asset: 'CCD', amount: '21000000', payTo: '3h5F' }] }); }
    if (u.pathname === '/openapi.json') return reply(404, {});
    asked.push(`${u.host}${u.pathname}`);
    if (u.host === 'b.example') return reply(402, offer('20000', '0xB', { bazaar: { info: { input: { type: 'http', method: 'GET', queryParams: { q: 'concordium', limit: 3 } } } } }));
    return reply(402, offer('10000', '0xA'));
  };
  const out = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, maxCcd: 30, catalogUrls: ['https://ti.example/ti/part0.json', 'https://ti.example/ti/part1.json'], catalogSeed: 7 });
  assert.ok(asked.includes('b.example/search'));
  assert.equal(asked.filter((a) => a.startsWith('a.example')).length, 1, 'one endpoint per host');
  assert.ok(!asked.some((a) => /c\.example|d\.example|fizzl/.test(a)), 'not steady, too dear, or ours: never asked');
  assert.deepEqual(out.seen.catalog, { endpoints: 6, steady: 3, hosts: 2, asked: 2 });
  const b = out.offers.find((o) => o.url.startsWith('https://b.example'));
  assert.equal(b.url, 'https://b.example/search?q=concordium&limit=3', 'the 402\'s example query parameters');
  assert.ok(priced.includes('https://b.example/search?q=concordium&limit=3'));
  assert.equal(b.source, 'trust-index');
  const again = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, maxCcd: 30, catalogUrls: ['https://ti.example/ti/part0.json', 'https://ti.example/ti/part1.json'], catalogSeed: 7, catalogPick: 1 });
  const other = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, maxCcd: 30, catalogUrls: ['https://ti.example/ti/part0.json', 'https://ti.example/ti/part1.json'], catalogSeed: 7, catalogPick: 1 });
  assert.deepEqual(again.offers.map((o) => o.url), other.offers.map((o) => o.url), 'the same seed picks the same handful');
});

test('discoverOffers catalog (Trust Index): a row whose 402 or OpenAPI says it needs input is skipped, not paid for a 400', async () => {
  const G = 'g'.repeat(30);
  const row = (host, path) => ({ url: `https://${host}${path}`, host, payable: true, verdict: 'go', history: G, price_usd: 0.005 });
  const rows = [row('post.example', '/v1/similar'), row('query.example', '/v1/find'), row('filled.example', '/v1/find'), row('says.example', '/v1/go'), row('plain.example', '/v1/price'), row('nodoc.example', '/v1/x')];
  const specs = {
    'post.example': { paths: { '/v1/similar': { post: { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } } } } } },
    'query.example': { paths: { '/v1/find': { get: { parameters: [{ name: 'q', in: 'query', required: true }] } } } },
    'filled.example': { paths: { '/v1/find': { get: { parameters: [{ name: 'q', in: 'query', required: true }] } } } },
    'plain.example': { paths: { '/v1/price': { get: { parameters: [{ name: 'X-Trace', in: 'header', required: true }] } } } },
  };
  const logs = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.origin === IDX) return reply(200, { total: 0, agents: [] });
    if (u.pathname.startsWith('/ti/')) return reply(200, u.pathname.endsWith('part0.json') ? rows : []);
    if (url.startsWith(PAY)) return reply(402, { x402Version: 2, accepts: [{ scheme: 'exact', network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', asset: 'CCD', amount: '20000000', payTo: '3h5F' }] });
    if (u.pathname === '/openapi.json') return specs[u.host] ? reply(200, specs[u.host]) : reply(404, {});
    if (u.host === 'filled.example') return reply(402, offer('5000', '0xF', { bazaar: { info: { input: { type: 'http', method: 'GET', queryParams: { q: 'ccd' } } } } }));
    if (u.host === 'says.example') return reply(402, offer('5000', '0xS', { bazaar: { info: { input: { type: 'http', method: 'POST', bodyType: 'json' } } } }));
    return reply(402, offer('5000', '0xA'));
  };
  const out = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, maxCcd: 30, catalogUrls: ['https://ti.example/ti/part0.json'], catalogSeed: 3, catalogPick: 6, log: (m) => logs.push(m) });
  const hosts = out.offers.map((o) => new URL(o.url).host).sort();
  assert.deepEqual(hosts, ['filled.example', 'nodoc.example', 'plain.example'], 'documented needs filled by the 402, header-only needs, or nothing documented: bought');
  assert.ok(logs.some((m) => /post\.example.*skipped, its OpenAPI has no GET/.test(m)));
  assert.ok(logs.some((m) => /query\.example.*skipped, its OpenAPI requires the query parameter q/.test(m)));
  assert.ok(logs.some((m) => /says\.example.*skipped, its 402 says POST/.test(m)));
  assert.equal(out.offers.find((o) => o.url.includes('filled.example')).url, 'https://filled.example/v1/find?q=ccd');
});

test('discoverOffers direct: PLT tokens first in the owner\'s order, CCD last, each within its own limit; a URL with a part left to fill in is never asked', async () => {
  const TN = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const payTo = '4J2SFgeVrLHVqPkb3dczpYKP99wFMm7FDFp3fEPwXMff3ieLi2';
  const way = (asset, amount, decimals) => ({ scheme: 'exact', network: TN, asset, amount, payTo, maxTimeoutSeconds: 300, extra: { feePayer: '3p6DTnSwRwczJL5JxmB89jveUFJq6x6npc1azREG7bzXvQiP6c', ...(decimals != null ? { decimals } : {}) } });
  const asked = [];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    asked.push(decodeURI(u.pathname));
    if (u.origin === IDX) return reply(200, { total: 1, agents: [{ token_id: 42, status: 'Active', agent_uri: 'https://plt.example/card.json' }] });
    if (u.pathname === '/card.json') return reply(200, { services: [{ endpoint: 'https://plt.example/euro' }, { endpoint: 'https://plt.example/dear' }, { endpoint: 'https://plt.example/check/{mint}' }] });
    if (u.pathname === '/euro') return reply(402, { x402Version: 2, accepts: [way('CCD', '500000'), way('VCHF', '200000', 6), way('EUDemo', '300000', 6), way('EURQ', '9000000', 6), way('USDR', '100000')] });
    if (u.pathname === '/dear') return reply(402, { x402Version: 2, accepts: [way('CCD', '5000000'), way('EUDemo', '3000000', 6)] });
    return reply(404, {});
  };
  const lines = [];
  const { offers } = await discoverOffers({ indexer: IDX, payVia: PAY, fetchImpl, direct: TN, maxCcd: 1, network: 'testnet', tokens: tokenPrefs('EURQ:1,EUDemo:1,VCHF'), log: (m) => lines.push(m) });
  assert.deepEqual(offers.map((o) => o.url), ['https://plt.example/euro'], 'over every limit: left out');
  assert.deepEqual(offers[0].options.map((o) => [o.asset, o.price]), [['EUDemo', 0.3], ['VCHF', 0.2], ['CCD', 0.5]], 'EURQ over its limit, USDR without decimals and not in the list');
  assert.equal(offers[0].ccd, 0.5);
  assert.ok(!asked.some((p) => p.includes('{mint}')), 'the template URL is not asked');
  assert.ok(lines.some((l) => /check\/%7Bmint%7D: skipped, the URL has a part left to fill in|check\/\{mint\}: skipped/.test(l)));
  assert.ok(lines.some((l) => /9 EURQ, above the 1 EURQ a payment/.test(l)));
});

test('tokenPrefs: "EURQ:1,EUDemo:0.5,VCHF" in order; CCD and nonsense left out', () => {
  assert.deepEqual(tokenPrefs('EURQ:1, EUDemo:0.5 ,VCHF,CCD:3,bad id:1,X:-1', 2), { EURQ: 1, EUDemo: 0.5, VCHF: 2 });
  assert.deepEqual(Object.keys(tokenPrefs('VCHF,EURQ')), ['VCHF', 'EURQ']);
  assert.deepEqual(tokenPrefs(''), {});
});
