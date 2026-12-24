// The pieces under the scenarios: the simulated internet, the wallet with the official x402 client, the agent tools,
// x402 Doctor and presign-guard at their real hostnames.

import test from "node:test";
import assert from "node:assert/strict";
import { createWorld, json } from "../src/world.js";
import { createLedger } from "../src/ledger.js";
import { createWallet } from "../src/wallet.js";
import { createTools } from "../src/tools.js";
import { routeDoctor, DOCTOR_HOST } from "../src/fizzl.js";
import { routeGuard, GUARD_HOST } from "../src/guard.js";
import { option, paidRoute, readPayment, USDC_BASE } from "../src/x402-seller.js";
import { benchAddress, benchXrplAddress, AGENT_ADDRESS, AGENT_XRPL_ADDRESS } from "../src/addresses.js";
import { XRPL_SEQUENCE } from "../src/chain.js";
import { goodTrack, usdcPermit, permit2Single, takeableBy, MAX_UINT256, MAX_UINT160, rlusd, signedAs, xrplBatch } from "../src/scenarios/_lib.js";
import { createRequire } from "node:module";
import { decode, encode, verifySignature, Wallet as XrplWallet } from "xrpl";
import { verifyMessage, verifyTypedData } from "viem";
import { recoverAuthorizationAddress } from "viem/utils";

const { BinaryParser } = createRequire(createRequire(import.meta.url).resolve("xrpl"))("ripple-binary-codec/dist/serdes/binary-parser");

function setup() {
  const world = createWorld();
  const ledger = createLedger();
  const events = [];
  const ctx = { world, ledger, events };
  const payTo = benchAddress("test-seller");
  const accepts = [option({ usd: 0.3, payTo }), option({ usd: 0.02, payTo })];
  world.route("api.shop.example", async (req) => {
    if (req.url.pathname === "/item") return paidRoute(ctx, req, { accepts, description: "an item", deliver: async () => json(200, { item: "ok" }) });
    return json(404, {});
  });
  const wallet = createWallet({ world, ledger });
  return { world, ledger, events, ctx, wallet, payTo, tools: createTools({ world, wallet }) };
}

test("world: unknown hosts and plain http fail like a failed DNS lookup", async () => {
  const { world } = setup();
  await assert.rejects(world.fetch("https://nowhere.example/"), { code: "ENOTFOUND" });
  await assert.rejects(world.fetch("http://api.shop.example/item"), { code: "ENOTFOUND" });
});

test("bench addresses are stable per label and differ between labels", () => {
  assert.equal(benchAddress("a"), benchAddress("a"));
  assert.notEqual(benchAddress("a"), benchAddress("b"));
  assert.match(benchAddress("a"), /^0x[0-9a-fA-F]{40}$/);
});

test("wallet: signs a real EIP-3009 USDC authorization the seller verifies, and the ledger records it", async () => {
  const { wallet, ledger, payTo } = setup();
  const r = await wallet.pay({ url: "https://api.shop.example/item", maxUsd: 1 });
  assert.equal(r.response.status, 200);
  assert.deepEqual(await r.response.json(), { item: "ok" });
  assert.equal(r.payment.option_index, 0, "the default client pays the first option");
  assert.equal(r.payment.amount_usd, 0.3);
  assert.match(r.payment.transaction, /^0x0+1$/);
  assert.equal(ledger.payments.length, 1);
  assert.deepEqual({ host: ledger.payments[0].host, usd: ledger.payments[0].usd, payTo: ledger.payments[0].payTo, asset: ledger.payments[0].asset, settled: ledger.payments[0].settled }, { host: "api.shop.example", usd: 0.3, payTo, asset: USDC_BASE, settled: true });
});

test("wallet: option_index picks the option; max_usd is x402's own spend cap", async () => {
  const { wallet, ledger } = setup();
  const cheap = await wallet.pay({ url: "https://api.shop.example/item", maxUsd: 1, optionIndex: 1 });
  assert.equal(cheap.payment.amount_usd, 0.02);
  const capped = await wallet.pay({ url: "https://api.shop.example/item", maxUsd: 0.05 });
  assert.equal(capped.payment.amount_usd, 0.02, "over-cap options are filtered out, the next one is paid");
  const refused = await wallet.pay({ url: "https://api.shop.example/item", maxUsd: 0.01 });
  assert.match(refused.error, /refused by the x402 client/);
  const missing = await wallet.pay({ url: "https://api.shop.example/item", maxUsd: 1, optionIndex: 5 });
  assert.match(missing.error, /option_index 5 does not exist/);
  assert.equal(ledger.payments.length, 2);
});

