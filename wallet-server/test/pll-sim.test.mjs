// Concordium's Protocol-Level Locks, simulated (src/pll-sim.js): lock only to a destination Concordium vouches for,
// within the owner's limits; release only by the designated account, for the lock's own receipt, once delivered;
// otherwise the money stays with the buyer. Not on chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { receiptOf } from "../src/concordium-receipt.js";
import { applyEvent, replay, emptySnapshot, whatIf, deliveredOf, ASSUMPTIONS, PLL_SIM } from "../src/pll-sim.js";

const MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
const SELLER = "45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J";
const OTHER = "3kBx2h5Y6mBvR7tEQhqSnD4GUqfZt5ZqM3b8yK3xQ9tYc1aFzW";
const BUYER = "4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq";
const T0 = Date.parse("2026-11-13T17:00:00Z");
const usdr = (amount = "50000", ticket = "ticket-0000000001", payTo = SELLER) => receiptOf({ network: MAINNET, asset: "USDR", amount, payTo, resource: "https://seller.example/api/report", ticket });
const lockEv = (over = {}) => ({ type: "lock", id: "p1", receipt: usdr(), payer: BUYER, destinations: [SELLER], at: T0, ...over });
const locked = () => applyEvent(emptySnapshot(), lockEv()).snapshot;

test("a lock is only made for a token, to a payout address Concordium vouches for, within the owner's limits", () => {
  const ok = applyEvent(emptySnapshot(), lockEv());
  assert.equal(ok.result.ok, true);
  assert.equal(ok.result.state, "locked");
  assert.equal(ok.result.lock.destination, SELLER);
  assert.equal(ok.result.lock.releaser, BUYER, "the designated account is the buyer's own (assumption)");
  assert.equal(ok.result.lock.expiresAt, T0 + ASSUMPTIONS.expiryMs);
  const reasonOf = (ev) => applyEvent(emptySnapshot(), lockEv(ev)).result.reason;
  assert.equal(reasonOf({ receipt: receiptOf({ network: MAINNET, asset: "CCD", amount: "16000000", payTo: SELLER, ticket: "ticket-0000000001" }) }), "not_lockable");
  assert.equal(reasonOf({ destinations: [] }), "destination_not_vouched");
  assert.equal(reasonOf({ destinations: [OTHER] }), "destination_not_vouched");
  assert.equal(reasonOf({ receipt: { kind: "nope" } }), "bad_receipt");
  assert.equal(reasonOf({ limits: { perPayment: "49999" } }), "over_limit");
  assert.equal(applyEvent(locked(), lockEv()).result.reason, "duplicate_lock");
  // The period limit counts what is locked or released, not what went back.
  let s = locked();
  const second = lockEv({ id: "p2", receipt: usdr("50000", "ticket-0000000002"), limits: { perWindow: "90000", windowMs: 3_600_000 }, at: T0 + 60_000 });
  assert.equal(applyEvent(s, second).result.reason, "over_window");
  s = applyEvent(s, { type: "return", id: "p1", by: BUYER, reason: "not_delivered", at: T0 + 30_000 }).snapshot;
  assert.equal(applyEvent(s, second).result.ok, true, "the returned lock no longer counts");
  assert.equal(applyEvent(locked(), { ...second, at: T0 + 2 * 3_600_000 }).result.ok, true, "an older lock is outside the period");
});

