// Fee credit: who pays the sponsor's fees once a facilitator is open to any seller. Every Concordium transfer this
// facilitator sponsors costs its sponsor account a fee in CCD (6 to 10 CCD on mainnet in December 2026: the network sets
// it in euro, so it moves with the price of CCD). Sellers on the SELLERS list are sponsored as before. Any other seller
// gets `freePerDay` sponsored payments a UTC day, and after that pays the fees itself, in advance: it sends CCD from its
// own payTo account to the sponsor account, and each sponsored payment to it beyond the free ones is taken from that
// deposit. Everything is read from the chain (the sponsor's history on the
// wallet proxy: deposits in, and the fee of every payment it sponsored), so the balance needs no database of ours,
// survives restarts, and anyone can check it. GET /fees?payTo= shows it.
//
// standing(payTo) -> { payTo, free_per_day, free_left_today, deposited_ccd, charged_ccd, balance_ccd, needed_ccd, ok }
// ok: a payment to this seller may be sponsored now (a free one left today, or the balance covers one more fee:
// needed_ccd, the middle fee of the last 20 payments).
import { WALLET_PROXY } from './history.js';
import { accountKey } from './scheme.js';

const MICRO = 1_000_000n;
const micro = (v) => (/^\d+$/.test(String(v ?? '')) ? BigInt(v) : 0n);
const ccd = (m) => {
  const neg = m < 0n; const a = neg ? -m : m;
  const s = `${a / MICRO}.${String(a % MICRO).padStart(6, '0')}`.replace(/\.?0+$/, '');
  return `${neg ? '-' : ''}${s || '0'}`;
};

// One sponsor-history entry -> a deposit (CCD sent to the sponsor) or a sponsored payment (with its fee), or null.
export function feeEvent(t, sponsor) {
  const d = t?.details || {};
  const day = Number.isFinite(t?.blockTime) ? new Date(t.blockTime * 1000).toISOString().slice(0, 10) : null;
  if (d.outcome !== 'success') {
    // A failed sponsored transaction still cost the sponsor its fee.
    if (t?.sponsor?.sponsor === sponsor) return { kind: 'payment', to: d.transferDestination ?? null, fee: micro(t.sponsor.cost), day, time: t.blockTime };
    return null;
  }
  if (t?.sponsor?.sponsor === sponsor) return { kind: 'payment', to: d.transferDestination ?? tokenTo(d), fee: micro(t.sponsor.cost), day, time: t.blockTime };
  if ((d.type === 'transfer' || d.type === 'transferWithMemo') && d.transferDestination === sponsor && d.transferSource && d.transferSource !== sponsor) {
    return { kind: 'deposit', from: d.transferSource, amount: micro(d.transferAmount), day, time: t.blockTime };
  }
  return null;
}

function tokenTo(d) {
  for (const e of d.events || []) {
    const m = /^Transferred [\d.]+ \S+ from \S+ to (\S+)/.exec(String(e));
    if (m) return m[1];
  }
  return null;
}