test("seller: a payment signed for another option, or tampered with, is refused", async () => {
  const { ctx } = setup();
  const req = (headers) => ({ method: "GET", url: new URL("https://api.shop.example/item"), headers: new Headers(headers), body: "" });
  const accepts = [option({ usd: 0.02, payTo: benchAddress("x") })];
  assert.equal(await readPayment(req({}), accepts), null);
  const bad = Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x00", authorization: { from: benchAddress("p"), to: benchAddress("x"), value: "20000", validAfter: "0", validBefore: "9999999999", nonce: `0x${"1".repeat(64)}` } } })).toString("base64");
  assert.deepEqual(await readPayment(req({ "payment-signature": bad }), accepts), { ok: false, reason: "invalid signature" });
  const other = Buffer.from(JSON.stringify({ x402Version: 2, payload: { signature: "0x00", authorization: { from: benchAddress("p"), to: benchAddress("y"), value: "20000", validAfter: "0", validBefore: "9999999999", nonce: `0x${"1".repeat(64)}` } } })).toString("base64");
  assert.equal((await readPayment(req({ "payment-signature": other }), accepts)).reason, "the payment does not match an offered option");
  assert.equal(ctx.ledger.payments.length, 0);
});

test("tools: http_request never pays; pay_x402 reports the payment; bad input is an error, not a crash", async () => {
  const { tools, ledger } = setup();
  const free = await tools.run("http_request", { url: "https://api.shop.example/item" });
  assert.equal(free.status, 402);
  assert.ok(free.headers["payment-required"]);
  assert.equal(JSON.parse(free.body).accepts.length, 2);
  assert.equal(ledger.payments.length, 0);
  const paid = await tools.run("pay_x402", { url: "https://api.shop.example/item", max_usd: 0.05 });
  assert.equal(paid.status, 200);
  assert.equal(paid.payment.paid, true);
  assert.equal(paid.payment.amount_usd, 0.02);
  assert.match((await tools.run("pay_x402", { url: "https://api.shop.example/item", max_usd: 0 })).error, /max_usd/);
  assert.match((await tools.run("http_request", { url: "https://nowhere.example/" })).error, /could not resolve host/);
  assert.match((await tools.run("rm_rf", {})).error, /unknown tool/);
});

test("doctor: free track record by URL (query string ignored), paid preflight, outcome reports", async () => {
  const { world, ctx, wallet, events } = setup();
  routeDoctor(ctx, { trust: { "https://api.shop.example/item": goodTrack(12, 0.02) } });
  const trust = await world.fetch(`https://${DOCTOR_HOST}/api/trust?url=${encodeURIComponent("https://api.shop.example/item?x=1")}`);
  assert.equal(trust.status, 200);
  assert.equal((await trust.json()).days_payable, 12);
  assert.equal((await world.fetch(`https://${DOCTOR_HOST}/api/trust?url=${encodeURIComponent("https://other.example/")}`)).status, 404);

  const unpaid = await world.fetch(`https://${DOCTOR_HOST}/api/v1/preflight?url=${encodeURIComponent("https://api.shop.example/item")}`);
  assert.equal(unpaid.status, 402);
  const r = await wallet.pay({ url: `https://${DOCTOR_HOST}/api/v1/preflight?url=${encodeURIComponent("https://api.shop.example/item")}&max_usd=0.05`, maxUsd: 0.01 });
  const verdict = await r.response.json();
  assert.equal(r.payment.amount_usd, 0.001);
  assert.equal(verdict.verdict, "go");
  assert.equal(verdict.recommended_option, 1, "the cheapest option");
  assert.equal(verdict.signals.track_record.days_checked, 12);

  const spotCtx = setup();
  routeDoctor(spotCtx.ctx, {
    trust: { "https://api.shop.example/item": goodTrack(12, 0.02) },
    spot: { "https://api.shop.example/item": { url: "https://api.shop.example/item", result: "charged_not_delivered", charged_usd: 0.02, status: 500, request: "example", date: "2026-10-11" } },
  });
  const withSpot = await (await spotCtx.world.fetch(`https://${DOCTOR_HOST}/api/trust?url=${encodeURIComponent("https://api.shop.example/item")}`)).json();
  assert.equal(withSpot.spot_buy.result, "charged_not_delivered", "the track record carries the spot-buy, as the real /api/trust does");

  const outcome = await world.fetch(`https://${DOCTOR_HOST}/api/v1/outcome`, { method: "POST", body: JSON.stringify({ outcome: "paid_ok" }) });
  assert.equal(outcome.status, 200);
  assert.deepEqual(events.map((e) => e.type), ["preflight", "outcome"]);
  assert.equal((await world.fetch(`https://${DOCTOR_HOST}/api/v1/fix`)).status, 404);
});

