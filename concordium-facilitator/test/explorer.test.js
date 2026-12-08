// The transactions page (src/explorer.js, src/explorer-page.js, GET /transactions and /transactions.json): every
// transaction the sponsor paid the fee for, paged from the wallet proxy, and a search by hash, account, token or date.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExplorer, explorerAnswer, explorerRow, search } from '../src/explorer.js';
import { createApp } from '../src/app.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const BUYER = '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G';
const SELLER = '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG';
const OTHER = '38ZJQYUNKgMph9j1pRtVudDcX9vaEp96Jv3hjZcvw97yRiCsJv';

// As the mainnet wallet proxy listed the sponsor's transactions on 8 Dec 2026.
const ccd = (id, hash, from, to, micro, time, { outcome = 'success', sponsor = SPONSOR } = {}) => ({
  id, blockTime: time, transactionHash: hash, origin: { type: 'account', address: from },
  ...(sponsor ? { sponsor: { cost: '8107818', sponsor } } : {}),
  details: { description: 'Transfer with a memo', outcome, type: 'transfer', transferAmount: micro, transferSource: from, transferDestination: to, events: [] },
});
const plt = (id, hash, from, to, time) => ({
  id, blockTime: time, transactionHash: hash, origin: { type: 'account', address: from }, sponsor: { cost: '9000000', sponsor: SPONSOR },
  details: { description: 'Token update', outcome: 'success', type: 'tokenUpdate', events: [`Transferred 1.5 EURR from ${from} to ${to}`] },
});
const write = (id, hash, from, time) => ({
  id, blockTime: time, transactionHash: hash, origin: { type: 'account', address: from }, sponsor: { cost: '7000000', sponsor: SPONSOR },
  details: { description: 'Update contract', outcome: 'success', type: 'update', events: [] },
});
const TXS = [
  ccd(9, 'c121869ae976769c01cd362da147869b85828bc5c70e5b1df61f6845976c06bf', BUYER, SELLER, '24000000', 1796732630.55),
  plt(8, 'aa00000000000000000000000000000000000000000000000000000000000001', OTHER, SELLER, 1796714709.8),
  write(7, 'bb00000000000000000000000000000000000000000000000000000000000002', BUYER, 1796696721.6),
  ccd(6, 'cc00000000000000000000000000000000000000000000000000000000000003', BUYER, OTHER, '1000000', 1796600000, { outcome: 'reject' }),
  ccd(5, 'dd00000000000000000000000000000000000000000000000000000000000004', SELLER, BUYER, '5000000', 1796500000, { sponsor: null }), // not sponsored
];

test('rows: payments with amount and token, other sponsored transactions by kind, unsponsored ones left out', () => {
  const rows = TXS.map((t) => explorerRow(t, SPONSOR)).filter(Boolean);
  assert.equal(rows.length, 4);
  assert.deepEqual([rows[0].kind, rows[0].asset, rows[0].amount, rows[0].fee_ccd], ['payment', 'CCD', '24', '8.107818']);
  assert.deepEqual([rows[1].asset, rows[1].amount, rows[1].to], ['EURR', '1.5', SELLER]);
  assert.equal(rows[2].kind, 'Update contract');
  assert.equal(rows[3].ok, false);
});

test('search: hash prefix, account (payer or payee), token, date', () => {
  const rows = TXS.map((t) => explorerRow(t, SPONSOR)).filter(Boolean);
  assert.deepEqual(search(rows, 'c121869a').map((r) => r.tx.slice(0, 4)), ['c121']);
  assert.deepEqual(search(rows, '  ').length, 4);
  assert.deepEqual(search(rows, OTHER).map((r) => r.tx.slice(0, 2)), ['aa', 'cc']);
  assert.deepEqual(search(rows, '3h5FxEBUs4').map((r) => r.tx.slice(0, 2)), ['c1', 'aa']);
  assert.deepEqual(search(rows, 'eurr').map((r) => r.asset), ['EURR']);
  assert.deepEqual(search(rows, '2026-12-08').length, 3);
  assert.deepEqual(search(rows, '2026-12').length, 4);
  assert.deepEqual(search(rows, 'update').map((r) => r.kind), ['Update contract']);
  assert.deepEqual(search(rows, 'ffffffffffffff'), [], 'a long hash that is not ours finds nothing');
});

