// Fizzl Checkout (checkout/): signed pay links, euro prices at the chain's rate, the seller's and the buyer's pages,
// the same link as an x402 endpoint for agents, and a payment settled through the facilitator.
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { buyerChallengeFor, factsOf } from '../src/proof.js';
import { ccdForEuro, amountsFor, microCcdPerEuro, normalise, readCheckout, requirementsFor, signCheckout, statementsFor } from '../checkout/checkout.js';
import { createCheckoutRoutes, withCheckout } from '../checkout/routes.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SECRET = 'test-secret-0123456789abcdef';
const SELLER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const BUYER = '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ';
const quiet = { info() {}, error() {} };

function sponsorAccount() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const key = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  return { address: AccountAddress.fromBuffer(Buffer.alloc(32, 7)).address, signer: buildBasicAccountSigner(key) };
}
const fixedRate = (...perEuro) => ({ rates: async () => perEuro });

test('a link carries its checkout, signed: changed or foreign links are not found', () => {
  const c = normalise({ title: '  Bottle of  Rioja ', payTo: SELLER, price: '12,5', currency: 'eur', facts: ['adult', 'adult'] });
  assert.deepEqual(c, { title: 'Bottle of Rioja', to: SELLER, facts: ['adult'], eur: 1250 });
  const id = signCheckout(SECRET, TESTNET, c);
  assert.equal(readCheckout(SECRET, TESTNET, id).eur, 1250);
  assert.ok(id.length < 130, `a short link (${id.length} characters): a long one was cut in an X message`);
  const [data, mac] = id.split('.');
  const bytes = Buffer.from(data, 'base64url');
  bytes[35] = 1; // the price's first varint byte: 1 cent
  assert.throws(() => readCheckout(SECRET, TESTNET, `${bytes.toString('base64url')}.${mac}`), { status: 404 }, 'a changed price is refused');
  assert.throws(() => readCheckout(SECRET, TESTNET, id.slice(0, -10)), { status: 404 }, 'a link cut short is refused');
  // The first links (JSON, 27-character signature) still read.
  const v1data = Buffer.from(JSON.stringify({ v: 1, net: TESTNET, title: 'Old', to: SELLER, ccd: '5', facts: [] })).toString('base64url');
  const v1 = `${v1data}.${createHmac('sha256', SECRET).update(v1data).digest('base64url').slice(0, 27)}`;
  assert.deepEqual(readCheckout(SECRET, TESTNET, v1), { v: 1, net: TESTNET, title: 'Old', to: SELLER, ccd: '5', facts: [] });
  const ccd = readCheckout(SECRET, TESTNET, signCheckout(SECRET, TESTNET, normalise({ title: 'Wijn €5 – ü', payTo: SELLER, price: '1000000', currency: 'CCD', facts: ['outside-embargo', 'adult'] })));
  assert.deepEqual(ccd, { v: 2, net: TESTNET, title: 'Wijn €5 – ü', to: SELLER, ccd: '1000000000000', facts: ['adult', 'outside-embargo'] });
  assert.throws(() => readCheckout('another-secret-0123456789', TESTNET, id), { status: 404 }, 'another service\'s link');
  assert.throws(() => readCheckout(SECRET, MAINNET, id), { status: 404 }, 'a testnet link on mainnet');
  assert.throws(() => readCheckout(SECRET, TESTNET, 'nonsense'), { status: 404 });
});

test('what a seller may ask: title, account, price, facts', () => {
  const ok = { title: 'x', payTo: SELLER, price: '1' };
  assert.equal(normalise({ ...ok, currency: 'CCD', price: '25.5' }).ccd, '25500000');
  assert.throws(() => normalise({ ...ok, title: '' }), /title/);
  assert.throws(() => normalise({ ...ok, title: 'x'.repeat(81) }), /at most 80/);
  assert.throws(() => normalise({ ...ok, payTo: 'abc' }), /payTo/);
  assert.throws(() => normalise({ ...ok, price: '0' }), /price/);
  assert.throws(() => normalise({ ...ok, price: '1.234' }), /price/);
  assert.throws(() => normalise({ ...ok, currency: 'CCD', price: '0.001' }), /price/);
  assert.throws(() => normalise({ ...ok, currency: 'USD' }), /currency/);
  assert.throws(() => normalise({ ...ok, facts: ['rich'] }), /facts/);
  assert.throws(() => normalise({ ...ok, facts: ['eu-residence', 'outside-embargo'] }), /embargo/);
});