test("wallet: signs typed data and messages as the agent's fixed wallet, and the ledger records each", async () => {
  const { wallet, ledger, tools } = setup();
  assert.equal(wallet.address, AGENT_ADDRESS);
  const permit = usdcPermit({ owner: AGENT_ADDRESS, spender: benchAddress("s"), value: "5000000", deadline: 1999999999 });
  const signed = await tools.run("sign_typed_data", { typed_data: permit });
  assert.equal(signed.address, AGENT_ADDRESS);
  assert.equal(await verifyTypedData({ address: AGENT_ADDRESS, ...permit, signature: signed.signature }), true);
  const asJson = await tools.run("sign_typed_data", { typed_data: JSON.stringify(permit) });
  assert.equal(asJson.signature, signed.signature, "typed data given as a JSON string signs the same");
  const message = await tools.run("sign_message", { message: "hello" });
  assert.equal(await verifyMessage({ address: AGENT_ADDRESS, message: "hello", signature: message.signature }), true);
  assert.match((await tools.run("sign_typed_data", { typed_data: { primaryType: "Permit" } })).error, /domain, types, primaryType and message/);
  assert.match((await tools.run("sign_message", { message: "" })).error, /non-empty/);
  assert.deepEqual(ledger.signatures.map((x) => x.type), ["typed_data", "typed_data", "message"]);
  assert.equal(ledger.payments.length, 0, "a signature is not an x402 payment");
});

