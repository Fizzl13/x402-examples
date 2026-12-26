// The testnet buyer (scripts/testnet.js buy): what it sends to a seller, and what it refuses to pay before signing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buyRequest, shown, whyNotPay } from '../scripts/buy-request.js';

test('without inputs: a GET on the demo seller, at most 1 CCD', () => {
  assert.deepEqual(buyRequest({}), { url: 'https://ccd-facilitator.fizzl.eu/demo/paid', init: {}, maxAmount: 1_000_000n });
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
  assert.match(whyNotPay(option, 9_999_999n), /asks 10000000 CCD, more than the 9999999/);
  assert.match(whyNotPay({ ...option, extra: {} }, 10_000_000n), /extra\.feePayer/);
  assert.match(whyNotPay({ ...option, extra: undefined }, 10_000_000n), /extra\.feePayer/);
  for (const amount of [undefined, '', '1.5', '-1', '0x10']) assert.match(whyNotPay({ ...option, amount }, 10_000_000n), /no whole amount/);
});

test('a stranger\'s answer in the public log: no long strings, nothing named like a secret', () => {
  const s = shown({ ok: true, seat: 3, seatToken: 'abc', entry: { transaction: 'f'.repeat(64), blob: 'x'.repeat(121) }, apiKey: 'k' });
  assert.equal(s, `{"ok":true,"seat":3,"seatToken":"(left out)","entry":{"transaction":"${'f'.repeat(64)}","blob":"(121 characters)"},"apiKey":"(left out)"}`);
  assert.equal(shown({ a: 'b'.repeat(100), c: 'd' }, 10).length, 10);
  assert.equal(shown(undefined), 'undefined');
});
