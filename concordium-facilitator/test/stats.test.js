// The public numbers (src/stats.js): per day from the sponsor's history on chain, own payers apart, mandate updates
// apart from payments, CCD balances; GET /stats as JSON for a program and as a page for a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStats, statsAccounts, chainName } from '../src/stats.js';
import { statsPage } from '../src/stats-page.js';
import { createApp } from '../src/app.js';

const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const OWN = '4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq';
const OUT = '34Uio9iqyCsCVXeHwwQxnfx8cnZBwtL4qynm5mH7cypUn8xz86';
const PAYTO = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const NOW = Date.UTC(2026, 10, 30, 18, 0, 0);
const tx = (id, day, from, amount, type = 'transfer') => ({ id, transactionHash: String(id).padStart(64, '0'), blockTime: Date.parse(`${day}T12:00:00Z`) / 1000, origin: { address: from }, sponsor: { sponsor: SPONSOR, cost: '6400000' }, details: { type, outcome: 'success', ...(type === 'transfer' ? { transferSource: from, transferDestination: PAYTO, transferAmount: amount } : {}) } });
const proxy = (txs) => async (url) => {
  const u = new URL(url);
  if (u.pathname.startsWith('/v0/accBalance/')) return Response.json({ finalizedBalance: { accountAmount: u.pathname.endsWith(SPONSOR) ? '566044665' : '9336832130' } });
  return Response.json({ count: txs.length, limit: 100, transactions: txs });
};
const history = [tx(5, '2026-11-30', OUT, '21000000'), tx(4, '2026-11-29', OWN, '20000000'), tx(3, '2026-11-29', PAYTO, null, 'update'), tx(2, '2026-11-16', OUT, '1000'), tx(1, '2026-10-01', OUT, '5000000')];

test('per day and in total: payments, outside ones, amounts, fees; mandate updates apart; balances; older than 30 days left out', async () => {
  const s = createStats({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', sponsor: SPONSOR, url: 'https://proxy.test', fetch: proxy(history), accounts: statsAccounts(`Fizzl Pay=${PAYTO}`), own: [OWN, PAYTO], now: () => NOW });
  const o = await s.get();
  assert.deepEqual(o.total, { payments: 3, outside_payments: 2, other_sponsored: 1, amounts: { CCD: '41.001' }, fees_ccd: '25.6' });
  assert.deepEqual(o.days.map((d) => d.day), ['2026-11-16', '2026-11-29', '2026-11-30']);
  assert.deepEqual(o.balances.map((b) => [b.role.split(' ')[0], b.ccd]), [['sponsor', '566.044665'], ['Fizzl', '9336.83213']]);
  assert.equal(o.complete, true);
});

test('GET /stats: JSON for a program, the page for a browser', async () => {
  const stats = createStats({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', sponsor: SPONSOR, url: 'https://proxy.test', fetch: proxy(history), now: () => NOW });
  const server = createApp({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', sponsor: SPONSOR, sponsorSigner: null, node: {}, log: { info() {}, error() {} }, now: () => NOW, stats });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const j = await fetch(`${base}/stats`, { headers: { accept: 'application/json' } });
    assert.equal(j.status, 200);
    assert.equal((await j.json()).total.payments, 3);
    const h = await fetch(`${base}/stats`, { headers: { accept: 'text/html,*/*' } });
    assert.match(h.headers.get('content-type'), /text\/html/);
    assert.equal(h.headers.get('vary'), 'Accept');
    const page = await h.text();
    assert.match(page, /<title>[^<]*\(Mainnet\)<\/title>/, 'the page names its chain, also without JavaScript');
    assert.match(page, /ccdexplorer\.io\/mainnet\//);
    assert.match(page, /buy\.fizzl\.eu\/v1\/pay-stats/);
    assert.match(page, /fetch\("\/stats\.json"/, 'the page reads its own URL, never the cached page');
    const sj = await fetch(`${base}/stats.json`, { headers: { accept: 'text/html,*/*' } });
    assert.match(sj.headers.get('content-type'), /application\/json/, '/stats.json is JSON whatever the Accept');
    assert.equal((await sj.json()).total.payments, 3);
  } finally { await new Promise((r) => server.close(r)); }
});

test('an agent that buys under a mandate: its purchases from the chain, newest first, and its balance', async () => {
  const AGENT = '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G';
  const txs = [tx(7, '2026-11-30', AGENT, '20000000'), tx(6, '2026-11-29', AGENT, '20000000'), ...history];
  const s = createStats({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', sponsor: SPONSOR, url: 'https://proxy.test', fetch: proxy(txs), own: [OWN, PAYTO, AGENT], agents: statsAccounts(`procurement agent=${AGENT}`), now: () => NOW });
  const o = await s.get();
  assert.equal(o.agents.length, 1);
  assert.deepEqual([o.agents[0].payments, o.agents[0].amounts], [2, { CCD: '40' }]);
  assert.deepEqual(o.agents[0].last.map((p) => [p.time.slice(0, 10), p.to, p.amount]), [['2026-11-30', PAYTO, '20'], ['2026-11-29', PAYTO, '20']]);
  assert.ok(o.balances.some((b) => b.address === AGENT), 'its CCD balance is shown');
  assert.equal(o.total.outside_payments, 2, 'its own purchases are not counted as outside');
});

test('mainnet or testnet: in the JSON, the title and heading, and the explorer links', async () => {
  assert.equal(chainName('ccd:9dd9ca4d19e9393877d2c44b70f89acb'), 'mainnet');
  assert.equal(chainName('ccd:4221332d34e1694168c2a0c0b3fd0f27'), 'testnet');
  assert.equal(chainName('ccd:unknown'), null);
  const s = createStats({ network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', sponsor: SPONSOR, url: 'https://proxy.test', fetch: proxy(history), own: [OWN], now: () => NOW });
  const o = await s.get();
  assert.equal(o.chain, 'testnet');
  assert.equal(o.total.outside_payments, 2, 'own test payer left out');
  const t = statsPage('testnet');
  assert.match(t, /<title>[^<]*\(Testnet\)<\/title>/);
  assert.match(t, /class="chain chain-testnet">Testnet</);
  assert.match(t, /Test CCD only, no real money/);
  assert.match(t, /ccdexplorer\.io\/testnet\//);
  assert.doesNotMatch(t, /ccdexplorer\.io\/mainnet\/|__CHAIN|__TESTNET/);
  const m = statsPage('mainnet');
  assert.match(m, /class="chain chain-mainnet">Mainnet</);
  assert.doesNotMatch(m, /Test CCD only|ccdexplorer\.io\/testnet\/|__CHAIN|__TESTNET/);
});
