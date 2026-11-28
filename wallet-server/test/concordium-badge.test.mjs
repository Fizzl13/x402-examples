// Verified by Concordium in the wallet (src/concordium-badge.js): x402 Doctor's seller check, kept a while; a seller
// whose badge doesn't hold up for the payTo about to be paid is stopped; a verified one is named on the receipt; and
// the owner's "above $X, only verified sellers" asks first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { canonicalJson, inputHash } from "x402-safe-fetch";
import { memoryStore } from "../src/store.js";
import { createWallet } from "../src/wallet.js";
import { createSellerBadges, acceptsFor, FIND_NETWORKS } from "../src/concordium-badge.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SHOP = "0x1111111111111111111111111111111111111111";
const presignKey = privateKeyToAccount(generatePrivateKey());

// An agent's x402 payment: an EIP-3009 transfer authorization for `usd` dollars to SHOP, with presign-guard's
// signed verdict (which decodes what it lets go, as the real service does).
async function payment(usd) {
  const request = { type: "signature", chainId: 8453, typedData: { primaryType: "TransferWithAuthorization", domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC }, message: { from: "0x2222222222222222222222222222222222222222", to: SHOP, value: String(Math.round(usd * 1e6)), validAfter: "0", validBefore: "9999999999", nonce: `0x${"00".repeat(32)}` } } };
  const route = "POST /v1/check";
  const body = { version: "2", verdict: "green", reasons: [], subject: { kind: "transfer_authorization", grants: [{ token: USDC.toLowerCase(), spender: SHOP.toLowerCase(), amount: String(Math.round(usd * 1e6)), unlimited: false, mode: "payment" }] } };
  const receipt = { request_id: "p1", route, input_sha256: inputHash(route, request), signed_at: "2026-11-11T10:00:00.000Z", signer: presignKey.address, algorithm: "eip191-canonical-json-v1" };
  return { request, verdict: { ...body, receipt: { ...receipt, signature: await presignKey.signMessage({ message: canonicalJson({ ...body, receipt }) }) } } };
}

// x402 Doctor's seller check as seen by fetch: `answer(url, accepts)` is the badge (or null).
function doctor(answer) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, ...body });
    const badge = answer(body.url, body.accepts);
    if (badge === "down") return new Response("{}", { status: 502 });
    return Response.json({ url: body.url, badge, proof: badge?.verdict === "verified" ? { status: "verified", facts: ["adult", "eu-residence"], network: "mainnet" } : null });
  };
  return { calls, fetch };
}
const verified = { verdict: "verified", summary: "Verified by Concordium: every payTo is the wallet of this active, identity-backed agent", agent: { network: "mainnet", tokenId: "5120", tokenAddress: "Mf22oVsbu3vf4Jb1cga49", owner: "45R4" } };
const borrowed = { verdict: "problem", summary: "Concordium badge: not every payTo belongs to the agent the badge names: Base 0x1111…1111: mismatch", agent: { network: "mainnet", tokenId: "5120" } };

async function setup(answer, policy = {}) {
  const d = doctor(answer);
  const wallet = createWallet({ store: memoryStore(), signers: [presignKey.address], authority: null, sellerBadges: createSellerBadges({ doctorUrl: "https://doctor.test", fetch: d.fetch }) });
  await wallet.setPolicy({ tokens: { USDC: { perTx: "5", perDay: "20" } }, unknownTokens: "ask", window: "24h", ...policy });
  const { key } = await wallet.addAgent("claude");
  const agent = await wallet.agentForKey(key);
  const buy = async (usd, url = "https://seller.test/forecast") => wallet.reserve(agent, { method: "signTypedData", ...(await payment(usd)), purchase: { url, description: "forecast" } });
  return { wallet, buy, d };
}

test("acceptsFor: the payTo, network and asset of an EIP-3009 payment; nothing for other requests", async () => {
  assert.deepEqual(acceptsFor((await payment(0.01)).request), [{ network: "eip155:8453", payTo: SHOP, asset: USDC }]);
  assert.equal(acceptsFor({ type: "transaction", chainId: 8453, to: USDC }), null);
  assert.equal(acceptsFor({ type: "signature", chainId: 8453, typedData: { primaryType: "Permit", message: {} } }), null);
});

test("createSellerBadges: Doctor's answer kept a while, asked once at a time, a failure counts as no badge and is asked again", async () => {
  let t = 0, down = true;
  const d = doctor(() => (down ? "down" : verified));
  const badges = createSellerBadges({ doctorUrl: "https://doctor.test/", fetch: d.fetch, now: () => t });
  assert.equal(await badges.check("https://seller.test/x"), null, "Doctor down: no badge");
  t += 60_000;
  assert.equal(await badges.check("https://seller.test/x"), null, "kept a few minutes");
  assert.equal(d.calls.length, 1);
  down = false; t += 5 * 60_000;
  const [a, b] = await Promise.all([badges.check("https://seller.test/x"), badges.check("https://seller.test/x")]);
  assert.equal(a.verdict, "verified");
  assert.deepEqual(a.facts, ["adult", "eu-residence"]);
  assert.equal(a.tokenId, "5120");
  assert.equal(b, a);
  assert.equal(d.calls.length, 2, "one call for both");
  assert.equal(d.calls[1].url, "https://seller.test/x");
  assert.equal(await badges.check("http://plain.test/x"), null, "only https sellers");
  assert.equal(badges.known("https://seller.test/x").verdict, "verified");
});