test('the explorer pages through the wallet proxy until a short page, and caches', async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const from = new URL(url).searchParams.get('from');
    const list = !from ? TXS.slice(0, 2) : from === '8' ? TXS.slice(2, 4) : TXS.slice(4);
    return { ok: true, json: async () => ({ transactions: list }) };
  };
  let t = 0;
  const ex = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch, pageSize: 2, now: () => t });
  const d = await ex.get();
  assert.equal(calls.length, 3, 'pages until a short one, each from the last id of the one before');
  assert.match(calls[0], /accTransactions\/4HxS.*limit=2&order=descending$/);
  assert.match(calls[1], /&from=8$/);
  assert.match(calls[2], /&from=6$/);
  assert.equal(d.rows.length, 4);
  assert.equal(d.partial, false);
  await ex.get();
  assert.equal(calls.length, 3, 'cached');
  t = 61_000;
  await ex.get();
  assert.equal(calls.length, 6, 'read again after a minute');
});

test('the answer: totals of the match and pages of 50', () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ tx: `ab${String(i).padStart(4, '0')}`, ok: true, time: '2026-12-08T10:00:00.000Z', from: BUYER, to: SELLER, asset: 'CCD', amount: '1', fee_ccd: '0.5', kind: 'payment' }));
  const a = explorerAnswer({ network: MAINNET, sponsor: SPONSOR, read_at: 'x', partial: false, rows }, { page: 3 });
  assert.deepEqual([a.total, a.succeeded, a.fees_ccd, a.page, a.pages, a.items.length], [120, 120, 60, 3, 3, 20]);
  assert.equal(explorerAnswer({ network: MAINNET, sponsor: SPONSOR, rows }, { page: 99 }).page, 3, 'clamped');
});

test('GET /transactions (page, search form, links) and /transactions.json', async () => {
  const proxyFetch = async () => ({ ok: true, json: async () => ({ transactions: TXS }) });
  const explorer = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: proxyFetch });
  const quiet = { log() {}, warn() {}, error() {} };
  const server = createApp({ network: MAINNET, sponsor: SPONSOR, sponsorSigner: null, node: {}, log: quiet, explorer });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/transactions`).then(async (r) => [r.status, await r.text()]);
    assert.equal(page[0], 200);
    assert.match(page[1], /<input type="search" name="q"/);
    assert.match(page[1], /Concordium Mainnet/);
    assert.match(page[1], /https:\/\/ccdexplorer\.io\/mainnet\/transaction\/c121869ae976769c01cd362da147869b85828bc5c70e5b1df61f6845976c06bf/);
    assert.match(page[1], /href="\/transactions\?q=3h7BKArA3F2/);
    assert.match(page[1], /Testnet transactions/);
    assert.match(page[1], /3 sponsored transactions/);
    const hit = await fetch(`${base}/transactions?q=EURR`).then((r) => r.text());
    assert.match(hit, /1 transaction match <b>EURR<\/b>/);
    const xss = await fetch(`${base}/transactions?q=${encodeURIComponent('<script>x</script>')}`).then((r) => r.text());
    assert.doesNotMatch(xss, /<script>x<\/script>/);
    const j = await fetch(`${base}/transactions.json?q=${BUYER}`).then((r) => r.json());
    assert.deepEqual([j.total, j.items.length, j.network], [3, 3, MAINNET]);
  } finally {
    server.close();
  }
});

test('the chain cannot be read: 503 with a message, never a crash', async () => {
  const explorer = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: false, status: 502 }) });
  const server = createApp({ network: MAINNET, sponsor: SPONSOR, sponsorSigner: null, node: {}, log: { log() {}, warn() {}, error() {} }, explorer });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/transactions`);
    assert.equal(r.status, 503);
    assert.match(await r.text(), /could not be read just now/);
    assert.equal((await fetch(`${base}/transactions.json`)).status, 503);
  } finally {
    server.close();
  }
});
