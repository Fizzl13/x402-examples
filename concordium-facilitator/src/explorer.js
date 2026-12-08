// The transactions page (Frits, 8 Dec 2026: "een transactieoverzicht en een zoekbalk om ze op te zoeken zoals de
// andere facilitators eruit zien"): every transaction this facilitator's sponsor paid the fee for, newest first, read
// from the chain through Concordium's wallet proxy (the same source as GET /payments, src/history.js, but paged through
// the whole history instead of the last 100), and a search over it: a transaction hash, an account (payer or payee),
// a token, or a date (YYYY-MM-DD).
//
// Each row also says (Frits, same day: "namen, soort, detail"):
//   - who the accounts are: Fizzl's own accounts by name (the same lists as GET /stats: STATS_ACCOUNTS, STATS_AGENTS,
//     STATS_OWN_ACCOUNTS), every other payer marked as from outside Fizzl;
//   - what kind of transaction it is, from the memo our sponsor signed (src/memo-line.js): Fizzl Pay, Fizzl Checkout, an
//     x402 payment, a refund; a sponsored transaction that moved no money by its kind on chain (a mandate written);
//   - the memo as text and the receipt fingerprint in it, for the transaction's own page.
//
// The wallet proxy lists a transfer with a memo without the memo itself (as seen on 8 Dec 2026), so the memos come from
// CCDScan's public GraphQL API, a batch of transactions per request; a memo never changes, so each is read once.
//
// Cached for ttlMs; a failed read keeps the last answer. Read-only: nothing here signs or sends.
import { WALLET_PROXY, sponsoredPayment } from './history.js';
import { plainCborText, memoToken } from './memo-line.js';

const HEX = /^[0-9a-f]{6,64}$/;
const ACCOUNT_PART = /^[1-9A-HJ-NP-Za-km-z]{6,50}$/;
const DAY = /^\d{4}-\d{2}(-\d{2})?$/;

// A memo as text: a plain CBOR text string (our CCD memos), the text inside CBOR tag 24 around a byte string (PLT
// memos), or the readable bytes; null when it holds nothing readable.
export function memoText(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-f]+$/i.test(hex) || hex.length % 2) return null;
  const b = Buffer.from(hex, 'hex');
  // A CBOR text string at the start, or a few bytes in (after a tag 24 and a byte-string head, as in a PLT memo).
  for (let i = 0; i <= Math.min(6, b.length - 1); i += 1) {
    const t = plainCborText(b.subarray(i));
    if (t !== null) return t;
  }
  const s = b.toString('utf8');
  const at = s.search(/\{|x402/); // a JSON object or a bare fingerprint in other wrapping
  const text = at >= 0 ? s.slice(at).replace(/[^\x20-\x7e]/g, '') : '';
  return text.length >= 8 ? text : null;
}

// The kind of a payment, from its memo text.
export function kindOf(text) {
  if (!text) return 'Transfer';
  let o = null;
  try { o = JSON.parse(text); } catch { /* not JSON: an old memo, the fingerprint alone */ }
  if (o && typeof o === 'object') {
    if ('Refund from Fizzl' in o) return 'Refund';
    if ('Fizzl Pay' in o) return 'Fizzl Pay';
    if ('Fizzl Checkout' in o) return 'Fizzl Checkout';
    if ('x402 payment' in o) return 'x402 payment';
  }
  if (/x402refund:/.test(text)) return 'Refund';
  if (/x402r?:[0-9a-f]{64}/.test(text)) return 'x402 payment';
  return 'Transfer';
}

// CCDScan's GraphQL API per network (memos only).
export const CCDSCAN = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'https://api-ccdscan-fungy.mainnet.concordium.software/api/graphql',
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'https://api-ccdscan-fungy.testnet.concordium.com/api/graphql',
};

