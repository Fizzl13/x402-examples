// POST /refund/send (src/refund-send.js): a seller paid into the refund account that could not deliver gets the CCD sent
// back, once, in full, from that account to the payer, with the refund memo, the fee sponsored; the payment can then
// no longer pay for a request. Unauthorized, foreign, oversized or unproven payments are refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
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
    async send(tx) { const h = randomBytes(32).toString('hex'); sent.push({ h, tx }); return h; },
    async waitFinal() { return { success: true }; },
  };
}
async function serve(node, env = { REFUND_ACCOUNT: hot.address, REFUND_KEY: hot.key, REFUND_SECRET: SECRET }) {
  const server = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node, log: quiet, now: () => NOW, refund: refundConfig(env) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, secret = SECRET) => { const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  return { call, close: () => new Promise((r) => server.close(r)) };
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
