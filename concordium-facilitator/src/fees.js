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
  const local = new Map(); // `${day}|${payTo}` -> payments sponsored by this process today and not yet seen on chain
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
    return [...before, ...fresh.map((t) => feeEvent(t, sponsor)).filter(Boolean).reverse()]; // oldest first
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
    pending ??= load().then((e) => { cached = e; at = now(); local.clear(); return e; }).finally(() => { pending = null; });
    return pending;
  }
  return {
    freePerDay,
    async standing(payTo) {
      const today = new Date(now()).toISOString().slice(0, 10);
      const evs = await events();
      const reserve = reserveOf(evs);
      let deposited = 0n, charged = 0n;
      const perDay = new Map();
      for (const e of evs) {
        if (e.kind === 'deposit' && e.from === payTo) deposited += e.amount;
        if (e.kind === 'payment' && e.to === payTo) {
          const n = (perDay.get(e.day) ?? 0) + 1;
          perDay.set(e.day, n);
          if (n > freePerDay) charged += e.fee; // the free ones of each day cost the seller nothing
        }
      }
      const todayCount = (perDay.get(today) ?? 0) + (local.get(`${today}|${payTo}`) ?? 0);
      const extraToday = Math.max(0, todayCount - Math.max(freePerDay, perDay.get(today) ?? 0));
      const balance = deposited - charged - BigInt(extraToday) * reserve; // not yet on chain: count the reserve
      const freeLeft = Math.max(0, freePerDay - todayCount);
      return {
        payTo, free_per_day: freePerDay, free_left_today: freeLeft,
        deposited_ccd: ccd(deposited), charged_ccd: ccd(charged), balance_ccd: ccd(balance), needed_ccd: ccd(reserve),
        ok: freeLeft > 0 || balance >= reserve,
      };
    },
    // Count a payment this process sponsored, until the chain read shows it.
    count(payTo) {
      const key = `${new Date(now()).toISOString().slice(0, 10)}|${payTo}`;
      local.set(key, (local.get(key) ?? 0) + 1);
    },
  };
}