// The memos of transactions (hex, as on chain) from CCDScan: Map hash -> memo hex, or null when it has none. Hashes it
// could not read are left out, so they are asked again next time.
export function createMemoReader({ url, fetch = globalThis.fetch, batch = 20 } = {}) {
  return async function memos(hashes) {
    const out = new Map();
    const list = hashes.filter((h) => /^[0-9a-f]{64}$/.test(h));
    for (let i = 0; url && i < list.length; i += batch) {
      const part = list.slice(i, i + batch);
      const query = `{ ${part.map((h, j) => `t${j}: transactionByTransactionHash(transactionHash: "${h}") { result { ... on Success { events { nodes { ... on TransferMemo { rawHex } ... on TokenUpdate { event { ... on TokenTransferEvent { memo { bytes } } } } } } } } }`).join(' ')} }`;
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const data = (await res.json()).data || {};
        part.forEach((h, j) => {
          const tx = data[`t${j}`];
          if (!tx) return;
          const nodes = tx.result?.events?.nodes || [];
          const hex = nodes.map((n) => n.rawHex || n.event?.memo?.bytes).find((m) => typeof m === 'string' && /^[0-9a-f]+$/i.test(m));
          out.set(h, hex ? hex.toLowerCase() : null);
        });
      } catch { /* left out: asked again next time */ }
    }
    return out;
  };
}

// The kind, memo text and receipt fingerprint of a payment, from its memo (hex).
function memoFields(hex) {
  const memo = memoText(hex);
  const token = memo ? memoToken(memo) : null;
  return { kind: kindOf(memo), memo, receipt: token && /^x402(?:refund|r)?:[0-9a-f]{64}$/.test(token) ? token : null };
}

// PLT payments (token updates) the sponsor paid for. The wallet proxy leaves them out of the sponsor's list (seen 8 Dec
// 2026: 125 there, 155 on CCDScan, the 30 missing all token updates or older), so they come from CCDScan's account list:
// newest first, a page at a time, until a page holds nothing new (`known`: every hash a finished read saw; added to only
// when the whole read worked, so a page that failed is read again next time). Rows as sponsoredPayment's, plus memoHex.
const TOKEN_PAGE = (sponsor, first, after) => `{ accountByAddress(accountAddress: "${sponsor}") { transactions(first: ${first}${after ? `, after: "${after}"` : ''}) { pageInfo { hasNextPage endCursor } nodes { transaction { transactionHash ccdCost block { blockSlotTime } senderAccountAddress { asString } sponsorAccountAddress { asString } transactionType { ... on AccountTransaction { accountTransactionType } } result { __typename ... on Success { events { nodes { ... on TokenUpdate { tokenId event { ... on TokenTransferEvent { from { address { asString } } to { address { asString } } amount { value decimals } memo { bytes } } } } } } } } } } } } }`;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
export function createTokenReader({ url, sponsor, fetch = globalThis.fetch, pageSize = 50, maxPages = 40 } = {}) {
  return async function tokenPayments(known = new Set()) {
    const out = [], saw = [];
    if (!url || !BASE58.test(String(sponsor))) return out;
    let after = null;
    for (let page = 0; page < maxPages; page += 1) {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: TOKEN_PAGE(sponsor, pageSize, after) }), signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`ccdscan ${res.status}`);
      const list = (await res.json()).data?.accountByAddress?.transactions;
      if (!list) break;
      let fresh = 0;
      for (const { transaction: t } of list.nodes || []) {
        const hash = String(t?.transactionHash ?? '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(hash) || known.has(hash)) continue;
        fresh += 1;
        saw.push(hash);
        if (t.sponsorAccountAddress?.asString !== sponsor || t.transactionType?.accountTransactionType !== 'TOKEN_UPDATE') continue;
        const ev = (t.result?.events?.nodes || []).find((n) => n?.event?.amount);
        const amt = ev?.event?.amount;
        const dec = Number(amt?.decimals);
        out.push({
          tx: hash,
          time: t.block?.blockSlotTime ? new Date(t.block.blockSlotTime).toISOString() : null,
          ok: t.result?.__typename === 'Success',
          from: ev?.event?.from?.address?.asString ?? t.senderAccountAddress?.asString ?? null,
          to: ev?.event?.to?.address?.asString ?? null,
          asset: ev ? String(ev.tokenId).slice(0, 20) : null,
          amount: amt && /^\d+$/.test(String(amt.value)) && Number.isInteger(dec) && dec >= 0 && dec <= 30 ? atomic(String(amt.value), dec) : null,
          fee_ccd: /^\d+$/.test(String(t.ccdCost)) ? atomic(String(t.ccdCost), 6) : null,
          memoHex: typeof ev?.event?.memo?.bytes === 'string' ? ev.event.memo.bytes : null,
        });
      }
      if (!list.pageInfo?.hasNextPage || !fresh) break;
      after = list.pageInfo.endCursor;
    }
    for (const h of saw) known.add(h);
    return out;
  };
}
function atomic(v, d) {
  if (!d) return v.replace(/^0+(?=\d)/, '');
  const s = v.padStart(d + 1, '0');
  return `${s.slice(0, -d)}.${s.slice(-d)}`.replace(/\.?0+$/, '') || '0';
}

