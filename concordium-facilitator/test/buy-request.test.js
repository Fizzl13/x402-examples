// The testnet buyer (scripts/testnet.js buy): what it sends to a seller, and what it refuses to pay before signing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AccountAddress, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { DEMO, MAX_HEADER, PREPARE, buyRequest, outcomeOf, payPrepared, purchase, shown, whyNotPay } from '../scripts/buy-request.js';
import { checkReceipt } from '../src/receipt.js';
import { transferOf } from '../src/scheme.js';
import { memoText, preparePayment, verifySubmitted } from '../src/sponsor-first.js';

test('without inputs: a GET on the demo seller, at most 1 CCD', () => {
  assert.deepEqual(buyRequest({}), { url: DEMO, init: {}, maxAmount: 1_000_000n, prepare: false, proof: null });
  assert.deepEqual(buyRequest({ DEMO_URL: ' ', BUY_BODY: '', MAX_AMOUNT: '', BUY_PROOF: ' ' }), buyRequest({}));
});

test('with a body: a POST with exactly that JSON, and the amount allowed by hand', () => {
  const r = buyRequest({ DEMO_URL: 'https://game.example/enter', BUY_BODY: ' {"tournamentId":"T-1"} ', MAX_AMOUNT: '10000000' });
  assert.deepEqual(r, { url: 'https://game.example/enter', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"tournamentId":"T-1"}' }, maxAmount: 10_000_000n, prepare: false, proof: null });
});

test('inputs that make no sense are refused', () => {
  assert.throws(() => buyRequest({ DEMO_URL: 'http://game.example/enter' }), /https/);
  assert.throws(() => buyRequest({ BUY_BODY: '{tournamentId' }), /not JSON/);
  assert.throws(() => buyRequest({ BUY_BODY: '"text"' }), /JSON object/);
  for (const MAX_AMOUNT of ['1e9', '-1', '10.5', '9999999999999999999']) assert.throws(() => buyRequest({ MAX_AMOUNT }), /whole number/);
  assert.throws(() => buyRequest({ ROUTE: 'other' }), /sign or prepare/);
  assert.equal(buyRequest({ ROUTE: 'prepare' }).prepare, true);
});

test('a price above the limit, no price or no fee payer: not paid', () => {
  const option = { amount: '10000000', asset: 'CCD', extra: { feePayer: '4nkW' } };
  assert.equal(whyNotPay(option, 10_000_000n), null);
  assert.match(whyNotPay(option, 9_999_999n), /asks 10000000 "CCD", more than the 9999999/);
  assert.match(whyNotPay({ ...option, extra: {} }, 10_000_000n), /extra\.feePayer/);
  assert.match(whyNotPay({ ...option, extra: undefined }, 10_000_000n), /extra\.feePayer/);
  for (const amount of [undefined, '', '1.5', '-1', '0x10']) assert.match(whyNotPay({ ...option, amount }, 10_000_000n), /no whole amount/);
});

test('a stranger\'s answer in the public log: no long strings, no address query, nothing under a secret\'s name, one line', () => {
  const s = shown({ ok: true, seat: 3, tokens: ['a', 'b'], secret: { value: 'c' }, apiKeys: [12345], join: 'see https://game.example/seat?token=abc123 now', entry: { transaction: 'f'.repeat(64), blob: 'x'.repeat(121) } });
  assert.equal(s, `{"ok":true,"seat":3,"tokens":"(left out)","secret":"(left out)","apiKeys":"(left out)","join":"see https://game.example/seat?(left out) now","entry":{"transaction":"${'f'.repeat(64)}","blob":"(121 characters)"}}`);
  assert.equal(shown('bad\n::error title=x::y'), '"bad\\n::error title=x::y"', 'no line of its own for a workflow command');
  assert.equal(shown({ a: 'b'.repeat(100), c: 'd' }, 10).length, 10);
  assert.equal(shown(undefined), 'undefined');
});

// A seller at https://game.example/enter: a 402 for `amount`, then `answer` for a request with a payment.
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const TX = 'a1'.repeat(32);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
function shop({ amount = '10000000', network = NET, extra = { feePayer: '4nkW' }, answer = () => Response.json({ seat: 1 }, { headers: { 'payment-response': b64({ success: true, transaction: TX }) } }) } = {}) {
  const calls = [];
  const signed = [];
  const fetchImpl = async (url, init) => {
    const { signal, ...rest } = init;
    calls.push({ url, ...rest });
    if (!init.headers?.['payment-signature']) return Response.json({}, { status: 402, headers: { 'payment-required': b64({ x402Version: 2, resource: { url }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '1', extra }, { scheme: 'exact', network, amount, asset: 'CCD', payTo: '3Xuz', extra }] }) } });
    return answer(calls.length);
  };
  return { calls, signed, deps: { network: NET, fetchImpl, waitMs: 0, nextNonce: async () => 1n, sign: async (req) => { signed.push(req.amount); return { signed: signed.length }; } } };
}
const ENTRY = buyRequest({ DEMO_URL: 'https://game.example/enter', BUY_BODY: '{"tournamentId":"T-1"}', MAX_AMOUNT: '10000000' });

