// POST /refund/send (src/refund-send.js): a seller paid into the refund account that could not deliver gets the CCD sent
// back, once, in full, from that account to the payer, with the refund memo, the fee sponsored; the payment can then
// no longer pay for a request. Unauthorized, foreign, oversized or unproven payments are refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { transferOf } from '../src/scheme.js';
import { memoText } from '../src/sponsor-first.js';
import { receiptOf, receiptMemo, refundMemo, checkRefund } from '../src/receipt.js';
import { refundConfig } from '../src/refund-send.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const NOW = Date.UTC(2026, 10, 30, 17, 0, 0);
const SECRET = 'refund-secret-0123456789abcdef';
const quiet = { info() {}, error() {} };
function account() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const key = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  return { address: AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32))), key, signer: buildBasicAccountSigner(key) };
}
const buyer = account(), hot = account(), sponsor = account(), mainSeller = account();
const RESOURCE = 'https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fichimoku-signal.fizzl.eu%2Fsignal%2FBTC-USDT&method=GET';
const req = (over = {}) => ({ scheme: 'exact', network: MAINNET, amount: '21000000', asset: 'CCD', payTo: hot.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address }, ...over });

// The chain: a buyer's payment that landed (memo = the receipt's hash), and whatever this facilitator sends.
function chain() {
  const landed = new Map();
  const sent = [];
  return {
    landed, sent,
    pay(r, { ticket = randomBytes(24).toString('base64url'), sponsorOf = sponsor.address, at = NOW } = {}) {
      const hash = randomBytes(32).toString('hex');
      const memo = receiptMemo(receiptOf({ network: r.network, asset: r.asset, amount: r.amount, payTo: r.payTo, resource: RESOURCE, ticket }));
      landed.set(hash, { finalized: true, success: true, sender: buyer.address, sponsor: sponsorOf, time: at, transfers: [{ asset: 'CCD', amount: r.amount, to: r.payTo, memo }] });
      return { hash, ticket };
    },
    accountInfo: async () => null,
    nextNonce: async () => 7n,
    outcome: async (h) => landed.get(h) ?? null,
    async send(tx) { const h = createHash('sha256').update(Transaction.serializeBlockItem(tx)).digest('hex'); sent.push({ h, tx }); return h; },
    async waitFinal() { return { success: true }; },
  };
}
async function serve(node, env = { REFUND_ACCOUNT: hot.address, REFUND_KEY: hot.key, REFUND_SECRET: SECRET }, startedAgo = 600_000) {
  const clock = { t: NOW - startedAgo };
  const server = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node, log: quiet, now: () => clock.t, refund: refundConfig(env) });
  clock.t = NOW;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, secret = SECRET) => { const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  return { call, clock, close: () => new Promise((r) => server.close(r)) };
}
const askFor = (r, p) => ({ paymentRequirements: r, paymentPayload: { x402Version: 2, accepted: r, payload: { submittedTransaction: { hash: p.hash, ticket: p.ticket, resource: RESOURCE } } }, resource: RESOURCE, reason: 'the endpoint did not deliver (HTTP 500)' });

test('a failed delivery: the CCD goes back in full, once, from the refund account to the payer, with the refund memo, sponsored', async () => {
  const node = chain();
  const app = await serve(node);
  try {
    const p = node.pay(req());
    const out = await app.call('/refund/send', askFor(req(), p));
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.refunded, true);
    assert.equal(out.body.to, buyer.address);
    assert.equal(out.body.amount, '21000000');
    assert.match(out.body.explorer, /^https:\/\/ccdexplorer\.io\/mainnet\/transaction\/[0-9a-f]{64}$/);
    // What was sent: one transfer of 21 CCD from the refund account to the buyer, memo x402refund:…, sponsored by us.
    assert.equal(node.sent.length, 1);
    const tx = node.sent[0].tx;
    assert.equal(AccountAddress.toBase58(tx.header.sender), hot.address);
    assert.equal(AccountAddress.toBase58(tx.header.sponsor), sponsor.address, 'the fee is sponsored by this facilitator');
    assert.ok(tx.signatures?.sender && tx.signatures?.sponsor, 'signed by the refund account and by the sponsor');
    const t = transferOf(tx);
    assert.deepEqual([t.asset, String(t.amount), t.to], ['CCD', '21000000', buyer.address]);
    const memo = memoText(Buffer.from(tx.payload.memo.data).toString('hex'));
    const receipt = receiptOf({ network: MAINNET, asset: 'CCD', amount: '21000000', payTo: hot.address, resource: RESOURCE, ticket: p.ticket });
    assert.equal(memo, refundMemo(receipt));
    // x402 Doctor's refund check reads it as this purchase's refund.
    const refundOutcome = { finalized: true, success: true, sender: hot.address, transfers: [{ asset: 'CCD', amount: '21000000', to: buyer.address, memo }], time: NOW };
    assert.equal(checkRefund(receipt, buyer.address, refundOutcome).valid, true);

    // Asked again: no second refund.
    const again = await app.call('/refund/send', askFor(req(), p));
    assert.deepEqual([again.status, again.body.already, node.sent.length], [200, true, 1]);
    assert.deepEqual([again.body.refunded, again.body.refund_tx, again.body.to], [true, out.body.refund_tx, buyer.address], 'the same refund, with where it went');
    // And the payment can no longer pay for a request.
    const settle = await app.call('/settle', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: req(), payload: { submittedTransaction: { hash: p.hash, ticket: p.ticket, resource: RESOURCE } } }, paymentRequirements: req() }, null);
    assert.equal(settle.body.success, false);
  } finally { await app.close(); }
});

