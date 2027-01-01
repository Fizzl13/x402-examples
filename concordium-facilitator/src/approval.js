// An owner's approval of one payment, as an Agent OS DecisionReceipt v1 (Agent OS Open Protocol v1.0,
// github.com/ronnikc/agent-os-protocol spec/v1, Apache-2.0; Agent OS v3.0.0, 9 Dec 2026).
//
// A mandate (src/mandate.js) lets an agent pay on its own within limits. An approval is the other way round: the
// owner approves exactly one payment, and the agent pays it from its own account. The agent sends
// extensions["agent-os-decision-receipt"] = { receipt, ownerProof } to POST /prepare with a ticket of its own:
//   - receipt: a DecisionReceipt v1 signed with scheme "concordium-account" by the owner's Concordium account,
//     decision "approved", agent_id = the account the agent pays from, and terms_digest over this payment:
//     { mode: "structured-terms", title: "x402 payment", category: "payment", mandate_ref?, terms: { network,
//     payer, payTo, asset, amount, ticket } } (APPROVAL_TERMS below). The ticket binds it to one /prepare.
//   - ownerProof: the owner's one-time proof that an identity-verified adult holds that account (as in a mandate).
// The facilitator recomputes terms_digest from the payment itself, so an approval can't be moved to another payee,
// amount or ticket; checks payload_digest, the signature against the owner account's keys on chain, that it was
// decided in the last APPROVAL_MAX_AGE_MS, and the owner's proof. A verified approval does what a verified mandate
// does: it satisfies a seller's extra.mandate and, when the owner's facts cover it, extra.buyerProof.
//
// Signatures: Agent OS's own wallet signs the receipt bytes directly with the account key; a Concordium wallet's
// signMessage signs them with its message prefix (account address and 8 zero bytes, hashed). Both are accepted,
// over the same bytes. The bytes start with "agent-os-decision-receipt-v1:", so they can't be a transaction digest.
import crypto from 'node:crypto';
import { AccountAddress, verifyAccountSignature, verifyMessageSignature } from '@concordium/web-sdk';
import { MANDATE_EXTENSION } from './mandate.js';
import { noAnswer } from './no-answer.js';

export const APPROVAL_EXTENSION = 'agent-os-decision-receipt';
// What an agent shows for paying on its own, from a payment's extensions: its owner's mandate, or else its owner's
// approval of this one payment, carried as { type: APPROVAL_EXTENSION, approval } through the same checks. x402 clients
// copy a 402's extensions into their payment: an entry that is only that copy ({ info, schema? }) shows nothing.
const given = (e) => (e && typeof e === 'object' && 'info' in e && Object.keys(e).every((k) => k === 'info' || k === 'schema') ? null : e || null);
export const authorizationOf = (ext) => {
  const approval = given(ext?.[APPROVAL_EXTENSION]);
  return given(ext?.[MANDATE_EXTENSION]) ?? (approval ? { type: APPROVAL_EXTENSION, approval } : null);
};
export const RECEIPT_PREFIX = 'agent-os-decision-receipt-v1:';
export const TERMS_PREFIX = 'agent-os-decision-terms-v1:';
export const APPROVAL_TITLE = 'x402 payment';
export const APPROVAL_CATEGORY = 'payment';
export const APPROVAL_MAX_AGE_MS = 15 * 60 * 1000;
const FUTURE_SLACK_MS = 2 * 60 * 1000;

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Open Protocol v1.0 canonical JSON (spec/v1/canonical-json-and-digests.md section 2): sorted keys, no whitespace,
// undefined object values left out, undefined array elements as null.
export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

// The terms digest of an approval request with structured terms (Agent OS buildCanonicalTermsEnvelope +
// computeRequestTermsDigest; the spec text's section 5 leaves out the prefix and the mode field, the code has them).
export function termsDigest({ title, category, mandate_ref: ref, terms }) {
  const mandateRef = typeof ref === 'string' ? ref.trim() : '';
  const envelope = { mode: 'structured-terms', title: String(title ?? ''), category: String(category ?? 'general'), ...(mandateRef ? { mandate_ref: mandateRef } : {}), terms };
  return sha256(`${TERMS_PREFIX}${canonicalJson(envelope)}`);
}

// The terms an approval for this payment must have been signed over.
export const approvalTerms = ({ network, payer, payTo, asset, amount, ref }) => ({ network, payer, payTo, asset, amount: String(amount), ticket: ref });