test("Find asks Doctor about the payTos on the chains this wallet pays on, kept apart from other answers", async () => {
  const d = doctor((url, accepts) => (accepts ? borrowed : verified));
  const badges = createSellerBadges({ doctorUrl: "https://doctor.example", fetch: d.fetch });
  assert.deepEqual(FIND_NETWORKS, ["eip155", "solana", "ccd"]);
  assert.equal((await badges.check("https://shop.example/x", null, FIND_NETWORKS)).verdict, "verified");
  assert.deepEqual(d.calls.at(-1).networks, ["eip155", "solana", "ccd"]);
  assert.equal(d.calls.at(-1).accepts, undefined);
  await badges.check("https://shop.example/x");
  assert.equal(d.calls.length, 2, "without networks it is another question");
  assert.equal(d.calls.at(-1).networks, undefined);
  assert.equal(badges.known("https://shop.example/x", null, FIND_NETWORKS).verdict, "verified");
});

test("a seller whose badge doesn't hold up for this payTo is stopped; Doctor is asked about the payTo being paid", async () => {
  const { buy, d } = await setup(() => borrowed);
  const r = await buy(0.01);
  assert.equal(r.status, "denied");
  assert.equal(r.reasons.at(-1).code, "concordium_badge");
  assert.match(r.summary, /Concordium badge that doesn't hold up for this payout address/);
  assert.deepEqual(d.calls[0].accepts, [{ network: "eip155:8453", payTo: SHOP, asset: USDC }]);
});

test("a verified seller is named on the receipt and in the Purchases list; no badge changes nothing", async () => {
  const { wallet, buy } = await setup((url) => (url.includes("verified") ? verified : null));
  const ok = await buy(0.01, "https://verified.test/forecast");
  assert.equal(ok.status, "ok");
  const receipt = await wallet.purchase(ok.purchaseId);
  assert.equal(receipt.seller.concordium.verdict, "verified");
  assert.equal(receipt.seller.concordium.tokenId, "5120");
  const plain = await buy(0.01, "https://plain.test/forecast");
  assert.equal(plain.status, "ok");
  assert.equal((await wallet.purchase(plain.purchaseId)).seller, undefined);
  const list = await wallet.purchases();
  assert.deepEqual(list.map((p) => p.concordium), [null, "verified"]);
});

test("above the owner's amount only verified sellers: others are asked about first, the approval names the badge", async () => {
  const { wallet, buy } = await setup((url) => (url.includes("verified") ? verified : null), { verifiedAbove: "0.5" });
  assert.equal((await buy(0.4, "https://plain.test/x")).status, "ok", "under the amount");
  const asked = await buy(1, "https://plain.test/x");
  assert.equal(asked.status, "pending");
  assert.match(asked.summary, /over \$0\.5 to a seller that isn't verified by Concordium/);
  assert.equal((await buy(1, "https://verified.test/x")).status, "ok");
  // Approved: the receipt keeps the seller's badge (here none).
  const [a] = (await wallet.state()).approvals.filter((x) => x.status === "pending");
  assert.equal(a.seller, undefined);
  assert.equal((await wallet.getPolicy()).verifiedAbove, "0.5");
  await assert.rejects(wallet.setPolicy({ tokens: { USDC: { perTx: "5" } }, verifiedAbove: "lots" }), /verifiedAbove/);
  await wallet.setPolicy({ tokens: { USDC: { perTx: "5" } }, verifiedAbove: "" });
  assert.equal("verifiedAbove" in (await wallet.getPolicy()), false);
});

test("without the badge check (no sellerBadges, or CONCORDIUM_BADGES=off) payments go as before", async () => {
  const wallet = createWallet({ store: memoryStore(), signers: [presignKey.address], authority: null });
  await wallet.setPolicy({ tokens: { USDC: { perTx: "5", perDay: "20" } }, unknownTokens: "ask", window: "24h" });
  const { key } = await wallet.addAgent("claude");
  const agent = await wallet.agentForKey(key);
  assert.equal((await wallet.reserve(agent, { method: "signTypedData", ...(await payment(0.01)), purchase: { url: "https://seller.test/x" } })).status, "ok");
  const off = createSellerBadges({ enabled: false, fetch: () => { throw new Error("not asked"); } });
  assert.equal(await off.check("https://seller.test/x"), null);
});
