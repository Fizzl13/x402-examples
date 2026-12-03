// This facilitator's public numbers, read from the chain (30 Nov 2026: asked to publish payment volume, the fees it
// sponsors and its CCD working balances). Every payment the sponsor account paid the fee for is in its account history
// on Concordium (the wallet proxy lists it), so the numbers need no log of ours and anyone can check them:
//   per UTC day: sponsored payments, how many came from outside Fizzl, the amount moved per asset, the fees paid (CCD)
//   balances: the sponsor's CCD (what pays the fees) and the accounts sellers are paid into (STATS_ACCOUNTS)
// GET /stats.json (JSON; /stats too for a program) and GET /stats in a browser (a page that also shows Fizzl Pay's own numbers from buy.fizzl.eu/v1/pay-stats).
// Cached for 5 minutes. Own payers (Fizzl's test accounts) via STATS_OWN_ACCOUNTS.
import { WALLET_PROXY, sponsoredPayment } from './history.js';

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
/** Which Concordium chain a facilitator network id is: 'mainnet', 'testnet' or null. */
export const chainName = (network) => ({ 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'mainnet', 'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'testnet' })[network] ?? null;
const DAY_MS = 86_400_000;
const micro = (s) => { const [i, f = ''] = String(s ?? '0').split('.'); return BigInt(i || '0') * 1_000_000n + BigInt((f + '000000').slice(0, 6)); };
const ccd = (m) => { const neg = m < 0n; const v = neg ? -m : m; const s = `${v / 1_000_000n}.${String(v % 1_000_000n).padStart(6, '0')}`.replace(/\.?0+$/, ''); return `${neg ? '-' : ''}${s || '0'}`; };

export function createStats({ network, sponsor, url = WALLET_PROXY[network], fetch = globalThis.fetch, accounts = [], own = [], agents = [], days = 30, now = () => Date.now(), ttlMs = 5 * 60_000, maxPages = 10 } = {}) {
  const ownSet = new Set(own.filter((a) => ACCOUNT_RE.test(a)));
  const named = accounts.filter((a) => a && ACCOUNT_RE.test(a.address));
  // Agents that pay on their own under a mandate (STATS_AGENTS): what they bought, from the chain.
  const buyers = agents.filter((a) => a && ACCOUNT_RE.test(a.address));
  async function history(since) {
    const out = [];
    let from = null;
    for (let page = 0; page < maxPages; page++) {
      const q = `limit=100&order=descending${from ? `&from=${from}` : ''}`;
      const res = await fetch(`${url}/v0/accTransactions/${encodeURIComponent(sponsor)}?${q}`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`wallet proxy ${res.status}`);
      const list = (await res.json()).transactions || [];
      for (const t of list) { const p = sponsoredPayment(t, sponsor); if (p) out.push(p); }
      const last = list[list.length - 1];
      if (list.length < 100 || !last || (Number(last.blockTime) * 1000) < since) return { payments: out, complete: true };
      from = last.id;
    }
    return { payments: out, complete: false };
  }
  async function balance(address) {
    const res = await fetch(`${url}/v0/accBalance/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const b = await res.json();
    const amount = b?.finalizedBalance?.accountAmount ?? b?.currentBalance?.accountAmount;
    return /^\d+$/.test(String(amount)) ? ccd(BigInt(amount)) : null;
  }
  async function load() {
    const t = now();
    const since = t - days * DAY_MS;
    const { payments, complete } = await history(since);
    const inPeriod = payments.filter((p) => p.ok && p.time && Date.parse(p.time) >= since);
    const byDay = new Map();
    const total = { payments: 0, outside: 0, other: 0, fees: 0n, amounts: {} };
    for (const p of inPeriod) {
      const day = p.time.slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, { payments: 0, outside: 0, other: 0, fees: 0n, amounts: {} });
      for (const d of [byDay.get(day), total]) {
        d.fees += micro(p.fee_ccd);
        // Not a transfer (an owner's mandate written or revoked, sponsored too): counted apart from payments.
        if (!p.asset) { d.other += 1; continue; }
        d.payments += 1;
        if (!ownSet.has(p.from)) d.outside += 1;
        if (p.asset && p.amount) d.amounts[p.asset] = ccd(micro(d.amounts[p.asset] ?? '0') + micro(p.amount));
      }
    }
    const shape = (d) => ({ payments: d.payments, outside_payments: d.outside, other_sponsored: d.other, amounts: d.amounts, fees_ccd: ccd(d.fees) });
    const agentRows = buyers.map((a) => {
      const paid = inPeriod.filter((p) => p.from === a.address && p.asset);
      const amounts = {};
      for (const p of paid) if (p.amount) amounts[p.asset] = ccd(micro(amounts[p.asset] ?? '0') + micro(p.amount));
      return { role: a.role, address: a.address, payments: paid.length, amounts, last: paid.slice(0, 10).map((p) => ({ tx: p.tx, time: p.time, to: p.to, asset: p.asset, amount: p.amount })) };
    });
    const balances = [{ role: 'sponsor (pays the network fees)', address: sponsor }, ...named, ...buyers.filter((b) => !named.some((n) => n.address === b.address))].map((a) => ({ ...a }));
    await Promise.all(balances.map(async (a) => { a.ccd = await balance(a.address).catch(() => null); }));
    return {
      facilitator: network,
      chain: chainName(network),
      sponsor,
      period: { from: new Date(since).toISOString().slice(0, 10), to: new Date(t).toISOString().slice(0, 10), days },
      updated: new Date(t).toISOString(),
      complete,
      total: shape(total),
      days: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, d]) => ({ day, ...shape(d) })),
      balances,
      agents: agentRows,
      source: `${url}/v0/accTransactions/${sponsor} (every payment this sponsor paid the fee for)`,
    };
  }
  let cached = null, at = 0, pending = null;
  return {
    async get() {
      if (!url || !sponsor) return null;
      if (cached && now() - at < ttlMs) return cached;
      pending ??= load().then((s) => { cached = s; at = now(); return s; }).catch((err) => { if (cached) return cached; throw err; }).finally(() => { pending = null; });
      return pending;
    },
  };
}

// STATS_ACCOUNTS: "role=address,role=address" (e.g. "Fizzl Pay=45R4…,refund account=3abc…").
export function statsAccounts(text) {
  return String(text || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.lastIndexOf('=');
    return i > 0 ? { role: s.slice(0, i).trim(), address: s.slice(i + 1).trim() } : { role: 'account', address: s };
  }).filter((a) => ACCOUNT_RE.test(a.address));
}
