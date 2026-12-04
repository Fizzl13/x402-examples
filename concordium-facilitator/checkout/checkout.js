// Fizzl Checkout (Verify & Pay): a seller makes a pay link in a minute; a person pays it from the Concordium app (or
// Concordium Wallet for Web), proving first what the seller asks (18 or older, living in the EU, …) with zero
// knowledge; an agent pays the very same link as a plain x402 endpoint. The fee is sponsored by this facilitator.
//
// Nothing is stored. A link carries what it sells, signed by this service (HMAC-SHA256 with CHECKOUT_SECRET), so a
// buyer can't change the price or the account in it. Since 29 Nov 2026 (a 330-character link was cut short in an X
// message) links are compact, about 100 characters for a short title:
//   /c/<base64url(bytes)>.<16 characters of HMAC over network and bytes>
// bytes: 2 (version), flags (1: euro price), the facts as bits (in FACTS order), the payTo account's 32 bytes, the
// price as a varint (microCCD or euro cents), then the title in UTF-8. The first links,
//   /c/<base64url(JSON)>.<27 characters of HMAC>   JSON: { v: 1, net, title, to, ccd | eur, facts },
// still read.
// A euro price is turned into CCD at the rate Concordium itself prices fees with (the chain parameter
// microGTUPerEuro), rounded up to a whole CCD (or 0.01 CCD under 10 CCD), read every hour.
// Since 4 Dec 2026 a link can also ask for a protocol-level token (PLT, e.g. VNX's VCHF), priced in that token: flag 2,
// the amount in the token's smallest unit, and after it one byte with the token id's length and the id itself. The
// facilitator already settles PLTs; the token's decimals come from the node when the link is made.
import crypto from 'node:crypto';
import { AccountAddress } from '@concordium/web-sdk';
import { FACTS } from '../src/proof.js';

export const MAX_TITLE = 80;
// A single checkout price: at least 0.01 CCD (or 1 euro cent), at most 1,000,000 CCD (or 10,000 euro).
const MIN_MICRO = 10_000n;
const MAX_MICRO = 1_000_000_000_000n;
const MAX_CENTS = 1_000_000;
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
// A protocol-level token's id as a link may name it (Concordium token ids are short symbols such as VCHF or EURQ).
export const TOKEN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
// A token price: at most 10^12 whole tokens, at least one smallest unit.
const MAX_TOKEN_WHOLE = 1_000_000_000_000n;
const b64u = (buf) => Buffer.from(buf).toString('base64url');

export class CheckoutError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// The checkout a seller asks for, checked and normalised: { title, to, ccd?: microCCD string, eur?: cents,
// token?: id, units?: smallest-unit string, facts }. price: "12.50" with currency "EUR", "CCD" or a token id; for a
// token, `decimals` (from the node) is required. Throws CheckoutError.
export function normalise({ title, payTo, price, currency = 'EUR', facts = [] } = {}, { decimals = null } = {}) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!t) throw new CheckoutError('title: what you sell, in a few words');
  if ([...t].length > MAX_TITLE) throw new CheckoutError(`title: at most ${MAX_TITLE} characters`);
  const to = String(payTo ?? '').trim();
  if (!ACCOUNT_RE.test(to)) throw new CheckoutError('payTo: your Concordium account address (50 characters)');
  const p = String(price ?? '').trim().replace(',', '.');
  const cur = String(currency).toUpperCase();
  const out = { title: t, to, facts: [] };
  if (cur === 'EUR') {
    if (!/^\d{1,5}(\.\d{1,2})?$/.test(p)) throw new CheckoutError('price: an amount in euro, like 12.50');
    const [i, f = ''] = p.split('.');
    const cents = Number(i) * 100 + Number((f + '00').slice(0, 2));
    if (cents < 1 || cents > MAX_CENTS) throw new CheckoutError('price: from 0.01 to 10,000 euro');
    out.eur = cents;
  } else if (cur === 'CCD') {
    if (!/^\d{1,7}(\.\d{1,6})?$/.test(p)) throw new CheckoutError('price: an amount in CCD, like 25');
    const [i, f = ''] = p.split('.');
    const micro = BigInt(i) * 1_000_000n + BigInt((f + '000000').slice(0, 6));
    if (micro < MIN_MICRO || micro > MAX_MICRO) throw new CheckoutError('price: from 0.01 to 1,000,000 CCD');
    out.ccd = micro.toString();
  } else if (TOKEN_ID_RE.test(String(currency))) {
    if (!(Number.isInteger(decimals) && decimals >= 0 && decimals <= 18)) throw new CheckoutError(`currency: no token ${currency} on this network`);
    const re = decimals ? new RegExp(`^\\d{1,13}(\\.\\d{1,${decimals}})?$`) : /^\d{1,13}$/;
    if (!re.test(p)) throw new CheckoutError(`price: an amount in ${currency}, like 5${decimals ? ' or 2.50' : ''}`);
    const [i, f = ''] = p.split('.');
    if (BigInt(i) > MAX_TOKEN_WHOLE) throw new CheckoutError(`price: at most ${MAX_TOKEN_WHOLE} ${currency}`);
    const units = BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
    if (units < 1n) throw new CheckoutError(`price: more than 0 ${currency}`);
    out.token = String(currency);
    out.units = units.toString();
  } else throw new CheckoutError('currency: EUR, CCD or a token id such as VCHF');
  const list = Array.isArray(facts) ? facts : String(facts).split(',');
  for (const f of list.map((x) => String(x).trim()).filter(Boolean)) {
    if (!FACTS.includes(f)) throw new CheckoutError(`facts: any of ${FACTS.join(', ')}`);
    if (!out.facts.includes(f)) out.facts.push(f);
  }
  // A wallet proves one statement per attribute: "not embargoed" and "EU" would both be about nationality or residence.
  if (out.facts.includes('outside-embargo') && out.facts.some((f) => f.startsWith('eu-'))) throw new CheckoutError('facts: "outside-embargo" can\'t be asked together with an EU fact (an EU resident or citizen is outside the embargo already)');
  out.facts.sort();
  return out;
}