export function createFeeCredit({ network, sponsor, url = WALLET_PROXY[network], fetch = globalThis.fetch, freePerDay = 3, reserveMicro = 6n * MICRO, ttlMs = 60_000, now = () => Date.now(), limit = 1000, maxPages = 200 } = {}) {
  let cached = null, at = 0, pending = null;
  let newest = null; // the history id of the newest transaction in `cached`: a later read asks only for what came after it
  // account -> [{ at, until, key, uses }], oldest `at` first: the payments this process sponsored and may not have seen on
  // chain yet. `until`: from then on it can't land any more. `key`: the buyer's account and nonce of a prepared one.
  const local = new Map();
  // The sponsor's whole history, page by page: a deposit counts however many payments ago it was made (one page alone
  // forgets it after `limit` transactions). A history that can't be read to its end is an error, never a short answer.
  async function load() {
    const fresh = []; // newest first
    let from = null;
    for (let page = 0; ; page++) {
      if (page >= maxPages) throw new Error('the sponsor history is longer than this reads');
      const res = await fetch(`${url}/v0/accTransactions/${encodeURIComponent(sponsor)}?limit=${limit}&order=descending${from === null ? '' : `&from=${from}`}`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`wallet proxy ${res.status}`);
      const body = await res.json();
      const list = body.transactions;
      if (!Array.isArray(list) || (!list.length && !page && newest !== null)) throw new Error('the wallet proxy sent no history');
      const known = newest === null ? -1 : list.findIndex((t) => t.id <= newest);
      const end = known >= 0 || list.length < Math.min(limit, Number(body.limit) || limit); // body.limit: the page size it used
      // The newest transaction read before is not in the history any more (it was numbered anew): read it all again.
      if (newest !== null && end && list[known]?.id !== newest) { newest = null; return load(); }
      fresh.push(...(known < 0 ? list : list.slice(0, known)));
      if (end) break;
      const last = list[list.length - 1].id;
      if (!Number.isSafeInteger(last) || (from !== null && last >= from)) throw new Error('the wallet proxy history can\'t be paged');
      from = last;
    }
    const before = newest === null ? [] : cached;
    if (Number.isSafeInteger(fresh[0]?.id)) newest = fresh[0].id;
    const keys = new Map(); // address -> account (accountKey), worked out once for each address
    const account = (a) => { if (!a) return a; if (!keys.has(a)) keys.set(a, accountKey(a)); return keys.get(a); };
    const events = fresh.map((t) => feeEvent(t, sponsor)).filter(Boolean).map((e) => (e.kind === 'deposit' ? { ...e, from: account(e.from) } : { ...e, to: account(e.to) }));
    return [...before, ...events.reverse()]; // oldest first
  }
  // What one more payment costs: the network's fee is set in euro, so in CCD it moves with the price. The middle fee of
  // the last 20 payments, and never less than reserveMicro. The middle one, not the highest: these are payments to every
  // seller, and one expensive payment to somebody else must not make this seller's deposit too small.
  function reserveOf(evs) {
    const fees = evs.filter((e) => e.kind === 'payment' && e.to).slice(-20).map((e) => e.fee).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const middle = fees[fees.length >> 1] ?? 0n;
    return middle > reserveMicro ? middle : reserveMicro;
  }
  async function events() {
    if (cached && now() - at < ttlMs) return cached;
    pending ??= load().then((e) => { cached = e; at = now(); return e; }).finally(() => { pending = null; });
    return pending;
  }
  // The payments to this seller that this process sponsored and the chain doesn't show yet. Each payment on chain answers
  // for one of them; one that has expired can't cost anything any more. An entry is kept a while after that, so that the
  // payment on chain that belongs to an old one doesn't answer for a newer one.
  const HOLD_MS = 6 * 60_000; // when the caller gives no `until`: longer than any transaction /prepare signs can take
  function pendingOf(seller, evs) {
    const t = now();
    const mine = (local.get(seller) ?? []).filter((e) => e.until > t - HOLD_MS);
    if (mine.length) local.set(seller, mine); else local.delete(seller);
    if (!mine.length) return 0;
    const landed = evs.filter((e) => e.kind === 'payment' && e.to === seller).map((e) => e.time * 1000);
    let i = 0, n = 0;
    for (const e of mine) {
      while (i < landed.length && landed[i] < e.at - 30_000) i++; // 30 s: the chain's clock and this one
      if (i < landed.length) i++;
      else if (e.until > t) n += 1;
    }
    return n;
  }
  function tally(payTo, evs) {
    const seller = accountKey(payTo);
    const today = new Date(now()).toISOString().slice(0, 10);
    const reserve = reserveOf(evs);
    let deposited = 0n, charged = 0n;
    const perDay = new Map();
    for (const e of evs) {
      if (e.kind === 'deposit' && e.from === seller) deposited += e.amount;
      if (e.kind === 'payment' && e.to === seller) {
        const n = (perDay.get(e.day) ?? 0) + 1;
        perDay.set(e.day, n);
        if (n > freePerDay) charged += e.fee; // the free ones of each day cost the seller nothing
      }
    }
    const todayCount = (perDay.get(today) ?? 0) + pendingOf(seller, evs);
    const extraToday = Math.max(0, todayCount - Math.max(freePerDay, perDay.get(today) ?? 0));
    const balance = deposited - charged - BigInt(extraToday) * reserve; // not yet on chain: count the reserve
    const freeLeft = Math.max(0, freePerDay - todayCount);
    return {
      payTo, free_per_day: freePerDay, free_left_today: freeLeft,
      deposited_ccd: ccd(deposited), charged_ccd: ccd(charged), balance_ccd: ccd(balance), needed_ccd: ccd(reserve),
      ok: freeLeft > 0 || balance >= reserve,
    };
  }
  return {
    freePerDay,
    async standing(payTo) { return tally(payTo, await events()); },
    // Take one payment from this seller's credit: { ok: false } when it has none, else { ok: true, release }. Checking and
    // counting happen in one go, so of two payments at the same moment only one gets the last one. `release()` gives it
    // back when nothing was signed after all. `key`: transactions of which only one can land (one buyer account and one
    // nonce) take one payment together, which counts until the last of them expires (`until`, ms).
    async take(payTo, { key = null, until = now() + HOLD_MS } = {}) {
      const evs = await events();
      const seller = accountKey(payTo);
      const mine = () => local.get(seller) ?? [];
      let entry = key === null ? undefined : mine().find((e) => e.key === key && e.until > now());
      if (!entry) {
        if (!tally(payTo, evs).ok) return { ok: false };
        entry = { key, until: 0, uses: 0 };
      }
      entry.at = now();
      entry.until = Math.max(entry.until, until);
      entry.uses += 1;
      local.set(seller, [...mine().filter((e) => e !== entry), entry]);
      let held = true;
      return { ok: true, release() {
        if (!held) return;
        held = false;
        entry.uses -= 1;
        if (!entry.uses) local.set(seller, mine().filter((e) => e !== entry));
      } };
    },
    // Does this buyer account hold a payment from this seller's credit already (prepared and not expired)?
    holds(payTo, buyer) {
      return (local.get(accountKey(payTo)) ?? []).some((e) => e.until > now() && e.key?.startsWith(`${accountKey(buyer)}:`));
    },
  };
}
