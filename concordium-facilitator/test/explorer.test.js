// The transactions pages (src/explorer.js, src/explorer-page.js, GET /transactions, /transactions.json and
// /transactions/<hash>): every transaction the sponsor paid the fee for, paged from the wallet proxy; a search by hash,
// account, token, kind or date; the kind from the memo; Fizzl's own accounts by name, outside payers marked; one
// transaction's page with its memo, receipt fingerprint and the payee's identity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExplorer, createMemoReader, createTokenReader, explorerAnswer, explorerRow, findTx, kindOf, memoText, search, whoIs } from '../src/explorer.js';
import { cborText, paymentLine, refundLine } from '../src/memo-line.js';
import { createApp } from '../src/app.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const AGENT = '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G'; // Fizzl's procurement agent
const PAY = '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG'; // Fizzl Pay (paid into; sends refunds)
const LTP = '38ZJQYUNKgMph9j1pRtVudDcX9vaEp96Jv3hjZcvw97yRiCsJv'; // an outside buyer
const FP = 'x402r:40ed353ed3af345af48b5d3585691c196ae80c372a48082adb4ad2ea9878b38c';
const hex = (b) => Buffer.from(b).toString('hex');
const PAY_MEMO = hex(cborText(paymentLine(FP, 'https://buy.fizzl.eu/v1/pay?url=x')));
const CHECKOUT_MEMO = hex(cborText(paymentLine(FP, 'https://checkout.fizzl.eu/c/abc')));
const REFUND_MEMO = hex(cborText(refundLine(FP.replace('x402r', 'x402refund'))));
// A PLT memo: CBOR tag 24 around a byte string that holds the same CBOR text.
const inner = cborText(paymentLine(FP, 'https://checkout.fizzl.eu/c/abc'));
const PLT_MEMO = hex(Buffer.concat([Buffer.from([0xd8, 0x18, 0x58, inner.length]), inner]));

const WHO = whoIs({ sponsor: SPONSOR, accounts: [{ role: 'Fizzl Pay (paid into; sends refunds)', address: PAY }], agents: [{ role: 'procurement agent', address: AGENT }], own: [AGENT, PAY] });

// As the mainnet wallet proxy listed the sponsor's transactions on 8 Dec 2026.
const ccd = (id, hash, from, to, micro, time, { outcome = 'success', sponsor = SPONSOR, memo = PAY_MEMO } = {}) => ({
  id, blockTime: time, transactionHash: hash, origin: { type: 'account', address: from },
  ...(sponsor ? { sponsor: { cost: '8107818', sponsor } } : {}),
  details: { description: 'Transfer with a memo', outcome, type: 'transfer', transferAmount: micro, transferSource: from, transferDestination: to, events: [], ...(memo ? { memo } : {}) },
});
const plt = (id, hash, from, to, time) => ({
  id, blockTime: time, transactionHash: hash, origin: { type: 'account', address: from }, sponsor: { cost: '9000000', sponsor: SPONSOR },
  details: { description: 'Token update', outcome: 'success', type: 'tokenUpdate', events: [`Transferred 1.5 EURR from ${from} to ${to}`], memo: PLT_MEMO },
});
const write = (id, hash, from, time) => ({
  id, blockTime: time, transactionHash: hash, origin: { type: 'account', address: from }, sponsor: { cost: '7000000', sponsor: SPONSOR },
  details: { description: 'Update contract', outcome: 'success', type: 'update', events: [] },
});
const H1 = 'c121869ae976769c01cd362da147869b85828bc5c70e5b1df61f6845976c06bf';
const TXS = [
  ccd(9, H1, AGENT, PAY, '24000000', 1796732630.55),
  plt(8, 'aa00000000000000000000000000000000000000000000000000000000000001', LTP, PAY, 1796714709.8),
  write(7, 'bb00000000000000000000000000000000000000000000000000000000000002', AGENT, 1796696721.6),
  ccd(6, 'cc00000000000000000000000000000000000000000000000000000000000003', LTP, PAY, '1000000', 1796600000, { outcome: 'reject', memo: CHECKOUT_MEMO }),
  ccd(5, 'dd00000000000000000000000000000000000000000000000000000000000004', PAY, LTP, '5000000', 1796500000, { memo: REFUND_MEMO }),
  ccd(4, 'ee00000000000000000000000000000000000000000000000000000000000005', PAY, AGENT, '5000000', 1796400000, { sponsor: null }), // not sponsored
];
const ROWS = TXS.map((t) => explorerRow(t, SPONSOR, WHO)).filter(Boolean);