test('a purchase with a body: the same POST with the payment, signed once, and the same payment sent once more', async () => {
  const s = shop();
  const sale = await purchase(ENTRY.url, { ...ENTRY, repeat: true }, s.deps);
  assert.deepEqual(s.signed, ['10000000']);
  assert.equal(s.calls.length, 3);
  assert.ok(s.calls.every((c) => c.method === 'POST' && c.body === '{"tournamentId":"T-1"}' && c.headers['content-type'] === 'application/json'));
  const [none, paid, again] = s.calls.map((c) => c.headers['payment-signature']);
  assert.equal(none, undefined);
  assert.equal(paid, again);
  const sent = JSON.parse(Buffer.from(paid, 'base64').toString());
  assert.deepEqual([sent.accepted.amount, sent.accepted.network, sent.payload], ['10000000', NET, { signed: 1 }]);
  assert.deepEqual(outcomeOf(sale), { transaction: TX, wrong: null });
  assert.equal(sale.again.status, 200);
});

test('above the limit, without a fee payer or on another network: nothing is signed or sent', async () => {
  for (const [shopOptions, maxAmount, why] of [[{ amount: '10000001' }, 10_000_000n, /more than/], [{}, undefined, /more than the 1000000/], [{ extra: {} }, 10_000_000n, /feePayer/], [{ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' }, 10_000_000n, /no Concordium testnet option/]]) {
    const s = shop(shopOptions);
    await assert.rejects(purchase(ENTRY.url, { init: ENTRY.init, maxAmount }, s.deps), why);
    assert.deepEqual([s.signed, s.calls.length], [[], 1]);
  }
});

test('what a sale came to: any 2xx with a transaction is paid; a transaction is named also when the sale went wrong', async () => {
  const sell = async (answer) => outcomeOf(await purchase(ENTRY.url, { ...ENTRY, repeat: true }, shop({ answer }).deps));
  const receipt = (o) => ({ 'payment-response': b64(o) });
  assert.deepEqual(await sell(() => Response.json({}, { status: 201, headers: receipt({ success: true, transaction: TX }) })), { transaction: TX, wrong: null });
  assert.deepEqual(await sell(() => Response.json({ transaction: TX })), { transaction: TX, wrong: null });
  assert.match((await sell(() => Response.json({ seat: 1 }))).wrong, /without naming a transaction/);
  assert.match((await sell(() => Response.json({ seat: 1 }, { headers: receipt({ success: true, transaction: '' }) }))).wrong, /without naming a transaction/);
  assert.match((await sell(() => Response.json({ transaction: TX }, { headers: receipt({ success: false, transaction: '' }) }))).wrong, /says the payment failed/);
  assert.match((await sell(() => new Response('null', { headers: { 'payment-response': 'not base64 json' } }))).wrong, /without naming a transaction/);
  const refused = await sell(() => Response.json({ error: 'full\n::error::x' }, { status: 409, headers: receipt({ success: true, transaction: TX }) }));
  assert.equal(refused.transaction, TX);
  assert.equal(refused.wrong, 'paid request: 409: "full\\n::error::x"');
});

// Route prepare: a facilitator that prepares with the real src/sponsor-first.js, and a chain on which `send` lands.
const address = () => AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
const signer = () => buildBasicAccountSigner(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
const [BUYER, SELLER, SPONSOR, OTHER] = [address(), address(), address(), address()];
const [buyerSigner, sponsorSigner] = [signer(), signer()];
const URL_ = 'https://game.example/enter';
const offer = (over = {}) => ({ scheme: 'exact', network: NET, amount: '10000000', asset: 'CCD', payTo: SELLER, maxTimeoutSeconds: 300, extra: { feePayer: SPONSOR, prepare: PREPARE }, ...over });
function prepareWorld({ change = (body) => body, after = (p) => p, status = 200, now = Date.now() } = {}) {
  const asked = [], sent = [], landed = new Map();
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    asked.push({ url, body });
    if (status !== 200) return Response.json({ error: 'fee_credit', message: 'no' }, { status });
    const b = change(structuredClone(body));
    return Response.json(after(await preparePayment({ requirements: b.paymentRequirements, sender: b.sender, resource: b.resource, sponsor: b.paymentRequirements.extra.feePayer, sponsorSigner, nonce: 7n, now })));
  };
  const send = async (json) => {
    const tx = await Transaction.sign(Transaction.signableFromJSON(json), buyerSigner);
    const hash = randomBytes(32).toString('hex');
    sent.push(hash);
    landed.set(hash, { finalized: true, success: true, sender: AccountAddress.toBase58(tx.header.sender), sponsor: SPONSOR, time: Date.now(), transfers: [{ ...transferOf(tx), memo: memoText(Buffer.from(tx.payload.memo.data).toString('hex')) }] });
    return hash;
  };
  return { asked, sent, landed, fetchImpl, send };
}

test('route prepare: the facilitator prepares, the buyer sends once, and the same payment settles and proves its receipt', async () => {
  const w = prepareWorld();
  const p = await payPrepared(offer(), { resource: URL_, payer: BUYER, send: w.send, fetchImpl: w.fetchImpl });
  assert.deepEqual(w.asked, [{ url: PREPARE, body: { paymentRequirements: offer(), sender: BUYER, resource: URL_ } }]);
  assert.deepEqual(w.sent, [p.hash]);
  assert.deepEqual(Object.keys(p.payload.submittedTransaction).sort(), ['hash', 'resource', 'ticket']);
  const node = { outcome: async (h) => w.landed.get(h) ?? null };
  const v = await verifySubmitted({ requirements: offer(), payload: p.payload, sponsor: SPONSOR, node });
  assert.deepEqual([v.isValid, v.payer, v.hash], [true, BUYER, p.hash]);
  assert.equal(checkReceipt(p.receipt, w.landed.get(p.hash)).valid, true);
});

test('route prepare in a purchase: one transfer, and the retry sends the very same payment', async () => {
  const w = prepareWorld();
  const s = shop({ extra: { feePayer: SPONSOR, prepare: PREPARE } });
  const deps = { ...s.deps, prepaid: true, sign: async (req, resource) => (await payPrepared({ ...req, payTo: SELLER }, { resource, payer: BUYER, send: w.send, fetchImpl: w.fetchImpl })).payload };
  const sale = await purchase(ENTRY.url, { ...ENTRY, repeat: true }, deps);
  assert.equal(w.sent.length, 1);
  assert.equal(w.asked[0].body.resource, URL_);
  assert.equal(s.calls[1].headers['payment-signature'], s.calls[2].headers['payment-signature']);
  assert.equal(sale.again.status, 200);
});

test('a buyer proof goes to /prepare and into every payment; without one neither names an extension', async () => {
  const PROOF = { type: 'concordium-x402-buyer-proof', version: 1, network: 'testnet', account: BUYER, proves: ['adult', 'residence-in:AT,CZ'], presentation: { proof: 'x' } };
  const { proof } = buyRequest({ BUY_PROOF: ` ${JSON.stringify(PROOF)} ` });
  assert.deepEqual(proof, PROOF);
  const extensions = { 'concordium-buyer-proof': PROOF };
  for (const given of [proof, null]) for (const prepaid of [true, false]) {
    const w = prepareWorld();
    const s = shop({ extra: { feePayer: SPONSOR, prepare: PREPARE } });
    const sign = async (req, resource) => (await payPrepared({ ...req, payTo: SELLER }, { resource, payer: BUYER, proof: given, send: w.send, fetchImpl: w.fetchImpl })).payload;
    await purchase(ENTRY.url, { ...ENTRY, proof: given, repeat: true }, { ...s.deps, prepaid, sign });
    assert.deepEqual(w.asked.map((a) => a.body.extensions), [given ? extensions : undefined]);
    const sent = s.calls.slice(1).map((c) => JSON.parse(Buffer.from(c.headers['payment-signature'], 'base64').toString()).extensions);
    assert.deepEqual(sent, given ? [extensions, extensions] : [undefined, undefined]);
  }
});

test('route prepare: a payment too long for one header is not made; the length is that of the real payment', async () => {
  const lineOf = (c) => 'payment-signature: '.length + c.headers['payment-signature'].length;
  const buy = async (pad, prepaid = true) => {
    const w = prepareWorld();
    const s = shop({ extra: { feePayer: SPONSOR, prepare: PREPARE } });
    const proof = { presentation: 'x'.repeat(pad) };
    const sign = async (req, resource) => (await payPrepared({ ...req, payTo: SELLER }, { resource, payer: BUYER, proof, send: w.send, fetchImpl: w.fetchImpl })).payload;
    const error = await purchase(ENTRY.url, { ...ENTRY, proof }, { ...s.deps, prepaid, sign }).then(() => null, (e) => e.message);
    return { error, asked: w.asked.length, sent: w.sent.length, line: s.calls[1] ? lineOf(s.calls[1]) : null };
  };
  const { line } = await buy(3000);
  // Base64 grows by 4 characters for 3 more: the longest that fits, and one step more.
  const pad = 3000 + Math.floor((MAX_HEADER - line) / 4) * 3;
  const fits = await buy(pad);
  assert.deepEqual([fits.error, fits.sent], [null, 1]);
  assert.ok(fits.line <= MAX_HEADER && fits.line > MAX_HEADER - 4, String(fits.line));
  const over = await buy(pad + 3);
  assert.match(over.error, /header of 819[1-4] characters.*nothing was signed/);
  assert.deepEqual([over.asked, over.sent], [0, 0]);
  assert.equal((await buy(pad + 3, false)).error, null, 'route sign: nothing moves before the seller answers');
});

test('every script in scripts/ loads, and buy stops at a proof for another account before it asks anything', () => {
  const dir = fileURLToPath(new URL('../scripts/', import.meta.url));
  for (const f of readdirSync(dir).filter((x) => /\.m?js$/.test(x))) assert.equal(spawnSync(process.execPath, ['--check', dir + f]).status, 0, f);
  const proof = { type: 'concordium-x402-buyer-proof', network: 'testnet', account: OTHER, presentation: {} };
  const run = spawnSync(process.execPath, [`${dir}testnet.js`, 'buy'], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH, CONCORDIUM_NODE: '127.0.0.1', DEMO_URL: 'https://127.0.0.1:4321/', BUYER_ADDRESS: BUYER, BUYER_KEY: '00', BUY_PROOF: JSON.stringify(proof) } });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /the buyer proof is for .*not for the account that pays .*nothing was asked or signed/);
});