test('refused: no secret, a wrong secret, another payTo, another asset, too much, a forged amount, not our sponsor; off without the settings', async () => {
  const node = chain();
  const app = await serve(node);
  try {
    const p = node.pay(req());
    assert.equal((await app.call('/refund/send', askFor(req(), p), null)).status, 401);
    assert.equal((await app.call('/refund/send', askFor(req(), p), 'wrong-secret-0123456789abcdef')).status, 401);
    assert.equal((await app.call('/refund/send', askFor(req({ payTo: mainSeller.address }), p))).status, 400);
    assert.equal((await app.call('/refund/send', askFor(req({ asset: 'USDR' }), p))).status, 400);
    assert.equal((await app.call('/refund/send', askFor(req({ amount: '60000000' }), p))).status, 400, 'over the 50 CCD default');
    const forged = await app.call('/refund/send', askFor(req({ amount: '30000000' }), p));
    assert.equal(forged.status, 409, 'the chain says 21 CCD, not 30');
    const foreign = node.pay(req(), { sponsorOf: mainSeller.address });
    assert.equal((await app.call('/refund/send', askFor(req(), foreign))).status, 409, 'not sponsored by this facilitator');
    const old = node.pay(req(), { at: NOW - 10 * 60_000 });
    assert.equal((await app.call('/refund/send', askFor(req(), old))).status, 409, 'too old to have paid for this request');
    assert.equal(node.sent.length, 0, 'nothing sent for any of these');
  } finally { await app.close(); }
  const off = await serve(chain(), {});
  try { assert.equal((await off.call('/refund/send', askFor(req(), { hash: 'ab'.repeat(32), ticket: 'x'.repeat(24) }))).status, 404); } finally { await off.close(); }
  assert.equal(refundConfig({ REFUND_ACCOUNT: hot.address, REFUND_KEY: hot.key, REFUND_SECRET: 'short' }), null, 'a short secret turns it off');
});

test('asked again after a refund that failed: never "refunded", and never a second transfer', async () => {
  const cases = {
    'no nonce, so nothing sent': (node) => { node.nextNonce = async () => { throw new Error('node gone'); }; return [null, null]; },
    'refused by the node': (node) => { node.send = async () => { throw Object.assign(new Error('nonce already used'), { code: 'INVALID_ARGUMENT' }); }; return ['tx', null]; },
    'answer lost, still unknown': (node) => { node.send = async () => { throw Object.assign(new Error('deadline'), { code: 'DEADLINE_EXCEEDED' }); }; return ['tx', null]; },
    'failed on chain': (node) => { node.waitFinal = async () => ({ success: false, reason: 'AmountTooLarge' }); return ['tx', { finalized: true, success: false }]; },
    'sent, not seen final, still unknown': (node) => { node.waitFinal = async () => { throw new Error('deadline'); }; return ['tx', null]; },
    'sent, seen on chain, not final yet': (node) => { node.waitFinal = async () => { throw new Error('deadline'); }; return ['tx', { finalized: false }]; },
    'sent, not seen final, later failed': (node) => { node.waitFinal = async () => { throw new Error('deadline'); }; return ['tx', { finalized: true, success: false, reason: 'AmountTooLarge' }]; },
  };
  for (const [name, set] of Object.entries(cases)) {
    const node = chain();
    const [tx, later] = set(node);
    const app = await serve(node);
    try {
      const p = node.pay(req());
      const one = await app.call('/refund/send', askFor(req(), p));
      assert.deepEqual([one.status, one.body.refunded, Boolean(one.body.refund_tx)], [502, false, Boolean(tx)], name);
      if (later) node.landed.set(one.body.refund_tx, later);
      const two = await app.call('/refund/send', askFor(req(), p));
      assert.deepEqual([two.status, two.body.refunded, two.body.already, two.body.refund_tx], [502, false, true, one.body.refund_tx], name);
      assert.match(two.body.error, /by hand/, name);
      assert.deepEqual([one.body.pending ?? false, two.body.pending ?? false], [/unknown|not final yet|later/.test(name), /unknown|not final yet/.test(name)], `${name}: ${two.body.error}`);
      if (name === 'failed on chain') assert.match(two.body.error, /AmountTooLarge/, 'the reason is not lost');
      if (name === 'answer lost, still unknown') assert.match(one.body.error, /may have been sent.*it can land until 2026-11-30T17:05:00.000Z: look up [0-9a-f]{64} after that/);
      assert.ok(node.sent.length <= 1, name);
    } finally { await app.close(); }
  }
});

