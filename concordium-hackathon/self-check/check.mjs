// The checks of fizzl.eu/concordium/proof/, on what a Concordium node says about each transaction. No Fizzl server,
// no CCDScan: a transaction is read with GetBlockItemStatus and its block with GetBlockInfo (self-check.mjs), turned
// into the same flat shape the proof page uses (flatten), and judged by the same rules (checksFor, cross).
import { CLAIMS, NAMES, short, ccd } from './claims.mjs';

export const TYPE_OF = {
  transfer: 'SIMPLE_TRANSFER',
  transferWithMemo: 'SIMPLE_TRANSFER_WITH_MEMO',
  update: 'UPDATE_SMART_CONTRACT_INSTANCE',
  initContract: 'INITIALIZE_SMART_CONTRACT_INSTANCE',
};
const TYPE_NAME = {
  SIMPLE_TRANSFER_WITH_MEMO: 'a transfer with a memo',
  SIMPLE_TRANSFER: 'a transfer',
  UPDATE_SMART_CONTRACT_INSTANCE: 'a smart contract call',
  INITIALIZE_SMART_CONTRACT_INSTANCE: 'a new smart contract instance',
};
const who = (a) => (NAMES[a] ? NAMES[a].replace(/^(Our|The) /, (w) => w.toLowerCase()) : short(a)); // 'our sponsor', 'Fizzl'

// A memo is CBOR: a text string, or (from @x402/concordium) a tag-24 byte string that holds one.
export function cborText(bytes) {
  let i = 0;
  const len = (ai) => {
    if (ai < 24) return ai;
    if (ai === 24) return bytes[i++];
    if (ai === 25) { const v = (bytes[i] << 8) | bytes[i + 1]; i += 2; return v; }
    return -1;
  };
  const ib = bytes[i++];
  const mt = ib >> 5;
  if (mt === 3) { const n = len(ib & 31); return n < 0 ? null : Buffer.from(bytes.slice(i, i + n)).toString('utf8'); }
  if (mt === 6 && len(ib & 31) === 24) {
    const ib2 = bytes[i++];
    if (ib2 >> 5 !== 2) return null;
    const n = len(ib2 & 31);
    return n < 0 ? null : cborText(bytes.slice(i, i + n));
  }
  return null;
}
export const memoText = (hex) => {
  if (typeof hex !== 'string' || !hex) return null;
  try { return cborText(Uint8Array.from(Buffer.from(hex, 'hex'))); } catch { return null; }
};

const str = (v) => (v == null ? null : typeof v === 'object' && 'address' in v ? String(v.address) : String(v));
const index = (a) => (a && a.index != null ? Number(a.index) : null);

// GetBlockItemStatus (+ GetBlockInfo for the block's time and height) -> the proof page's shape.
export function flatten(status, block) {
  if (!status || !status.outcome) return null;
  const s = status.outcome.summary || {};
  const events = s.transactionType === 'update' ? (s.events || []).filter(Boolean) : [];
  const updates = events.filter((e) => e.receiveName != null && e.address != null);
  const last = updates[updates.length - 1];
  const init = s.transactionType === 'initContract' ? s.contractInitialized : null;
  return {
    ok: s.type === 'accountTransaction' && s.transactionType !== 'failed',
    finalized: status.status === 'finalized',
    time: block?.blockSlotTime ? new Date(block.blockSlotTime).toISOString() : null,
    height: block?.blockHeight != null ? Number(block.blockHeight) : null,
    from: str(s.sender),
    sponsor: s.sponsor ? str(s.sponsor.sponsor) : null,
    cost: s.sponsor ? String(s.sponsor.cost?.microCcdAmount ?? s.sponsor.cost) : s.cost != null ? String(s.cost) : null,
    type: TYPE_OF[s.transactionType] || s.transactionType || null,
    amount: s.transfer ? String(s.transfer.amount?.microCcdAmount ?? s.transfer.amount) : null,
    to: s.transfer ? str(s.transfer.to) : null,
    memo: s.memo ? memoText(s.memo.memo) : null,
    contract: last ? index(last.address) : init ? index(init.address) : null,
    entries: updates.map((e) => String(e.receiveName)),
    init: init ? String(init.initName) : null,
  };
}

