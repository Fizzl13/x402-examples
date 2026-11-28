// Concordium's Protocol-Level Locks (PLL), simulated. NOT ON CHAIN: nothing here locks, releases or moves money.
//
// What Concordium's roadmap says (concordium.com/roadmap, read 13 Nov 2026):
//   - Simple PLL, Jan 2027 (first release set for 27 Jan 2027): "PLL will allow the PLT to stay in your custody while
//     it's locked and earmarked for another destination. Only the designated account can release the funds to transfer
//     to the designated destination."
//   - Enhanced PLL, Mar 2027: "All PLL functions are to be authenticated by a Smart Contract with business logic that
//     outputs a true or false value. If false, the requested function will be denied by the lock."
//
// This module models that on top of what already works in the Agent Wallet, so the day the protocol, SDK and wallets
// support it, the rules are ready and tested:
//   - lock: a token payment is earmarked for ONE destination, and only for a payout address Concordium vouches for
//     (the seller's badge holds up for that payTo, x402 Doctor's lock destinations), within the owner's limits;
//   - release: only by the designated account, only for the lock's own receipt (the payment memo's fingerprint), only
//     once the answer is in and was what was paid for; with Enhanced, also only when the contract's rule says true;
//   - return: when the seller delivered nothing, or the lock expired, the money was never released: it stays with the
//     buyer, so there is nothing to ask back (today's refund request, src/concordium-refund.js, is for payments made
//     without a lock);
//   - an uncertain outcome (a release sent, its answer lost) keeps the lock reserved under its operation id; a new
//     attempt needs the chain to show the first one absent (the lesson of x402-safe-fetch 0.20.10).
//
// What nobody knows until Concordium ships it is kept as ASSUMPTIONS, one place, each overridable: which assets can be
// locked (the roadmap speaks of PLTs only, so not CCD), who the designated account is, how long a lock lives, and
// whether an expired lock returns by itself.
//
// Pure functions: applyEvent(snapshot, event) returns a new snapshot and a result, never changing the old one, so
// concurrent sequences can be checked with a version number, and a run can be replayed from its events.
import { receiptMemo, receiptProblem } from "./concordium-receipt.js";

export const PLL_SIM = "fizzl-pll-sim/1";

export const ASSUMPTIONS = Object.freeze({
  // The roadmap: "PLL will allow the PLT to stay in your custody". Tokens only (USDR, EURQ); a CCD payment isn't locked.
  lockable: (asset) => String(asset ?? "").toUpperCase() !== "CCD",
  // "Only the designated account can release": here the buyer's own wallet, which releases on delivery.
  releaser: "payer",
  // How long a lock waits for the answer before the money goes back to the buyer.
  expiryMs: 24 * 60 * 60 * 1000,
  // Whether an expired lock returns by itself (the roadmap doesn't say; the October update says the protocol holds the
  // funds "until the counterparty delivers").
  returnOnExpiry: true,
});

export const REASONS = Object.freeze({
  duplicate_lock: "this payment is already locked",
  bad_receipt: "the lock needs the payment's receipt",
  not_lockable: "this asset can't be locked (Protocol-Level Locks are for tokens, not CCD)",
  destination_not_vouched: "the payout address isn't one Concordium vouches for, so it can't be the lock's destination",
  over_limit: "more than the owner allows per payment",
  over_window: "more than the owner allows in the period",
  no_lock: "there is no such lock",
  not_locked: "the lock was already released or returned",
  not_releaser: "only the designated account can release it",
  expired: "the lock expired before it was released",
  receipt_mismatch: "the release names another purchase than the one locked",
  not_delivered: "the seller didn't deliver what was paid for",
  no_answer: "the answer isn't in yet",
  rule_denied: "the lock's contract rule said no",
  pending_operation: "an earlier operation on this lock has no known outcome yet; the chain has to show it first",
  not_payer: "only the buyer or the designated account can return it",
});

export const emptySnapshot = () => ({ sim: PLL_SIM, version: 0, locks: {} });

const big = (v) => {
  if (v === null || v === undefined || !/^\d+$/.test(String(v).trim())) return null;
  try {
    const b = BigInt(String(v).trim());
    return b >= 0n ? b : null;
  } catch {
    return null;
  }
};
const refuse = (snapshot, reason, extra = {}) => ({ snapshot, result: { ok: false, reason, why: REASONS[reason] ?? reason, ...extra } });

// Locked or pending amounts of one payer in one asset since `since` (what counts against the owner's period limit).
function reservedOf(locks, payer, asset, since) {
  let sum = 0n;
  for (const l of Object.values(locks)) {
    if (l.payer !== payer || l.asset !== asset || l.lockedAt < since) continue;
    if (l.state === "locked" || l.state === "release_pending" || l.state === "released") sum += BigInt(l.amount);
  }
  return sum;
}