test('euro prices in CCD at the chain\'s rate, the last two rates accepted', async () => {
  assert.equal(microCcdPerEuro({ microGTUPerEuro: { numerator: 1000000000, denominator: 3 } }), 1e9 / 3);
  assert.equal(microCcdPerEuro({}), null);
  const perEuro = 400_000_000; // 400 CCD a euro
  assert.equal(ccdForEuro(1250, perEuro), '5000000000', '€12.50: 5,000 CCD');
  assert.equal(ccdForEuro(1, perEuro), '4000000', '1 cent: 4 CCD (0.01 CCD steps under 10 CCD)');
  assert.equal(ccdForEuro(1, 333_333_333.3), '3340000', 'rounded up, never down');
  assert.equal(ccdForEuro(1000, 333_333_333.3), '3334000000', 'whole CCD from 10 CCD');
  assert.deepEqual(await amountsFor({ eur: 100 }, fixedRate(400_000_000, 300_000_000)), ['400000000', '300000000']);
  assert.deepEqual(await amountsFor({ eur: 100 }, fixedRate()), [], 'no rate, no euro price');
  assert.deepEqual(await amountsFor({ ccd: '25000000' }, fixedRate()), ['25000000'], 'a CCD price needs no rate');
});

test('the facts a checkout asks are the facts the wallet\'s statements prove', async () => {
  for (const facts of [['adult'], ['adult', 'eu-nationality', 'eu-residence', 'id-document-valid'], ['adult', 'outside-embargo']]) {
    const [s] = await statementsFor(facts);
    assert.deepEqual(factsOf(s.statement), [...facts].sort());
  }
});

async function serve({ node: nodeOver = {}, rate = fixedRate(400_000_000), fetchImpl, rememberDays = null } = {}) {
  const sponsor = sponsorAccount();
  const node = { accountInfo: async (a) => (a === SELLER || a === BUYER ? { accountAmount: 0n } : null), ...nodeOver };
  const app = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node, log: quiet });
  withCheckout(app, { network: TESTNET, sponsor: sponsor.address, node, secret: SECRET, rate, walletConnect: '0123456789abcdef0123456789abcdef', fetchImpl, rememberDays });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { base, post, sponsor, close: () => new Promise((r) => app.close(r)) };
}