test('a file that is no testnet buyer proof is refused before anything is asked', () => {
  const good = { type: 'concordium-x402-buyer-proof', network: 'testnet', account: BUYER, presentation: {} };
  assert.deepEqual(buyRequest({ BUY_PROOF: JSON.stringify(good) }).proof, good);
  assert.throws(() => buyRequest({ BUY_PROOF: '{' }), /BUY_PROOF is not JSON/);
  for (const bad of [null, 'text', [], {}, { ...good, type: 'concordium-x402-seller-proof' }, { ...good, account: 7 }, { ...good, presentation: undefined }]) assert.throws(() => buyRequest({ BUY_PROOF: JSON.stringify(bad) }), /not a buyer proof file/);
  assert.throws(() => buyRequest({ BUY_PROOF: JSON.stringify({ ...good, network: 'mainnet' }) }), /not a proof for Concordium testnet/);
});

test('route prepare: the reason of a refusal is told, without the query of a link in it, and nothing is signed', async () => {
  const why = `this seller sells only to buyers who prove adult, residence-in:AT,CZ,DE,DK,ES,GB,IE,LU,RO,SE: ${'the proof does not show it '.repeat(6)}see https://game.example/a/rather/long/way/to/say/it?ticket=SECRET THE END`;
  const send = async () => { throw new Error('sent'); };
  const fetchImpl = async () => Response.json({ error: 'buyer_proof_invalid', message: why }, { status: 403 });
  await assert.rejects(payPrepared(offer(), { resource: URL_, payer: BUYER, send, fetchImpl }), (e) => /answered 403: .*buyer_proof_invalid.*THE END.*nothing was signed/.test(e.message) && !e.message.includes('SECRET'));
  const none = async () => new Response('null', { status: 502 });
  await assert.rejects(payPrepared(offer(), { resource: URL_, payer: BUYER, send, fetchImpl: none }), /answered 502: null \(nothing was signed\)/);
});

