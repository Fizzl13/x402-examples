// Money back when a paid call on Concordium brought nothing (src/concordium-refund.js): asked once through x402
// Doctor, followed when the owner opens the receipt, the owner told when it is back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryStore } from "../src/store.js";
import { createWallet } from "../src/wallet.js";
import { receiptOf, refundMemo, checkRefund } from "../src/concordium-receipt.js";
import { createRefundRequests, refundReason } from "../src/concordium-refund.js";

const MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
const SELLER = "45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J";
const BUYER = "4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq";
const TX = "60d661e8538f564ed4743030176f16271b1e6b6797a924043d7ff51f84dac815";
const BACK = "a5b1a6170e3e1ae01f9e8413ad2760ba2daac682e6a434697b4403b33a947ecf";
const URL_ = "https://seller.example/api/report";
const receipt = receiptOf({ network: MAINNET, asset: "CCD", amount: "16000000", payTo: SELLER, resource: URL_, ticket: "abcdefghijklmnop1234" });

// x402 Doctor: POST /api/v1/outcome (the request), GET /api/v1/concordium/refund?tx= (is it back?).
function doctor({ refused = null, back = null } = {}) {
  const calls = [];
  const state = { back, refused };
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method ?? "GET", path: u.pathname, query: Object.fromEntries(u.searchParams), body });
    const json = (status, j) => ({ ok: status < 300, status, json: async () => j });
    if (u.pathname === "/api/v1/outcome") return state.refused ? json(400, { accepted: false, error: state.refused }) : json(200, { accepted: true, backed: { by: "concordium-receipt" }, refund: { asked: body.refund, refund_memo: refundMemo(body.payment_receipt.receipt) } });
    if (u.pathname === "/api/v1/concordium/refund") return json(200, { tx: u.searchParams.get("tx"), asked: { reason: "error_after_payment" }, refunded: state.back });
    return json(404, {});
  };
  return { fetch, calls, state };
}

async function setup(d, { now = () => Date.parse("2026-12-08T10:00:00Z"), enabled = true } = {}) {
  const alerts = [];
  const wallet = createWallet({ store: memoryStore(), signers: [], authority: null, now, refunds: createRefundRequests({ doctorUrl: "https://doctor.test/", fetch: d.fetch, now, enabled }), onAlert: async (a) => { alerts.push(a); } });
  const { key } = await wallet.addAgent("researcher");
  const agent = await wallet.agentForKey(key);
  const paid = async (proof = { kind: "concordium-receipt", receipt, tx: TX }) => (await wallet.ownerSigned(agent, { chainId: MAINNET, to: SELLER, amount: "16000000", budget: "CCD", purchase: { url: URL_, description: "a report" }, from: BUYER, method: "concordiumTransfer", proof })).purchaseId;
  return { wallet, agent, alerts, paid };
}

test("why to ask: payment asked again, an error after paying, or not what was paid for; only a paid Concordium purchase with its receipt", () => {
  const p = (outcome, over = {}) => ({ status: "signed", proof: { kind: "concordium-receipt", receipt, tx: TX }, outcome, ...over });
  assert.equal(refundReason(p({ httpStatus: 402 })), "payment_not_accepted");
  assert.equal(refundReason(p({ httpStatus: 500 })), "error_after_payment");
  assert.equal(refundReason(p({ httpStatus: 200, check: { delivered: { verdict: "no" } } })), "not_delivered");
  assert.equal(refundReason(p({ httpStatus: 200, check: { delivered: { verdict: "yes" } } })), null);
  assert.equal(refundReason(p({ error: "paid, but the answer got lost" })), null, "a lost answer is not the seller's failure");
  assert.equal(refundReason(p({ httpStatus: 500 }, { proof: null })), null, "no receipt, nothing to prove the payment with");
  assert.equal(refundReason(p({ httpStatus: 500 }, { status: "failed" })), null, "nothing was paid");
});

test("an error after paying: the wallet asks once through x402 Doctor; opening the receipt finds the money back and tells the owner", async () => {
  let t = Date.parse("2026-12-08T10:00:00Z");
  const d = doctor();
  const { wallet, agent, alerts, paid } = await setup(d, { now: () => t });
  const pid = await paid();
  await wallet.annotate(agent, [pid], { httpStatus: 500, content: { contentType: "text/plain", body: "internal error" } });
  await wallet.refundsIdle();
  const asked = d.calls.filter((c) => c.path === "/api/v1/outcome");
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].body, { outcome: "paid_error", status: 500, payment_receipt: { receipt, tx: TX }, refund: "error_after_payment" });
  let p = await wallet.purchase(pid);
  assert.deepEqual({ state: p.refund.state, reason: p.refund.reason, memo: p.refund.memo }, { state: "asked", reason: "error_after_payment", memo: refundMemo(receipt) });
  // the agent reports again: no second request
  await wallet.annotate(agent, [pid], { httpStatus: 500 });
  await wallet.refundsIdle();
  assert.equal(d.calls.filter((c) => c.path === "/api/v1/outcome").length, 1);

  // not back yet; asked again only after 10 minutes
  const checks = () => d.calls.filter((c) => c.path === "/api/v1/concordium/refund").length;
  assert.equal(checks(), 1);
  await wallet.purchase(pid);
  assert.equal(checks(), 1);
  d.state.back = { refund_tx: BACK, matched_by: "memo", amount: "16000000", at: "2026-12-08T13:00:00.000Z", found_by: "chain" };
  t += 11 * 60 * 1000;
  p = await wallet.purchase(pid);
  assert.equal(checks(), 2);
  assert.deepEqual({ state: p.refund.state, refundTx: p.refund.refundTx, amount: p.refund.amount, matchedBy: p.refund.matchedBy }, { state: "refunded", refundTx: BACK, amount: "16000000", matchedBy: "memo" });
  assert.equal(alerts.filter((a) => a.kind === "refunded").length, 1);
  assert.match(alerts.find((a) => a.kind === "refunded").text, /seller\.example refunded researcher's payment/);
  t += 11 * 60 * 1000;
  await wallet.purchase(pid);
  assert.equal(checks(), 2, "once refunded, never asked again");
  assert.equal(alerts.filter((a) => a.kind === "refunded").length, 1);
});