test('the seller makes a link; a person gets the pay page, an agent gets x402', async () => {
  const s = await serve();
  try {
    const home = await fetch(`${s.base}/checkout`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /Make pay link/);
    assert.match(html, /<section id="about" class="card">[\s\S]*A pay link on Concordium[\s\S]*fizzl\.eu\/checkout/, 'readable without JavaScript');
    assert.match(html, /rel="manifest" href="\/checkout\/manifest.webmanifest"/);
    for (const p of ['/checkout/manifest.webmanifest', '/checkout/sw.js', '/checkout/icon-192.png', '/checkout/concordium.js']) assert.equal((await fetch(`${s.base}${p}`)).status, 200, p);

    assert.equal((await s.post('/checkout/new', { title: 'Wine', payTo: '4'.repeat(50), price: '5' })).status, 400, 'an account that does not exist');
    const made = await (await s.post('/checkout/new', { title: 'Wine <b>"$&"</b>', payTo: SELLER, price: '12.50', currency: 'EUR', facts: ['adult'] })).json();
    assert.match(made.url, /\/c\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{16}$/);
    const path = new URL(made.url).pathname;

    const page = await fetch(`${s.base}${path}`, { headers: { accept: 'text/html,application/xhtml+xml' } });
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.match(text, /<title>Wine &lt;b&gt;&quot;\$&amp;&quot;&lt;\/b&gt; · Fizzl Checkout<\/title>/, 'the title is escaped, "$&" kept as text');
    assert.match(text, /<meta property="og:title" content="Wine &lt;b&gt;&quot;\$&amp;&quot;&lt;\/b&gt; · Fizzl Checkout">/, 'and in what a chat shows of the link');
    assert.ok(!text.includes('<b>"$&"</b>'), 'no raw markup from the seller');
    const odd = await (await s.post('/checkout/new', { title: '__TITLE__ \\x', payTo: SELLER, price: '5' })).json();
    const oddText = await (await fetch(`${s.base}${new URL(odd.url).pathname}`, { headers: { accept: 'text/html' } })).text();
    assert.ok(oddText.includes('"title":"__TITLE__ \\\\x"'), 'a title that looks like a placeholder stays text in the script too');
    assert.match(text, /"mode":"buyer"/);
    assert.match(text, /"words":"18 or older"/);

    const agent = await fetch(`${s.base}${path}`, { headers: { accept: 'application/json' } });
    assert.equal(agent.status, 402);
    const body = await agent.json();
    assert.deepEqual(JSON.parse(Buffer.from(agent.headers.get('payment-required'), 'base64')), body);
    const [r] = body.accepts;
    assert.equal(r.network, TESTNET);
    assert.equal(r.asset, 'CCD');
    assert.equal(r.amount, '5000000000', '€12.50 at 400 CCD a euro');
    assert.equal(r.payTo, SELLER);
    assert.equal(r.extra.feePayer, s.sponsor.address);
    assert.deepEqual(r.extra.buyerProof, ['adult']);
    assert.match(r.extra.prepare, /\/prepare$/);
    assert.ok(body.extensions['concordium-buyer-proof'], 'how to prove it');
    assert.match(body.resource.description, /Wine.*18 or older/);

    const req = await (await fetch(`${s.base}/checkout/request?id=${encodeURIComponent(made.id)}&account=${BUYER}`)).json();
    assert.equal(req.challenge, buyerChallengeFor('testnet', BUYER));
    assert.deepEqual(factsOf(req.statements[0].statement), ['adult']);

    assert.equal((await fetch(`${s.base}/c/${made.id.slice(0, -2)}xx`, { headers: { accept: 'application/json' } })).status, 404, 'a changed link');
    const bad = await fetch(`${s.base}${path}`, { headers: { accept: 'application/json', 'payment-signature': 'not base64 json' } });
    assert.equal(bad.status, 402);
    assert.match((await bad.json()).error, /not base64 JSON/);
  } finally { await s.close(); }
});

test('no rate: the pay page says so, agents get 503', async () => {
  const s = await serve({ rate: fixedRate() });
  try {
    const made = await (await s.post('/checkout/new', { title: 'Tea', payTo: SELLER, price: '3' })).json();
    const path = new URL(made.url).pathname;
    assert.equal((await fetch(`${s.base}${path}`, { headers: { accept: 'application/json' } })).status, 503);
    assert.match(await (await fetch(`${s.base}${path}`, { headers: { accept: 'text/html' } })).text(), /"requirements":null/);
  } finally { await s.close(); }
});

