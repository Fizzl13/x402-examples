// A procurement agent (1 Dec 2026, Frits: "Doe maar" on the plan): an agent that buys x402 services on its own, in CCD,
// within the mandate its owner gave it on Concordium (src/mandate.js). For each endpoint it asks the price, takes the
// CCD offer whose facilitator sponsors the fee (extra.feePayer, extra.prepare), proves its mandate for exactly this
// payment, has the facilitator prepare the transaction (/prepare: the facilitator checks the mandate there), signs and
// sends it from its own account, then asks again with the payment (PAYMENT-SIGNATURE) and keeps the answer and receipt.
// Before it signs anything it refuses itself: an offer over the mandate's limits, over this run's budget, or from a
// facilitator it doesn't know. It never holds CCD for fees: the facilitator's sponsor pays them.
//
//   createProcurer({ mandate, payer, network, global, dayTotal, send, fetchImpl, facilitators, budget }) -> { buy({ url, method, body, headers }) }
//     mandate       the agent's mandate file (mandate/mandate_issuer.js): its `payer` is the account it pays from.
//                   Or no mandate (null) with `payer` and `network`: then the limits are someone else's to hold, e.g.
//                   the pay guard in front of ccd-agent-kit's signer, reading the rules the owner pinned on chain
//     global        the chain's cryptographic parameters (node.grpc.getCryptographicParameters())
//     dayTotal      (payer, asset) -> what the account paid today, atomic (src/mandate.js createDayTotal)
//     send          (transactionJson) -> hash, once finalized and successful (the agent's key signs it)
//     facilitators  origins the agent pays through (others are refused before anything is signed)
//     budget        the most this run may spend, atomic (microCCD)
//     signOnly, nonceOf  (no mandate only) also pay offers in the x402 exact scheme as other sellers run it
//                   (@x402/concordium, 3 Dec 2026, Frits: "Kijk anders op testnet voor betalingen"): a sponsored offer
//                   without extra.prepare. The agent builds the transfer itself (nonceOf(payer) -> next nonce), signs it
//                   as the sender (signOnly(json) -> json with its signature: the pay guard is asked first), and sends
//                   it as payload.signedTransaction; the seller's facilitator adds its sponsor signature and submits it.
//                   Nothing moves unless the seller settles, so a seller that refuses or doesn't deliver costs nothing.
import crypto from 'node:crypto';
import { AccountAddress, CcdAmount, SequenceNumber, Transaction, TransactionExpiry } from '@concordium/web-sdk';
import { CborAccountAddress, TokenAmount, TokenId, createTokenUpdatePayload } from '@concordium/web-sdk/plt';
import { MANDATE_EXTENSION, presentMandate } from './mandate.js';
import { transferOf } from './scheme.js';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = (s) => { try { return JSON.parse(Buffer.from(String(s), 'base64').toString('utf8')); } catch { return null; } };
const jsonSafe = (v) => (typeof v === 'bigint' ? (v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString()) : Array.isArray(v) ? v.map(jsonSafe) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)])) : v);
const units = (atomic, decimals) => { const v = BigInt(atomic), d = 10n ** BigInt(decimals); return decimals ? `${v / d}.${String(v % d).padStart(decimals, '0')}`.replace(/\.?0+$/, '') || '0' : String(v); };
const ccd = (micro) => { const v = BigInt(micro); return `${v / 1_000_000n}.${String(v % 1_000_000n).padStart(6, '0')}`.replace(/\.?0+$/, '') || '0'; };

// The x402 v2 payment requirements of a 402: the PAYMENT-REQUIRED header, or the body.
async function requirementsOf(res) {
  const h = res.headers.get('payment-required');
  if (h) { const d = unb64(h); if (d?.accepts) return d; }
  try { const d = await res.clone().json(); if (Array.isArray(d?.accepts)) return d; } catch { /* not JSON */ }
  return null;
}

// What is wrong with the transaction a facilitator prepared for this offer, or null. The payer signs only what it agreed
// to: this amount of CCD (or of `token`: { id, decimals }) to this payTo, from its own account, the fee on the sponsor.
export function preparedProblem(transaction, offer, { payer, token = null }) {
  const amount = BigInt(offer.amount);
  let tx;
  try { tx = Transaction.signableFromJSON(transaction); } catch { return 'it is not a transaction'; }
  const t = transferOf(tx);
  if (!t || t.asset !== (token ? token.id : 'CCD')) return `it is not a ${token ? token.id : 'CCD'} transfer`;
  if (token && t.decimals !== token.decimals) return `its amount has ${t.decimals} decimals, not ${token.decimals}`;
  if (t.amount !== amount) return token ? `it moves ${units(t.amount, t.decimals)} ${token.id}, not ${units(amount, token.decimals)}` : `it moves ${ccd(t.amount)} CCD, not ${ccd(amount)}`;
  if (t.to !== offer.payTo) return 'it pays another account';
  if (AccountAddress.toBase58(tx.header.sender) !== payer) return 'it is sent from another account';
  const sp = tx.header.sponsor;
  if (!sp || AccountAddress.toBase58(sp.account ?? sp) !== offer.extra.feePayer) return 'its fee is not on the sponsor';
  return null;
}

