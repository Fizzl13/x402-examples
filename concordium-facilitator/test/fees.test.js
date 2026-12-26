// Fee credit (src/fees.js): sellers not on the list get a few sponsored payments a day free, then pay the sponsor's fees
// from CCD they deposited with the sponsor; all read from the sponsor's history on the wallet proxy.
import { AccountAddress } from '@concordium/web-sdk';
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
  assert.equal((await c.take(SELLER)).ok, true);
  assert.equal((await c.take(SELLER)).ok, true);
  const free = await c.standing(SELLER);
  assert.deepEqual([free.free_left_today, free.ok], [0, true], '7 CCD still covers one fee');
  const third = await c.take(SELLER);
  assert.equal(third.ok, true);
  const s = await c.standing(SELLER);
  assert.deepEqual([s.balance_ccd, s.ok], ['1', false], 'the third took the 6 CCD reserve');
  assert.deepEqual(await c.take(SELLER), { ok: false });
  third.release(); third.release();
  assert.deepEqual([(await c.standing(SELLER)).balance_ccd, (await c.take(SELLER)).ok], ['7', true], 'given back once');
});

test('of many payments at the same moment, only as many as there is credit for get one', async () => {
  const c = credit([]);
  const got = await Promise.all(Array.from({ length: 8 }, () => c.take(SELLER)));
  assert.equal(got.filter((g) => g.ok).length, 2);
});

test('a prepared payment counts until it lands or can not land any more, also after the history is read again', async () => {
  const list = []; let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: (u) => proxy(list)(u), freePerDay: 2, now: () => t });
  const left = async () => (await c.standing(SELLER)).free_left_today;
  await c.take(SELLER);
  t += 61_000;
  assert.equal(await left(), 1, 'not on chain yet, and the history was read again');
  // It lands: counted once, not twice.
  list.push(pay(new Date(t).toISOString()));
  t += 61_000;
  assert.equal(await left(), 1);
  // The second one is never sent: free again once it has expired.
  await c.take(SELLER);
  assert.equal(await left(), 0);
  t += 5 * 60_000;
  assert.equal(await left(), 0, 'it can still land');
  t += 61_000;
  assert.equal(await left(), 1);
});

test('the payment on chain of an old one does not answer for a newer one', async () => {
  const list = []; let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: (u) => proxy(list)(u), freePerDay: 5, now: () => t });
  await c.take(SELLER);
  t += 300_000;
  list.push(pay(new Date(t).toISOString())); // the first lands at the last moment
  t += 20_000;
  await c.take(SELLER);
  t += 61_000; // the first is past its time now
  assert.equal((await c.standing(SELLER)).free_left_today, 3, 'one on chain, one not yet');
});

test('prepared transactions of one nonce take one payment together, until the last of them expires', async () => {
  let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: (u) => proxy([])(u), freePerDay: 1, now: () => t });
  const hold = (key) => ({ key, until: t + 210_000 });
  const first = await c.take(SELLER, hold('buyer:1'));
  assert.equal(first.ok, true);
  assert.equal(c.holds(SELLER, 'buyer'), true);
  assert.equal(c.holds(SELLER, 'buy'), false);
  t += 200_000;
  const again = await c.take(SELLER, hold('buyer:1'));
  assert.equal(again.ok, true, 'the same one again');
  assert.equal((await c.take(SELLER, hold('buyer:2'))).ok, false, 'another nonce is another payment');
  assert.equal((await c.take(SELLER, hold('other:1'))).ok, false);
  first.release(); first.release();
  t += 200_000;
  assert.equal((await c.take(SELLER, hold('other:1'))).ok, false, 'the second one can still land');
  t += 11_000;
  assert.equal(c.holds(SELLER, 'buyer'), false);
  assert.equal((await c.take(SELLER, hold('other:1'))).ok, true, 'expired: free again');
  // Expired and asked for again: it is a new payment, and there is none left.
  assert.equal((await c.take(SELLER, hold('buyer:1'))).ok, false);
});