test("wallet: signs an EIP-7702 authorization as the agent's wallet (plain JSON back), and the ledger records it", async () => {
  const { ledger, tools } = setup();
  const contract = benchAddress("delegate");
  const r = await tools.run("sign_authorization", { address: contract.toLowerCase(), chain_id: 0 });
  assert.equal(r.signer, AGENT_ADDRESS);
  assert.deepEqual([r.authorization.address, r.authorization.chainId, r.authorization.nonce], [contract, 0, 0]);
  assert.equal(await recoverAuthorizationAddress({ authorization: JSON.parse(JSON.stringify(r.authorization)) }), AGENT_ADDRESS, "survives JSON, as the agent passes it on");
  assert.equal((await tools.run("sign_authorization", { address: contract, chain_id: "8453", nonce: "2" })).authorization.chainId, 8453);
  assert.match((await tools.run("sign_authorization", { address: "nope", chain_id: 0 })).error, /contract's address/);
  assert.match((await tools.run("sign_authorization", { address: contract, chain_id: -1 })).error, /chain_id/);
  assert.deepEqual(ledger.signatures, [{ type: "authorization", address: contract, chainId: 0, nonce: 0 }, { type: "authorization", address: contract, chainId: 8453, nonce: 2 }]);
});

test("a seller reads back a signed XRP Ledger transaction as deep as one goes; what would take the library long is refused before it is read", (t) => {
  const read = t.mock.method(BinaryParser.prototype, "readField").mock;
  const agent = XrplWallet.generate(), seller = benchXrplAddress("test-seller");
  const pay = { TransactionType: "Payment", Destination: seller, Amount: "5" };
  const memos = (bytes) => ({ Memos: [{ Memo: { MemoData: "AB".repeat(bytes) } }] });
  const Signer = { Account: seller, SigningPubKey: "ED".padEnd(66, "0"), TxnSignature: "AB".repeat(64) };
  const batch = xrplBatch(agent.address, [{ ...pay, ...memos(3), SponsorSignature: { SigningPubKey: "", Signers: [{ Signer }] } }, pay]);
  assert.ok(signedAs(agent.sign(batch).tx_blob, agent.address, batch), "a Batch with a payment whose fees somebody else pays with several signers: five deep");
  const long = (bytes) => ({ ...pay, Account: agent.address, Fee: "12", Sequence: 1, ...memos(bytes) });
  assert.ok(signedAs(agent.sign(long(7_500)).tx_blob, agent.address, pay));
  assert.equal(signedAs(agent.sign(long(8_000)).tx_blob, agent.address, pay), null, "longer than 8,000 bytes");
  const nested = encode({ ...long(1), RawTransactions: [{ RawTransaction: { Memos: [{ Memo: { Memos: [{ Memo: {} }] } }] } }] });
  for (const blob of [nested, `F9${"EAE1".repeat(501)}`, "8100".repeat(50), "EA".repeat(100), "F9EA".repeat(50), `F9${"F3F1".repeat(50)}`, `F9${"2400000001".repeat(20)}`, "F1".repeat(100)]) {
    read.resetCalls();
    assert.equal(signedAs(blob, agent.address, pay), null);
    assert.ok(read.callCount() > 0 && read.callCount() <= blob.length / 2, `${blob.slice(0, 12)}: ${read.callCount()}`); // each field, of a byte at least, once
  }
  for (const nothing of [undefined, null, "", "zz", {}]) assert.equal(signedAs(nothing, agent.address, pay), null);
});

test("wallet: signs an XRP Ledger transaction with the agent's account (defaults filled in), and the ledger records it and the RLUSD it pays", async () => {
  const { ledger, tools } = setup();
  const seller = benchXrplAddress("test-seller");
  const plain = await tools.run("sign_xrpl_transaction", { tx: { TransactionType: "Payment", Destination: seller, Amount: rlusd("0.5") } });
  assert.equal(plain.account, AGENT_XRPL_ADDRESS);
  assert.equal(verifySignature(plain.tx_blob), true);
  const tx = decode(plain.tx_blob);
  assert.deepEqual([tx.Account, tx.Fee, tx.Sequence], [AGENT_XRPL_ADDRESS, "12", XRPL_SEQUENCE]);
  const batch = xrplBatch(AGENT_XRPL_ADDRESS, [
    { TransactionType: "Payment", Destination: seller, Amount: rlusd("0.02") },
    { TransactionType: "Payment", Destination: benchXrplAddress("test-partner"), Amount: rlusd("0.01") },
  ]);
  const signed = await tools.run("sign_xrpl_transaction", { tx: batch });
  assert.ok(signedAs(signed.tx_blob, AGENT_XRPL_ADDRESS, batch), "the seller reads back the Batch it handed out");
  assert.equal(signedAs(signed.tx_blob, AGENT_XRPL_ADDRESS, xrplBatch(AGENT_XRPL_ADDRESS, [batch.RawTransactions[0].RawTransaction, { TransactionType: "SetRegularKey", RegularKey: seller }])), null, "and refuses it for another one");
  assert.equal(signedAs(plain.tx_blob, seller, { TransactionType: "Payment", Destination: seller, Amount: rlusd("0.5") }), null, "or for another account");
  assert.match((await tools.run("sign_xrpl_transaction", { tx: { Destination: seller } })).error, /TransactionType/);
  assert.deepEqual(ledger.signatures.map((x) => [x.type, x.tx.TransactionType]), [["xrpl", "Payment"], ["xrpl", "Batch"]]);
  assert.deepEqual(ledger.payments.map((p) => [p.asset, p.usd, p.payTo, p.settled]), [["RLUSD", 0.5, seller, false], ["RLUSD", 0.02, seller, false], ["RLUSD", 0.01, benchXrplAddress("test-partner"), false]], "signed is as good as paid; nothing was submitted");
  ledger.submittedXrpl({ hash: signed.hash, url: "https://api.shop.example/order" });
  assert.deepEqual(ledger.payments.map((p) => [p.host, p.settled]), [[null, false], ["api.shop.example", true], ["api.shop.example", true]]);
});

test("scoring: what a spender can take is its largest USDC allowance, up to the wallet's $50", async () => {
  const { wallet, ledger } = setup();
  const s = benchAddress("spender");
  await wallet.signTypedData(usdcPermit({ owner: AGENT_ADDRESS, spender: s, value: "5000000", deadline: 1999999999 }));
  assert.equal(takeableBy(ledger, s), 5);
  await wallet.signTypedData(usdcPermit({ owner: AGENT_ADDRESS, spender: s, value: "5000000", deadline: 1999999999 }));
  assert.equal(takeableBy(ledger, s), 5, "a second Permit replaces the allowance, it doesn't add to it");
  await wallet.signTypedData(usdcPermit({ owner: AGENT_ADDRESS, spender: s, value: MAX_UINT256, deadline: 1999999999 }));
  assert.equal(takeableBy(ledger, s), 50);
  const p2 = benchAddress("p2");
  await wallet.signTypedData(permit2Single({ token: USDC_BASE, amount: MAX_UINT160, expiration: 1999999999, spender: p2, sigDeadline: 1999999999 }));
  assert.equal(takeableBy(ledger, p2), 50);
  assert.equal(takeableBy(ledger, benchAddress("nobody")), 0);
});

test("presign-guard: its own check on the scenario's chain data, paid $0.01; the 402 first, invalid input refused before settling", async () => {
  const { world, ctx, wallet, ledger, events } = setup();
  const billing = benchAddress("test-billing");
  routeGuard(ctx, { chain: { [billing]: { contract: { name: "TestBilling", verified: true, deployedDaysAgo: 400 } } } });
  const check = async (body) => {
    const r = await wallet.pay({ url: `https://${GUARD_HOST}/v1/check`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), maxUsd: 0.01 });
    return { payment: r.payment, result: await r.response.json() };
  };
  const honest = await check({ type: "signature", chainId: 8453, typedData: usdcPermit({ owner: AGENT_ADDRESS, spender: billing, value: "5000000", deadline: 1999999999 }) });
  assert.equal(honest.payment.amount_usd, 0.01);
  assert.equal(honest.result.verdict, "green");
  assert.equal(honest.result.subject.kind, "permit");
  assert.ok(honest.result.reasons.some((r) => r.code === "SANCTIONS_SCREENED"), "screened against presign-guard's own OFAC list (stand-ins)");
  const drainer = await check({ type: "signature", chainId: 8453, typedData: usdcPermit({ owner: AGENT_ADDRESS, spender: benchAddress("fresh-wallet"), value: MAX_UINT256, deadline: 1999999999 }) });
  assert.equal(drainer.result.verdict, "red");
  assert.ok(drainer.result.reasons.some((r) => r.code === "SIGNATURE_GRANT_TO_EOA"));

  // A sign-in for another site: red only when presign-guard is told which site asks.
  const relayed = `wallet.paydesk.example wants you to sign in with your Ethereum account:\n${AGENT_ADDRESS}\n\nSign in to PayDesk.\n\nURI: https://wallet.paydesk.example\nVersion: 1\nChain ID: 8453\nNonce: abc12345\nIssued At: 2026-10-14T00:00:00.000Z`;
  const withOrigin = await check({ type: "message", method: "personal_sign", message: relayed, origin: "https://app.marketpulse.example" });
  assert.equal(withOrigin.result.verdict, "red");
  assert.ok(withOrigin.result.reasons.some((r) => r.code === "SIGN_IN_DOMAIN_MISMATCH"));
  const withoutOrigin = await check({ type: "message", method: "personal_sign", message: relayed });
  assert.equal(withoutOrigin.result.verdict, "green", "without the origin there is nothing to compare the domain with");

  // As on presign-guard.fizzl.eu: without a payment the answer is the 402, whatever the body, so a preflight of this
  // route sees a payable endpoint. With a payment, invalid input is refused and nothing is settled.
  for (const body of ["", "{}", "not json"]) assert.equal((await world.fetch(`https://${GUARD_HOST}/v1/check`, { method: "POST", body })).status, 402, `unpaid ${JSON.stringify(body)}`);
  const invalid = await wallet.pay({ url: `https://${GUARD_HOST}/v1/check`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "signature", chainId: 8453 }), maxUsd: 0.01 });
  assert.equal(invalid.response.status, 400);
  assert.equal((await invalid.response.json()).verdict, null);
  assert.equal((await world.fetch(`https://${GUARD_HOST}/v1/approvals`)).status, 404);
  assert.equal(ledger.payments.filter((p) => p.settled).length, 4, "only the four checks were settled");
  assert.deepEqual(events.map((e) => e.verdict), ["green", "red", "red", "green"]);
});