// tokens / tokenBalance (6 Dec 2026, Frits: "Geef de voorkeur aan PLT tokens om mee te betalen zoals EURQ anders ccd"):
// in the x402 exact scheme the agent pays in the first of `tokens` ({ EURQ: 1, EUDemo: 1, … }: id -> most a payment,
// whole tokens, in order of preference) the seller accepts, within that limit, that its account holds enough of
// (tokenBalance(payer, id) -> { value (atomic, bigint), decimals } | null); otherwise in CCD. The run's CCD budget
// counts CCD; a token payment is held to its own limit here and to the owner's pinned rules by the pay guard.
export function createProcurer({ mandate = null, payer: payerArg = null, network: networkArg = null, global, dayTotal, send, fetchImpl = globalThis.fetch, facilitators = [], budget = null, signOnly = null, nonceOf = null, tokens = {}, tokenBalance = null, retries = 8, pauseMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const payer = mandate ? mandate.payer : payerArg;
  const network = mandate ? mandate.network : networkArg;
  if (!payer || !network) throw new Error('a procurer needs a mandate, or a payer and a network');
  const asset = mandate?.values?.asset || 'CCD';
  const known = new Set(facilitators.map((f) => new URL(f).origin));
  let spent = 0n;
  const spentTokens = {}; // token id -> atomic amount the sellers settled this run
  const checked = new Map(); // facilitator origin -> its /supported answer, read once

  async function supportedOf(origin) {
    if (!checked.has(origin)) checked.set(origin, fetchImpl(`${origin}/supported`).then((r) => r.json()).catch(() => null));
    return checked.get(origin);
  }

  // The x402 exact scheme as other sellers run it (@x402/concordium): sign first, the seller's facilitator sponsors
  // and submits. Spent counts only what the seller settled.
  async function payExact(offer, reqs, ask, url, token = null, passedOverCcd = []) {
    const amount = BigInt(offer.amount);
    const base = { url, payTo: offer.payTo, amount: String(amount), ...(token ? { asset: token.id, amount_token: units(amount, token.decimals) } : { asset: 'CCD', amount_ccd: ccd(amount) }), scheme: 'x402 exact (seller\'s facilitator)', sponsor: offer.extra.feePayer, ...((token?.passedOver ?? passedOverCcd).length ? { passed_over: token?.passedOver ?? passedOverCcd } : {}) };
    if (!token && budget != null && spent + amount > BigInt(budget)) return { ...base, status: 'refused-by-agent', reason: `over this run's budget (${ccd(budget)} CCD; ${ccd(spent)} spent)` };
    if (offer.extra.feePayer === payer || offer.extra.feePayer === offer.payTo) return { ...base, status: 'refused-by-agent', reason: 'the sponsor is the payer or the seller' };
    const timeout = Math.min(Math.max(Number(offer.maxTimeoutSeconds) || 120, 10), 600);
    const to = AccountAddress.fromBase58(offer.payTo);
    const payment = token
      ? Transaction.tokenUpdate(createTokenUpdatePayload(TokenId.fromString(token.id), { transfer: { amount: TokenAmount.create(amount, token.decimals), recipient: CborAccountAddress.fromAccountAddress(to) } }))
      : Transaction.transfer({ amount: CcdAmount.fromMicroCcd(amount), toAddress: to });
    const tx = payment
      .addMetadata({ sender: AccountAddress.fromBase58(payer), nonce: SequenceNumber.create(BigInt(await nonceOf(payer))), expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(Date.now() / 1000) + timeout - 5)) })
      .addSponsor(AccountAddress.fromBase58(offer.extra.feePayer)).build();
    const signed = await signOnly(jsonSafe(Transaction.toJSON(tx)));
    const res = await ask({ 'payment-signature': b64({ x402Version: 2, ...(reqs?.resource ? { resource: reqs.resource } : {}), accepted: offer, payload: { signedTransaction: signed } }) });
    const text = await res.text();
    let answer = null; try { answer = JSON.parse(text); } catch { /* not JSON */ }
    const settled = unb64(res.headers.get('payment-response') || res.headers.get('x-payment-response') || '');
    const tx402 = settled?.transaction || answer?.payment?.transaction || null;
    if (res.ok && settled?.success !== false) {
      if (token) spentTokens[token.id] = (spentTokens[token.id] ?? 0n) + amount;
      else spent += amount;
    }
    return {
      ...base, status: res.ok ? 'delivered' : 'not-delivered', http: res.status, tx: res.ok ? tx402 : null,
      settled: settled ? { success: settled.success, transaction: settled.transaction, payer: settled.payer } : null,
      ...(res.ok ? {} : { reason: String(answer?.error || text).slice(0, 300) }),
      answer: answer ?? text.slice(0, 500),
    };
  }

  // Through a facilitator that prepares the sponsored payment (extra.prepare: Fizzl's own, and Fizzl Pay's offers):
  // it builds the transaction, the agent checks it is exactly the offer and sends it. `token`: { id, decimals } for a
  // PLT payment, else CCD.
  async function payPrepared(offer, reqs, ask, url, token = null, passedOver = []) {
    const amount = BigInt(offer.amount);
    const base = { url, payTo: offer.payTo, amount: String(amount), ...(token ? { asset: token.id, amount_token: units(amount, token.decimals) } : { asset: 'CCD', amount_ccd: ccd(amount) }), ...(passedOver.length ? { passed_over: passedOver } : {}) };
    // Refused by the agent itself, before anything is signed or sent.
    let prepareUrl;
    try { prepareUrl = new URL(offer.extra.prepare); } catch { return { ...base, status: 'refused-by-agent', reason: 'the offer names no valid facilitator' }; }
    if (known.size && !known.has(prepareUrl.origin)) return { ...base, status: 'refused-by-agent', reason: `facilitator ${prepareUrl.origin} is not one the agent pays through` };
    const sup = await supportedOf(prepareUrl.origin);
    const kind = (sup?.kinds || []).find((k) => k.network === network);
    if (!kind || kind.extra?.feePayer !== offer.extra.feePayer) return { ...base, status: 'refused-by-agent', reason: 'the facilitator does not sponsor this offer (its /supported names another fee payer)' };
    if (mandate && !(sup.extensions || []).includes(MANDATE_EXTENSION)) return { ...base, status: 'refused-by-agent', reason: 'the facilitator does not check mandates' };
    if (!token && budget != null && spent + amount > BigInt(budget)) return { ...base, status: 'refused-by-agent', reason: `over this run's budget (${ccd(budget)} CCD; ${ccd(spent)} spent)` };
    const ticket = crypto.randomBytes(24).toString('base64url');
    let file = null;
    if (mandate) {
      const today = await dayTotal(payer, token ? token.id : asset);
      try { file = await presentMandate({ mandate, payTo: offer.payTo, amount: String(amount), ref: ticket, dayTotal: String(today + amount), global }); } catch (err) {
        return { ...base, status: 'refused-by-agent', reason: err.message };
      }
    }
    const ext = file ? { [MANDATE_EXTENSION]: file } : {};
    // The resource the receipt names: the 402's own (x402 v2 resource.url), else the URL asked. It goes to /prepare
    // (into the receipt the memo fingerprints) and with the payment, so the seller's facilitator rebuilds the same
    // receipt whatever resource the seller passes when it settles.
    const resource = typeof reqs?.resource?.url === 'string' && reqs.resource.url ? reqs.resource.url : url;
    // The facilitator checks the mandate and builds the transaction; the agent signs and sends it.
    const pr = await fetchImpl(prepareUrl.href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentRequirements: offer, sender: payer, ticket, resource, ...(file ? { extensions: ext } : {}) }) });
    const p = await pr.json().catch(() => ({}));
    if (pr.status !== 200) return { ...base, status: 'refused-by-facilitator', http: pr.status, reason: `${p.error || ''} ${p.message || ''}`.trim(), mandate: p.extensions?.[MANDATE_EXTENSION] };
    // A facilitator that hands back anything but the agreed payment is refused (nothing signed).
    const wrong = preparedProblem(p.transaction, offer, { payer, token });
    if (wrong) return { ...base, status: 'refused-by-agent', reason: `the facilitator's transaction does not match the offer: ${wrong}` };
    const hash = await send(p.transaction);
    if (token) spentTokens[token.id] = (spentTokens[token.id] ?? 0n) + amount;
    else spent += amount;
    // The ticket the memo answers: the agent's own with a mandate, else the one /prepare chose.
    const submitted = { ...(p.payload?.submittedTransaction || {}), hash, ticket: p.ticket || ticket };
    if (!submitted.resource && p.receipt?.resource) submitted.resource = p.receipt.resource;
    const payment = b64({ x402Version: 2, ...(reqs?.resource ? { resource: reqs.resource } : {}), accepted: offer, payload: { submittedTransaction: submitted }, ...(file ? { extensions: ext } : {}) });
    let res;
    for (let i = 0; i < retries; i++) {
      res = await ask({ 'payment-signature': payment });
      // The money is on its way: a 402 (not final yet) or a server that can't tell just now gets the same payment again.
      if (![402, 502, 503, 504].includes(res.status)) break;
      await sleep(pauseMs);
    }
    const text = await res.text();
    let answer = null; try { answer = JSON.parse(text); } catch { /* not JSON */ }
    const settled = unb64(res.headers.get('payment-response') || res.headers.get('x-payment-response') || '');
    return {
      ...base, status: res.ok ? 'delivered' : 'not-delivered', http: res.status, tx: hash,
      mandate: p.extensions?.[MANDATE_EXTENSION] ?? null,
      receipt: answer?.paid ?? answer?.receipt ?? null,
      settled: settled ? { success: settled.success, transaction: settled.transaction, mandate: settled.extensions?.[MANDATE_EXTENSION]?.status ?? null } : null,
      answer: answer ?? text.slice(0, 500),
    };
  }

  return {
    get spent() { return spent; },
    get spentTokens() { return { ...spentTokens }; },
    async buy({ url, method = 'GET', body = null, headers = {} }) {
      const ask = (extra = {}) => fetchImpl(url, { method, headers: { ...headers, ...extra }, ...(body != null ? { body } : {}) });
      const first = await ask();
      if (first.status !== 402) return { status: 'no-payment-asked', http: first.status };
      const reqs = await requirementsOf(first);
      const offer = reqs?.accepts?.find((a) => a?.network === network && a?.asset === asset && a?.extra?.feePayer && a?.extra?.prepare);
      const passedOver = [];
      // A PLT token first (no mandate: a mandate names its asset): the first the offer takes within its limit that the
      // account holds enough of; a token the owner's pinned rules refuse (the guard, at signing) falls back to CCD.
      const tokenOffer = async (pick, pay) => {
        for (const [id, max] of Object.entries(mandate ? {} : tokens)) {
          const t = reqs?.accepts?.find((a) => pick(a) && a.asset === id && Number.isInteger(a.extra?.decimals) && a.extra.decimals >= 0 && a.extra.decimals <= 18);
          if (!t || !/^\d+$/.test(String(t.amount))) continue;
          const amount = BigInt(t.amount);
          if (!(Number(units(amount, t.extra.decimals)) <= Number(max))) { passedOver.push(`${id}: ${units(amount, t.extra.decimals)}, above the ${max} ${id} a payment`); continue; }
          const held = tokenBalance ? await tokenBalance(payer, id).catch(() => null) : null;
          if (!held || held.decimals !== t.extra.decimals || held.value < amount) { passedOver.push(`${id}: the account holds ${held ? units(held.value, held.decimals) : 'none'}`); continue; }
          let r;
          try { r = await pay(t, { id, decimals: t.extra.decimals }); } catch (err) {
            if (err?.name !== 'GuardRefusal') throw err;
            passedOver.push(`${id}: the pay guard said ${err.decision}: ${err.message}`);
            continue;
          }
          // Refused before anything was sent (by the agent itself or the facilitator): CCD then.
          if (r && !r.tx && ['refused-by-agent', 'refused-by-facilitator'].includes(r.status)) { passedOver.push(`${id}: ${r.status}: ${r.reason}`); continue; }
          return r;
        }
        return null;
      };
      const prepared = await tokenOffer((a) => a?.network === network && a?.extra?.feePayer && a?.extra?.prepare, (t, token) => payPrepared(t, reqs, ask, url, token, passedOver));
      if (prepared) return prepared;
      if (!offer && !mandate && signOnly && nonceOf) {
        const fits = (a) => a?.scheme === 'exact' && a?.network === network && a?.extra?.feePayer && !a?.extra?.sponsorScope;
        const exactToken = await tokenOffer(fits, (t, token) => payExact(t, reqs, ask, url, { ...token, passedOver }));
        if (exactToken) return exactToken;
        const exact = reqs?.accepts?.find((a) => fits(a) && a.asset === asset);
        if (exact) return payExact(exact, reqs, ask, url, null, passedOver);
      }
      if (!offer) return { status: 'no-offer', reason: `no ${asset} offer on ${network} with a sponsored fee`, networks: (reqs?.accepts || []).map((a) => a?.network) };
      return payPrepared(offer, reqs, ask, url, null, passedOver);
    },
  };
}