test("a payment asked again (402) and an answer that was fine: one request, the other none", async () => {
  const d = doctor();
  const { wallet, agent, paid } = await setup(d);
  const a = await paid();
  await wallet.annotate(agent, [a], { httpStatus: 402 });
  const b = await paid({ kind: "concordium-receipt", receipt: { ...receipt, ticket: "zzzzzzzzzzzzzzzzzzzz" }, tx: BACK });
  await wallet.annotate(agent, [b], { httpStatus: 200, content: { contentType: "application/json", body: "{\"ok\":true}" } });
  await wallet.refundsIdle();
  const asked = d.calls.filter((c) => c.path === "/api/v1/outcome");
  assert.equal(asked.length, 1);
  assert.deepEqual([asked[0].body.outcome, asked[0].body.status, asked[0].body.refund], ["paid_failed", 402, "payment_not_accepted"]);
  assert.equal((await wallet.purchase(b)).refund, undefined);
});

test("x402 Doctor can't file it: the receipt says why, and the owner can try again (or ask for a paid call that looked fine)", async () => {
  const d = doctor({ refused: "the endpoint gave no 402, so its payTo could not be compared with the receipt's" });
  const { wallet, agent, paid } = await setup(d);
  const pid = await paid();
  await wallet.annotate(agent, [pid], { httpStatus: 503 });
  await wallet.refundsIdle();
  let p = await wallet.purchase(pid);
  assert.equal(p.refund.state, "not_filed");
  assert.match(p.refund.why, /gave no 402/);
  // the owner tries again from the receipt, once Doctor can file it
  d.state.refused = null;
  p = await wallet.askRefund(pid);
  assert.equal(p.refund.state, "asked");
  assert.equal(p.refund.byOwner, true);
  assert.equal(d.calls.at(-1).body.refund, "error_after_payment");
  const before = d.calls.filter((c) => c.path === "/api/v1/outcome").length;
  assert.equal((await wallet.askRefund(pid)).refund.state, "asked");
  assert.equal(d.calls.filter((c) => c.path === "/api/v1/outcome").length, before, "asked once");
  // a paid call that looked fine, which the owner says wasn't what was paid for
  const fine = await paid({ kind: "concordium-receipt", receipt: { ...receipt, ticket: "zzzzzzzzzzzzzzzzzzzz" }, tx: BACK });
  await wallet.annotate(agent, [fine], { httpStatus: 200 });
  await wallet.refundsIdle();
  assert.equal((await wallet.askRefund(fine)).refund.reason, "not_delivered");
  assert.equal(d.calls.at(-1).body.outcome, "paid_ok");
});

test("refunds off, or not a Concordium purchase: nothing asked", async () => {
  const d = doctor();
  const off = await setup(d, { enabled: false });
  const pid = await off.paid();
  await off.wallet.annotate(off.agent, [pid], { httpStatus: 500 });
  await off.wallet.refundsIdle();
  assert.equal(d.calls.length, 0);
  await assert.rejects(off.wallet.askRefund(pid), /refunds are off/);
  const on = await setup(d);
  const base = (await on.wallet.ownerSigned(on.agent, { chainId: 8453, to: "0x2222222222222222222222222222222222222222", amount: "50000", purchase: { url: URL_ } })).purchaseId;
  await on.wallet.annotate(on.agent, [base], { httpStatus: 500 });
  await on.wallet.refundsIdle();
  assert.equal(d.calls.length, 0);
  await assert.rejects(on.wallet.askRefund(base), /only a paid Concordium purchase/);
});

test("the same refund rule as the facilitator and x402 Doctor: without the memo, at most twice the price counts", () => {
  const r = receiptOf({ network: MAINNET, asset: "CCD", amount: 1000, payTo: SELLER, resource: "https://x.example/a", ticket: "abcdefghijklmnop1234" });
  const back = (amount, memo = null) => checkRefund(r, BUYER, { finalized: true, success: true, sender: SELLER, transfers: [{ asset: "CCD", to: BUYER, amount, memo }] });
  assert.equal(back(1000n).matchedBy, "amount");
  assert.equal(back(2000n).matchedBy, "amount");
  assert.match(back(1000000000n).reason, /more than twice what was paid/);
  assert.equal(back(1000000000n, refundMemo(r)).matchedBy, "memo");
});