test('route prepare: anything but the payment asked is not signed', async () => {
  const req = (over) => (b) => ({ ...b, paymentRequirements: { ...b.paymentRequirements, ...over } });
  for (const [world, ask, why] of [
    [{ change: req({ amount: '10000001' }) }, offer(), /it moves 10\.000001 CCD, not 10/],
    [{ change: req({ payTo: OTHER }) }, offer(), /pays another account/],
    [{ change: (b) => ({ ...b, sender: OTHER }) }, offer(), /sent from another account/],
    [{ change: req({ extra: { feePayer: OTHER } }) }, offer(), /fee is not on the sponsor/],
    [{ change: (b) => ({ ...b, resource: 'https://else.example/' }) }, offer(), /memo is not the receipt/],
    [{ after: (p) => ({ ...p, ticket: 'x'.repeat(32) }) }, offer(), /memo is not the receipt/],
    [{ after: () => ({}) }, offer(), /not a transaction/],
    [{ now: Date.now() + 10 * 60_000 }, offer(), /valid for more than five minutes/],
    [{ status: 429 }, offer(), /answered 429.*nothing was signed/],
    [{}, offer({ asset: 'EURR' }), /CCD only/],
    [{}, offer({ extra: { feePayer: SPONSOR, prepare: 'https://evil.example/prepare' } }), /extra\.prepare is not/],
    [{}, offer({ extra: { feePayer: SPONSOR } }), /extra\.prepare is not/],
  ]) {
    const w = prepareWorld(world);
    await assert.rejects(payPrepared(ask, { resource: URL_, payer: BUYER, send: w.send, fetchImpl: w.fetchImpl }), why);
    assert.equal(w.sent.length, 0, String(why));
  }
});

