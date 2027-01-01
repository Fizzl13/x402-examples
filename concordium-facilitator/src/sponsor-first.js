// The sponsor-first flow (beyond the spec): for buyers whose wallet can only sign a sponsored transaction that the
// sponsor has already signed, and then sends it itself (the Concordium Browser Wallet's sendSponsoredTransaction,
// as in Concordium's own sponsored-transaction tutorial). The x402 "exact" flow is the other way round (the buyer
// signs, the facilitator sponsors and submits), so this facilitator also offers:
//
// 1. POST /prepare { paymentRequirements, sender, extensions? }: the facilitator checks the seller and the buyer as it
//    would on /settle, builds the transfer the requirements ask for from `sender` (its next nonce, a short expiry, a
//    memo), signs it as sponsor and returns it with a random `ticket` and a `receipt`. The memo is "x402r:" + the
//    SHA-256 of the receipt (src/receipt.js: network, asset, amount, payTo, the paid resource and the ticket): the chain
//    shows the memo, never the ticket or what was bought; whoever holds the receipt can later prove the payment.
//    (Transactions prepared before receipts carried "x402:" + sha256(ticket); both are accepted.)
// 2. The buyer's wallet signs and sends it. The buyer then pays the seller with the payload
//    { submittedTransaction: { hash, ticket } }.
// 3. /verify and /settle read that transaction from the chain: finalized and successful, sponsored by this
//    facilitator, exactly one transfer of the asked asset and amount to payTo, sent by someone other than the seller
//    or the sponsor, recent, its memo matching the ticket, and not used for a payment before. The hash alone (it is
//    public as soon as the transaction is on chain) can't buy anything: only whoever asked for the transaction holds
//    the ticket.
//
// What changes for the buyer: the money moves when the wallet sends the transaction, before the seller answers. A
// buyer who wants the seller checked first does that before asking (x402 Doctor's preflight, the Fizzl Agent Wallet).
import { createHash, randomBytes } from 'node:crypto';
import {
  AccountAddress, CcdAmount, DataBlob, SequenceNumber, Transaction, TransactionExpiry,
} from '@concordium/web-sdk';
import { CborAccountAddress, CborMemo, TokenAmount, TokenId, createTokenUpdatePayload } from '@concordium/web-sdk/plt';
import { NODE_UNAVAILABLE, checkRequirements, coSignRule, feePayerOf, signersOf, sameAccount } from './scheme.js';
import { receiptOf, receiptMemo } from './receipt.js';
import { cborText, memoToken, paymentLine, plainCborText } from './memo-line.js';

export const SUBMITTED = 'submittedTransaction';
const MEMO_PREFIX = 'x402:';
const MAX_EXPIRY_SECONDS = 300;
// A submitted transaction pays for one request made within this long after it landed: the wallet sends it within the
// prepared expiry (at most 300 s) and the buyer pays the seller right after, so three minutes is plenty.
const FRESH_SECONDS = 3 * 60;

const isCcd = (asset) => typeof asset === 'string' && asset.toUpperCase() === 'CCD';
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const memoFor = (ticket) => `${MEMO_PREFIX}${sha256(ticket)}`;
// CCD memos are a DataBlob holding one plain CBOR text string, the readable line of src/memo-line.js (since 5 Dec
// 2026; before, the fingerprint alone, CBOR-wrapped as a PLT memo is). A PLT memo holds the same line since 6 Dec 2026.
// memoText reads all of them and returns the fingerprint in it (x402r:/x402:/x402refund: + 64 hex), or the text when
// it holds none.
const ccdMemo = (text) => new DataBlob(cborText(text));
export function memoText(hexOrMemo) {
  try {
    if (hexOrMemo && typeof hexOrMemo === 'object') return memoToken(String(CborMemo.parse(hexOrMemo)));
    const bytes = Buffer.from(String(hexOrMemo), 'hex');
    const plain = plainCborText(bytes);
    return memoToken(plain ?? String(CborMemo.parse(CborMemo.fromCBOR(bytes))));
  } catch { return null; }
}
const jsonSafe = (v) => (typeof v === 'bigint' ? (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER) ? v.toString() : Number(v))
  : Array.isArray(v) ? v.map(jsonSafe) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)])) : v);
