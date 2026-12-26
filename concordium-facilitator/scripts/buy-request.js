import { Transaction } from '@concordium/web-sdk';
import { preparedProblem } from '../src/procure.js';
import { BUYER_PROOF_EXTENSION } from '../src/proof.js';
import { receiptMemo, receiptOf, receiptProblem } from '../src/receipt.js';
import { memoText } from '../src/sponsor-first.js';

// What `testnet.js buy` sends, what it may pay and what it makes of the answer. Kept apart from testnet.js, which starts
// its run when it is loaded, so this can be tested offline (test/buy-request.test.js).
export const DEMO = 'https://ccd-facilitator.fizzl.eu/demo/paid';
export const PREPARE = 'https://ccd-facilitator.fizzl.eu/prepare'; // the only address asked to prepare a payment
export const MAX_HEADER = 8190; // characters in one header line, name included: what Apache takes by default (nginx: 8 kB)
export const MAX_AMOUNT = 1_000_000n; // in the asset's smallest unit: 1 CCD

// The buyer proof file its owner made at x402 Doctor's /concordium-proof.html?role=buyer, as JSON text, or null when none is
// given. Only its shape is looked at here: the facilitator checks the proof itself, before it prepares or sponsors anything.
export function buyerProofOf(text) {
  if (!text?.trim()) return null;
  let p;
  try { p = JSON.parse(text); } catch { throw new Error('BUY_PROOF is not JSON'); }
  if (p?.type !== 'concordium-x402-buyer-proof' || typeof p.account !== 'string' || !p.presentation) throw new Error('BUY_PROOF is not a buyer proof file (made at https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer)');
  if (p.network !== 'testnet') throw new Error('BUY_PROOF is not a proof for Concordium testnet');
  return p;
}

// The seller's address, the request (POST with a JSON body when one is given, else GET), the most it may cost and the
// buyer proof to send along.
export function buyRequest(env, demo = DEMO) {
  const url = env.DEMO_URL?.trim() || demo;
  if (new URL(url).protocol !== 'https:') throw new Error('the seller\'s address must be https');
  const body = env.BUY_BODY?.trim() || '';
  if (body) {
    let parsed;
    try { parsed = JSON.parse(body); } catch { throw new Error('BUY_BODY is not JSON'); }
    if (!parsed || typeof parsed !== 'object') throw new Error('BUY_BODY must be a JSON object');
  }
  const max = env.MAX_AMOUNT?.trim() || String(MAX_AMOUNT);
  if (!/^[0-9]{1,18}$/.test(max)) throw new Error('MAX_AMOUNT must be a whole number, in the asset\'s smallest unit');
  const route = env.ROUTE?.trim() || 'sign';
  if (!['sign', 'prepare'].includes(route)) throw new Error('ROUTE is sign or prepare');
  return { url, init: body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body } : {}, maxAmount: BigInt(max), prepare: route === 'prepare', proof: buyerProofOf(env.BUY_PROOF) };
}

// Why this option is not paid, or null. Asked before anything is signed.
export function whyNotPay(option, maxAmount) {
  if (!/^[0-9]{1,18}$/.test(String(option?.amount ?? ''))) return 'the 402 names no whole amount';
  if (BigInt(option.amount) > maxAmount) return `the 402 asks ${option.amount} ${shown(option.asset, 40)}, more than the ${maxAmount} this run may pay (nothing was signed)`;
  if (!option.extra?.feePayer) return 'the 402 names no extra.feePayer, the facilitator\'s account that pays the network fee (nothing was signed)';
  return null;
}