test('route prepare: a resource no receipt can name is refused before the money moves', async () => {
  const w = prepareWorld();
  await assert.rejects(payPrepared(offer(), { resource: '/enter', payer: BUYER, send: w.send, fetchImpl: w.fetchImpl }), /resource is not a URL \(nothing was signed\)/);
  for (const resource of ['', `https://game.example/${'x'.repeat(2048)}`]) await assert.rejects(payPrepared(offer(), { resource, payer: BUYER, send: w.send, fetchImpl: w.fetchImpl }), /no resource a receipt can hold/);
  await assert.rejects(purchase(ENTRY.url, { ...ENTRY, id: 'pay_1' }, { ...shop().deps, prepaid: true }), /not on route prepare/);
  assert.equal(w.sent.length, 0);
});

test('money already moved: a lost answer, a 5xx or a 402 is asked for again with the same payment; a refusal and the sign route are not', async () => {
  const good = () => Response.json({ seat: 3 }, { headers: { 'payment-response': b64({ success: true, transaction: TX }) } });
  const notes = [];
  const buy = async (answers, prepaid) => {
    notes.length = 0;
    const s = shop({ answer: (n) => { const a = answers[Math.min(n - 2, answers.length - 1)]; if (a === 'lost') throw new TypeError('fetch failed'); return a === 200 ? good() : a === 'cut' ? new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"se')); c.error(new TypeError('terminated')); } })) : Response.json({ error: 'no' }, { status: a }); } });
    const sale = await purchase(ENTRY.url, { init: ENTRY.init, maxAmount: ENTRY.maxAmount }, { ...s.deps, prepaid, note: (n) => notes.push(n) }).catch((e) => e);
    assert.equal(s.signed.length, 1);
    assert.equal(new Set(s.calls.slice(1).map((c) => c.headers['payment-signature'])).size, 1);
    return [sale.status ?? sale.message, s.calls.length - 1];
  };
  assert.deepEqual(await buy([402, 'lost', 502, 200], true), [200, 4]);
  assert.deepEqual(notes, ['attempt 1: 402 "no"', 'attempt 2: no answer (fetch failed)', 'attempt 3: 502 "no"']);
  assert.deepEqual(await buy(['cut', 200], true), [200, 2]);
  assert.deepEqual(await buy([500, 402, 'lost'], true), [402, 8], 'the last answer that came counts, not "never answered"');
  assert.equal(notes[0], 'attempt 1: 500 "no"');
  assert.deepEqual(await buy([409], true), [409, 1]);
  assert.deepEqual(await buy([402], true), [402, 8]);
  assert.deepEqual(await buy(['lost'], true), ['the payment was sent, but the seller never answered it', 8]);
  assert.deepEqual(await buy([402, 200], false), [402, 1]);
  assert.deepEqual(await buy(['lost'], false), ['fetch failed', 1]);
});

test('a 402 that can not be read is named without the stranger\'s text; among several options route prepare takes the CCD one', async () => {
  const bad = async () => new Response('', { status: 402, headers: { 'payment-required': Buffer.from('\n::error::x').toString('base64') } });
  await assert.rejects(purchase(ENTRY.url, ENTRY, { network: NET, fetchImpl: bad }), (e) => /can be read$/.test(e.message));
  const extra = { feePayer: SPONSOR, prepare: PREPARE };
  const two = async () => new Response('', { status: 402, headers: { 'payment-required': b64({ accepts: [{ ...offer(), asset: 'EURR', extra }, offer()] }) } });
  const taken = [];
  const sign = async (req) => { taken.push(req.asset); throw new Error('stop'); };
  for (const prepaid of [true, false]) await assert.rejects(purchase(ENTRY.url, ENTRY, { network: NET, fetchImpl: two, sign, prepaid }), /stop/);
  assert.deepEqual(taken, ['CCD', 'EURR']);
});