const bad = (invalidReason, detail) => ({ isValid: false, invalidReason, ...(detail ? { detail } : {}) });

// Build the transfer the requirements ask for, from `sender`, sponsored and signed by this facilitator. `token` (a
// PLT) is { decimals, paused } from the chain. Returns { transaction (Transaction.toJSON, bigints as numbers), ticket,
// expiry (epoch seconds), memo, receipt }. `resource`: the paid resource's URL, which the receipt names.
export async function preparePayment({ requirements: req, sender, sponsor, sponsorSigner, nonce, token = null, signatures = 1, now = Date.now(), ticket = randomBytes(24).toString('base64url'), resource = null }) {
  const r = checkRequirements(req, sponsor);
  if (r) throw Object.assign(new Error(r), { reason: r });
  if (feePayerOf(req) === undefined) throw Object.assign(new Error('extra.feePayer must name this facilitator'), { reason: 'invalid_payment_requirements' });
  const from = AccountAddress.fromBase58(sender);
  if (sameAccount(sender, req.payTo) || sameAccount(sender, sponsor)) throw Object.assign(new Error('the sender is the seller or the sponsor'), { reason: 'invalid_payload' });
  const to = AccountAddress.fromBase58(req.payTo);
  const receipt = receiptOf({ network: req.network, asset: req.asset, amount: req.amount, payTo: req.payTo, resource, ticket });
  const memo = receiptMemo(receipt);
  let tx;
  if (isCcd(req.asset)) {
    tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(BigInt(req.amount)), toAddress: to }, ccdMemo(paymentLine(memo, resource)));
  } else {
    if (!token) throw Object.assign(new Error('no such token'), { reason: 'invalid_exact_asset_mismatch' });
    if (token.paused) throw Object.assign(new Error('the token is paused'), { reason: 'invalid_payload' });
    const op = { transfer: { amount: TokenAmount.create(BigInt(req.amount), token.decimals), recipient: CborAccountAddress.fromAccountAddress(to), memo: CborMemo.fromString(paymentLine(memo, resource)) } };
    tx = Transaction.tokenUpdate(createTokenUpdatePayload(TokenId.fromString(req.asset), op));
  }
  const expiry = Math.floor(now / 1000) + Math.min(Number(req.maxTimeoutSeconds) || 120, MAX_EXPIRY_SECONDS);
  // A co-signed account (threshold 2+) adds more than one sender signature: the header says how many.
  let withSender = tx.addMetadata({ sender: from, nonce: SequenceNumber.create(BigInt(nonce)), expiry: TransactionExpiry.fromEpochSeconds(BigInt(expiry)) });
  if (Number(signatures) > 1) withSender = withSender.addMultiSig(BigInt(signatures));
  const signable = withSender.addSponsor(AccountAddress.fromBase58(sponsor)).build();
  const sponsored = await Transaction.sponsor(signable, sponsorSigner);
  return { transaction: jsonSafe(Transaction.toJSON(sponsored)), ticket, expiry, memo, receipt };
}

// The submitted-transaction payload, or null when the payload is the spec's signed transaction.
export function submittedOf(payload) {
  const s = payload?.[SUBMITTED];
  if (!s || typeof s !== 'object') return null;
  return { hash: typeof s.hash === 'string' ? s.hash.toLowerCase() : '', ticket: typeof s.ticket === 'string' ? s.ticket : '', resource: typeof s.resource === 'string' ? s.resource : null };
}

