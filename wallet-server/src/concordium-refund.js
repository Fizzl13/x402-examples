// Money back when a paid call on Concordium brings back nothing.
//
// When an agent paid on Concordium (a purchase with a provable receipt, src/concordium-receipt.js) and the seller then
// answered with an error, asked for payment again, or sent something that isn't what was paid for (src/jev-answer.js),
// the wallet asks for a refund on its own: one payment-backed outcome report to x402 Doctor (POST /api/v1/outcome with
// payment_receipt and refund). Doctor checks the receipt against the chain and the seller's own 402, keeps the request
// under the seller's account, and counts whether the money comes back: a CCD refund it finds on chain itself, a token
// refund the seller sends in. The seller sees the open requests on Doctor's seller check, with how to refund: the
// amount back to the paying account, with the memo "x402refund:" + the payment memo's fingerprint.
//
// The wallet then asks Doctor about it when the owner opens the receipt (at most every 10 minutes), and tells the owner
// when the money is back. It never sends or receives money itself: the refund lands in the owner's own account.
import { refundMemo } from "./concordium-receipt.js";

export const DOCTOR_URL = "https://x402-doctor.fizzl.eu";
const CHECK_EVERY_MS = 10 * 60 * 1000;
const TX_RE = /^[0-9a-f]{64}$/;

// Why this purchase should be refunded, or null: a Concordium payment with its receipt, and an answer that brought
// nothing (payment asked again, an error after paying, or not what was paid for).
export function refundReason(p) {
  if (p?.proof?.kind !== "concordium-receipt" || !TX_RE.test(String(p.proof.tx ?? "")) || p.status !== "signed") return null;
  const http = p.outcome?.httpStatus;
  if (http === 402) return "payment_not_accepted";
  if (Number.isInteger(http) && http >= 400) return "error_after_payment";
  if (p.outcome?.check?.delivered?.verdict === "no") return "not_delivered";
  return null;
}

const WHY = {
  payment_not_accepted: "the seller asked for payment again after it was paid",
  error_after_payment: "the seller answered with an error after it was paid",
  not_delivered: "the answer wasn't what was paid for",
};
export const refundWhy = (reason) => WHY[reason] ?? reason;

export function createRefundRequests({ doctorUrl = DOCTOR_URL, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 20_000, enabled = true } = {}) {
  const base = String(doctorUrl).replace(/\/$/, "");

  // Ask once, through Doctor. { state: "asked", reason, askedAt, memo } or { state: "not_filed", reason, why, askedAt }.
  async function ask(p, reason) {
    const http = p.outcome?.httpStatus;
    const body = {
      outcome: http === 402 ? "paid_failed" : Number.isInteger(http) && http >= 400 ? "paid_error" : "paid_ok",
      ...(Number.isInteger(http) ? { status: http } : {}),
      payment_receipt: { receipt: p.proof.receipt, tx: p.proof.tx },
      refund: reason,
    };
    const at = now();
    try {
      const res = await fetchImpl(`${base}/api/v1/outcome`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      const j = await res.json().catch(() => null);
      if (res.ok && j?.accepted && j.refund) return { state: "asked", reason, askedAt: at, memo: j.refund.refund_memo ?? refundMemo(p.proof.receipt) };
      if (res.ok && j?.duplicate) return { state: "asked", reason, askedAt: at, memo: refundMemo(p.proof.receipt) };
      return { state: "not_filed", reason, askedAt: at, why: String(j?.error ?? `x402 Doctor answered ${res.status}`).slice(0, 300) };
    } catch (err) {
      return { state: "not_filed", reason, askedAt: at, why: `x402 Doctor could not be reached (${String(err?.message ?? err).slice(0, 120)})` };
    }
  }

  // Is the money back? Asks Doctor (which looks on chain for a CCD refund). The refund as it is now, updated.
  async function check(p) {
    const r = p.refund;
    if (r?.state !== "asked" || (r.checkedAt && now() - r.checkedAt < CHECK_EVERY_MS)) return r;
    try {
      const res = await fetchImpl(`${base}/api/v1/concordium/refund?tx=${encodeURIComponent(p.proof.tx)}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      const j = await res.json().catch(() => null);
      const back = res.ok ? j?.refunded : null;
      if (back && TX_RE.test(String(back.refund_tx ?? ""))) return { ...r, state: "refunded", checkedAt: now(), refundTx: back.refund_tx, amount: String(back.amount ?? ""), at: back.at ?? null, matchedBy: back.matched_by ?? null };
    } catch { /* asked again next time */ }
    return { ...r, checkedAt: now() };
  }

  return { enabled, ask, check };
}