// One event, applied to a snapshot: { snapshot, result }. The old snapshot is never changed.
//   { type: "lock", id, receipt, payer, destinations: [payTo vouched for], limits?: { perPayment, perWindow, windowMs }, at }
//   { type: "release", id, by, receipt, delivered: "yes" | "no" | null, opId, uncertain?, evidence?, at }
//   { type: "observe", id, opId, chain: "released" | "absent", at }   (what the chain shows for a pending operation)
//   { type: "return", id, by, reason?, at }
//   { type: "expire", at }
// options: { assumptions, rule }  rule(lock, event) => boolean: Enhanced PLL's contract rule for a release.
export function applyEvent(snapshot, event, { assumptions = ASSUMPTIONS, rule = null } = {}) {
  const a = { ...ASSUMPTIONS, ...assumptions };
  const s = snapshot ?? emptySnapshot();
  const at = Number(event?.at ?? Date.now());
  const next = (locks, result) => ({ snapshot: { ...s, version: s.version + 1, locks }, result: { ok: true, ...result } });
  const lockOf = (id) => s.locks[String(id ?? "")] ?? null;

  switch (event?.type) {
    case "lock": {
      const id = String(event.id ?? "");
      if (!id) return refuse(s, "no_lock");
      if (s.locks[id]) return refuse(s, "duplicate_lock", { state: s.locks[id].state });
      const r = event.receipt;
      if (receiptProblem(r)) return refuse(s, "bad_receipt");
      if (!a.lockable(r.asset)) return refuse(s, "not_lockable");
      const vouched = Array.isArray(event.destinations) ? event.destinations.map(String) : [];
      if (!vouched.includes(String(r.payTo))) return refuse(s, "destination_not_vouched");
      const amount = big(r.amount);
      const lim = event.limits ?? {};
      const perPayment = big(lim.perPayment), perWindow = big(lim.perWindow);
      if (perPayment !== null && amount > perPayment) return refuse(s, "over_limit");
      if (perWindow !== null) {
        const since = at - Number(lim.windowMs ?? 24 * 60 * 60 * 1000);
        if (reservedOf(s.locks, String(event.payer), r.asset, since) + amount > perWindow) return refuse(s, "over_window");
      }
      const lock = {
        id,
        network: r.network,
        asset: r.asset,
        amount: amount.toString(),
        payer: String(event.payer ?? ""),
        destination: String(r.payTo),
        memo: receiptMemo(r),
        releaser: a.releaser === "payer" ? String(event.payer ?? "") : String(a.releaser),
        lockedAt: at,
        expiresAt: at + Number(a.expiryMs),
        state: "locked",
        pendingOp: null,
        history: [{ at, type: "lock" }],
      };
      return next({ ...s.locks, [id]: lock }, { state: "locked", lock });
    }

    case "release": {
      const l = lockOf(event.id);
      if (!l) return refuse(s, "no_lock");
      // The same operation twice (a duplicate event) changes nothing.
      if (event.opId && l.history.some((h) => h.type === "release" && h.opId === event.opId)) return { snapshot: s, result: { ok: true, duplicate: true, state: l.state } };
      if (l.state === "release_pending") return refuse(s, "pending_operation", { state: l.state });
      if (l.state !== "locked") return refuse(s, "not_locked", { state: l.state });
      if (String(event.by ?? "") !== l.releaser) return refuse(s, "not_releaser");
      if (at > l.expiresAt) return refuse(s, "expired");
      if (receiptProblem(event.receipt) || receiptMemo(event.receipt) !== l.memo) return refuse(s, "receipt_mismatch");
      if (event.delivered === "no") return refuse(s, "not_delivered");
      if (event.delivered !== "yes") return refuse(s, "no_answer");
      if (typeof rule === "function" && rule(l, event) !== true) return refuse(s, "rule_denied");
      const opId = String(event.opId ?? `release-${l.id}-${at}`);
      const state = event.uncertain ? "release_pending" : "released";
      const lock = { ...l, state, pendingOp: event.uncertain ? opId : null, ...(state === "released" ? { releasedAt: at } : {}), history: [...l.history, { at, type: "release", opId, ...(event.uncertain ? { uncertain: true } : {}) }] };
      return next({ ...s.locks, [l.id]: lock }, { state, lock });
    }

    case "observe": {
      const l = lockOf(event.id);
      if (!l) return refuse(s, "no_lock");
      if (l.state !== "release_pending" || (event.opId && event.opId !== l.pendingOp)) return { snapshot: s, result: { ok: true, unchanged: true, state: l.state } };
      // Only what the chain shows settles it: the release landed, or it is absent and the lock is as it was.
      if (event.chain === "released") {
        const lock = { ...l, state: "released", releasedAt: at, pendingOp: null, history: [...l.history, { at, type: "observe", chain: "released" }] };
        return next({ ...s.locks, [l.id]: lock }, { state: "released", lock });
      }
      if (event.chain === "absent") {
        const lock = { ...l, state: "locked", pendingOp: null, history: [...l.history, { at, type: "observe", chain: "absent" }] };
        return next({ ...s.locks, [l.id]: lock }, { state: "locked", lock });
      }
      return { snapshot: s, result: { ok: true, unchanged: true, state: l.state } };
    }

    case "return": {
      const l = lockOf(event.id);
      if (!l) return refuse(s, "no_lock");
      if (l.state === "release_pending") return refuse(s, "pending_operation", { state: l.state });
      if (l.state !== "locked") return refuse(s, "not_locked", { state: l.state });
      const by = String(event.by ?? "");
      if (by !== l.payer && by !== l.releaser) return refuse(s, "not_payer");
      const lock = { ...l, state: "returned", returnedAt: at, returnReason: String(event.reason ?? "returned"), history: [...l.history, { at, type: "return", reason: String(event.reason ?? "returned") }] };
      return next({ ...s.locks, [l.id]: lock }, { state: "returned", lock });
    }

    case "expire": {
      if (!a.returnOnExpiry) return { snapshot: s, result: { ok: true, returned: [] } };
      const locks = { ...s.locks };
      const returned = [];
      for (const l of Object.values(s.locks)) {
        // A pending release may have landed: it stays reserved until the chain shows which.
        if (l.state !== "locked" || at <= l.expiresAt) continue;
        locks[l.id] = { ...l, state: "returned", returnedAt: at, returnReason: "expired", history: [...l.history, { at, type: "expire" }] };
        returned.push(l.id);
      }
      return returned.length ? next(locks, { returned }) : { snapshot: s, result: { ok: true, returned } };
    }

    default:
      return refuse(s, "unknown_event");
  }
}