// A stranger's answer as it may stand in a public workflow log, on one line: long strings, the query of an address and
// everything under a name like a secret's are left out.
export function shown(value, max = 1500) {
  const text = JSON.stringify(value, (k, v) => {
    if (/token|ticket|secret|key|signature|password|session/i.test(k) && v !== null && v !== undefined) return '(left out)';
    if (typeof v !== 'string') return v;
    const s = v.replace(/(https?:\/\/[^\s"?#]+)[?#][^\s"]*/gi, '$1?(left out)');
    return s.length > 120 ? `(${s.length} characters)` : s;
  });
  return String(text).slice(0, max);
}

// The memo in a CCD transfer, as src/sponsor-first.js reads it from the chain, or null.
const memoOf = (transaction) => { const m = Transaction.signableFromJSON(transaction).payload.memo; return m ? memoText(Buffer.from(m.data).toString('hex')) : null; };

// A prepared transfer stays sendable until it expires: at most the facilitator's five minutes, and one for the clocks.
const lateExpiry = (transaction) => (Number(Transaction.signableFromJSON(transaction).header.expiry.expiryEpochSeconds) > Date.now() / 1000 + 360 ? 'it stays valid for more than five minutes' : null);

// Route "prepare" (src/sponsor-first.js): the facilitator builds and sponsors the CCD transfer, with the memo that commits
// to a receipt; the buyer checks that it is exactly the payment asked, signs it and sends it itself (`send` returns the
// hash once it is final). The money moves before the seller answers. A buyer proof goes along here as well as in the
// payment, so a seller's question (extra.buyerProof) is answered first. Returns the payment's payload and its receipt.
export async function payPrepared(req, { resource, payer, send, proof = null, fetchImpl = fetch }) {
  if (req.asset !== 'CCD') throw new Error('this buyer pays a prepared payment in CCD only (nothing was signed)');
  if (req.extra?.prepare !== PREPARE) throw new Error(`the 402's extra.prepare is not ${PREPARE} (nothing was signed)`);
  const r = await fetchImpl(PREPARE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentRequirements: req, sender: payer, resource, ...(proof ? { extensions: { [BUYER_PROOF_EXTENSION]: proof } } : {}) }), signal: AbortSignal.timeout(60_000) });
  const p = await r.json().catch(() => ({}));
  // The reason in pieces of a few words: shown() leaves out a long text, and a cut inside a link would show its query.
  if (r.status !== 200) throw new Error(`/prepare answered ${r.status}: ${shown(p?.message ? { error: p.error, message: String(p.message).match(/\S+(?:\s+\S+){0,7}/g) } : p, 800)} (nothing was signed)`);
  const receipt = receiptOf({ ...req, resource, ticket: p.ticket });
  if (receipt.resource !== resource) throw new Error('the 402 names no resource a receipt can hold (nothing was signed)');
  const wrong = preparedProblem(p.transaction, req, { payer }) ?? receiptProblem(receipt) ?? lateExpiry(p.transaction) ?? (memoOf(p.transaction) === receiptMemo(receipt) ? null : 'its memo is not the receipt of this purchase');
  if (wrong) throw new Error(`the prepared transaction is not the payment asked: ${wrong} (nothing was signed)`);
  const hash = await send(p.transaction);
  return { payload: { submittedTransaction: { hash, ticket: p.ticket, resource } }, hash, receipt };
}