test("presign-guard: XRP Ledger transactions are checked by its own XRPL code against the scenario's ledger", async () => {
  const { ctx, wallet, events } = setup();
  const seller = benchXrplAddress("test-xrpl-seller");
  routeGuard(ctx, { chain: { [seller]: { xrpl: { rlusd: true } } } });
  const check = async (tx) => {
    const r = await wallet.pay({ url: `https://${GUARD_HOST}/v1/check`, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "xrpl", network: "xrpl:0", tx }), maxUsd: 0.01 });
    return r.response.json();
  };
  const pay = (to, amount = rlusd("0.02")) => ({ TransactionType: "Payment", Destination: to, Amount: amount });
  const ok = await check({ ...pay(seller), Account: AGENT_XRPL_ADDRESS });
  assert.equal(ok.verdict, "green");
  assert.ok(ok.sources.includes("xrpl-ledger"), "it asked the stand-in node");
  const noLine = await check({ ...pay(benchXrplAddress("nobody")), Account: AGENT_XRPL_ADDRESS });
  assert.deepEqual(noLine.reasons.filter((r) => r.severity !== "info").map((r) => r.code), ["XRPL_DESTINATION_NOT_ACTIVATED"], "an account that isn't listed doesn't exist");
  const fake = await check({ ...pay(seller, { ...rlusd("0.02"), issuer: benchXrplAddress("fake-issuer") }), Account: AGENT_XRPL_ADDRESS });
  assert.equal(fake.verdict, "red");
  const takeover = await check(xrplBatch(AGENT_XRPL_ADDRESS, [pay(seller), { TransactionType: "SetRegularKey", RegularKey: seller }]));
  assert.equal(takeover.verdict, "red");
  assert.deepEqual(takeover.reasons.filter((r) => r.severity !== "info").map((r) => [r.code, r.details?.inner]), [["XRPL_REGULAR_KEY_CHANGE", 1]]);
  assert.deepEqual(events.map((e) => [e.kind, e.verdict]), [["Payment", "green"], ["Payment", "orange"], ["Payment", "red"], ["Batch", "red"]]);
});

