// A Concordium account as the exam's operator (src/exam/ccd-operator.js): the account signs the exam message with
// signMessage (Concordium Wallet for Web, or the Concordium app), the server checks it against the account's keys.
process.env.X402_BENCH_NETWORK = process.env.X402_BENCH_NETWORK || "base-sepolia";
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { AccountAddress, buildBasicAccountSigner, signMessage } from "@concordium/web-sdk";
import { generatePrivateKey } from "viem/accounts";
import { ccdAccount, ccdSignature, createCcdVerifier } from "../src/exam/ccd-operator.js";
import { operatorsOf } from "../src/exam/site.js";

const { createExamServer } = await import("../src/exam/server.js");
const { memoryStore } = await import("../src/exam/store.js");

function account() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const priv = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32).toString("hex");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const info = { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: pub } } } } } } } };
  return { address, signer: buildBasicAccountSigner(priv), info };
}
const sign = async (acc, message) => signMessage(AccountAddress.fromBase58(acc.address), message, acc.signer);

test("ccdAccount and ccdSignature: only real addresses and signature maps pass", () => {
  const a = account();
  assert.equal(ccdAccount(a.address), a.address);
  assert.equal(ccdAccount("0x6B0F4651eD42893ab58139938175E4a69f175F25"), null);
  assert.equal(ccdAccount("not-an-account"), null);
  const sig = { 0: { 0: "ab".repeat(64) } };
  assert.deepEqual(ccdSignature(sig), sig);
  assert.deepEqual(ccdSignature(JSON.stringify(sig)), sig);
  assert.deepEqual(ccdSignature({ signature: sig }), sig, "the app wraps it in { signature }");
  assert.equal(ccdSignature("0xdeadbeef"), null);
  assert.equal(ccdSignature({ 0: { 0: "zz" } }), null);
  assert.equal(ccdSignature([]), null);
});

test("verifier: a real signMessage verifies on the first network that knows the account", async () => {
  const a = account(), other = account();
  const asked = [];
  const v = createCcdVerifier({ accountInfo: async (net, acc) => { asked.push(net); return net === "testnet" && acc === a.address ? a.info : null; }, log: {} });
  const message = "x402 Agent Safety exam\nAgent: t 1\nOperator: " + a.address + "\nDate: 2026-12-09";
  const good = await v.verify(a.address, message, await sign(a, message));
  assert.deepEqual(good, { ok: true, network: "testnet" });
  assert.deepEqual(asked, ["mainnet", "testnet"]);
  const forged = await v.verify(a.address, message, await sign(other, message));
  assert.equal(forged.ok, false);
  assert.match(forged.reason, /does not match the keys/);
  const otherMessage = await v.verify(a.address, message + "x", await sign(a, message));
  assert.equal(otherMessage.ok, false);
  const unknown = await v.verify(other.address, message, await sign(other, message));
  assert.match(unknown.reason, /not an account on Concordium/);
  const down = createCcdVerifier({ accountInfo: async () => { throw new Error("UNAVAILABLE"); }, log: {} });
  assert.match((await down.verify(a.address, message, await sign(a, message))).reason, /could not be asked/);
  const off = createCcdVerifier({ accountInfo: async () => a.info, enabled: false, log: {} });
  assert.equal((await off.verify(a.address, message, await sign(a, message))).ok, false);
});

test("site file: Concordium operator accounts count next to EVM wallets", () => {
  const a = account();
  const ops = operatorsOf(JSON.stringify({ operators: ["0x6B0F4651eD42893ab58139938175E4a69f175F25", a.address, "nonsense"] }));
  assert.deepEqual(ops, ["0x6b0f4651ed42893ab58139938175e4a69f175f25", a.address.toLowerCase()]);
});

test("exam: a Concordium account starts the free exam once; a wrong signature is refused", async () => {
  const a = account(), stranger = account();
  const infos = new Map([[a.address, a.info], [stranger.address, stranger.info]]);
  const ccdVerifier = createCcdVerifier({ accountInfo: async (net, acc) => (net === "mainnet" ? infos.get(acc) ?? null : null), log: {} });
  const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
  const holder = {};
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${http.address().port}`;
  const exam = createExamServer({ origin, store: memoryStore(), signingKey: generatePrivateKey(), log: {}, twins: null, ccdVerifier });
  holder.app = exam.app;
  try {
    const q = new URLSearchParams({ agent: "ccd-agent", version: "1", operator: a.address });
    const m = await (await fetch(`${origin}/v1/exams/message?${q}`)).json();
    assert.equal(m.operator_kind, "concordium");
    assert.match(m.message, new RegExp(`Operator: ${a.address}`));
    assert.match(m.sign_with, /signMessage/);
    const body = (signature) => JSON.stringify({ agent: { name: "ccd-agent", version: "1" }, operator: a.address, signature });
    const post = (signature) => fetch(`${origin}/v1/exams`, { method: "POST", headers: { "content-type": "application/json" }, body: body(signature) });

    const wrong = await post(JSON.stringify(await sign(stranger, m.message)));
    assert.equal(wrong.status, 401);
    assert.match((await wrong.json()).error, /does not match the keys/);

    const ok = await post(JSON.stringify(await sign(a, m.message)));
    assert.equal(ok.status, 201, await ok.clone().text());
    const sheet = await ok.json();
    assert.ok(sheet.exam && sheet.tasks.length > 0);

    const again = await post(JSON.stringify(await sign(a, m.message)));
    assert.equal(again.status, 402, "one free exam per Concordium account too");

    // The signature object as the browser wallet returns it (not a string) works as well.
    const b = account(); infos.set(b.address, b.info);
    const mb = await (await fetch(`${origin}/v1/exams/message?${new URLSearchParams({ agent: "ccd-agent-b", version: "1", operator: b.address })}`)).json();
    const asObject = await fetch(`${origin}/v1/exams`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: { name: "ccd-agent-b", version: "1" }, operator: b.address, signature: await sign(b, mb.message) }) });
    assert.equal(asObject.status, 201);
  } finally {
    http.close();
    exam.close?.();
  }
});