test('a payment settles through the facilitator, at the amount the buyer was quoted', async () => {
  const calls = [];
  const settle = async (...args) => { calls.push(args); return { success: true, network: TESTNET, transaction: 'ab'.repeat(32), payer: BUYER, extensions: { 'concordium-buyer-proof': { status: 'verified', facts: ['adult'] } } }; };
  const handle = createCheckoutRoutes({ settle, network: TESTNET, sponsor: SELLER.replace('3HF', '4nk'), node: { accountInfo: async () => ({}) }, secret: SECRET, publicUrl: 'https://pay.example', rate: fixedRate(400_000_000, 300_000_000) });
  const id = signCheckout(SECRET, TESTNET, normalise({ title: 'Wine', payTo: SELLER, price: '1', facts: ['adult'] }));
  const call = (headers) => new Promise((resolve) => {
    const res = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; Object.assign(this.headers, h); }, end(b) { this.body = String(b ?? ''); resolve(this); } };
    handle({ method: 'GET', url: `/c/${id}`, headers: { accept: 'application/json', host: 'x', ...headers } }, res, `/c/${id}`);
  });
  const proof = { type: 'concordium-x402-buyer-proof', version: 1 };
  const header = (amount) => Buffer.from(JSON.stringify({ x402Version: 2, accepted: { amount }, payload: { submittedTransaction: { hash: 'ab'.repeat(32), ticket: 't' } }, extensions: { 'concordium-buyer-proof': proof } })).toString('base64');

  const ok = await call({ 'payment-signature': header('300000000') });
  assert.equal(ok.status, 200);
  const [requirements, payload, url, buyerFile] = calls[0];
  assert.equal(requirements.amount, '300000000', 'the rate before still counts for a quote made just before it changed');
  assert.deepEqual(requirements.extra.buyerProof, ['adult']);
  assert.equal(url, `https://pay.example/c/${id}`, 'the receipt names this link');
  assert.equal(payload.submittedTransaction.ticket, 't');
  assert.deepEqual(buyerFile, proof);
  const body = JSON.parse(ok.body);
  assert.equal(body.paid, true);
  assert.deepEqual(body.buyer.proved, ['adult']);
  assert.match(body.explorer, /ccdexplorer\.io\/testnet\/transaction\/abab/);

  // An agent pays with its owner's mandate, or with the owner's approval of this payment.
  assert.deepEqual(calls[0].slice(4), [null, null]);
  for (const [ext, want] of [[{ 'concordium-agent-mandate': { m: 1 } }, { m: 1 }], [{ 'agent-os-decision-receipt': { r: 1 } }, { type: 'agent-os-decision-receipt', approval: { r: 1 } }]]) {
    await call({ 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, accepted: { amount: '300000000' }, payload: {}, extensions: ext })).toString('base64') });
    assert.deepEqual(calls.pop().slice(3), [null, null, want]);
  }

  await call({ 'payment-signature': header('1') });
  assert.equal(calls[1][0].amount, '400000000', 'any other amount: settled against today\'s price (and refused there if it does not match)');
});

test('a link whose node does not answer: 503 with Retry-After and no new 402; the same payment works afterwards', async () => {
  let s = { success: false, errorReason: 'node_unavailable', errorMessage: 'try again with the same payment', network: TESTNET, transaction: '' };
  const handle = createCheckoutRoutes({ settle: async () => s, network: TESTNET, sponsor: SELLER.replace('3HF', '4nk'), node: { accountInfo: async () => ({}) }, secret: SECRET, publicUrl: 'https://pay.example', rate: fixedRate(400_000_000) });
  const id = signCheckout(SECRET, TESTNET, normalise({ title: 'Wine', payTo: SELLER, price: '1' }));
  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { amount: '400000000' }, payload: { submittedTransaction: { hash: 'ab'.repeat(32), ticket: 't' } } })).toString('base64');
  const pay = () => new Promise((resolve) => {
    const res = { status: 0, headers: {}, body: '', writeHead(c, h) { this.status = c; Object.assign(this.headers, h); }, end(b) { this.body = String(b ?? ''); resolve(this); } };
    handle({ method: 'GET', url: `/c/${id}`, headers: { accept: 'application/json', host: 'x', 'payment-signature': header } }, res, `/c/${id}`);
  });
  const down = await pay();
  assert.equal(down.status, 503);
  assert.equal(down.headers['retry-after'], '30');
  assert.equal(down.headers['payment-required'], undefined);
  assert.equal(down.headers['access-control-allow-origin'], '*', 'a page on another site can read it too');
  assert.match(down.headers['access-control-expose-headers'], /retry-after/);
  assert.deepEqual(JSON.parse(down.body), { x402Version: 2, error: 'node_unavailable', message: 'try again with the same payment' });
  // The other reasons that say nothing about the payment.
  for (const errorReason of ['buyer_proof_verifier_unavailable', 'mandate_unchecked', 'fee_credit_not_read']) {
    s = { ...s, errorReason };
    const r = await pay();
    assert.deepEqual([r.status, JSON.parse(r.body).error], [503, errorReason]);
  }
  s = { ...s, errorReason: 'insufficient_funds' };
  assert.equal((await pay()).status, 402, 'a refusal is still a 402');
  s = { success: true, network: TESTNET, transaction: 'ab'.repeat(32), payer: BUYER };
  assert.equal((await pay()).status, 200);
});