// A PLT payment from CCDScan as a page row (same fields as explorerRow).
export function tokenRow(p, sponsor, who = {}) {
  const moved = Boolean(p.asset && p.amount !== null);
  const name = (a) => (a && who.labels?.get(a)) || null;
  const { memoHex, ...rest } = p;
  return {
    ...rest,
    ...(moved ? memoFields(memoHex) : { kind: 'Token update', memo: null, receipt: null }),
    from_name: name(p.from),
    to_name: name(p.to),
    outside: Boolean(p.from) && !(who.own?.has(p.from)) && p.from !== sponsor,
  };
}

// One sponsored transaction for the page: the payment fields of src/history.js, its kind and memo, and who the accounts
// are (`who`: { labels: Map account -> name, own: Set of Fizzl's own payers }).
export function explorerRow(t, sponsor, who = {}) {
  const p = sponsoredPayment(t, sponsor);
  if (!p) return null;
  const moved = Boolean(p.asset && p.amount !== null);
  const fields = moved ? memoFields(t.details?.memo) : { kind: String(t.details?.description || t.details?.type || 'other').slice(0, 60), memo: null, receipt: null };
  const name = (a) => (a && who.labels?.get(a)) || null;
  return {
    ...p,
    ...fields,
    // A memo the wallet proxy did not include (read from CCDScan by createExplorer).
    memo_unread: moved && !fields.memo && (/memo/i.test(String(t.details?.description || '')) || /token/i.test(String(t.details?.type || ''))),
    from_name: name(p.from),
    to_name: name(p.to),
    outside: Boolean(p.from) && !(who.own?.has(p.from)) && p.from !== sponsor,
  };
}

// The rows that match a search. Empty query: all rows.
//   a hex string (6-64 chars): transaction hashes that start with it
//   an account or the start of one (6-50 base58 chars): payer or payee starts with it
//   a date (YYYY-MM or YYYY-MM-DD): rows of that day or month (UTC)
//   anything else: token name (CCD, EURR, VCHF…), kind (Fizzl Pay, refund…) or an account's name, case-insensitive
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
  return rows.filter((r) => String(r.asset ?? '').toLowerCase() === low || String(r.kind).toLowerCase().includes(low)
    || String(r.from_name ?? '').toLowerCase().includes(low) || String(r.to_name ?? '').toLowerCase().includes(low));
}

// Fizzl's own accounts by name, from the same settings GET /stats uses: named accounts (role=address), agents, own
// payers without a name, and the sponsor. A role's note in brackets is left off ("Fizzl Pay (paid into)" -> "Fizzl Pay").
export function whoIs({ sponsor, accounts = [], agents = [], own = [], ownName = 'Fizzl (own account)' } = {}) {
  const labels = new Map();
  const clean = (r) => String(r).replace(/\s*\(.*\)\s*$/, '').trim();
  for (const a of own) labels.set(a, ownName);
  for (const a of accounts) labels.set(a.address, clean(a.role));
  for (const a of agents) labels.set(a.address, `Fizzl ${clean(a.role)}`);
  if (sponsor) labels.set(sponsor, 'Fizzl sponsor');
  return { labels, own: new Set([...own, ...accounts.map((a) => a.address), ...agents.map((a) => a.address)]) };
}