// The 402 of an endpoint, then a payment for it, with the buyer proof when given. `sign` makes the signed transfer for
// the option and the resource bought (only called once the amount is allowed), `nextNonce` reads the buyer's next nonce, `network` is the only
// one it pays on. `prepaid`: `sign` already moved the money (route prepare), so an answer that is lost, a 5xx or a 402 (the
// seller's side may not see the transfer yet) is asked for again with the very same payment, a few times; `note` is told
// of each such attempt.
export async function purchase(url, { proof = null, id = null, repeat = false, init = {}, maxAmount = MAX_AMOUNT } = {}, { network, sign, nextNonce, fetchImpl = fetch, waitMs = 3000, prepaid = false, note = () => {} }) {
  if (prepaid && id) throw new Error('the lost-answer demo signs twice: not on route prepare');
  const first = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(150_000) });
  if (first.status !== 402) throw new Error(`${url}: expected 402, got ${first.status}`);
  let required = null;
  try { required = JSON.parse(Buffer.from(first.headers.get('payment-required') || '', 'base64').toString('utf8')); } catch { /* said below, without the stranger's text */ }
  if (!required) throw new Error('the 402 has no PAYMENT-REQUIRED header that can be read');
  const options = (Array.isArray(required.accepts) ? required.accepts : []).filter((a) => a?.network === network && a.scheme === 'exact');
  const req = (prepaid && options.find((a) => a.asset === 'CCD' && a.extra?.prepare)) || options[0];
  if (!req) throw new Error('no Concordium testnet option in the 402');
  const no = whyNotPay(req, maxAmount);
  if (no) throw new Error(no);
  const headerOf = (payload) => Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: req, payload, ...(proof || id ? { extensions: { ...(proof ? { [BUYER_PROOF_EXTENSION]: proof } : {}), ...(id ? { 'payment-identifier': { info: { required: true, id } } } : {}) } } : {}) })).toString('base64');
  const resource = required.resource?.url ?? url;
  // Route prepare moves the money first, and a server turns a header line that is too long away before the seller sees it
  // (a proof for ten countries for a seller with a 60-character address makes one of about 7,900). So it is measured with a payment of the same length before.
  if (prepaid) {
    const line = `payment-signature: ${headerOf({ submittedTransaction: { hash: '0'.repeat(64), ticket: '0'.repeat(32), resource } })}`.length;
    if (line > MAX_HEADER) throw new Error(`the payment would be a header of ${line} characters, and many servers take at most ${MAX_HEADER} (nothing was signed)`);
  }
  const header = headerOf(await sign(req, resource));
  const send = (h = header) => fetchImpl(url, { ...init, headers: { ...init.headers, 'payment-signature': h }, signal: AbortSignal.timeout(150_000) });
  // With an id (/demo/paid-dropped): the first answer is lost on purpose; the same request again, two seconds later or
  // more, must bring it.
  const lost = id ? await send().then((r) => (r.status === 502 ? 'a 502 from the host' : `an answer (${r.status})`), (e) => `no answer (${e.cause?.code ?? e.message})`) : null;
  if (id) await new Promise((r) => setTimeout(r, waitMs));
  // Prepaid: read to the end, so an answer cut off halfway counts as lost too.
  const whole = async () => { const r = await send(); const text = await r.text(); return new Response(text || null, { status: r.status, headers: r.headers }); };
  let paid = null;
  if (!prepaid) paid = await send();
  else for (let n = 1, done = false; !done && n <= 8; n++) {
    if (n > 1) await new Promise((r) => setTimeout(r, waitMs));
    try {
      paid = await whole();
      done = paid.status !== 402 && paid.status < 500;
      if (!done) note(`attempt ${n}: ${paid.status} ${shown((await paid.clone().json().catch(() => null))?.error ?? 'without an error text', 300)}`);
    } catch (err) { note(`attempt ${n}: no answer (${err.cause?.code ?? err.message})`); }
  }
  if (!paid) throw new Error('the payment was sent, but the seller never answered it');
  // Another payment, signed anew, with the same id: refused, and nothing more leaves the buyer's account (its next nonce
  // is still the same a few seconds later).
  let resigned = null;
  if (id && paid.status === 200) {
    const before = await nextNonce();
    const r = await send(headerOf(await sign(req, resource))).then(async (a) => ({ status: a.status, error: (await a.json().catch(() => ({}))).error }), (e) => ({ status: 0, error: `no answer (${e.cause?.code ?? e.message})` }));
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    resigned = { ...r, settled: (await nextNonce()) !== before };
  }
  const header402 = paid.headers.get('payment-response');
  let receipt = null; // {} for one that can't be read
  if (header402 !== null) try { receipt = JSON.parse(Buffer.from(header402, 'base64').toString('utf8')) ?? {}; } catch { receipt = {}; }
  const body = (await paid.json().catch(() => null)) ?? {};
  // The same signed payment once more: its nonce is used, so it can't move money twice; it shows what the seller does with it.
  const again = repeat && paid.ok ? await send().then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }), (e) => ({ status: 0, body: { error: e.cause?.code ?? e.message } })) : null;
  return { req, lost, resigned, status: paid.status, retryAfter: paid.headers.get('retry-after'), settled: header402 !== null, receipt, again, body };
}

// What a sale came to: the transaction the seller names (its receipt, else its answer), and what is wrong with it, or null.
export function outcomeOf({ status, receipt, body }, { prepaid = false } = {}) {
  const transaction = [receipt?.transaction, body?.transaction].find((x) => /^[0-9a-f]{64}$/.test(String(x ?? ''))) ?? null;
  const said = body?.error ? `: ${shown(body.error, 300)}` : '';
  if (status < 200 || status > 299) return { transaction, wrong: `paid request: ${status}${said}` };
  if (receipt?.success === false) return { transaction, wrong: `the seller answered ${status}, but its payment-response says the payment failed${said}` };
  if (!transaction) return { transaction, wrong: `the seller answered ${status} without naming a transaction${prepaid ? '' : ': nothing shows that it was paid'}${said}` };
  return { transaction, wrong: null };
}