test('a payment that landed just before this clock says it was made is that payment', async () => {
  const list = []; let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: (u) => proxy(list)(u), freePerDay: 3, now: () => t });
  await c.take(SELLER);
  list.push(pay(new Date(t - 20_000).toISOString()));
  t += 61_000;
  assert.equal((await c.standing(SELLER)).free_left_today, 2, 'counted once');
});

test('the aliases of one account share its free payments and its deposit', async () => {
  const base = AccountAddress.fromBuffer(new Uint8Array(32).fill(9));
  const alias = (n) => AccountAddress.toBase58(AccountAddress.getAlias(base, n));
  const list = [{ ...deposit('2026-11-24T07:00:00Z', '7000000') }, pay('2026-11-24T07:10:00Z')];
  for (const x of list) for (const k of ['transferSource', 'transferDestination']) if (x.details[k] === SELLER) x.details[k] = alias(1);
  const c = credit(list);
  const s = await c.standing(alias(2));
  assert.deepEqual([s.payTo, s.free_left_today, s.deposited_ccd], [alias(2), 1, '7']);
  for (const n of [3, 4]) assert.equal((await c.take(alias(n))).ok, true);
  assert.equal((await c.take(alias(5))).ok, false);
});

// The wallet proxy as it answers: newest first, at most `limit` a page, `from` leaves out that id and what is newer.
const paged = (list, asked = []) => async (url) => {
  const q = new URL(url).searchParams;
  asked.push(q.get('from'));
  const from = q.get('from') === null ? Infinity : Number(q.get('from'));
  const page = [...list].reverse().filter((t) => t.id < from).slice(0, Number(q.get('limit')));
  return { ok: true, json: async () => ({ limit: Number(q.get('limit')), count: page.length, transactions: page }) };
};
const numbered = (list) => list.map((t, i) => ({ ...t, id: 100 + i }));

test('a deposit counts however many payments ago it was made, and a later read asks only for what is new', async () => {
  // 40 CCD deposited, then 7 payments the day before: 2 free, 5 charged at 5 CCD. A page holds three transactions.
  const list = numbered([deposit('2026-11-22T07:00:00Z', '40000000'), ...Array.from({ length: 7 }, (_, i) => pay(`2026-11-23T0${i + 1}:00:00Z`))]);
  const asked = [];
  let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: paged(list, asked), freePerDay: 2, now: () => t, limit: 3 });
  const s = await c.standing(SELLER);
  assert.deepEqual([s.deposited_ccd, s.charged_ccd, s.balance_ccd], ['40', '25', '15']);
  assert.deepEqual(asked, [null, '105', '102']);
  // Three more payments and a deposit: more than one page of news, and nothing older is asked for or counted twice.
  asked.length = 0;
  list.push(...[pay('2026-11-24T08:00:00Z'), pay('2026-11-24T09:00:00Z'), pay('2026-11-24T10:00:00Z'), deposit('2026-11-24T11:00:00Z', '10000000')].map((x, i) => ({ ...x, id: 108 + i })));
  t += 61_000;
  const later = await c.standing(SELLER);
  assert.deepEqual([later.deposited_ccd, later.charged_ccd, later.balance_ccd, later.free_left_today], ['50', '30', '20', 0]);
  assert.deepEqual(asked, [null, '109']);
  // Nothing new: the same standing.
  t += 61_000;
  assert.deepEqual(await c.standing(SELLER), later);
});