test('memos read as text (CCD and PLT), and the kind of payment from them', () => {
  assert.equal(memoText(PAY_MEMO), paymentLine(FP, 'https://buy.fizzl.eu/v1/pay?url=x'));
  assert.equal(memoText(PLT_MEMO), paymentLine(FP, 'https://checkout.fizzl.eu/c/abc'));
  assert.equal(memoText('zz'), null);
  assert.equal(kindOf(memoText(PAY_MEMO)), 'Fizzl Pay');
  assert.equal(kindOf(memoText(CHECKOUT_MEMO)), 'Fizzl Checkout');
  assert.equal(kindOf(memoText(REFUND_MEMO)), 'Refund');
  assert.equal(kindOf(FP), 'x402 payment', 'an old memo: the fingerprint alone');
  assert.equal(kindOf(null), 'Transfer');
});

test('rows: kind, memo, receipt, names, outside; other sponsored transactions by kind; unsponsored left out', () => {
  assert.equal(ROWS.length, 5);
  const [a, b, c, d, e] = ROWS;
  assert.deepEqual([a.kind, a.asset, a.amount, a.fee_ccd, a.receipt], ['Fizzl Pay', 'CCD', '24', '8.107818', FP]);
  assert.deepEqual([a.from_name, a.to_name, a.outside], ['Fizzl procurement agent', 'Fizzl Pay', false]);
  assert.deepEqual([b.kind, b.asset, b.amount, b.outside, b.from_name], ['Fizzl Checkout', 'EURR', '1.5', true, null]);
  assert.equal(c.kind, 'Update contract');
  assert.equal(d.ok, false);
  assert.deepEqual([e.kind, e.outside], ['Refund', false]);
  assert.equal(WHO.labels.get(SPONSOR), 'Fizzl sponsor');
});

test('search: hash prefix, account (payer or payee), token, kind, name, date', () => {
  assert.deepEqual(search(ROWS, 'c121869a').map((r) => r.tx.slice(0, 4)), ['c121']);
  assert.equal(search(ROWS, '  ').length, 5);
  assert.deepEqual(search(ROWS, LTP).map((r) => r.tx.slice(0, 2)), ['aa', 'cc', 'dd']);
  assert.deepEqual(search(ROWS, '3h5FxEBUs4').map((r) => r.tx.slice(0, 2)), ['c1', 'aa', 'cc', 'dd']);
  assert.deepEqual(search(ROWS, 'eurr').map((r) => r.asset), ['EURR']);
  assert.deepEqual(search(ROWS, 'refund').map((r) => r.tx.slice(0, 2)), ['dd']);
  assert.deepEqual(search(ROWS, 'procurement').map((r) => r.tx.slice(0, 2)), ['c1', 'bb']);
  assert.equal(search(ROWS, '2026-12-08').length, 3);
  assert.equal(search(ROWS, '2026-12').length, 5);
  assert.deepEqual(search(ROWS, 'ffffffffffffff'), [], 'a long hash that is not ours finds nothing');
});

test('the explorer pages through the wallet proxy until a short page, and caches', async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const from = new URL(url).searchParams.get('from');
    const list = !from ? TXS.slice(0, 2) : from === '8' ? TXS.slice(2, 4) : from === '6' ? TXS.slice(4, 5) : [];
    return { ok: true, json: async () => ({ transactions: list }) };
  };
  let t = 0;
  const ex = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch, pageSize: 2, now: () => t, who: WHO, tokens: null });
  const d = await ex.get();
  assert.equal(calls.length, 3, 'pages until a short one, each from the last id of the one before');
  assert.match(calls[0], /accTransactions\/4HxS.*limit=2&order=descending$/);
  assert.match(calls[1], /&from=8$/);
  assert.match(calls[2], /&from=6$/);
  assert.equal(d.rows.length, 5);
  assert.equal(d.partial, false);
  await ex.get();
  assert.equal(calls.length, 3, 'cached');
  t = 61_000;
  await ex.get();
  assert.equal(calls.length, 6, 'read again after a minute');
});