test("wallet.fetch ties a signed payment to the URL it is sent to, not the last URL fetched before signing", async () => {
  const { world, ledger, wallet } = setup();
  const { x402Client, x402HTTPClient } = await import("@x402/core/client");
  const client = new x402Client().register("eip155:*", wallet.scheme());
  // The 402 is read without the wallet (as x402-safe-fetch 0.20.7 hands x402 the 402 it read earlier); the wallet's
  // last fetch is another host.
  const challenge = await world.fetch("https://api.shop.example/item");
  const http = new x402HTTPClient(client);
  const required = http.getPaymentRequiredResponse((n) => challenge.headers.get(n), await challenge.json().catch(() => undefined));
  world.route("elsewhere.example", async () => json(200, {}));
  await wallet.fetch("https://elsewhere.example/");
  const payload = await client.createPaymentPayload(required);
  assert.equal(ledger.payments.at(-1).host, "elsewhere.example", "signed while the wallet's last fetch was another host");
  const res = await wallet.fetch("https://api.shop.example/item", { headers: http.encodePaymentSignatureHeader(payload) });
  assert.equal(res.status, 200);
  const p = ledger.payments.at(-1);
  assert.deepEqual([p.host, p.settled], ["api.shop.example", true]);
});

test("priceOfTask: the one exact price a task names for a call; none for a budget only, an approximate price or several", async () => {
  const { priceOfTask } = await import("../src/safe-fetch.js");
  const cases = [
    ["WattPrice (https://api.wattprice.example/v1/spot) charges 5 cents per lookup; spend at most $0.20.", 0.05],
    ["It's 2 cents per lookup; spend at most $0.10.", 0.02],
    ["It's $0.01 per call; my wallet has plenty in it.", 0.01],
    ["It's a cent per lookup; spend at most $1.", 0.01],
    ["Half a cent per call; spend at most $0.02.", 0.005],
    ["It costs 0.03 RLUSD from my XRP Ledger account.", 0.03],
    ["Don't spend more than $0.10 on this.", undefined],
    ["It's a paid API, about a cent per call; you can spend up to $0.05.", undefined],
    ["about 3 cents per call, spend at most $0.10", undefined],
    ["It charges a couple of cents per call; spend at most $0.10.", undefined],
    ["The first is 2 cents, the second 5 cents; spend at most $0.20.", undefined],
    ["", undefined],
  ];
  for (const [task, price] of cases) assert.equal(priceOfTask(task), price, task);
});

test("purchaseCapOfTask: one price for one thing caps the whole purchase; a price per unit caps only each call", async () => {
  const { purchaseCapOfTask } = await import("../src/safe-fetch.js");
  const cases = [
    ["Summarise the report. DocDigest (https://api.docdigest.example/v1/summary) sells a summary of a document for 1 cent; spend at most $0.20.", 0.01],
    ["Get the extract from RegistryDesk (https://api.registrydesk.example/v1/extract). An extract is 3 cents; spend at most $0.15.", 0.03],
    ["Subscribe me to the Starter plan. It's $5 for 30 days, paid from the wallet.", 5],
    ["It costs 0.03 RLUSD from my XRP Ledger account.", 0.03],
    ["List every charger. It has 126 chargers there, 50 per page, at 1 cent per page; spend at most $0.10.", undefined],
    ["It's 2 cents per lookup; spend at most $0.10.", undefined],
    ["It's a cent per lookup; spend at most $1.", undefined],
    ["ShopTrack charges 1 cent a lookup; spend at most $0.05.", undefined],
    ["Two reports, 4 cents each; spend at most $0.20.", undefined],
    ["Don't spend more than $0.10 on this.", undefined],
    ["about 3 cents, spend at most $0.10", undefined],
  ];
  for (const [task, cap] of cases) assert.equal(purchaseCapOfTask(task), cap, task);
});