test('sent but not seen final in time: asked again, it is looked up on chain and called refunded only then', async () => {
  const node = chain();
  node.waitFinal = async () => { throw new Error('deadline'); };
  const app = await serve(node);
  try {
    const p = node.pay(req());
    const one = await app.call('/refund/send', askFor(req(), p));
    assert.equal(one.body.refunded, false);
    assert.match(one.body.error, /was sent \([0-9a-f]{64}\), but it is not confirmed yet/);
    node.landed.set(one.body.refund_tx, { finalized: true, success: true });
    for (let i = 0; i < 2; i++) {
      const later = await app.call('/refund/send', askFor(req(), p));
      assert.deepEqual([later.status, later.body.refunded, later.body.already, later.body.refund_tx, later.body.to], [200, true, true, one.body.refund_tx, buyer.address]);
    }
    assert.equal(node.sent.length, 1);
  } finally { await app.close(); }
});

test('the node takes the refund but its answer is lost: never "could not be sent", and found on chain when asked again', async () => {
  const node = chain();
  const take = node.send;
  node.send = async (tx) => { node.landed.set(await take(tx), { finalized: true, success: true }); throw Object.assign(new Error('Deadline exceeded'), { code: 'DEADLINE_EXCEEDED' }); };
  const app = await serve(node);
  try {
    const p = node.pay(req());
    const one = await app.call('/refund/send', askFor(req(), p));
    assert.deepEqual([one.status, one.body.refunded, one.body.pending, one.body.refund_tx], [502, false, true, node.sent[0].h]);
    const two = await app.call('/refund/send', askFor(req(), p));
    assert.deepEqual([two.status, two.body.refunded, two.body.refund_tx, two.body.to], [200, true, node.sent[0].h, buyer.address]);
    assert.equal(node.sent.length, 1);
  } finally { await app.close(); }
});

test('a refund whose answer was lost: open until it can no longer land, then "never reached the chain"', async () => {
  const node = chain();
  node.send = async (tx) => { node.sent.push({ tx }); throw Object.assign(new Error('Deadline exceeded'), { code: 'DEADLINE_EXCEEDED' }); };
  const app = await serve(node);
  const look = node.outcome;
  try {
    const p = node.pay(req());
    const ask = async (t) => { app.clock.t = NOW + t; return (await app.call('/refund/send', askFor(req(), p))).body; };
    assert.equal((await ask(0)).pending, true);
    assert.equal(Number(node.sent[0].tx.header.expiry.expiryEpochSeconds), NOW / 1000 + 300, 'it can land for five minutes');
    assert.equal((await ask(301_000)).pending, true, 'just expired: a block of just before may still come');
    node.outcome = async () => { throw new Error('node gone'); };
    assert.equal((await ask(400_000)).pending, true, 'the chain could not be asked');
    node.outcome = look;
    for (const t of [400_000, 500_000]) {
      const over = await ask(t);
      assert.deepEqual([over.refunded, over.pending], [false, undefined]);
      assert.match(over.error, /never reached the chain.*by hand/);
    }
    assert.equal(node.sent.length, 1);
  } finally { await app.close(); }
});

test('a payment of the first two minutes after a start is refunded by hand: the process before may still run', async () => {
  const node = chain();
  const app = await serve(node, undefined, 60_000);
  try {
    const out = await app.call('/refund/send', askFor(req(), node.pay(req())));
    assert.deepEqual([out.status, out.body.refunded, node.sent.length], [409, false, 0]);
  } finally { await app.close(); }
});

