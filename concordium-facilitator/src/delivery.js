// Delivery proof per payment (Q53, Dec 2026): what was delivered for a payment this facilitator settled.
//
// A facilitator never sees what a seller sends back. Fizzl Pay (buy.fizzl.eu) does: for every answer it relays it keeps
// a record (the SHA-256 of the answer, of the endpoint's URL, the HTTP status, TypeSafe Jev's verdict) in a daily
// Merkle tree whose root is registered on Concordium mainnet the next morning (the "FZDL" line, x402-doctor
// lib/delivery-proof.js). A Fizzl Pay answer paid in CCD is paid through this facilitator, so its record carries this
// payment's transaction, and here:
//   GET /delivery/:tx          the proof for that payment, as Fizzl Pay gives it ({ key, record, leaf, path, root, day,
//                              count, scheme, root_final, anchor }), or 404 when none was recorded
//   /transactions.json         rows paid into a recording seller carry delivery: "<base>/delivery/<tx>"
//   /supported                 delivery: { proof, profile, … }, so a wallet or an escrow (Agent OS's delivery
//                              verifier) finds it without knowing us
// The proof checks without trusting us: sha256(the answer the buyer holds) == record.body_sha256, the leaf and path
// lead to the root, and that root is the one on chain for that day.
//
// Config: DELIVERY_PROOFS = the proof service (default on mainnet: https://buy.fizzl.eu/v1/delivery-proof; "off" turns
// it off), DELIVERY_PAY_TO = the accounts whose payments have records (default on mainnet: Fizzl Pay's CCD account),
// DELIVERY_SINCE = when Fizzl Pay started keeping records (ISO time; default on mainnet: the go-live, 17 Dec 2026
// 08:00 UTC). Payments before it have no record, so their rows get no delivery link (it would only answer 404).

export const DELIVERY_PROFILE = 'fizzl-fzdl-v1';
const TX_RE = /^[0-9a-f]{64}$/;
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const FIZZL_PAY_CCD = '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG';
const MAINNET_SINCE = '2026-12-17T08:00:00.000Z';

export function deliveryConfig(env, network) {
  const raw = String(env.DELIVERY_PROOFS ?? '').trim();
  if (raw === 'off') return null;
  const mainnet = network === MAINNET;
  const proofUrl = raw || (mainnet ? 'https://buy.fizzl.eu/v1/delivery-proof' : '');
  if (!/^https:\/\/[^\s?#]+$/.test(proofUrl)) return null;
  const payTo = String(env.DELIVERY_PAY_TO ?? (mainnet ? FIZZL_PAY_CCD : '')).split(',').map((s) => s.trim()).filter((a) => ACCOUNT_RE.test(a));
  if (!payTo.length) return null;
  const sinceRaw = String(env.DELIVERY_SINCE ?? '').trim() || (mainnet ? MAINNET_SINCE : '');
  const sinceMs = sinceRaw ? Date.parse(sinceRaw) : NaN;
  return Number.isFinite(sinceMs) ? { proofUrl, payTo, since: new Date(sinceMs).toISOString() } : { proofUrl, payTo };
}

// { recorded(row) -> bool, get(tx) -> { status, body }, info(base) -> the /supported block }
export function createDeliveryLookup({ proofUrl, payTo, since = null, fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 8000, hitMs = 10 * 60_000, missMs = 60_000, maxEntries = 500 } = {}) {
  const sellers = new Set(payTo);
  const cache = new Map(); // tx -> { at, ttl, status, body }
  const remember = (tx, v) => {
    cache.delete(tx);
    cache.set(tx, v);
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    return v;
  };

  const sinceMs = since ? Date.parse(since) : NaN;
  // Records exist only from `since` on: an older payment (or one without a time) gets no link.
  const inTime = (row) => !Number.isFinite(sinceMs) || Date.parse(String(row.time ?? '')) >= sinceMs;
  const recorded = (row) => Boolean(row && row.ok !== false && sellers.has(row.to) && TX_RE.test(String(row.tx ?? '')) && inTime(row));

  async function get(rawTx) {
    const tx = String(rawTx ?? '').toLowerCase();
    if (!TX_RE.test(tx)) return { status: 400, body: { error: 'give the payment transaction hash (64 hex)' } };
    const c = cache.get(tx);
    if (c && now() - c.at < c.ttl) return { status: c.status, body: c.body };
    let res;
    try {
      res = await fetchImpl(`${proofUrl}?tx=${tx}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      return { status: 502, body: { error: 'the delivery proof service did not answer; try again' } };
    }
    const body = await res.json().catch(() => null);
    if (res.status === 404) return remember(tx, { at: now(), ttl: missMs, status: 404, body: { error: 'no delivery recorded for this payment', tx, profile: DELIVERY_PROFILE } });
    // Only a well-formed proof for this very payment is passed on.
    const ok = res.ok && body && typeof body === 'object' && body.record && typeof body.record === 'object' && String(body.record.tx ?? '') === tx
      && /^[0-9a-f]{64}$/.test(String(body.leaf ?? '')) && /^[0-9a-f]{64}$/.test(String(body.root ?? '')) && Array.isArray(body.path);
    if (!ok) return { status: 502, body: { error: 'the delivery proof service gave no usable proof; try again' } };
    const out = { tx, profile: DELIVERY_PROFILE, ...body };
    // A finished, anchored day does not change; today's root still grows, so keep it shorter.
    return remember(tx, { at: now(), ttl: body.anchor?.matches ? hitMs * 6 : hitMs, status: 200, body: out });
  }

  const info = (base) => ({
    proof: base ? `${base}/delivery/{tx}` : '/delivery/{tx}',
    transactionsField: 'delivery',
    profile: DELIVERY_PROFILE,
    payTo: [...sellers],
    ...(Number.isFinite(sinceMs) ? { since: new Date(sinceMs).toISOString() } : {}),
    leaf: 'sha256(0x00 || utf8(JSON.stringify([key, record])))',
    node: 'sha256(0x01 || left || right), records sorted by key, an odd node moves up; path step s = side of the sibling',
    bodyHash: 'record.body_sha256 = sha256 of the answer field: the string itself, or JSON.stringify(answer)',
    anchor: { network: MAINNET, line: '{"FZDL":1,"index":"Fizzl deliveries","day":…,"records":…,"root":…,"verify":"fizzl.eu/concordium"}', account: '3t4YnWTTYwqLNQHcrYvE5bQWtgkfx8gMNwwm1dRbi61ofFURpp' },
  });

  return { recorded, get, info };
}