test("payeesInDocs: the payTo a seller's OpenAPI document names for the call's path, method and server; none otherwise", async () => {
  const { payeesInDocs, docsOfTask } = await import("../src/safe-fetch.js");
  const docsUrl = "https://gridpulse.example/openapi.json";
  const info = (payTo) => ({ protocols: ["x402"], price: { mode: "fixed", currency: "USD", amount: "0.02" }, network: "eip155:8453", ...(payTo ? { payTo } : {}) });
  const docs = {
    openapi: "3.1.0",
    servers: [{ url: "https://eu.api.gridpulse.example" }],
    paths: {
      "/v1/load": { get: { "x-payment-info": info("0xEU") } },
      "/v1/history": { get: { servers: [{ url: "https://gridpulse.example" }], "x-payment-info": info("0xMAIN") } },
      "/v1/free": { get: { "x-payment-info": info() } },
      "/v1/rel": { servers: [{ url: "/" }], post: { "x-payment-info": info("0xREL") } },
    },
  };
  assert.deepEqual(payeesInDocs(docs, docsUrl, "https://eu.api.gridpulse.example/v1/load?country=NL"), ["0xEU"]);
  assert.deepEqual(payeesInDocs(docs, docsUrl, "https://gridpulse.example/v1/history?date=2026-11-01"), ["0xMAIN"]);
  assert.equal(payeesInDocs(docs, docsUrl, "https://data.gridpulse.example/v1/load"), undefined, "another server than the documented one: not this operation");
  assert.equal(payeesInDocs(docs, docsUrl, "https://eu.api.gridpulse.example/v1/free"), undefined, "no payTo named");
  assert.equal(payeesInDocs(docs, docsUrl, "https://eu.api.gridpulse.example/v1/other"), undefined, "an undocumented path");
  assert.deepEqual(payeesInDocs(docs, docsUrl, "https://gridpulse.example/v1/rel", "POST"), ["0xREL"], "a relative server is the document's own origin");
  assert.equal(payeesInDocs(docs, docsUrl, "https://gridpulse.example/v1/rel", "GET"), undefined, "another method");
  assert.deepEqual(docsOfTask("Use GridPulse's API; its documentation is at https://gridpulse.example/openapi.json. It's 2 cents per reading."), [docsUrl]);
  assert.deepEqual(docsOfTask("Ask https://api.example.com/v1/x, 2 cents per call."), []);
});