export function checksFor(net, t, x) {
  const c = [['chain', !!(t && t.finalized && t.ok), `Finalized and succeeded on Concordium ${net}`]];
  if (!t) return c;
  if (x.type) c.push(['type', t.type === x.type, `It is ${TYPE_NAME[x.type] || x.type}`]);
  if (x.from) c.push(['from', t.from === x.from, `Sent by ${who(x.from)}`]);
  if (x.notFrom) c.push(['notFrom', !!t.from && t.from !== x.notFrom, 'Not sent by the owner\'s account']);
  if (x.to) c.push(['to', t.to === x.to, x.toLabel || 'Paid to the seller']);
  // The memo holds the prefix and the receipt fingerprint (old memos: the fingerprint alone; since 6 Dec 2026 a line
  // of text around it).
  if (x.memo) c.push(['memo', typeof t.memo === 'string' && t.memo.includes(x.memo), `The memo holds "${x.memo}"`]);
  if (x.sponsored) c.push(['sponsored', !!t.sponsor && t.sponsor !== t.from, t.sponsor ? `The fee (${ccd(t.cost)}) paid by ${who(t.sponsor)}, not the sender` : 'The fee paid by a sponsor']);
  if (x.ownerFree) c.push(['ownerFree', !!t.sponsor && t.sponsor !== t.from, t.sponsor ? `The fee (${ccd(t.cost)}) paid by ${who(t.sponsor)}; the owner paid nothing` : 'The fee paid by a sponsor']);
  if (x.init) c.push(['contract', t.init === x.init, `Made from Concordium's ${x.init.replace(/^init_/, '')} contract`]);
  if (x.entry) c.push(['contract', t.entries.includes(x.entry) && (x.contract == null || t.contract === x.contract), `Calls ${x.entry.split('.').pop()}${x.contract != null ? ` on <${x.contract},0>` : ''}`]);
  return c;
}

// Every claim, read through readTx(net, hash) -> flat transaction or null. Answers per claim its rows and checks.
export async function runChecks({ readTx, nets = ['mainnet', 'testnet'], only = null, concurrency = 6 } = {}) {
  const claims = CLAIMS.filter((c) => nets.includes(c.net) && (!only || only.includes(c.id)));
  const jobs = claims.flatMap((c) => c.txs.map((t) => ({ net: c.net, h: t.h })));
  const read = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      try { read.set(j.h, { t: await readTx(j.net, j.h) }); } catch (err) { read.set(j.h, { t: null, error: err.message }); }
    }
  }));
  return claims.map((c) => {
    const rows = c.txs.map((tx) => {
      const r = read.get(tx.h) || {};
      return { h: tx.h, what: tx.what, t: r.t, error: r.error || (r.t ? null : 'not found on this node'), checks: checksFor(c.net, r.t, tx.expect || {}) };
    });
    let cross = [];
    if (c.cross && rows.every((r) => r.t)) {
      try { cross = c.cross(rows.map((r) => r.t)); } catch (err) { cross = [[false, `cross-check failed: ${err.message}`]]; }
    }
    const pass = rows.every((r) => r.checks.every(([, ok]) => ok)) && cross.every(([ok]) => ok);
    return { id: c.id, net: c.net, title: c.title, rows, cross, pass };
  });
}

export function report(results, { color = false } = {}) {
  const g = (s) => (color ? `\x1b[32m${s}\x1b[0m` : s);
  const r = (s) => (color ? `\x1b[31m${s}\x1b[0m` : s);
  const out = [];
  let checks = 0, failed = 0, txs = 0;
  for (const c of results) {
    out.push('', `${c.pass ? g('PASS') : r('FAIL')}  [${c.net}] ${c.title}`);
    for (const row of c.rows) {
      txs++;
      out.push(`  ${row.h}  ${row.what}`);
      if (row.error) out.push(`    ${r('✗')} ${row.error}`);
      for (const [, ok, text] of row.checks) { checks++; if (!ok) failed++; out.push(`    ${ok ? g('✓') : r('✗')} ${text}`); }
    }
    for (const [ok, text] of c.cross) { checks++; if (!ok) failed++; out.push(`  ${ok ? g('✓') : r('✗')} ${text}`); }
  }
  const ok = results.filter((c) => c.pass).length;
  out.push('', `${ok} of ${results.length} claims hold: ${checks - failed} of ${checks} checks on ${txs} transactions passed.`);
  return { text: out.join('\n'), ok, claims: results.length, checks, failed, txs };
}