test('the answer: totals, outside only (refunds never count as outside), pages of 50, one by hash', () => {
  const data = { network: MAINNET, sponsor: SPONSOR, read_at: 'x', partial: false, rows: ROWS };
  const all = explorerAnswer(data, {});
  assert.deepEqual([all.total, all.succeeded, all.outside_count], [5, 4, 1]);
  const out = explorerAnswer(data, { outside: true });
  assert.deepEqual([out.total, out.items.map((r) => r.tx.slice(0, 2))], [2, ['aa', 'cc']]);
  const many = Array.from({ length: 120 }, (_, i) => ({ ...ROWS[0], tx: `ab${String(i).padStart(4, '0')}` }));
  const a = explorerAnswer({ ...data, rows: many }, { page: 3 });
  assert.deepEqual([a.total, a.page, a.pages, a.items.length], [120, 3, 3, 20]);
  assert.equal(explorerAnswer({ ...data, rows: many }, { page: 99 }).page, 3, 'clamped');
  assert.equal(findTx(data, H1.toUpperCase())?.kind, 'Fizzl Pay');
  assert.equal(findTx(data, 'abc'), null);
});

async function serve(explorer, extra = {}) {
  const quiet = { log() {}, warn() {}, error() {} };
  const server = createApp({ network: MAINNET, sponsor: SPONSOR, sponsorSigner: null, node: {}, log: quiet, explorer, ...extra });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test('GET /transactions: search form, kinds, names, outside switch, links; /transactions.json', async () => {
  const explorer = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: true, json: async () => ({ transactions: TXS }) }), who: WHO });
  const { base, close } = await serve(explorer);
  try {
    const [status, page] = await fetch(`${base}/transactions`).then(async (r) => [r.status, await r.text()]);
    assert.equal(status, 200);
    assert.match(page, /<input type="search" name="q"/);
    assert.match(page, /Concordium Mainnet/);
    assert.match(page, /<span class="kind">Fizzl Pay<\/span>/);
    assert.match(page, /<span class="kind refund">Refund<\/span>/);
    assert.match(page, /Fizzl procurement agent/);
    assert.match(page, /class="tag out"/);
    assert.match(page, new RegExp(`href="/transactions/${H1}"`));
    assert.match(page, /href="\/transactions\?q=3h7BKArA3F2/);
    assert.match(page, /Only from outside Fizzl \(1\)/);
    assert.match(page, /Testnet transactions/);
    const out = await fetch(`${base}/transactions?who=outside`).then((r) => r.text());
    assert.match(out, /2 sponsored transactions from outside Fizzl|1 sponsored transactions from outside Fizzl/);
    assert.doesNotMatch(out, /Fizzl procurement agent<\/span> <a/);
    const hit = await fetch(`${base}/transactions?q=EURR`).then((r) => r.text());
    assert.match(hit, /1 transaction match <b>EURR<\/b>/);
    const xss = await fetch(`${base}/transactions?q=${encodeURIComponent('<script>x</script>')}`).then((r) => r.text());
    assert.doesNotMatch(xss, /<script>x<\/script>/);
    const j = await fetch(`${base}/transactions.json?q=${LTP}`).then((r) => r.json());
    assert.deepEqual([j.total, j.items.length, j.network, j.items[0].kind], [3, 3, MAINNET, 'Fizzl Checkout']);
    // The same page under the names other feeds use (Agent OS's reconcileFacilitatorTransactions reads these).
    assert.equal(j.transactions.length, 3);
    assert.deepEqual(j.transactions[0], {
      txHash: j.items[0].tx, payTo: PAY, payer: LTP, timestamp: j.items[0].time, network: MAINNET, asset: 'EURR', amount: '1.5',
      ok: true, kind: 'Fizzl Checkout', memo: j.items[0].memo, receipt: FP, url: `${base.replace('http:', 'https:')}/transactions/${j.items[0].tx}`, // https unless the proxy says http, as /supported
    });
    // As Agent OS matches: by txHash, or by a digest inside the memo, optionally with payTo.
    const byHash = j.transactions.find((t) => t.txHash === j.items[0].tx.toLowerCase());
    const byMemo = j.transactions.find((t) => t.memo && t.memo.toLowerCase().includes(FP.slice(6, 30)) && t.payTo === PAY);
    assert.ok(byHash && byMemo);
  } finally { close(); }
});