// Several events in order: { snapshot, results }.
export function replay(events, options = {}, snapshot = emptySnapshot()) {
  const results = [];
  let s = snapshot;
  for (const e of events) {
    const out = applyEvent(s, e, options);
    s = out.snapshot;
    results.push(out.result);
  }
  return { snapshot: s, results };
}

// Was the answer what was paid for? "yes", "no", or null (not in yet). The same reading as the refund request
// (src/concordium-refund.js): payment asked again, an error after paying, or the AI check's "not delivered" is a no.
export function deliveredOf(p) {
  const http = p?.outcome?.httpStatus;
  if (http === 402 || (Number.isInteger(http) && http >= 400)) return "no";
  const v = p?.outcome?.check?.delivered?.verdict;
  if (v === "no") return "no";
  if (v === "yes") return "yes";
  if (Number.isInteger(http) && http >= 200 && http < 300) return "yes";
  return null;
}

// What a Protocol-Level Lock would have done with one of the wallet's paid Concordium purchases, had it been paid from
// a lock: { sim, state, reason?, why?, released?, returned?, amount, asset, destination }.
//   state "released"   the answer was what was paid for: the money goes to the seller, as it did;
//   state "returned"   nothing (or not what was paid for) came back: the money would have stayed with the buyer;
//   state "locked"     the answer isn't in yet: the money would still be held;
//   state "not_locked" it couldn't have been locked (CCD, or a payout address Concordium doesn't vouch for).
export function whatIf(p, { assumptions = ASSUMPTIONS, rule = null } = {}) {
  const r = p?.proof?.kind === "concordium-receipt" ? p.proof.receipt : null;
  if (!r || receiptProblem(r)) return null;
  const payer = "buyer";
  const vouched = p?.seller?.concordium?.verdict === "verified" ? [String(r.payTo)] : [];
  const at = Number(p?.createdAt ?? 0) || 0;
  const base = { sim: PLL_SIM, amount: String(r.amount), asset: String(r.asset), destination: String(r.payTo) };
  const locked = applyEvent(emptySnapshot(), { type: "lock", id: p.id ?? r.ticket, receipt: r, payer, destinations: vouched, at }, { assumptions });
  if (!locked.result.ok) return { ...base, state: "not_locked", reason: locked.result.reason, why: locked.result.why };
  const delivered = deliveredOf(p);
  if (delivered === null) return { ...base, state: "locked" };
  const released = applyEvent(locked.snapshot, { type: "release", id: p.id ?? r.ticket, by: payer, receipt: r, delivered, opId: "release", at: at + 1 }, { assumptions, rule });
  if (released.result.ok) return { ...base, state: "released" };
  const back = applyEvent(locked.snapshot, { type: "return", id: p.id ?? r.ticket, by: payer, reason: released.result.reason, at: at + 1 }, { assumptions });
  return { ...base, state: back.result.ok ? "returned" : "locked", reason: released.result.reason, why: released.result.why };
}
