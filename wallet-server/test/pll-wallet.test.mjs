// The Agent Wallet with CONCORDIUM_PLL_SIM=on: after a paid Concordium call's answer is in, each receipt says what a
// Protocol-Level Lock would have done (src/pll-sim.js). A shadow: the payment and the refund request go as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryStore } from "../src/store.js";
import { createWallet } from "../src/wallet.js";
import { receiptOf } from "../src/concordium-receipt.js";
import { createRefundRequests } from "../src/concordium-refund.js";

const MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
const SELLER = "45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J";
const BUYER = "4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq";
const TX = "60d661e8538f564ed4743030176f16271b1e6b6797a924043d7ff51f84dac815";
const URL_ = "https://seller.example/api/report";
const usdr = (ticket = "abcdefghijklmnop1234") => receiptOf({ network: MAINNET, asset: "USDR", amount: "50000", payTo: SELLER, resource: URL_, ticket });

async function setup({ enabled = true, badge = { verdict: "verified", summary: "verified" } } = {}) {
  const asked = [];
  const sellerBadges = { enabled: true, check: async (url, accepts) => { asked.push({ url, accepts }); return badge; } };
  const refundCalls = [];
  const fetch = async (url, init = {}) => {
    refundCalls.push(new URL(String(url)).pathname);
    return { ok: true, status: 200, json: async () => ({ accepted: true, refund: { refund_memo: "x" } }) };
  };
  const wallet = createWallet({ store: memoryStore(), signers: [], authority: null, now: () => Date.parse("2026-12-08T10:00:00Z"), sellerBadges, pllSim: { enabled }, refunds: createRefundRequests({ doctorUrl: "https://doctor.test/", fetch }) });
  const { key } = await wallet.addAgent("researcher");
  const agent = await wallet.agentForKey(key);
  const paid = async (receipt = usdr()) => (await wallet.ownerSigned(agent, { chainId: MAINNET, to: SELLER, amount: "50000", budget: "USDR", purchase: { url: URL_, description: "a report" }, from: BUYER, method: "concordiumTransfer", proof: { kind: "concordium-receipt", receipt, tx: TX } })).purchaseId;
  return { wallet, agent, paid, asked, refundCalls };
}

test("delivered: a lock would have released it to the seller; the seller's badge is asked for the receipt's payTo", async () => {
  const { wallet, agent, paid, asked } = await setup();
  const pid = await paid();
  await wallet.annotate(agent, [pid], { httpStatus: 200, content: { contentType: "application/json", body: "{\"report\":\"ok\"}" } });
  const p = await wallet.purchase(pid);
  assert.equal(p.pll.state, "released");
  assert.equal(p.pll.sim, "fizzl-pll-sim/1");
  assert.deepEqual(asked, [{ url: URL_, accepts: [{ network: MAINNET, payTo: SELLER, asset: "USDR" }] }]);
});

test("an error after paying: the money would have stayed with the buyer; the refund request still goes, the payment was real", async () => {
  const { wallet, agent, paid, refundCalls } = await setup();
  const pid = await paid();
  await wallet.annotate(agent, [pid], { httpStatus: 500, content: { contentType: "text/plain", body: "internal error" } });
  await wallet.refundsIdle();
  const p = await wallet.purchase(pid);
  assert.equal(p.pll.state, "returned");
  assert.equal(p.pll.reason, "not_delivered");
  assert.equal(p.pll.amount, "50000");
  assert.equal(p.refund.state, "asked", "the shadow changes nothing about the real refund request");
  const listed = (await wallet.purchases({ limit: 10 })).find((x) => x.id === pid);
  assert.equal(listed.pll, "returned", "the purchases list carries the lock state, for the row chip");
  assert.ok(refundCalls.includes("/api/v1/outcome"));
});

test("a seller Concordium doesn't vouch for, or a CCD payment: it couldn't have been locked", async () => {
  const a = await setup({ badge: { verdict: "partial", summary: "partial" } });
  const pid = await a.paid();
  await a.wallet.annotate(a.agent, [pid], { httpStatus: 200 });
  assert.equal((await a.wallet.purchase(pid)).pll.reason, "destination_not_vouched");
  const b = await setup();
  const ccd = await b.paid(receiptOf({ network: MAINNET, asset: "CCD", amount: "16000000", payTo: SELLER, resource: URL_, ticket: "abcdefghijklmnop1234" }));
  await b.wallet.annotate(b.agent, [ccd], { httpStatus: 200 });
  assert.equal((await b.wallet.purchase(ccd)).pll.reason, "not_lockable");
});

test("off (the default): no simulation on the receipt, no badge asked for it", async () => {
  const { wallet, agent, paid, asked } = await setup({ enabled: false });
  const pid = await paid();
  await wallet.annotate(agent, [pid], { httpStatus: 500 });
  await wallet.refundsIdle();
  const p = await wallet.purchase(pid);
  assert.equal(p.pll, undefined);
  assert.deepEqual(asked, []);
});