// Is this submitted transaction a payment for these requirements? `node.outcome(hash)` reads it from the chain:
// { finalized, success, sender, sponsor, time (ms), transfers: [{ asset, to, amount (bigint), decimals, memo (text) }] }
// or null when the chain doesn't know it. `used(hash)` says whether it already paid for something.
// notBefore (ms): only transactions that landed after it count; the facilitator passes its start time, so a hash used
// before a restart (the used set lives in memory) can't pay again after it.
// resource: the paid resource's URL as the x402 payload names it (the receipt's), when the submitted payload doesn't.
export async function verifySubmitted({ requirements: req, payload, sponsor, node, now = Date.now(), used = () => false, notBefore = 0, resource = null }) {
  const r = checkRequirements(req, sponsor);
  if (r) return bad(r);
  const s = submittedOf(payload);
  if (!s || !/^[0-9a-f]{64}$/.test(s.hash) || s.ticket.length < 16 || s.ticket.length > 128) return bad('invalid_payload', 'submittedTransaction needs the transaction hash and the ticket /prepare gave');
  if (used(s.hash)) return bad('invalid_payload', 'this transaction already paid for a request');
  let o;
  try { o = await node.outcome(s.hash); } catch (err) { return bad(NODE_UNAVAILABLE, `the transaction could not be read (${err?.message || err}): it may well have paid, so send this same payment again in a minute and don't pay a second time`); }
  if (!o) return bad('invalid_payload', 'the chain does not know this transaction (yet)');
  if (!o.finalized) return bad('invalid_payload', 'the transaction is not finalized yet');
  if (!o.success) return bad('invalid_payload', 'the transaction was rejected on chain');
  if (o.sponsor !== sponsor) return bad('invalid_payload', 'the transaction was not sponsored by this facilitator');
  if (sameAccount(o.sender, req.payTo) || sameAccount(o.sender, sponsor)) return bad('invalid_payload', 'the sender is the seller or the sponsor');
  if (!Array.isArray(o.transfers) || o.transfers.length !== 1) return bad('invalid_payload', 'the transaction is not exactly one transfer');
  const t = o.transfers[0];
  if (t.to !== req.payTo) return bad('invalid_exact_recipient_mismatch', 'the transfer went to another account than payTo');
  if (isCcd(req.asset) ? t.asset !== 'CCD' : t.asset !== req.asset) return bad('invalid_exact_asset_mismatch');
  if (BigInt(t.amount) !== BigInt(req.amount)) return bad('invalid_exact_amount_mismatch');
  const receipt = receiptOf({ network: req.network, asset: req.asset, amount: req.amount, payTo: req.payTo, resource: s.resource ?? resource, ticket: s.ticket });
  if (t.memo !== receiptMemo(receipt) && t.memo !== memoFor(s.ticket)) return bad('invalid_payload', 'the ticket does not match the transaction\'s memo');
  if (!(o.time > now - FRESH_SECONDS * 1000)) return bad('invalid_payload', 'the transaction is too old to pay for a new request');
  if (!(o.time >= notBefore)) return bad('invalid_payload', 'the transaction landed before this facilitator started, so it may already have paid for a request');
  // Co-signed (extra.coSignAbove): the sender's account threshold, read now (the chain demanded that many signatures).
  let down = false;
  const info = typeof node.accountInfo === 'function' ? await node.accountInfo(o.sender).catch((err) => { down = Boolean(err?.unavailable); return null; }) : null;
  if (req.extra?.coSignAbove !== undefined) {
    if (!info) return bad(down ? NODE_UNAVAILABLE : 'invalid_payload', `the sender account could not be read to check its signatures${down ? ": the payment is on chain, so send this same one again in a minute and don't pay a second time" : ''}`);
    const coSign = coSignRule(req, t.amount, info);
    if (coSign) return bad('invalid_payload', coSign);
  }
  return { isValid: true, payer: o.sender, hash: s.hash, ...(info ? { signers: signersOf(info) } : {}) };
}

// Hashes that already paid for a request, kept as long as they would still be fresh enough to be accepted.
export function createUsedSet({ now = () => Date.now(), keepMs = (FRESH_SECONDS + 60) * 1000 } = {}) {
  const seen = new Map();
  const prune = () => { const t = now(); for (const [h, at] of seen) if (t - at > keepMs) seen.delete(h); };
  return {
    has(hash) { prune(); return seen.has(hash); },
    add(hash) { prune(); seen.set(hash, now()); },
    delete(hash) { seen.delete(hash); },
  };
}
