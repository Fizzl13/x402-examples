// Fee credit (src/fees.js): sellers not on the list get a few sponsored payments a day free, then pay the sponsor's fees
// from CCD they deposited with the sponsor; all read from the sponsor's history on the wallet proxy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFeeCredit, feeEvent } from '../src/fees.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const SELLER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const BUYER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const T0 = Date.parse('2026-11-24T12:00:00Z');
const sec = (iso) => Date.parse(iso) / 1000;
const pay = (iso, fee = '5000000', to = SELLER) => ({ transactionHash: `p${iso}`, blockTime: sec(iso), sponsor: { sponsor: SPONSOR, cost: fee }, details: { type: 'transfer', outcome: 'success', transferSource: BUYER, transferDestination: to, transferAmount: '1000' } });
const deposit = (iso, amount, from = SELLER) => ({ transactionHash: `d${iso}`, blockTime: sec(iso), details: { type: 'transfer', outcome: 'success', transferSource: from, transferDestination: SPONSOR, transferAmount: amount } });
const proxy = (txs) => async (url) => {
  assert.match(url, new RegExp(`/v0/accTransactions/${SPONSOR}`));
  return { ok: true, json: async () => ({ transactions: [...txs].reverse() }) }; // the wallet proxy answers newest first
};
const credit = (txs, over = {}) => createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: proxy(txs), freePerDay: 2, now: () => T0, ...over });

test('feeEvent: a sponsored payment with its fee, a deposit from the seller, nothing else', () => {
  assert.deepEqual(feeEvent(pay('2026-11-24T10:00:00Z'), SPONSOR), { kind: 'payment', to: SELLER, fee: 5000000n, day: '2026-11-24', time: sec('2026-11-24T10:00:00Z') });
  assert.equal(feeEvent(deposit('2026-11-24T09:00:00Z', '20000000'), SPONSOR).amount, 20000000n);
  assert.equal(feeEvent({ details: { type: 'transfer', outcome: 'success', transferSource: SPONSOR, transferDestination: SELLER, transferAmount: '1' } }, SPONSOR), null, 'the sponsor sending is no deposit');
});

test('free payments each day, then the seller needs a deposit', async () => {
  const two = credit([pay('2026-11-24T08:00:00Z'), pay('2026-11-24T09:00:00Z')]);
  const s = await two.standing(SELLER);
  assert.deepEqual([s.free_left_today, s.charged_ccd, s.balance_ccd, s.ok], [0, '0', '0', false]);
  const one = await credit([pay('2026-11-24T08:00:00Z')]).standing(SELLER);
  assert.deepEqual([one.free_left_today, one.ok], [1, true]);
  // Yesterday's payments don't use up today's free ones.
  assert.equal((await credit([pay('2026-11-23T08:00:00Z'), pay('2026-11-23T09:00:00Z'), pay('2026-11-23T10:00:00Z')]).standing(SELLER)).free_left_today, 2);
});

test('a deposit pays the fees beyond the free ones, read from the chain', async () => {
  const txs = [deposit('2026-11-23T07:00:00Z', '12000000'), pay('2026-11-23T08:00:00Z'), pay('2026-11-23T09:00:00Z'), pay('2026-11-23T10:00:00Z', '4500000'),
    pay('2026-11-24T08:00:00Z'), pay('2026-11-24T09:00:00Z')];
  const s = await credit(txs).standing(SELLER);
  assert.deepEqual([s.deposited_ccd, s.charged_ccd, s.balance_ccd, s.free_left_today, s.ok], ['12', '4.5', '7.5', 0, true]);
  // Someone else's deposit is not this seller's credit.
  assert.equal((await credit([deposit('2026-11-24T07:00:00Z', '50000000', BUYER), pay('2026-11-24T08:00:00Z'), pay('2026-11-24T09:00:00Z')]).standing(SELLER)).ok, false);
});

test('payments this process sponsored count before the chain shows them', async () => {
  const c = credit([deposit('2026-11-24T07:00:00Z', '7000000')]);
  assert.equal((await c.standing(SELLER)).free_left_today, 2);
  c.count(SELLER); c.count(SELLER);
  const free = await c.standing(SELLER);
  assert.deepEqual([free.free_left_today, free.ok], [0, true], '7 CCD still covers one fee');
  c.count(SELLER);
  const s = await c.standing(SELLER);
  assert.deepEqual([s.balance_ccd, s.ok], ['1', false], 'the third took the 6 CCD reserve');
});