test('GET /transactions/<hash>: memo, receipt, payee identity; 404 for one that is not ours', async () => {
  const explorer = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: true, json: async () => ({ transactions: TXS }) }), who: WHO });
  const asked = [];
  const identity = { check: async ({ payTo }) => { asked.push(payTo); return { outcome: 'identity-backed', credential: { provider: 'Notabene', validTo: '202811', expired: false } }; } };
  const { base, close } = await serve(explorer, { identity });
  try {
    const [status, page] = await fetch(`${base}/transactions/${H1}`).then(async (r) => [r.status, await r.text()]);
    assert.equal(status, 200);
    assert.match(page, /<h1>Fizzl Pay/);
    assert.match(page, /&quot;Fizzl Pay&quot;: &quot;x402 payment&quot;/);
    assert.match(page, new RegExp(FP));
    assert.match(page, /Verified<\/span> by identity provider <b>Notabene<\/b>, valid until 2028-11/);
    assert.match(page, new RegExp(`https://ccdexplorer.io/mainnet/transaction/${H1}`));
    assert.deepEqual(asked, [PAY]);
    const miss = await fetch(`${base}/transactions/${'f'.repeat(64)}`);
    assert.equal(miss.status, 404);
    assert.match(await miss.text(), /look it up on CCDExplorer/);
    const odd = await fetch(`${base}/transactions/${encodeURIComponent('<b>x')}`);
    assert.equal(odd.status, 404);
    assert.doesNotMatch(await odd.text(), /<b>x/);
  } finally { close(); }
});

test('the chain cannot be read: 503 with a message, never a crash', async () => {
  const explorer = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: false, status: 502 }) });
  const { base, close } = await serve(explorer);
  try {
    const r = await fetch(`${base}/transactions`);
    assert.equal(r.status, 503);
    assert.match(await r.text(), /could not be read just now/);
    assert.equal((await fetch(`${base}/transactions.json`)).status, 503);
    assert.equal((await fetch(`${base}/transactions/${H1}`)).status, 503);
  } finally { close(); }
});

test('memos the wallet proxy leaves out come from CCDScan, in batches, each read once', async () => {
  const bare = { ...TXS[0], details: { ...TXS[0].details } };
  delete bare.details.memo; // as the mainnet wallet proxy lists it on 8 Dec 2026
  const plain = ccd(3, 'ff00000000000000000000000000000000000000000000000000000000000006', AGENT, PAY, '1000000', 1796300000, { memo: null });
  plain.details.description = 'Transfer'; // no memo on chain: never asked
  const asked = [];
  const memos = async (hashes) => { asked.push(hashes); return new Map([[H1, PAY_MEMO]]); };
  let t = 0;
  const ex = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: true, json: async () => ({ transactions: [bare, plain] }) }), who: WHO, memos, now: () => t });
  const d = await ex.get();
  assert.deepEqual(asked, [[H1]]);
  assert.deepEqual([d.rows[0].kind, d.rows[0].receipt, d.rows[1].kind], ['Fizzl Pay', FP, 'Transfer']);
  assert.equal('memo_unread' in d.rows[0], false);
  t = 61_000;
  await ex.get();
  assert.equal(asked.length, 1, 'a memo is read once');

  // The reader: one GraphQL request per batch, a CCD memo or a PLT memo, a failed batch left out.
  const bodies = [];
  const gql = async (url, init) => {
    const q = JSON.parse(init.body).query;
    bodies.push(q);
    if (q.includes('"' + 'b'.repeat(64))) return { ok: false, status: 500 };
    return { ok: true, json: async () => ({ data: { t0: { result: { events: { nodes: [{}, { rawHex: PAY_MEMO.toUpperCase() }] } } }, t1: { result: { events: { nodes: [{ event: { memo: { bytes: PLT_MEMO } } }] } } } } }) };
  };
  const read = createMemoReader({ url: 'https://scan.example/graphql', fetch: gql, batch: 2 });
  const got = await read([H1, 'a'.repeat(64), 'b'.repeat(64), 'not a hash']);
  assert.equal(bodies.length, 2, 'two batches, the bad hash dropped');
  assert.match(bodies[0], /t0: transactionByTransactionHash\(transactionHash: "c121/);
  assert.deepEqual([...got.entries()], [[H1, PAY_MEMO], ['a'.repeat(64), PLT_MEMO]]);
});