// The link id for a checkout on `network`, signed with `secret`.
const mac2 = (secret, network, data) => b64u(crypto.createHmac('sha256', secret).update(`v2|${network}|${data}`).digest()).slice(0, 16);
function varint(n) {
  const out = [];
  let v = BigInt(n);
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v);
  return out;
}
export function signCheckout(secret, network, c) {
  const facts = c.facts.reduce((m, f) => m | (1 << FACTS.indexOf(f)), 0);
  const token = c.token ? Buffer.from(c.token, 'ascii') : null;
  const bytes = Buffer.concat([
    Buffer.from([2, c.token ? 2 : c.ccd ? 0 : 1, facts]),
    Buffer.from(AccountAddress.fromBase58(c.to).decodedAddress),
    Buffer.from(varint(c.token ? c.units : c.ccd ?? c.eur)),
    ...(token ? [Buffer.from([token.length]), token] : []),
    Buffer.from(c.title, 'utf8'),
  ]);
  const data = b64u(bytes);
  return `${data}.${mac2(secret, network, data)}`;
}
function readCompact(secret, network, data, mac) {
  if (!crypto.timingSafeEqual(Buffer.from(mac2(secret, network, data)), Buffer.from(mac))) throw new CheckoutError('no such checkout', 404);
  const b = Buffer.from(data, 'base64url');
  if (b.length < 37 || b[0] !== 2) throw new CheckoutError('no such checkout', 404);
  const eur = (b[1] & 1) === 1;
  const isToken = (b[1] & 2) === 2;
  const facts = FACTS.filter((_, i) => b[2] & (1 << i));
  const to = AccountAddress.fromBuffer(b.subarray(3, 35)).address;
  let v = 0n, shift = 0n, i = 35;
  for (; i < b.length; i++) { v |= BigInt(b[i] & 0x7f) << shift; shift += 7n; if (!(b[i] & 0x80)) { i++; break; } }
  let token = null;
  if (isToken) {
    const len = b[i];
    token = b.subarray(i + 1, i + 1 + len).toString('ascii');
    if (!len || !TOKEN_ID_RE.test(token)) throw new CheckoutError('no such checkout', 404);
    i += 1 + len;
  }
  const title = b.subarray(i).toString('utf8');
  if (token) return { v: 2, net: network, title, to, token, units: v.toString(), facts };
  return { v: 2, net: network, title, to, ...(eur ? { eur: Number(v) } : { ccd: v.toString() }), facts };
}

// The checkout a link id carries, or throws CheckoutError(404) when the id is not one this service signed for `network`.
export function readCheckout(secret, network, id) {
  const short = /^([A-Za-z0-9_-]{50,600})\.([A-Za-z0-9_-]{16})$/.exec(String(id ?? ''));
  if (short) return readCompact(secret, network, short[1], short[2]);
  const m = /^([A-Za-z0-9_-]{20,1400})\.([A-Za-z0-9_-]{27})$/.exec(String(id ?? ''));
  if (!m) throw new CheckoutError('no such checkout', 404);
  const want = b64u(crypto.createHmac('sha256', secret).update(m[1]).digest()).slice(0, 27);
  if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) throw new CheckoutError('no such checkout', 404);
  let c;
  try { c = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { throw new CheckoutError('no such checkout', 404); }
  if (c?.v !== 1) throw new CheckoutError('no such checkout', 404);
  if (c.net !== network) throw new CheckoutError('this checkout is for another network', 404);
  return c;
}

