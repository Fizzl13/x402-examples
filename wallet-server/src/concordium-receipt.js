// The same file as concordium-facilitator/src/receipt.js (test/concordium-receipt.test.mjs keeps them equal).
// A provable receipt for a sponsor-first payment (src/sponsor-first.js). The transfer's memo is "x402r:" + the SHA-256
// of the receipt: what was bought (the paid resource's URL), for how much (asset and amount), from whom (payTo), on
// which network, and the payment's random ticket. The chain shows only that hash; the buyer's wallet keeps the
// receipt. Whoever holds the receipt and the transaction hash can check, against the chain alone, that this account
// paid this seller this amount for exactly this resource at the block's time, without trusting the facilitator, the
// seller or the wallet. The ticket makes the hash unguessable, so the memo doesn't tell the world what was bought (on
// Concordium the paying account belongs to an identity-checked person). A ticket can pay for one request, within
// minutes: shown in a receipt afterwards it buys nothing.
import { createHash } from 'node:crypto';

export const RECEIPT_PREFIX = 'x402r:';
export const RECEIPT_KIND = 'x402-concordium-receipt';
const FIELDS = ['kind', 'v', 'network', 'asset', 'amount', 'payTo', 'resource', 'ticket'];
const MAX_RESOURCE = 2048;
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function receiptOf({ network, asset, amount, payTo, resource = null, ticket }) {
  return { kind: RECEIPT_KIND, v: 1, network: String(network), asset: String(asset), amount: String(amount), payTo: String(payTo), resource: typeof resource === 'string' && resource && resource.length <= MAX_RESOURCE ? resource : null, ticket: String(ticket) };
}
// The bytes the memo commits to: the fields in this order, nothing else.
export const canonicalReceipt = (r) => JSON.stringify(Object.fromEntries(FIELDS.map((k) => [k, r?.[k] ?? null])));
export const receiptMemo = (r) => `${RECEIPT_PREFIX}${sha256(canonicalReceipt(r))}`;

// What is wrong with a receipt's shape, or null.
export function receiptProblem(r) {
  if (!r || typeof r !== 'object') return 'no receipt';
  if (r.kind !== RECEIPT_KIND || r.v !== 1) return `not an ${RECEIPT_KIND} v1`;
  if (!/^ccd:[0-9a-f]{32}$/.test(String(r.network))) return 'network is not a Concordium network (ccd:<genesis>)';
  if (!/^[A-Za-z0-9.\-_]{1,64}$/.test(String(r.asset))) return 'asset is not CCD or a token id';
  if (!/^\d{1,30}$/.test(String(r.amount))) return 'amount is not a whole number of the smallest unit';
  if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(String(r.payTo))) return 'payTo is not a Concordium account';
  if (r.resource !== null && !(typeof r.resource === 'string' && /^https?:\/\//.test(r.resource) && r.resource.length <= MAX_RESOURCE)) return 'resource is not a URL';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(String(r.ticket))) return 'ticket is missing';
  return null;
}

// Does this transaction (node.outcome: { finalized, success, sender, sponsor, time, transfers: [{ asset, to, amount,
// memo }] }) pay exactly what the receipt says? { valid: true, payer, sponsor, time } or { valid: false, reason }.
export function checkReceipt(receipt, o) {
  const problem = receiptProblem(receipt);
  if (problem) return { valid: false, reason: problem };
  if (!o) return { valid: false, reason: 'the chain does not know this transaction' };
  if (!o.finalized) return { valid: false, reason: 'the transaction is not finalized' };
  if (!o.success) return { valid: false, reason: 'the transaction was rejected on chain' };
  if (!Array.isArray(o.transfers) || o.transfers.length !== 1) return { valid: false, reason: 'the transaction is not exactly one transfer' };
  const t = o.transfers[0];
  if (t.to !== receipt.payTo) return { valid: false, reason: 'the transfer went to another account than the receipt names' };
  const ccd = receipt.asset.toUpperCase() === 'CCD';
  if (ccd ? t.asset !== 'CCD' : t.asset !== receipt.asset) return { valid: false, reason: 'the transfer is in another asset' };
  if (BigInt(t.amount) !== BigInt(receipt.amount)) return { valid: false, reason: 'the transfer is for another amount' };
  if (t.memo !== receiptMemo(receipt)) return { valid: false, reason: "the transaction's memo is not this receipt's (another purchase, or a changed receipt)" };
  return { valid: true, payer: o.sender, sponsor: o.sponsor ?? null, time: o.time ?? null };
}