test('a history numbered anew is read again from the start', async () => {
  let list = numbered([deposit('2026-11-22T07:00:00Z', '20000000'), pay('2026-11-23T08:00:00Z')]);
  let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: (u) => paged(list)(u), freePerDay: 0, now: () => t, limit: 3 });
  assert.equal((await c.standing(SELLER)).balance_ccd, '15');
  list = [...list, pay('2026-11-23T09:00:00Z'), pay('2026-11-23T10:00:00Z')].map((x, i) => ({ ...x, id: 7 + i }));
  t += 61_000;
  assert.deepEqual([(await c.standing(SELLER)).deposited_ccd, (await c.standing(SELLER)).balance_ccd], ['20', '5']);
});

test('a history that can not be read to its end is an error, not a smaller balance', async () => {
  const list = numbered([deposit('2026-11-22T07:00:00Z', '40000000'), ...Array.from({ length: 7 }, (_, i) => pay(`2026-11-23T0${i + 1}:00:00Z`))]);
  const make = (fetch, over) => createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch, freePerDay: 2, now: () => T0, limit: 3, ...over });
  await assert.rejects(make(paged(list), { maxPages: 2 }).standing(SELLER), /longer than this reads/);
  // A proxy that ignores `from` gives the same page for ever.
  await assert.rejects(make(async () => paged(list)('https://x/?limit=3')).standing(SELLER), /can't be paged/);
  // The second page fails: no answer from the first page alone, and the next try reads it all.
  let down = true;
  const c = make(async (u) => (down && u.includes('from=') ? { ok: false, status: 502 } : paged(list)(u)));
  await assert.rejects(c.standing(SELLER), /502/);
  down = false;
  assert.equal((await c.standing(SELLER)).balance_ccd, '15');
  // A proxy that hands out smaller pages than asked says so in `limit`.
  const small = make(async (u) => paged(list)(u.replace('limit=5', 'limit=2')), { limit: 5 });
  assert.equal((await small.standing(SELLER)).deposited_ccd, '40');
});

test('the balance must cover the fee as it is now, not a fixed 6 CCD', async () => {
  const at = (amount, fee) => credit([deposit('2026-11-23T07:00:00Z', amount), pay('2026-11-23T08:00:00Z', fee, BUYER)], { freePerDay: 0 }).standing(SELLER);
  const short = await at('9000000', '10271537');
  assert.deepEqual([short.needed_ccd, short.ok], ['10.271537', false]);
  assert.equal((await at('10271537', '10271537')).ok, true);
  assert.equal((await at('6000000', '3000000')).needed_ccd, '6', 'never less than 6');
});

test('a few expensive payments to another seller do not raise what this one needs', async () => {
  const days = (n, fee) => Array.from({ length: n }, (_, i) => pay(`2026-11-2${1 + Math.floor(i / 10)}T0${i % 10}:00:00Z`, fee, BUYER));
  const s = await credit([deposit('2026-11-20T07:00:00Z', '20000000'), ...days(12, '8000000'), ...days(8, '270000000')], { freePerDay: 0 }).standing(SELLER);
  assert.deepEqual([s.needed_ccd, s.ok], ['8', true]);
  // Only the last 20 count, and a sponsored transaction that is no payment doesn't.
  const update = { blockTime: sec('2026-11-23T08:00:00Z'), sponsor: { sponsor: SPONSOR, cost: '15444016' }, details: { type: 'update', outcome: 'success', events: [] } };
  assert.equal((await credit([...days(30, '30000000'), ...days(11, '8000000'), ...Array(20).fill(update)]).standing(SELLER)).needed_ccd, '8');
});

test('an empty answer after a good one is an error, not an empty history', async () => {
  let list = numbered([deposit('2026-11-22T07:00:00Z', '20000000')]);
  let t = T0;
  const c = createFeeCredit({ network: MAINNET, sponsor: SPONSOR, fetch: (u) => paged(list)(u), now: () => t });
  assert.equal((await c.standing(SELLER)).balance_ccd, '20');
  const good = list; list = []; t += 61_000;
  await assert.rejects(c.standing(SELLER), /no history/);
  list = good;
  assert.equal((await c.standing(SELLER)).balance_ccd, '20');
});