// The receipt payload as Agent OS normalizes it before hashing and signing (buildDecisionReceiptPayload).
function normalizedPayload(p) {
  const ref = typeof p.mandate_ref === 'string' ? p.mandate_ref.trim() : '';
  return { version: 1, request_id: p.request_id, lobby_id: p.lobby_id, decision: p.decision, agent_id: p.agent_id, ...(ref ? { mandate_ref: ref } : {}), terms_digest: String(p.terms_digest).toLowerCase(), decided_by: p.decided_by, decided_at: p.decided_at };
}
export const receiptBytes = (payload) => Buffer.from(`${RECEIPT_PREFIX}${canonicalJson(normalizedPayload(payload))}`, 'utf8');
export const payloadDigest = (payload) => crypto.createHash('sha256').update(receiptBytes(payload)).digest('hex');

function signatureMap(receipt) {
  const meta = receipt?.metadata?.account_signature;
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) return meta;
  if (typeof receipt?.signature !== 'string') return null;
  try { const m = JSON.parse(receipt.signature); return m && typeof m === 'object' && !Array.isArray(m) ? m : null; } catch { return null; }
}

// The facilitator's check of an approval for one payment. Read-only.
// check(file, { payer, payTo, asset, amount, ref }) ->
//   { status: 'verified', owner, facts, decided_at, request_id }
//   or { status: 'invalid' | 'mismatch' | 'not_approved' | 'stale' | 'unavailable' (the node did not answer), reason }.
export function createApprovalCheck({ network, node, ownerProof, now = () => Date.now(), maxAgeMs = APPROVAL_MAX_AGE_MS }) {
  return async function check(file, { payer, payTo, asset, amount, ref }) {
    const bad = (reason, status = 'invalid') => ({ status, reason });
    const receipt = file?.receipt;
    const p = receipt?.payload;
    if (!p || typeof p !== 'object') return bad('no DecisionReceipt in extensions["agent-os-decision-receipt"].receipt');
    if (p.version !== 1) return bad('not a DecisionReceipt v1');
    if (receipt.signer?.scheme !== 'concordium-account') return bad('the receipt is not signed by a Concordium account (signer.scheme "concordium-account")');
    let owner;
    try { owner = AccountAddress.toBase58(AccountAddress.fromBase58(String(receipt.signer.id))); } catch { return bad('signer.id is not a Concordium account address'); }
    if (p.decision !== 'approved') return bad(`the owner's decision is "${p.decision}", not "approved"`, 'not_approved');
    if (p.agent_id !== payer) return bad('the approval is for another paying account (agent_id)', 'mismatch');
    const expected = termsDigest({ title: APPROVAL_TITLE, category: APPROVAL_CATEGORY, mandate_ref: p.mandate_ref, terms: approvalTerms({ network, payer, payTo, asset, amount, ref }) });
    if (String(p.terms_digest).toLowerCase() !== expected) return bad('the approval was signed for other terms than this payment (network, payer, payTo, asset, amount or ticket)', 'mismatch');
    if (receipt.payload_digest !== payloadDigest(p)) return bad('payload_digest does not match the payload');
    const at = Date.parse(p.decided_at);
    if (!Number.isFinite(at)) return bad('decided_at is not a time');
    if (at > now() + FUTURE_SLACK_MS) return bad('decided_at is in the future');
    if (now() - at > maxAgeMs) return bad(`the approval is older than ${Math.round(maxAgeMs / 60000)} minutes`, 'stale');
    const sig = signatureMap(receipt);
    if (!sig) return bad('no account signature (signature: JSON of { credentialIndex: { keyIndex: hex } })');
    let info = null;
    try { info = await node.accountInfo(owner); } catch (err) { if (noAnswer(err)) return bad("the owner's account could not be read: the Concordium node did not answer", 'unavailable'); }
    if (!info) return bad("the owner's account could not be read");
    const bytes = receiptBytes(p);
    let ok = false;
    try { ok = (await verifyAccountSignature(bytes, sig, info)) || (await verifyMessageSignature(bytes, sig, info)); } catch { ok = false; }
    if (!ok) return bad("the signature does not verify against the owner account's keys");
    const who = await ownerProof(file.ownerProof, owner, ['adult'], { allFacts: true }).catch((err) => ({ status: 'invalid', reason: err.message }));
    if (who?.status === 'unavailable') return bad(`the owner's proof: ${who.reason}`, 'unavailable');
    if (who?.status !== 'verified') return bad(`no valid proof that the approving owner is an adult (${who?.reason ?? 'none given'})`);
    return { status: 'verified', via: 'approval', owner, facts: who.facts, decided_at: p.decided_at, request_id: p.request_id };
  };
}