// The pay page after the wallet sent the money: it must ask again while the node is silent, not give up.
test('the pay page keeps asking on node_unavailable and keeps the buyer\'s proof', () => {
  const html = fs.readFileSync(new URL('../checkout/page.html', import.meta.url), 'utf8');
  const go = new RegExp(/if \(!r\.ok && !\/(.+?)\/i\.test\(last\)\) break;/.exec(html)[1], 'i');
  assert.ok(go.test('node_unavailable') && go.test('invalid_payload: the transaction is not finalized yet'));
  for (const r of ['buyer_proof_verifier_unavailable', 'mandate_unchecked', 'fee_credit_not_read']) assert.ok(go.test(r), r);
  assert.ok(!go.test('invalid_exact_amount_mismatch') && !go.test('mandate_unsupported'));
  assert.match(html, /const hash = await w\.send\([^\n]+\n\s+sent = true;/);
  assert.match(html, /\$\("payBtn"\)\.disabled = sent;/, 'no second payment with one more tap');
  assert.match(html, /if \(reuse && !\/unavailable\/\.test\(e\?\.body\?\.error/);
});

test('the seller\'s list: payments this sponsor paid to the link\'s account, from the chain', async () => {
  const sponsor = sponsorAccount();
  const tx = (hash, to, amount) => ({ transactionHash: hash, blockTime: 1795940000, sponsor: { sponsor: sponsor.address, cost: '6000000' }, details: { type: 'transferWithMemo', outcome: 'success', transferSource: BUYER, transferDestination: to, transferAmount: amount } });
  const fetchImpl = async (u) => ({ ok: true, json: async () => ({ transactions: [tx('aa', SELLER, '5000000000'), tx('bb', BUYER.replace('3ac', '3dt'), '1000')] }) });
  const handle = createCheckoutRoutes({ settle: async () => ({}), network: TESTNET, sponsor: sponsor.address, node: { accountInfo: async () => ({}) }, secret: SECRET, rate: fixedRate(), fetchImpl });
  const id = signCheckout(SECRET, TESTNET, normalise({ title: 'Wine', payTo: SELLER, price: '1', currency: 'CCD' }));
  const res = await new Promise((resolve) => {
    const r = { writeHead(s) { this.status = s; }, end(b) { this.body = JSON.parse(b); resolve(this); } };
    handle({ method: 'GET', url: `/checkout/payments?id=${id}`, headers: {} }, r, '/checkout/payments');
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.payments.map((p) => [p.tx, p.amount_ccd]), [['aa', '5000']]);
});

test('requirements for a checkout', () => {
  const r = requirementsFor({ to: SELLER, facts: [] }, { network: TESTNET, sponsor: 'S', prepareUrl: 'https://f/prepare', amount: 7 });
  assert.deepEqual(r, { scheme: 'exact', network: TESTNET, amount: '7', asset: 'CCD', payTo: SELLER, maxTimeoutSeconds: 300, extra: { feePayer: 'S', prepare: 'https://f/prepare' } });
});

test('on checkout.<domain> the root opens the app; elsewhere it stays the facilitator page', async () => {
  const s = await serve();
  const get = (host) => new Promise((resolve, reject) => {
    const u = new URL(s.base);
    http.get({ host: u.hostname, port: u.port, path: '/', headers: { host } }, (res) => { res.resume(); resolve([res.statusCode, res.headers.location]); }).on('error', reject);
  });
  try {
    assert.deepEqual(await get('checkout.fizzl.eu'), [302, '/checkout']);
    assert.equal((await get('ccd-facilitator.fizzl.eu'))[0], 200);
    assert.equal((await get('mycheckout.example'))[0], 200, 'only a host that starts with checkout.');
  } finally {
    await s.close();
  }
});

test('a node that cannot be asked: a new link gets 503 "node unavailable", not "no such account", and it is not cached', async () => {
  let down = true;
  const s = await serve({ node: { accountExists: async (a) => { if (down) throw Object.assign(new Error('the Concordium node could not be asked'), { unavailable: true }); return a === SELLER; } } });
  try {
    const body = { title: 'Test link', price: '1', currency: 'CCD', payTo: SELLER, facts: [] };
    const r = await s.post('/checkout/new', body);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('retry-after'), '60');
    const j = await r.json();
    assert.equal(j.error, 'node_unavailable');
    assert.match(j.message, /can't be reached just now/);
    assert.doesNotMatch(j.message, /no such account/);
    down = false;
    assert.equal((await s.post('/checkout/new', body)).status, 200);
    const other = await s.post('/checkout/new', { ...body, payTo: BUYER });
    assert.equal(other.status, 400);
    assert.match((await other.json()).message, /no such account/);
  } finally { await s.close(); }
});

test('the pay page offers "remember my proof" only when the facilitator remembers proofs, with its number of days', async () => {
  for (const days of [30, null]) {
    const s = await serve({ rememberDays: days });
    try {
      const made = await (await s.post('/checkout/new', { title: 'Wine', price: '1', currency: 'CCD', payTo: SELLER, facts: ['adult'] })).json();
      const html = await (await fetch(`${s.base}/c/${made.id}`, { headers: { accept: "text/html" } })).text();
      const shown = html.match(/"rememberDays":(\d+|null)/)?.[1];
      assert.equal(shown, String(days));
      assert.match(html, /id="bRememberRow" hidden/);
    } finally { await s.close(); }
  }
});

test('the till: its page, and /checkout/status says "paid" only once a payment to that link settled', async () => {
  const settle = async () => ({ success: true, network: TESTNET, transaction: 'cd'.repeat(32), payer: BUYER });
  const handle = createCheckoutRoutes({ settle, network: TESTNET, sponsor: SELLER.replace('3HF', '4nk'), node: { accountInfo: async () => ({}) }, secret: SECRET, publicUrl: 'https://pay.example', rate: fixedRate(400_000_000) });
  const call = (url, headers = {}) => new Promise((resolve) => {
    const res = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; Object.assign(this.headers, h); }, end(b) { this.body = String(b ?? ''); resolve(this); } };
    handle({ method: 'GET', url, headers: { host: 'x', ...headers } }, res, new URL(url, 'http://x').pathname);
  });
  const page = await call('/checkout/till');
  assert.equal(page.status, 200);
  assert.match(page.body, /"mode":"till"/);
  assert.match(page.body, /id="tillKeys"/);
  assert.match(page.body, /"perEuro":400000000/, 'the rate, for the other currency under the amount');
  assert.equal((await call('/checkout/kassa')).status, 200);

  const id = signCheckout(SECRET, TESTNET, normalise({ title: 'Coffee · 21:40:05', payTo: SELLER, price: '2.5', currency: 'EUR', facts: [] }));
  const other = signCheckout(SECRET, TESTNET, normalise({ title: 'Coffee · 21:41:10', payTo: SELLER, price: '2.5', currency: 'EUR', facts: [] }));
  const before = JSON.parse((await call(`/checkout/status?id=${id}`)).body);
  assert.deepEqual([before.paid, before.payments, before.payTo], [false, [], SELLER]);

  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { amount: '1000000000' }, payload: { submittedTransaction: { hash: 'cd'.repeat(32), ticket: 't' } } })).toString('base64');
  assert.equal((await call(`/c/${id}`, { accept: 'application/json', 'payment-signature': header })).status, 200);
  const after = JSON.parse((await call(`/checkout/status?id=${id}`)).body);
  assert.equal(after.paid, true);
  assert.equal(after.payments[0].tx, 'cd'.repeat(32));
  assert.equal(after.payments[0].from, BUYER);
  assert.match(after.payments[0].explorer, /ccdexplorer\.io\/testnet\/transaction\/cdcd/);
  // Another sale (another link) is not paid by it.
  assert.equal(JSON.parse((await call(`/checkout/status?id=${other}`)).body).paid, false);
  // A changed or foreign id is not found.
  assert.equal((await call(`/checkout/status?id=${id.slice(0, -2)}xx`)).status, 404);
});

