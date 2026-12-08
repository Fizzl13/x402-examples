// The transactions page (Frits, 8 Dec 2026: "een transactieoverzicht en een zoekbalk om ze op te zoeken zoals de
// andere facilitators eruit zien"): every transaction this facilitator's sponsor paid the fee for, newest first, read
// from the chain through Concordium's wallet proxy (the same source as GET /payments, src/history.js, but paged through
// the whole history instead of the last 100), and a search over it: a transaction hash, an account (payer or payee),
// a token, or a date (YYYY-MM-DD).
//
// Cached for ttlMs; a failed read keeps the last answer. Read-only: nothing here signs or sends.
import { WALLET_PROXY, sponsoredPayment } from './history.js';

const HEX = /^[0-9a-f]{6,64}$/;
const ACCOUNT_PART = /^[1-9A-HJ-NP-Za-km-z]{6,50}$/;
const DAY = /^\d{4}-\d{2}(-\d{2})?$/;

// One sponsored transaction for the page: the payment fields of src/history.js, or for a sponsored transaction that
// moved no money (a mandate written or revoked, a contract update) its kind as the wallet proxy describes it.
export function explorerRow(t, sponsor) {
  const p = sponsoredPayment(t, sponsor);
  if (!p) return null;
  const moved = Boolean(p.asset && p.amount !== null);
  return { ...p, kind: moved ? 'payment' : String(t.details?.description || t.details?.type || 'other').slice(0, 60) };
}

// The rows that match a search. Empty query: all rows.
//   a hex string (6-64 chars): transaction hashes that start with it
//   an account or the start of one (6-50 base58 chars): payer or payee starts with it
//   a date (YYYY-MM or YYYY-MM-DD): rows of that day or month (UTC)
//   anything else: token name (CCD, EURR, VCHF…) or kind, case-insensitive
export function search(rows, q) {
  const s = String(q ?? '').trim();
  if (!s) return rows;
  const low = s.toLowerCase();
  if (HEX.test(low) && !ACCOUNT_PART.test(s.replace(/[0-9a-f]/g, ''))) {
    const hits = rows.filter((r) => r.tx.startsWith(low));
    if (hits.length || low.length >= 12) return hits;
  }
  if (DAY.test(s)) return rows.filter((r) => String(r.time ?? '').startsWith(s));
  if (ACCOUNT_PART.test(s)) {
    const hits = rows.filter((r) => String(r.from ?? '').startsWith(s) || String(r.to ?? '').startsWith(s));
    if (hits.length) return hits;
  }
  return rows.filter((r) => String(r.asset ?? '').toLowerCase() === low || String(r.kind).toLowerCase().includes(low));
}

export function createExplorer({ network, sponsor, url = WALLET_PROXY[network], fetch = globalThis.fetch, ttlMs = 60_000, pageSize = 1000, maxPages = 10, now = () => Date.now() } = {}) {
  let cached = null, at = 0, pending = null;
  async function load() {
    const rows = [];
    let from = null, partial = false;
    for (let page = 0; page < maxPages; page += 1) {
      const res = await fetch(`${url}/v0/accTransactions/${encodeURIComponent(sponsor)}?limit=${pageSize}&order=descending${from ? `&from=${from}` : ''}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`wallet proxy ${res.status}`);
      const list = (await res.json()).transactions || [];
      for (const t of list) { const r = explorerRow(t, sponsor); if (r) rows.push(r); }
      if (list.length < pageSize) { partial = false; break; }
      from = list[list.length - 1].id;
      partial = true;
    }
    return { network, sponsor, read_at: new Date(now()).toISOString(), partial, rows };
  }
  return {
    // Every sponsored transaction known (newest first), or null when none could be read yet.
    async get() {
      if (!url || !sponsor) return null;
      if (cached && now() - at < ttlMs) return cached;
      pending ??= load().then((h) => { cached = h; at = now(); return h; }).catch(() => cached).finally(() => { pending = null; });
      return pending;
    },
  };
}

// The JSON answer of GET /transactions.json: the matching rows, a page of them, and the totals of the match.
export function explorerAnswer(data, { q = '', page = 1, perPage = 50 } = {}) {
  const hits = search(data.rows, q);
  const ok = hits.filter((r) => r.ok);
  const fees = ok.reduce((s, r) => s + Math.round(Number(r.fee_ccd || 0) * 1e6), 0) / 1e6;
  const pages = Math.max(1, Math.ceil(hits.length / perPage));
  const p = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), pages);
  return {
    network: data.network, sponsor: data.sponsor, read_at: data.read_at, partial: data.partial,
    q: String(q ?? '').trim(), total: hits.length, succeeded: ok.length, fees_ccd: Number(fees.toFixed(6)),
    page: p, pages, items: hits.slice((p - 1) * perPage, p * perPage),
  };
}