// microCCD per euro from the wallet proxy's chain parameters (microGTUPerEuro: { numerator, denominator }), or null.
export function microCcdPerEuro(params) {
  const r = params?.microGTUPerEuro;
  const n = Number(r?.numerator);
  const d = Number(r?.denominator);
  const v = n / d;
  return n > 0 && d > 0 && Number.isFinite(v) && v > 0 ? v : null;
}

// microCCD for `cents` euro at `perEuro` microCCD a euro: rounded up to a whole CCD, or to 0.01 CCD under 10 CCD.
export function ccdForEuro(cents, perEuro) {
  const micro = (cents / 100) * perEuro;
  if (!(micro > 0) || !Number.isFinite(micro)) return null;
  const step = micro < 10_000_000 ? 10_000 : 1_000_000;
  return BigInt(Math.ceil(micro / step - 1e-9) * step).toString();
}

// The chain's CCD/euro rate, read through the wallet proxy at most once an hour; the last two rates are kept, so a
// payment prepared just before a new rate still matches its price. rates() -> [perEuro now, perEuro before] (or []).
export function createRate({ proxy, fetchImpl = globalThis.fetch, now = () => Date.now(), refreshMs = 60 * 60 * 1000, maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  let cur = null; let prev = null; let inflight = null;
  async function refresh() {
    try {
      const res = await fetchImpl(`${String(proxy).replace(/\/+$/, '')}/v0/chainParameters`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`wallet proxy HTTP ${res.status}`);
      const perEuro = microCcdPerEuro(await res.json());
      if (!perEuro) throw new Error('no microGTUPerEuro in the chain parameters');
      if (cur && cur.perEuro !== perEuro) prev = cur;
      cur = { at: now(), perEuro };
    } catch (err) { console.error('[checkout] CCD rate:', err.message); }
  }
  return {
    async rates() {
      if (!cur || now() - cur.at >= refreshMs) { inflight ??= refresh().finally(() => { inflight = null; }); await inflight; }
      return [cur, prev].filter((r) => r && now() - r.at <= maxAgeMs).map((r) => r.perEuro);
    },
  };
}

// The amounts (microCCD) this checkout accepts now: its CCD price, or its euro price at the current rate (first) and
// at the rate before. [] when a euro price has no rate.
export async function amountsFor(c, rate) {
  if (c.token) return [String(c.units)];
  if (c.ccd) return [String(c.ccd)];
  const rates = rate ? await rate.rates() : [];
  return [...new Set(rates.map((r) => ccdForEuro(c.eur, r)).filter(Boolean))];
}

// The x402 payment requirements for a checkout at `amount` (microCCD, or the token's smallest unit).
export const requirementsFor = (c, { network, sponsor, prepareUrl, amount }) => ({
  scheme: 'exact', network, amount: String(amount), asset: c.token ?? 'CCD', payTo: c.to, maxTimeoutSeconds: 300,
  extra: { feePayer: sponsor, ...(prepareUrl ? { prepare: prepareUrl } : {}), ...(c.facts.length ? { buyerProof: c.facts } : {}) },
});

// What the buyer's wallet is asked to prove for `facts` (Web3 ID statements for any identity provider), with the SDK.
export async function statementsFor(facts) {
  const sdk = await import('@concordium/web-sdk');
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return new sdk.Web3StatementBuilder().addForIdentityCredentials(Array.from({ length: 16 }, (_, i) => i), (b) => {
    if (facts.includes('adult')) b.addMinimumAge(18);
    if (facts.includes('eu-residence')) b.addEUResidency();
    if (facts.includes('eu-nationality')) b.addEUNationality();
    if (facts.includes('id-document-valid')) b.addRange('idDocExpiresAt', today, '99991231');
    if (facts.includes('outside-embargo')) {
      b.addNonMembership('nationality', ['CU', 'IR', 'KP']);
      b.addNonMembership('countryOfResidence', ['CU', 'IR', 'KP']);
    }
    return b;
  }).getStatements();
}

// Plain words for the facts, for the pages.
export const FACT_WORDS = {
  adult: '18 or older',
  'eu-residence': 'lives in the EU',
  'eu-nationality': 'EU citizen',
  'id-document-valid': 'ID document still valid',
  'outside-embargo': 'not from an embargoed country (Cuba, Iran, North Korea)',
};

// A token amount in its smallest unit as text ("2.5 VCHF"), with the token's decimals.
export function tokenText(units, decimals, token) {
  const u = BigInt(units);
  const d = 10n ** BigInt(decimals || 0);
  const whole = u / d;
  const frac = decimals ? (u % d).toString().padStart(decimals, '0').replace(/0+$/, '') : '';
  return `${whole.toLocaleString('en')}${frac ? `.${frac}` : ''} ${token}`;
}