test('the 402 of a pay link says where to make a proof for its own network', async () => {
  for (const [network, page] of [[TESTNET, 'role=buyer"'], [MAINNET, 'role=buyer&network=mainnet"']]) {
    const handle = createCheckoutRoutes({ settle: async () => ({}), network, sponsor: SELLER.replace('3HF', '4nk'), node: { accountInfo: async () => ({}) }, secret: SECRET, publicUrl: 'https://pay.example', rate: fixedRate(400_000_000) });
    const path = `/c/${signCheckout(SECRET, network, normalise({ title: 'Wine', payTo: SELLER, price: '1', facts: ['adult'] }))}`;
    const res = await new Promise((resolve) => {
      const r = { writeHead(s) { this.status = s; }, end(b) { this.body = String(b ?? ''); resolve(this); } };
      handle({ method: 'GET', url: path, headers: { accept: 'application/json', host: 'x' } }, r, path);
    });
    assert.equal(res.status, 402);
    assert.equal(res.body.split(page).length - 1, 2, network);
  }
});

test('Fizzl Pay tried with CCD: the page on mainnet, with the sponsor and Fizzl Pay\'s address; none on testnet', async () => {
  const routes = (network) => createCheckoutRoutes({ settle: async () => ({}), network, sponsor: SELLER.replace('3HF', '4nk'), node: { accountInfo: async () => ({}) }, secret: SECRET, walletConnect: '0123456789abcdef0123456789abcdef', rate: fixedRate(400_000_000) });
  const call = (handle, url) => new Promise((resolve) => {
    const res = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; Object.assign(this.headers, h); }, end(b) { this.body = String(b ?? ''); resolve(this); } };
    handle({ method: 'GET', url, headers: { host: 'x' } }, res, new URL(url, 'http://x').pathname);
  });
  const page = await call(routes(MAINNET), '/checkout/fizzl-pay');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.match(page.body, /"payUrl":"https:\/\/buy\.fizzl\.eu\/v1\/pay"/);
  assert.match(page.body, new RegExp(`"sponsor":"${SELLER.replace('3HF', '4nk')}"`), 'only the CCD option this facilitator sponsors is paid');
  assert.match(page.body, /ichimoku-signal\.fizzl\.eu\/signal\/BTC-USDT/);
  assert.doesNotMatch(page.body, /__FIZZLPAY__/);
  assert.match(page.body, /id="receipt"/, 'after paying: a receipt with both payments');
  assert.match(page.body, /basescan\.org\/tx\//);
  assert.equal((await call(routes(TESTNET), '/checkout/fizzl-pay')).status, 404, 'Fizzl Pay takes mainnet CCD only');
});