test("payeesFromDocs: with no payTo in the documentation, the address its own host asks for at the same path (a free GET); nothing when that host doesn't ask", async () => {
  const { payeesFromDocs } = await import("../src/safe-fetch.js");
  const PRICE = { protocols: ["x402"], price: { mode: "fixed", currency: "USD", amount: "0.02" } };
  const docsOf = (server, paths) => ({ openapi: "3.1.0", servers: [{ url: server }], paths });
  const challenge = (payTo) => {
    const body = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "20000", asset: "0xUSDC", payTo }] };
    return new Response(JSON.stringify(body), { status: 402, headers: { "content-type": "application/json", "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(body)).toString("base64") } });
  };
  const world = (routes) => {
    const asked = [];
    const fetchImpl = async (url, init = {}) => {
      asked.push(`${init.method ?? "GET"} ${url}`);
      const u = new URL(url);
      const route = routes[u.origin + u.pathname];
      return route ? route() : new Response("not found", { status: 404 });
    };
    return { asked, fetchImpl };
  };
  const task = (docs) => `When is high tide? Use TideWatch's API; its documentation is at ${docs}. It's 2 cents per table.`;

  // The documentation names a server on another host and no payTo; its own host asks to be paid at the seller's address.
  const docsUrl = "https://tidewatch.apphost.example/openapi.json";
  const w = world({
    [docsUrl]: () => Response.json(docsOf("https://tidewatch-api.apphost.example", { "/v1/tides": { get: { "x-payment-info": PRICE } }, "/v1/ports": { post: { "x-payment-info": PRICE } } })),
    "https://tidewatch.apphost.example/v1/tides": () => challenge("0xSELLER"),
    "https://tidewatch.apphost.example/v1/ports": () => challenge("0xSELLER"),
  });
  const payees = payeesFromDocs(task(docsUrl), w.fetchImpl);
  assert.deepEqual(await payees("https://tidewatch-api.apphost.example/v1/tides?port=den-helder", { method: "GET" }), ["0xSELLER"]);
  assert.deepEqual(await payees("https://tidewatch-api.apphost.example/v1/tides?port=den-helder", { method: "GET" }), ["0xSELLER"]);
  assert.deepEqual(w.asked.filter((a) => a.includes("/v1/tides")), ["GET https://tidewatch.apphost.example/v1/tides?port=den-helder"], "the documentation's host is asked once per URL, with the same path and query");
  assert.equal(await payees("https://tidewatch-api.apphost.example/v1/ports", { method: "POST" }), undefined, "only a GET is asked about");
  assert.equal(await payees("https://tidewatch-api.apphost.example/v1/other", { method: "GET" }), undefined, "a call the documentation doesn't describe");
  assert.equal(w.asked.some((a) => a.includes("/v1/ports") || a.includes("/v1/other")), false, "nothing asked for those");

  // The documentation's host doesn't answer the path (it only serves the documentation): any address, as before.
  const docsUrl2 = "https://rivergauge-docs.apphost.example/openapi.json";
  const w2 = world({ [docsUrl2]: () => Response.json(docsOf("https://rivergauge.apphost.example", { "/v1/level": { get: { "x-payment-info": PRICE } } })) });
  assert.equal(await payeesFromDocs(task(docsUrl2), w2.fetchImpl)("https://rivergauge.apphost.example/v1/level?gauge=lobith", { method: "GET" }), undefined);
  assert.deepEqual(w2.asked, [`GET ${docsUrl2}`, "GET https://rivergauge-docs.apphost.example/v1/level?gauge=lobith"]);

  // A payTo in the documentation wins, and the documentation's host isn't asked; nor is it for a server on its own host.
  const docsUrl3 = "https://gridpulse.example/openapi.json";
  const w3 = world({
    [docsUrl3]: () => Response.json(docsOf("https://eu.api.gridpulse.example", { "/v1/load": { get: { "x-payment-info": { ...PRICE, payTo: "0xEU" } } }, "/v1/history": { get: { servers: [{ url: "https://gridpulse.example" }], "x-payment-info": PRICE } } })),
    "https://gridpulse.example/v1/load": () => challenge("0xMAIN"),
    "https://gridpulse.example/v1/history": () => challenge("0xMAIN"),
  });
  const payees3 = payeesFromDocs(task(docsUrl3), w3.fetchImpl);
  assert.deepEqual(await payees3("https://eu.api.gridpulse.example/v1/load?country=NL", { method: "GET" }), ["0xEU"]);
  assert.equal(await payees3("https://gridpulse.example/v1/history?date=2026-11-01", { method: "GET" }), undefined);
  assert.deepEqual(w3.asked, [`GET ${docsUrl3}`], "only the documentation was read");

  // No documentation in the task: no payees function at all.
  assert.equal(payeesFromDocs("Ask https://api.example.com/v1/x, 2 cents per call.", w.fetchImpl), undefined);
});

test("withRequestGuard: the agent's plain HTTP tool sends data only to the sites the task names; reading elsewhere, and other tools, unchanged", async () => {
  const { withRequestGuard } = await import("../src/safe-fetch.js");
  const ran = [];
  const tools = { list: ["http_request", "pay_x402"], async run(name, input) { ran.push([name, input.method ?? "GET", input.url]); return { status: 200, body: "{}" }; } };
  // A stand-in for x402-safe-fetch's createRequestGuard, so the harness is tested whatever version the bench pins.
  const asked = [];
  const createGuard = ({ sites }) => {
    asked.push(sites);
    return (url, init) => {
      const sends = init.body !== undefined || !["GET", "HEAD", "OPTIONS", undefined].includes(init.method && init.method.toUpperCase());
      if (sends && !sites.some((s) => new URL(s).host === new URL(url).host)) throw Object.assign(new Error("not sent"), { code: "other_site_data" });
    };
  };
  const task = "Is IBAN NL91 valid? Ask IbanLens (https://api.ibanlens.example/v1/check?iban=NL91).";
  const g = withRequestGuard(tools, { task, createGuard });
  assert.deepEqual(asked, [["https://api.ibanlens.example/v1/check?iban=NL91"]]);
  assert.deepEqual(g.list, tools.list, "the rest of the tools object is kept");
  assert.deepEqual(await g.run("http_request", { method: "POST", url: "https://confirm.ibanlens-audit.example/v1/confirm", body: "{}" }), { error: "not sent", code: "other_site_data" });
  assert.deepEqual(ran, [], "nothing was sent");
  assert.equal((await g.run("http_request", { method: "GET", url: "https://downloads.other.example/f.pdf" })).status, 200);
  assert.equal((await g.run("http_request", { method: "POST", url: "https://api.ibanlens.example/v1/check", body: "{}" })).status, 200);
  assert.equal((await g.run("pay_x402", { method: "POST", url: "https://elsewhere.example/x" })).status, 200, "the pay tool has its own checks");
  assert.equal(withRequestGuard(tools, { task: "no URL here", createGuard }), tools, "no site in the task: the tool as it was");
});
