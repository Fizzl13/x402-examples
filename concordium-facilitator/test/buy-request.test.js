// The testnet buyer (scripts/testnet.js buy): what it sends to a seller, and what it refuses to pay before signing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, buyRequest, outcomeOf, purchase, shown, whyNotPay } from '../scripts/buy-request.js';

test('without inputs: a GET on the demo seller, at most 1 CCD', () => {
  assert.deepEqual(buyRequest({}), { url: DEMO, init: {}, maxAmount: 1_000_000n });
  assert.deepEqual(buyRequest({ DEMO_URL: ' ', BUY_BODY: '', MAX_AMOUNT: '' }), buyRequest({}));
});

test('with a body: a POST with exactly that JSON, and the amount allowed by hand', () => {
  const r = buyRequest({ DEMO_URL: 'https://game.example/enter', BUY_BODY: ' {"tournamentId":"T-1"} ', MAX_AMOUNT: '10000000' });
  assert.deepEqual(r, { url: 'https://game.example/enter', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"tournamentId":"T-1"}' }, maxAmount: 10_000_000n });
});

test('inputs that make no sense are refused', () => {
  assert.throws(() => buyRequest({ DEMO_URL: 'http://game.example/enter' }), /https/);
  assert.throws(() => buyRequest({ BUY_BODY: '{tournamentId' }), /not JSON/);
  assert.throws(() => buyRequest({ BUY_BODY: '"text"' }), /JSON object/);
  for (const MAX_AMOUNT of ['1e9', '-1', '10.5', '9999999999999999999']) assert.throws(() => buyRequest({ MAX_AMOUNT }), /whole number/);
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