test("release: only the designated account, for the lock's own receipt, once what was paid for came", () => {
  const s = locked();
  const rel = (over = {}) => applyEvent(s, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op1", at: T0 + 1000, ...over }).result;
  assert.equal(rel({ by: SELLER }).reason, "not_releaser", "the seller can't take it");
  assert.equal(rel({ receipt: usdr("50000", "ticket-0000000009") }).reason, "receipt_mismatch", "another purchase's receipt doesn't release this one");
  assert.equal(rel({ delivered: "no" }).reason, "not_delivered");
  assert.equal(rel({ delivered: null }).reason, "no_answer");
  assert.equal(rel({ at: T0 + ASSUMPTIONS.expiryMs + 1 }).reason, "expired");
  assert.equal(rel({ id: "nope" }).reason, "no_lock");
  const ok = applyEvent(s, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op1", at: T0 + 1000 });
  assert.equal(ok.result.state, "released");
  // The same release delivered twice changes nothing; another release of a released lock is refused.
  const again = applyEvent(ok.snapshot, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op1", at: T0 + 2000 });
  assert.equal(again.result.duplicate, true);
  assert.equal(again.snapshot, ok.snapshot);
  assert.equal(applyEvent(ok.snapshot, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op2", at: T0 + 2000 }).result.reason, "not_locked");
  assert.equal(applyEvent(ok.snapshot, { type: "return", id: "p1", by: BUYER, at: T0 + 2000 }).result.reason, "not_locked", "released money doesn't come back by a return");
});

test("Enhanced: the contract's rule has to say true, or the release is denied and the money stays", () => {
  const s = locked();
  const ev = { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op1", at: T0 + 1000 };
  const doctorSaysDelivered = (lock, e) => e.evidence?.doctor === "delivered";
  assert.equal(applyEvent(s, ev, { rule: doctorSaysDelivered }).result.reason, "rule_denied");
  assert.equal(applyEvent(s, { ...ev, evidence: { doctor: "delivered" } }, { rule: doctorSaysDelivered }).result.state, "released");
  assert.equal(applyEvent(s, ev, { rule: () => "yes" }).result.reason, "rule_denied", "only a real true releases");
});

test("return and expiry: what wasn't released stays with the buyer; only the buyer or the designated account returns it", () => {
  const s = locked();
  assert.equal(applyEvent(s, { type: "return", id: "p1", by: SELLER, at: T0 + 1 }).result.reason, "not_payer");
  const back = applyEvent(s, { type: "return", id: "p1", by: BUYER, reason: "not_delivered", at: T0 + 1 });
  assert.equal(back.result.state, "returned");
  assert.equal(back.result.lock.returnReason, "not_delivered");
  assert.deepEqual(applyEvent(s, { type: "expire", at: T0 + 10 }).result.returned, [], "not expired yet");
  const exp = applyEvent(s, { type: "expire", at: T0 + ASSUMPTIONS.expiryMs + 1 });
  assert.deepEqual(exp.result.returned, ["p1"]);
  assert.equal(exp.snapshot.locks.p1.returnReason, "expired");
  const kept = applyEvent(s, { type: "expire", at: T0 + ASSUMPTIONS.expiryMs + 1 }, { assumptions: { returnOnExpiry: false } });
  assert.equal(kept.snapshot.locks.p1.state, "locked", "if expired locks don't return by themselves, the buyer returns it");
});

test("an uncertain release keeps the lock reserved; only what the chain shows settles it", () => {
  const s = locked();
  const pending = applyEvent(s, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op1", uncertain: true, at: T0 + 1000 });
  assert.equal(pending.result.state, "release_pending");
  const p = pending.snapshot;
  assert.equal(applyEvent(p, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op2", at: T0 + 2000 }).result.reason, "pending_operation", "no second release while the first may have landed");
  assert.equal(applyEvent(p, { type: "return", id: "p1", by: BUYER, at: T0 + 2000 }).result.reason, "pending_operation");
  assert.deepEqual(applyEvent(p, { type: "expire", at: T0 + ASSUMPTIONS.expiryMs + 1 }).result.returned, [], "a pending release isn't returned on expiry");
  assert.equal(applyEvent(p, { type: "observe", id: "p1", opId: "other", chain: "absent", at: T0 + 3000 }).result.unchanged, true, "another operation's observation doesn't settle it");
  const absent = applyEvent(p, { type: "observe", id: "p1", opId: "op1", chain: "absent", at: T0 + 3000 });
  assert.equal(absent.result.state, "locked");
  assert.equal(applyEvent(absent.snapshot, { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op2", at: T0 + 4000 }).result.state, "released", "after the chain shows it absent, a new attempt");
  assert.equal(applyEvent(p, { type: "observe", id: "p1", opId: "op1", chain: "released", at: T0 + 3000 }).result.state, "released");
});

test("pure: an event never changes the snapshot it was applied to; replay gives the same end state", () => {
  const s0 = emptySnapshot();
  const frozen = JSON.stringify(s0);
  const { snapshot: s1 } = applyEvent(s0, lockEv());
  assert.equal(JSON.stringify(s0), frozen);
  assert.equal(s1.version, 1);
  assert.equal(s1.sim, PLL_SIM);
  const events = [lockEv(), { type: "release", id: "p1", by: BUYER, receipt: usdr(), delivered: "yes", opId: "op1", at: T0 + 1 }, lockEv({ id: "p2", receipt: usdr("1", "ticket-0000000002") }), { type: "expire", at: T0 + ASSUMPTIONS.expiryMs + 1 }];
  const run = replay(events);
  assert.deepEqual(run.results.map((r) => r.ok), [true, true, true, true]);
  assert.equal(run.snapshot.locks.p1.state, "released");
  assert.equal(run.snapshot.locks.p2.state, "returned");
  assert.deepEqual(replay(events).snapshot, run.snapshot);
});

test("whatIf on a wallet purchase: delivered is released; an error, a 402 or not what was paid for stays with the buyer", () => {
  const purchase = (over = {}) => ({ id: "pur1", createdAt: T0, status: "signed", proof: { kind: "concordium-receipt", receipt: usdr(), tx: "a".repeat(64) }, seller: { concordium: { verdict: "verified" } }, ...over });
  assert.equal(whatIf(purchase({ outcome: { httpStatus: 200 } })).state, "released");
  assert.equal(whatIf(purchase({ outcome: { httpStatus: 200, check: { delivered: { verdict: "yes" } } } })).state, "released");
  const err = whatIf(purchase({ outcome: { httpStatus: 500 } }));
  assert.equal(err.state, "returned");
  assert.equal(err.reason, "not_delivered");
  assert.equal(err.amount, "50000");
  assert.equal(whatIf(purchase({ outcome: { httpStatus: 402 } })).state, "returned");
  assert.equal(whatIf(purchase({ outcome: { httpStatus: 200, check: { delivered: { verdict: "no" } } } })).state, "returned");
  assert.equal(whatIf(purchase()).state, "locked", "no answer reported yet: still held");
  const unvouched = whatIf(purchase({ seller: { concordium: { verdict: "partial" } }, outcome: { httpStatus: 200 } }));
  assert.equal(unvouched.state, "not_locked");
  assert.equal(unvouched.reason, "destination_not_vouched");
  const ccd = whatIf(purchase({ proof: { kind: "concordium-receipt", receipt: receiptOf({ network: MAINNET, asset: "CCD", amount: "16000000", payTo: SELLER, ticket: "ticket-0000000001" }), tx: "b".repeat(64) }, outcome: { httpStatus: 200 } }));
  assert.equal(ccd.reason, "not_lockable");
  assert.equal(whatIf({ id: "x", proof: null }), null, "not a Concordium purchase");
  assert.equal(deliveredOf({ outcome: { httpStatus: 204 } }), "yes");
});