export function createExplorer({ network, sponsor, url = WALLET_PROXY[network], fetch = globalThis.fetch, who = {}, memos = createMemoReader({ url: CCDSCAN[network], fetch }), tokens = createTokenReader({ url: CCDSCAN[network], sponsor, fetch }), maxMemos = 300, ttlMs = 60_000, pageSize = 1000, maxPages = 10, now = () => Date.now() } = {}) {
  let cached = null, at = 0, pending = null;
  const memoCache = new Map(); // hash -> memo hex or null; a memo never changes
  const tokenCache = new Map(); // hash -> PLT payment row from CCDScan (a finished transaction never changes)
  const seen = new Set(); // every hash CCDScan's list showed in a finished read: the next read stops at a page it knows
  async function load() {
    const rows = [];
    let from = null, partial = false;
    for (let page = 0; page < maxPages; page += 1) {
      const res = await fetch(`${url}/v0/accTransactions/${encodeURIComponent(sponsor)}?limit=${pageSize}&order=descending${from ? `&from=${from}` : ''}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`wallet proxy ${res.status}`);
      const list = (await res.json()).transactions || [];
      for (const t of list) { const r = explorerRow(t, sponsor, who); if (r) rows.push(r); }
      if (list.length < pageSize) { partial = false; break; }
      from = list[list.length - 1].id;
      partial = true;
    }
    // Memos the wallet proxy left out, newest first, at most maxMemos new ones per read.
    const unread = rows.filter((r) => r.memo_unread && !memoCache.has(r.tx)).map((r) => r.tx).slice(0, maxMemos);
    if (unread.length && memos) for (const [h, hex] of await memos(unread).catch(() => new Map())) memoCache.set(h, hex);
    for (const r of rows) {
      if (r.memo_unread && memoCache.get(r.tx)) Object.assign(r, memoFields(memoCache.get(r.tx)));
      delete r.memo_unread;
    }
    // PLT payments the wallet proxy left out (CCDScan). A failed read keeps what was read before.
    const have = new Set(rows.map((r) => r.tx));
    if (tokens) {
      for (const p of await tokens(seen).catch(() => [])) tokenCache.set(p.tx, p);
    }
    for (const p of tokenCache.values()) if (!have.has(p.tx)) rows.push(tokenRow(p, sponsor, who));
    rows.sort((a, b) => String(b.time ?? '').localeCompare(String(a.time ?? '')));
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

// The JSON answer of GET /transactions.json: the matching rows (all, or only payments from outside Fizzl with
// outside: true), a page of them, and the totals of the match.
export function explorerAnswer(data, { q = '', page = 1, perPage = 50, outside = false } = {}) {
  const found = search(data.rows, q);
  const hits = outside ? found.filter((r) => r.outside && r.kind !== 'Refund') : found;
  const ok = hits.filter((r) => r.ok);
  const fees = ok.reduce((s, r) => s + Math.round(Number(r.fee_ccd || 0) * 1e6), 0) / 1e6;
  const pages = Math.max(1, Math.ceil(hits.length / perPage));
  const p = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), pages);
  return {
    network: data.network, sponsor: data.sponsor, read_at: data.read_at, partial: data.partial,
    q: String(q ?? '').trim(), outside: Boolean(outside), total: hits.length, succeeded: ok.length, fees_ccd: Number(fees.toFixed(6)),
    outside_count: found.filter((r) => r.outside && r.ok && r.kind !== 'Refund').length,
    page: p, pages, items: hits.slice((p - 1) * perPage, p * perPage),
  };
}

// One transaction by its hash, from the cached list (null: not one this facilitator sponsored, as far as it read).
export function findTx(data, hash) {
  const h = String(hash ?? '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(h) ? data.rows.find((r) => r.tx === h) ?? null : null;
}