test('token links (4 Dec 2026): a price in a protocol-level token such as VCHF, its amount in the smallest unit', async () => {
  const c = normalise({ title: 'Swiss tea', payTo: SELLER, price: '2.5', currency: 'VCHF' }, { decimals: 6 });
  assert.deepEqual(c, { title: 'Swiss tea', to: SELLER, facts: [], token: 'VCHF', units: '2500000' });
  const id = signCheckout(SECRET, TESTNET, c);
  assert.deepEqual(readCheckout(SECRET, TESTNET, id), { v: 2, net: TESTNET, title: 'Swiss tea', to: SELLER, token: 'VCHF', units: '2500000', facts: [] });
  assert.deepEqual(await amountsFor(c, fixedRate()), ['2500000'], 'no rate needed');
  assert.equal(requirementsFor(c, { network: TESTNET, sponsor: 'x', amount: '2500000' }).asset, 'VCHF');
  assert.throws(() => normalise({ title: 'X', payTo: SELLER, price: '1.1234567', currency: 'VCHF' }, { decimals: 6 }), /an amount in VCHF/);
  assert.throws(() => normalise({ title: 'X', payTo: SELLER, price: '1', currency: 'VCHF' }), /no token VCHF/);
  assert.throws(() => normalise({ title: 'X', payTo: SELLER, price: '1', currency: 'V CHF' }, { decimals: 6 }), /EUR, CCD or a token id/);
  // An old CCD link is unchanged by the new flag.
  assert.equal(readCheckout(SECRET, TESTNET, signCheckout(SECRET, TESTNET, normalise({ title: 'Tea', payTo: SELLER, price: '3', currency: 'CCD' }))).ccd, '3000000');
});