test('PLT payments the wallet proxy leaves out come from CCDScan, page by page, and are read once', async () => {
  // CCDScan's account list for the sponsor: newest first, 2 a page. Page 1: a VCHF payment (with a Checkout memo) and
  // a CCD transfer the proxy already has; page 2: a rejected token update and a token update another sponsor paid.
  const node = (hash, type, extra = {}) => ({ transaction: { transactionHash: hash, ccdCost: '9839412', block: { blockSlotTime: '2026-12-06T11:59:54.604+00:00' }, senderAccountAddress: { asString: LTP }, sponsorAccountAddress: { asString: SPONSOR }, transactionType: { accountTransactionType: type }, result: { __typename: 'Success', events: { nodes: [] } }, ...extra } });
  const vchf = node('a1'.repeat(32), 'TOKEN_UPDATE', { result: { __typename: 'Success', events: { nodes: [{ tokenId: 'VCHF', event: { from: { address: { asString: LTP } }, to: { address: { asString: PAY } }, amount: { value: '1500000', decimals: '6' }, memo: { bytes: CHECKOUT_MEMO } } }] } } });
  const pages = [
    { nodes: [vchf, node(H1, 'SIMPLE_TRANSFER_WITH_MEMO')], pageInfo: { hasNextPage: true, endCursor: 'c2' } },
    { nodes: [node('b2'.repeat(32), 'TOKEN_UPDATE', { result: { __typename: 'Rejected' } }), node('c3'.repeat(32), 'TOKEN_UPDATE', { sponsorAccountAddress: { asString: '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3' } })], pageInfo: { hasNextPage: false } },
  ];
  const asked = [];
  const scan = async (url, init) => {
    const q = JSON.parse(init.body).query;
    asked.push(q.includes('after: "c2"') ? 2 : 1);
    return { ok: true, json: async () => ({ data: { accountByAddress: { transactions: pages[q.includes('after: "c2"') ? 1 : 0] } } }) };
  };
  const reader = createTokenReader({ url: 'https://scan.example/graphql', sponsor: SPONSOR, fetch: scan, pageSize: 2 });
  const seen = new Set();
  const got = await reader(seen);
  assert.deepEqual(asked, [1, 2], 'both pages on the first read');
  assert.deepEqual(got.map((r) => [r.tx.slice(0, 2), r.asset, r.amount, r.ok, r.fee_ccd]), [['a1', 'VCHF', '1.5', true, '9.839412'], ['b2', null, null, false, '9.839412']], 'only our token updates; the other sponsor\'s is left out');
  assert.equal(seen.size, 4);
  asked.length = 0;
  assert.deepEqual(await reader(seen), [], 'nothing new');
  assert.deepEqual(asked, [1], 'stops at the first page it already knows');

  // A failed read remembers nothing, so the next read starts over.
  const broken = createTokenReader({ url: 'https://scan.example/graphql', sponsor: SPONSOR, fetch: async () => ({ ok: false, status: 502 }) });
  const none = new Set();
  await assert.rejects(broken(none));
  assert.equal(none.size, 0);

  // In the explorer: merged with the proxy's rows, newest first, with kind and names; the proxy's own rows kept once.
  const ex2 = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: true, json: async () => ({ transactions: TXS }) }), who: WHO, tokens: createTokenReader({ url: 'https://scan.example/graphql', sponsor: SPONSOR, fetch: scan, pageSize: 2 }) });
  const d = await ex2.get();
  const v = d.rows.find((r) => r.tx === 'a1'.repeat(32));
  assert.deepEqual([d.rows.length, v.kind, v.asset, v.amount, v.from_name, v.to_name, v.outside, v.receipt], [7, 'Fizzl Checkout', 'VCHF', '1.5', null, 'Fizzl Pay', true, FP]);
  assert.equal(d.rows.find((r) => r.tx === 'b2'.repeat(32)).kind, 'Token update');
  assert.ok(d.rows.every((r, i) => i === 0 || String(d.rows[i - 1].time) >= String(r.time)), 'newest first');
  assert.equal(d.rows.filter((r) => r.tx === H1).length, 1, 'a transaction both sources list appears once');
});