test('different payments at once: each refund has its own nonce, and the daily limit still holds', async () => {
  const node = chain();
  node.nextNonce = async () => { const n = 7n + BigInt(node.sent.length); await new Promise((r) => setTimeout(r, 10)); return n; };
  const look = node.outcome;
  node.outcome = async (h) => { await new Promise((r) => setTimeout(r, 20)); return look(h); }; // all of them past the first look at the limit
  const app = await serve(node, { REFUND_ACCOUNT: hot.address, REFUND_KEY: hot.key, REFUND_SECRET: SECRET, REFUND_PER_DAY: '3' });
  try {
    const all = await Promise.all(Array.from({ length: 5 }, () => app.call('/refund/send', askFor(req(), node.pay(req())))));
    assert.deepEqual(all.map((a) => a.status).sort(), [200, 200, 200, 429, 429]);
    assert.deepEqual(node.sent.map(({ tx }) => String(tx.header.nonce.value)), ['7', '8', '9']);
  } finally { await app.close(); }
});

test('a refund that can not be sent does not hold up the next one', async () => {
  const node = chain();
  const nonce = node.nextNonce;
  node.nextNonce = async () => { node.nextNonce = nonce; throw new Error('node gone'); };
  const app = await serve(node);
  try {
    assert.equal((await app.call('/refund/send', askFor(req(), node.pay(req())))).status, 502);
    assert.equal((await app.call('/refund/send', askFor(req(), node.pay(req())))).status, 200);
  } finally { await app.close(); }
});

test('asked twice, and the second can not read the chain: it hears of the first one\'s refund', async () => {
  const node = chain();
  const look = node.outcome;
  let n = 0;
  node.outcome = async (h) => { if (n++) { await new Promise((r) => setTimeout(r, 30)); return null; } return look(h); };
  const app = await serve(node);
  try {
    const p = node.pay(req());
    const [one, two] = await Promise.all([app.call('/refund/send', askFor(req(), p)), app.call('/refund/send', askFor(req(), p))]);
    assert.deepEqual([one.body.refunded, two.body.refunded, node.sent.length], [true, true, 1]);
  } finally { await app.close(); }
});

test('two requests at once for the same payment: one transfer, both hear of it; one that paid meanwhile is not refunded', async () => {
  const node = chain();
  const look = node.outcome;
  node.outcome = async (h) => { await new Promise((r) => setTimeout(r, 20)); return look(h); };
  const app = await serve(node);
  try {
    const p = node.pay(req());
    const both = await Promise.all([app.call('/refund/send', askFor(req(), p)), app.call('/refund/send', askFor(req(), p))]);
    assert.equal(node.sent.length, 1);
    assert.deepEqual(both.map((b) => [b.status, b.body.refunded, b.body.refund_tx]), Array(2).fill([200, true, both[0].body.refund_tx]));
    // Settled while the refund request was still looking at the chain.
    const q = node.pay(req());
    let release, looking;
    const held = new Promise((r) => { release = r; });
    const started = new Promise((r) => { looking = r; });
    node.outcome = async (h) => { node.outcome = look; const seen = look(h); looking(); await held; return seen; };
    const refund = app.call('/refund/send', askFor(req(), q));
    await started;
    const s = await app.call('/settle', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: req(), payload: { submittedTransaction: { hash: q.hash, ticket: q.ticket, resource: RESOURCE } } }, paymentRequirements: req() }, null);
    release();
    const r = await refund;
    assert.deepEqual([s.body.success, r.status, r.body.refunded, node.sent.length], [true, 409, false, 1], JSON.stringify([s.body, r.body]));
  } finally { await app.close(); }
});

test('at most REFUND_PER_DAY refunds a day', async () => {
  const node = chain();
  const app = await serve(node, { REFUND_ACCOUNT: hot.address, REFUND_KEY: hot.key, REFUND_SECRET: SECRET, REFUND_PER_DAY: '1' });
  try {
    assert.equal((await app.call('/refund/send', askFor(req(), node.pay(req())))).status, 200);
    const second = await app.call('/refund/send', askFor(req(), node.pay(req())));
    assert.equal(second.status, 429);
    assert.equal(node.sent.length, 1);
  } finally { await app.close(); }
});

test('the node does not answer: nothing sent back, and no advice to pay again; the refund works afterwards', async () => {
  const node = chain();
  const app = await serve(node);
  try {
    const p = node.pay(req());
    const { outcome } = node;
    node.outcome = async () => { throw new Error('14 UNAVAILABLE: no connection'); };
    const out = await app.call('/refund/send', askFor(req(), p));
    assert.deepEqual([out.status, out.body.refunded, out.body.payment_tx, node.sent.length], [503, false, p.hash, 0]);
    assert.doesNotMatch(out.body.error, /same payment|second time/, 'Fizzl Buy shows this to the buyer next to its refund');
    node.outcome = outcome;
    assert.equal((await app.call('/refund/send', askFor(req(), p))).body.refunded, true);
  } finally { await app.close(); }
});