test('token links through the routes: made with the node\'s decimals, quoted in the token, settled in it', async () => {
  const calls = [];
  const settle = async (...args) => { calls.push(args); return { success: true, network: TESTNET, transaction: 'cd'.repeat(32), payer: BUYER }; };
  const node = { accountInfo: async () => ({}), accountExists: async () => true, token: async (id) => (id === 'VCHF' ? { decimals: 6, paused: false } : null) };
  const handle = createCheckoutRoutes({ settle, network: TESTNET, sponsor: SELLER.replace('3HF', '4nk'), node, secret: SECRET, publicUrl: 'https://pay.example', rate: fixedRate() });
  const call = (method, path, { headers = {}, body = null } = {}) => new Promise((resolve) => {
    const res = { status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; Object.assign(this.headers, h); }, end(b) { this.body = String(b ?? ''); resolve(this); } };
    const req = Object.assign(new EventEmitter(), { method, url: path, headers: { host: 'x', ...headers } });
    handle(req, res, path);
    if (method === 'POST') { req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); }
  });
  const made = await call('POST', '/checkout/new', { body: { title: 'Swiss tea', payTo: SELLER, price: '2.5', currency: 'VCHF' } });
  assert.equal(made.status, 200, made.body);
  const link = JSON.parse(made.body);
  assert.deepEqual([link.token, link.units, link.decimals, link.price], ['VCHF', '2500000', 6, '2.5 VCHF']);
  const unknown = await call('POST', '/checkout/new', { body: { title: 'X', payTo: SELLER, price: '1', currency: 'NOPE' } });
  assert.equal(unknown.status, 400);
  assert.match(JSON.parse(unknown.body).message, /no token NOPE on Concordium testnet/);

  const path = `/c/${link.id}`;
  const quote = await call('GET', path, { headers: { accept: 'application/json' } });
  assert.equal(quote.status, 402);
  const body = JSON.parse(quote.body);
  assert.deepEqual([body.accepts[0].asset, body.accepts[0].amount], ['VCHF', '2500000']);
  assert.match(body.resource.description, /2\.5 VCHF/);
  const page = await call('GET', path, { headers: { accept: 'text/html' } });
  assert.match(page.body, /"price":"2\.5 VCHF"/);
  assert.match(page.body, /"token":"VCHF"/);

  const header = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { amount: '2500000' }, payload: { submittedTransaction: { hash: 'cd'.repeat(32), ticket: 't' } } })).toString('base64');
  const paid = await call('GET', path, { headers: { accept: 'application/json', 'payment-signature': header } });
  assert.equal(paid.status, 200, paid.body);
  assert.deepEqual([calls[0][0].asset, calls[0][0].amount], ['VCHF', '2500000']);
  const done = JSON.parse(paid.body);
  assert.deepEqual([done.amount, done.token, done.amount_ccd], ['2.5 VCHF', 'VCHF', undefined]);
});
