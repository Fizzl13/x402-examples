// Fixes from the review of 21 Dec 2026: a forged X-Forwarded-Host in sign-in messages, a pause lost to a payment at
// the same moment, an agent key changing where card money goes, a tester code redeemed twice at once, a second refund
// after deleting the account, spending given back after signing, updates on the owner's record that overwrote each
// other, and payments reported as "nothing was paid" (or a changed swap as done) when the money did move.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { createHash, randomBytes } from "node:crypto";
import { encodeFunctionData, erc20Abi, toFunctionSelector } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { canonicalJson, inputHash } from "x402-safe-fetch";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth.js";
import { createAccounts } from "../src/accounts.js";
import { createWallet } from "../src/wallet.js";
import { memoryStore } from "../src/store.js";
import { createSwapRequests } from "../src/connector-swap.js";
import { TOKENS } from "../src/swap.js";
import { USDC_BASE } from "../src/connector-pay.js";
import { CONCORDIUM_MAINNET } from "../src/connector-concordium.js";

const PASSWORD = "correct horse battery staple";
const PAY_TO = "0x6B0F4651eD42893ab58139938175E4a69f175F25";
const SELLER = "0x1111111111111111111111111111111111111111";
const presignKey = privateKeyToAccount(generatePrivateKey());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 200; i++) { if (await fn()) return; await sleep(5); } throw new Error("never happened"); };
const transfer = (usdc) => ({ type: "transaction", chainId: 8453, value: "0", to: USDC_BASE, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SELLER, BigInt(Math.round(usdc * 1e6))] }) });
async function green(input) {
  const route = "POST /v1/check", body = { version: "2", verdict: "green", reasons: [] };
  const receipt = { request_id: "p1", route, input_sha256: inputHash(route, input), signed_at: new Date().toISOString(), signer: presignKey.address, algorithm: "eip191-canonical-json-v1" };
  return { ...body, receipt: { ...receipt, signature: await presignKey.signMessage({ message: canonicalJson({ ...body, receipt }) }) } };
}
const reserveArgs = async (usdc) => { const request = transfer(usdc); return { method: "sendTransaction", request, verdict: await green(request) }; };

/** A store scope that copies what goes in and out, as Redis does, and can hold one call up. */
function slow(scope) {
  const hold = {};
  const proxy = new Proxy(scope, { get(t, k) {
    const v = t[k];
    if (typeof v !== "function") return v;
    return async (...args) => {
      if (hold[k]) { const h = hold[k]; delete hold[k]; h.reached = true; await h.wait; }
      const out = await v.apply(t, args.map((a) => (a && typeof a === "object" ? structuredClone(a) : a)));
      return out && typeof out === "object" ? structuredClone(out) : out;
    };
  } });
  return { proxy, stop(k) { let go; const h = { reached: false, wait: new Promise((r) => { go = r; }) }; hold[k] = h; return { h, go }; } };
}
const walletOn = (store) => createWallet({ store, signers: [presignKey.address], authority: null });

const billing = (over = {}) => ({ payTo: PAY_TO, priceUsdc: 5, rpcUrl: "https://rpc.test", fetch: async () => Response.json({ jsonrpc: "2.0", id: 1, result: null }), ...over });

// ---------- sign-in ----------
test("a forged X-Forwarded-Host never ends up in a sign-in message, a link or a passkey check", async () => {
  const accounts = createAccounts({ store: memoryStore(), publicUrl: "https://wallet.test", billing: billing() });
  const app = createApp({ accounts, auth: createAuth({ password: PASSWORD, secure: false }), publicUrl: "https://wallet.test" });
  const server = app.listen(0), base = `http://127.0.0.1:${server.address().port}`;
  try {
    const wallet = privateKeyToAccount(generatePrivateKey());
    const message = async (headers) => (await (await fetch(`${base}/api/signin/message`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ address: wallet.address }) })).json()).message;
    for (const name of ["x-forwarded-host", "X-Forwarded-Host"]) {
      const m = await message({ [name]: "wallet-login.example", "x-forwarded-proto": "https" });
      assert.doesNotMatch(m, /wallet-login\.example/, "the wallet would show the phishing site as the right one");
      assert.match(m, /^127\.0\.0\.1:\d+ wants you to sign in/);
    }
    assert.doesNotMatch(await message({ "x-forwarded-host": "wallet-login.example, wallet.test" }), /wallet-login/);
    assert.match(await message({ "x-forwarded-host": "wallet.test", "x-forwarded-proto": "https" }), /^wallet\.test wants you to sign in/, "a proxy that passes our own host on still works");
    for (const path of ["/skill.md", "/.well-known/agent-card.json"]) assert.doesNotMatch(await (await fetch(base + path, { headers: { "x-forwarded-host": "wallet-login.example" } })).text(), /wallet-login/);
    const options = await (await fetch(`${base}/api/signin/passkey/options`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-host": "wallet-login.example" }, body: "{}" })).text();
    assert.doesNotMatch(options, /wallet-login/);
  } finally { server.close(); }
});

// ---------- limits ----------
test("pausing or removing an agent while it reserves a payment is not undone", async () => {
  for (const [what, act, check] of [
    ["pause", (w, id) => w.setAgentPaused(id, true), async (w, s, id) => assert.equal((await s.getAgent(id))?.paused, true)],
    ["remove", (w, id) => w.removeAgent(id), async (w, s, id) => assert.equal(await s.getAgent(id), null)],
  ]) {
    const { proxy, stop } = slow(memoryStore().scope("admin"));
    const w = walletOn(proxy);
    const { agent } = await w.addAgent("a");
    const stored = await proxy.getAgent(agent.id);
    const { h, go } = stop("putAgent"); // the reservation has read the agent and is about to write it back
    const reserving = w.reserve(stored, await reserveArgs(1));
    await until(() => h.reached);
    const acting = act(w, agent.id);
    await sleep(20);
    go();
    await Promise.all([reserving, acting]);
    await check(w, proxy, agent.id);
    assert.ok(what);
  }
});

test("an agent removed while its request waited its turn signs nothing and stays removed", async () => {
  for (const ask of [async (w, a) => w.reserve(a, await reserveArgs(1)), async (w, a) => w.ask(a, { kind: "paypal", tool: "refund", summary: "Refund $5" })]) {
    const store = memoryStore().scope("admin");
    const w = walletOn(store);
    const { agent } = await w.addAgent("a");
    const known = structuredClone(await store.getAgent(agent.id)); // the request was let in with the agent's key
    await w.removeAgent(agent.id);
    const out = await ask(w, known);
    assert.equal(out.status, "denied");
    assert.match(out.summary, /removed by its owner/);
    assert.equal(await store.getAgent(agent.id), null);
    assert.equal((await store.listEntries(0)).length, 0);
  }
});

test("two reports on one receipt at the same moment both stay on it", async () => {
  const { proxy, stop } = slow(memoryStore().scope("admin"));
  const w = walletOn(proxy);
  const { agent } = await w.addAgent("a");
  const a = await proxy.getAgent(agent.id);
  const r = await w.reserve(a, await reserveArgs(1));
  const { h, go } = stop("putPurchase");
  const first = w.annotate(a, [r.purchaseId], { httpStatus: 200 });
  await until(() => h.reached);
  const second = w.spent(a, r.entries, "0xsigned", { purchaseId: r.purchaseId });
  await sleep(20);
  go();
  await Promise.all([first, second]);
  const p = await proxy.getPurchase(r.purchaseId);
  assert.deepEqual([p.status, p.outcome?.httpStatus], ["signed", 200]);
});

test("an agent's wallet address is learned once; after that only the owner changes it", async () => {
  const store = memoryStore().scope("admin");
  const w = walletOn(store);
  const { agent } = await w.addAgent("a");
  const from = privateKeyToAccount(generatePrivateKey()).address, other = privateKeyToAccount(generatePrivateKey()).address;
  const sign = (f) => ({ method: "signTypedData", request: { type: "signature", chainId: 8453, typedData: { domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE }, primaryType: "TransferWithAuthorization", types: {}, message: { from: f, to: SELLER, value: "10000", validAfter: "0", validBefore: "99999999999", nonce: `0x${"1".repeat(64)}` } } } });
  await w.reserve(await store.getAgent(agent.id), sign(from));
  assert.equal((await store.getAgent(agent.id)).address, from);
  await w.reserve(await store.getAgent(agent.id), sign(other));
  await w.reserve(await store.getAgent(agent.id), sign(other));
  assert.equal((await store.getAgent(agent.id)).address, from, "a stolen agent key can't point the owner's card money at another wallet");
  const said = (await store.listEvents(50)).filter((e) => e.type === "other_address");
  assert.equal(said.length, 1, "the owner sees it in the activity, once");
  await w.setAgentAddress(agent.id, other);
  assert.equal((await store.getAgent(agent.id)).address, other);
});

test("spending is given back only when signing failed: not after 'spent', and only the purchase's own entries", async () => {
  const store = memoryStore().scope("admin");
  const w = walletOn(store);
  const { agent } = await w.addAgent("a");
  const a = await store.getAgent(agent.id);
  const big = await w.reserve(a, await reserveArgs(5)), small = await w.reserve(a, await reserveArgs(1));
  assert.deepEqual([big.status, small.status], ["ok", "ok"]);
  const used = async () => (await w.spending()).find((b) => b.token === "USDC").used;
  assert.equal(Number(await used()), 6);
  await w.spent(a, big.entries, "0xsigned", { purchaseId: big.purchaseId });
  assert.equal((await w.release(a, big.entries, { purchaseId: big.purchaseId })).released, 0, "signed is spent");
  assert.equal((await w.release(a, big.entries, {})).released, 0, "also without naming the purchase");
  assert.equal((await w.release(a, big.entries, { purchaseId: small.purchaseId })).released, 0, "not through another purchase");
  assert.equal(Number(await used()), 6);
  assert.equal((await w.purchase(big.purchaseId)).status, "signed", "the receipt still says signed");
  const third = await w.reserve(a, await reserveArgs(2));
  assert.equal((await w.release(a, third.entries, { purchaseId: third.purchaseId, error: "user closed" })).released, 1, "a signature that failed is given back");
  assert.equal(Number(await used()), 6);
});

test("an approval given in the same moment it expires stays approved", async () => {
  let t = Date.now();
  const { proxy, stop } = slow(memoryStore().scope("admin"));
  const w = createWallet({ store: proxy, signers: [presignKey.address], authority: null, now: () => t, approvalTtlMs: 60_000 });
  const { agent } = await w.addAgent("a");
  const a = await proxy.getAgent(agent.id);
  const asked = await w.reserve(a, await reserveArgs(500));
  assert.equal(asked.status, "pending");
  t += 59_999;
  const { h, go } = stop("putApproval"); // the owner's yes is being written...
  const deciding = w.decide(asked.approvalId, "approve");
  await until(() => h.reached);
  t += 10; // ...while the agent's wait finds it past its time
  const waiting = w.waitForApproval(a, asked.approvalId, 0);
  await sleep(20);
  go();
  await deciding;
  assert.equal((await waiting).status, "approved");
  assert.equal((await proxy.getApproval(asked.approvalId)).status, "approved");
});

// ---------- accounts ----------
async function signedIn(accounts) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const signIn = async () => { const m = await accounts.signInMessage(wallet.address, "https://wallet.test"); return accounts.signIn(m.nonce, await wallet.signMessage({ message: m.message })); };
  return { wallet, signIn, id: await signIn() };
}

test("a tester code counts once per account, also when it is sent several times at once", async () => {
  const accounts = createAccounts({ store: memoryStore(), publicUrl: "https://wallet.test", billing: billing() });
  const { id } = await signedIn(accounts);
  const { promos: [{ code }] } = await accounts.promoCreate(30, 20);
  const out = await Promise.allSettled(Array.from({ length: 5 }, () => accounts.promoRedeem(id, code)));
  assert.equal(out.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await accounts.promoList()).promos[0].used, 1, "the code's uses aren't eaten either");
  await assert.rejects(accounts.promoRedeem(id, code), /already/);
  const other = await signedIn(accounts);
  await assert.rejects(accounts.promoRedeem(other.id, "TEST-NOPE22"), /isn't valid/);
  await accounts.promoRedeem(other.id, code); // a wrong code first doesn't use up the one try
});

test("deleting the account and signing in again doesn't open a second refund, and the first one stays on the owner's list", async () => {
  const store = memoryStore();
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: billing() });
  const { id, signIn } = await signedIn(accounts);
  const rec = await store.global.getAccount(id);
  await store.global.putAccount({ ...rec, paidUntil: Date.now() + 30 * 86_400_000, payments: [{ tx: "0x1", amount: "5", months: 1, at: Date.now() - 1000, paidUntil: Date.now() + 30 * 86_400_000 }] });
  await accounts.withdraw(id);
  assert.equal((await accounts.withdrawals()).length, 1);
  await accounts.deleteAccount(id);
  assert.equal((await accounts.withdrawals()).length, 1);
  assert.equal(await signIn(), id);
  assert.equal((await accounts.withdrawals()).length, 1, "the refund still to send is not forgotten");
  assert.equal((await accounts.me(id)).withdrawal.done, true);
  await accounts.withdraw(id);
  const list = await accounts.withdrawals();
  assert.equal(list.length, 1);
  assert.equal(list[0].paidCount, 1);
});

test("an address or e-mail with paid Pro on a deleted account keeps those payments when it becomes another way in", async () => {
  const mail = [];
  const store = memoryStore(), g = store.global;
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: billing(), mailer: { send: async (_to, _s, text) => { mail.push(text); } } });
  const code = () => /\b(\d{6})\b/.exec(mail.at(-1))[1];
  const byMail = async (email) => { await accounts.emailCode(email); return accounts.emailSignIn(email, code()); };
  const paid = [{ tx: "0x1", amount: "5", months: 1, at: Date.now() - 1000, paidUntil: Date.now() + 30 * 86_400_000 }];
  // A wallet account: paid, withdrawn, deleted; then linked to an e-mail account.
  const old = await signedIn(accounts);
  await g.putAccount({ ...(await g.getAccount(old.id)), payments: paid, paidUntil: paid[0].paidUntil });
  await accounts.withdraw(old.id);
  await accounts.deleteAccount(old.id);
  const em = await byMail("a@example.com");
  const m = await accounts.signInMessage(old.wallet.address, "https://wallet.test");
  await accounts.walletLink(em, m.nonce, await old.wallet.signMessage({ message: m.message }));
  assert.equal((await accounts.withdrawals()).length, 1, "the refund still to send stays on the owner's list");
  assert.equal((await g.getAccount(old.id)).payments.length, 1);
  await accounts.deleteAccount(em);
  assert.equal((await g.getAccount(old.id)).payments.length, 1, "also when that account goes");
  assert.equal(await old.signIn(), old.id);
  assert.equal((await accounts.me(old.id)).withdrawal.done, true, "no second refund");
  // An e-mail account: paid, deleted; then added to a wallet account and taken off again.
  const em2 = await byMail("b@example.com");
  await g.putAccount({ ...(await g.getAccount(em2)), payments: paid });
  await accounts.deleteAccount(em2);
  const other = await signedIn(accounts);
  await accounts.emailCode("b@example.com", { purpose: "link", id: other.id });
  await accounts.emailLink(other.id, "b@example.com", code());
  assert.equal((await g.getAccount(em2)).payments.length, 1);
  await accounts.emailUnlink(other.id);
  assert.equal((await g.getAccount(em2)).payments.length, 1);
});

test("with the subscription contract on: withdrawing and adding an e-mail don't wait for themselves", async () => {
  const mail = [];
  const zero = `0x${"0".repeat(64)}`;
  const store = memoryStore(), g = store.global;
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", mailer: { send: async (_to, _s, text) => { mail.push(text); } },
    billing: billing({ subscription: "0x4444444444444444444444444444444444444444", fetch: async () => Response.json({ jsonrpc: "2.0", id: 1, result: zero }) }) });
  const { id } = await signedIn(accounts);
  await g.putAccount({ ...(await g.getAccount(id)), payments: [{ tx: "0x1", amount: "5", months: 1, at: Date.now() - 1000 }], paidUntil: Date.now() + 30 * 86_400_000 });
  const soon = (p) => Promise.race([p, sleep(3000).then(() => { throw new Error("hangs"); })]);
  await accounts.emailCode("c@example.com", { purpose: "link", id });
  assert.equal((await soon(accounts.emailLink(id, "c@example.com", /\b(\d{6})\b/.exec(mail.at(-1))[1]))).email, "c…@example.com");
  assert.equal((await soon(accounts.withdraw(id))).withdrawal.done, true);
  assert.equal((await g.getAccount(id)).auto.dueAt, 0, "the contract was read");
  await soon(accounts.setFollow(id, []));
});

test("deleting an account keeps what was written at the same moment, and refunded Pro doesn't come back through another account", async () => {
  // A withdrawal still being written while the account is deleted: the refund stays on the owner's list.
  const store = memoryStore(), g = store.global, read = g.getAccount;
  g.getAccount = async (id) => { await sleep(1); const a = await read(id); return a ? structuredClone(a) : a; };
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: billing(), adminChatId: "1", telegram: { send: async () => { await sleep(5); } } });
  const { id } = await signedIn(accounts);
  await g.putAccount({ ...(await g.getAccount(id)), payments: [{ tx: "0x1", amount: "5", months: 1, at: Date.now() - 1000 }], paidUntil: Date.now() + 30 * 86_400_000 });
  await Promise.all([accounts.withdraw(id), accounts.deleteAccount(id)]);
  assert.equal((await accounts.withdrawals()).length, 1);

  // The subscription contract still counts the refunded period.
  const mail = [], store2 = memoryStore();
  let through = Math.floor(Date.now() / 1000) + 29 * 86_400;
  const paidThrough = toFunctionSelector("function paidThrough(address)");
  const rpc = async (_u, init) => { const d = JSON.parse(init.body).params?.[0]?.data ?? ""; return Response.json({ jsonrpc: "2.0", id: 1, result: `0x${(d.startsWith(paidThrough) ? through : 0).toString(16).padStart(64, "0")}` }); };
  const two = createAccounts({ store: store2, publicUrl: "https://wallet.test", mailer: { send: async (_t, _s, x) => { mail.push(x); } }, billing: billing({ subscription: "0x4444444444444444444444444444444444444444", fetch: rpc }) });
  const old = await signedIn(two);
  await store2.global.putAccount({ ...(await store2.global.getAccount(old.id)), autoPayments: [{ tx: "0x1", amount: "5", at: Date.now() - 1000, paidThrough: through * 1000 }] });
  assert.notEqual((await two.me(old.id, { fresh: true })).plan, "free");
  assert.equal((await two.withdraw(old.id)).plan, "free");
  await two.deleteAccount(old.id);
  await two.emailCode("a@example.com");
  const em = await two.emailSignIn("a@example.com", /\b(\d{6})\b/.exec(mail.at(-1))[1]);
  const m = await two.signInMessage(old.wallet.address, "https://wallet.test");
  assert.equal((await two.walletLink(em, m.nonce, await old.wallet.signMessage({ message: m.message }))).plan, "free");
  assert.ok((await two.allPayments()).every((p) => p.account), "the bookkeeping still says whose payment it was");
  // A period the contract takes after that counts.
  through += 30 * 86_400;
  assert.notEqual((await two.me(em, { fresh: true })).plan, "free");
});

test("the owner's settings saved at the same moment all stick", async () => {
  const store = memoryStore();
  const g = store.global, read = g.getAccount;
  g.getAccount = async (id) => { const a = await read(id); await sleep(2); return a ? structuredClone(a) : a; };
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: billing(), passKey: null });
  await accounts.passGrant({ wallet: SELLER, tier: "gold" });
  const { grants: [{ id }] } = await accounts.passGrants();
  await Promise.all([accounts.passRevoke(id), accounts.setTellSellers("admin", true), accounts.setSwapSettings("admin", { on: true }), accounts.setFollow("admin", []), accounts.setXamanToken("admin", "0".repeat(8) + "-0000-0000-0000-" + "0".repeat(12)), accounts.setConcordiumId("admin", null)]);
  const rec = await read("admin");
  assert.ok(rec.passGrants[0].revokedAt, "a revoked pass stays revoked");
  assert.equal(rec.tellSellers, true);
  assert.equal(rec.swaps.on, true);
  assert.deepEqual(rec.follow, []);
  assert.ok(rec.xamanToken.token);
});

// ---------- the connector's payments ----------
const json = (body, cookie) => ({ method: "POST", headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ccdAccount = () => Array.from(randomBytes(50), (b) => ALPHA[b % 58]).join("");

// A seller on Base and Concordium whose answer to a paid request the test picks.
async function shop(answer) {
  const ccd = { payTo: ccdAccount(), sponsor: ccdAccount(), sender: ccdAccount() };
  const server = http.createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    if (req.url === "/prepare") {
      const b = JSON.parse(raw);
      const tx = { version: 1, signatures: { sender: {}, sponsor: { 0: { 0: "ab".repeat(64) } } }, header: { sender: b.sender, nonce: 4, expiry: Math.floor(Date.now() / 1000) + 120, sponsor: { account: ccd.sponsor, numSignatures: 1 } }, payload: {} };
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ transaction: tx, ticket: randomBytes(24).toString("base64url"), expiry: tx.header.expiry }));
    }
    if (req.headers["payment-signature"]) return answer(res);
    const url = `http://${req.headers.host}`;
    const accepts = req.url.startsWith("/ccd")
      ? [{ scheme: "exact", network: CONCORDIUM_MAINNET, amount: "50000", asset: "USDR", payTo: ccd.payTo, maxTimeoutSeconds: 120, extra: { feePayer: ccd.sponsor, decimals: 6, prepare: `${url}/prepare` } }]
      : [{ scheme: "exact", network: "eip155:8453", amount: "2000", asset: USDC_BASE, payTo: SELLER, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2" } }];
    res.statusCode = 402;
    res.setHeader("payment-required", Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: `${url}${req.url}` }, accepts })).toString("base64"));
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, ccd, url: `http://127.0.0.1:${server.address().port}` };
}
async function connectorBoot({ used = () => false, balanceWait = () => null, clock = { ahead: 0 }, chain = () => [] } = {}) {
  const services = async (url, init) => {
    const u = String(url);
    if (u.startsWith("https://proxy.test")) { const t = chain(); return t ? Response.json({ transactions: t }) : new Response("{}", { status: 503 }); }
    if (u.endsWith("/v1/sanctions")) return Response.json({ addresses: [] });
    if (u.startsWith("https://doctor.test")) return Response.json({ days_checked: 3, days_payable: 3, last_scan: { verdict: "go" } });
    if (u === "https://base.test") {
      const data = JSON.parse(init.body).params[0].data;
      if (data.startsWith("0xe94a0102")) { const v = used(); if (v === null) throw new Error("Base is down"); return Response.json({ result: `0x${(v ? 1 : 0).toString(16).padStart(64, "0")}` }); }
      await balanceWait();
      return Response.json({ result: "0x4c4b40" });
    }
    throw new Error(`unexpected ${u}`);
  };
  const store = memoryStore();
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: billing(), walletOptions: { authority: null } });
  accounts.tellOwner = async () => {};
  const app = createApp({ accounts, auth: createAuth({ password: PASSWORD, secure: false }), usage: { record: () => {} }, oauthStore: store.global,
    connector: { now: () => Date.now() + clock.ahead, fetch: services, presignUrl: "https://presign.test", doctorUrl: "https://doctor.test", baseRpc: "https://base.test", allowPrivate: true, statusWaitMs: 50, paidTimeoutMs: 400, retryPauseMs: 0, walletProxy: { mainnet: "https://proxy.test" } } });
  const server = app.listen(0), base = `http://127.0.0.1:${server.address().port}`;
  const cookie = (await fetch(`${base}/api/login`, json({ password: PASSWORD }))).headers.get("set-cookie").split(";")[0];
  const reg = await (await fetch(`${base}/oauth/register`, json({ redirect_uris: [REDIRECT], client_name: "Claude" }))).json();
  const verifier = randomBytes(32).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url");
  const loc = (await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" })}`, { redirect: "manual" })).headers.get("location");
  const consent = await (await fetch(`${base}/oauth/consent`, json({ req: new URL(loc, base).searchParams.get("req"), allow: true }, cookie))).json();
  const t = await (await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(consent.redirect).searchParams.get("code"), code_verifier: verifier, client_id: reg.client_id }).toString() })).json();
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${t.access_token}` } } }));
  const ask = async (url) => (await client.callTool({ name: "pay_x402", arguments: { url } })).structuredContent.payment_id;
  const status = async (id) => (await client.callTool({ name: "payment_status", arguments: { payment_id: id } })).structuredContent;
  return { base, server, accounts, client, ask, status };
}
async function typed(base, id, wallet) { return (await fetch(`${base}/connector/payments/${id}/typed`, json({ from: wallet.address }))).json(); }
async function sign(base, id, wallet, t) {
  const { EIP712Domain: _d, ...types } = t.typedData.types, m = t.typedData.message;
  const signature = await wallet.signTypedData({ domain: t.typedData.domain, types, primaryType: t.typedData.primaryType, message: { ...m, value: BigInt(m.value), validAfter: BigInt(m.validAfter), validBefore: BigInt(m.validBefore) } });
  return (await fetch(`${base}/connector/payments/${id}/sign`, json({ signature }))).json();
}

const ccdTx = (s, hash, over = {}) => ({ transactionHash: hash, blockTime: Date.now() / 1000, details: { type: "tokenUpdate", outcome: "success", tokenId: "USDR", transferSource: s.ccd.sender, transferDestination: s.ccd.payTo, ...over } });
const settled = (network, transaction = "0xok") => Buffer.from(JSON.stringify({ success: true, transaction, network })).toString("base64");
const view = async (b, id) => (await fetch(`${b.base}/connector/payments/${id}`)).json();
const askAll = async (b, url) => (await b.client.callTool({ name: "pay_x402", arguments: { url } })).structuredContent;

test("a payment the owner's Concordium wallet already sent is never reported as not paid, whatever the seller answers", async () => {
  const hash = randomBytes(32).toString("hex");
  const b = await connectorBoot({ chain: () => [ccdTx(s, hash)] }), s = await shop((res) => { res.statusCode = 500; res.end("oops"); });
  try {
    const id = await b.ask(`${s.url}/ccd`);
    await (await fetch(`${b.base}/connector/payments/${id}/concordium`, json({ from: s.ccd.sender }))).json();
    const out = await (await fetch(`${b.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).json();
    assert.equal(out.status, "settled_no_answer");
    assert.match(out.error, /Your wallet sent the payment .*HTTP 500/);
    assert.equal(out.result.receipt, true, "with a receipt to ask the seller with");
    assert.match((await b.status(id)).error, /sent the payment/);
    assert.equal((await b.accounts.walletFor("admin").purchases()).length, 1);
  } finally { await b.client.close(); b.server.close(); s.server.close(); }
});

test("a seller that takes the payment and answers an error or a new 402: the chain decides, not the seller", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  for (const code of [500, 402]) for (const [used, status, words] of [[true, "settled_no_answer", /payment went through/], [false, code === 500 ? "outcome_unknown" : "failed", /Nothing has been taken so far, but what you signed can still be used until/], [null, "outcome_unknown", /look for .* in your wallet/]]) {
    const b = await connectorBoot({ used: () => used }), s = await shop((res) => { res.statusCode = code; res.end("{}"); });
    try {
      const id = await b.ask(`${s.url}/x`);
      const out = await sign(b.base, id, wallet, await typed(b.base, id, wallet));
      assert.equal(out.status, status, `HTTP ${code}, on chain: ${used}`);
      assert.match(out.error, words);
      assert.equal((await b.accounts.walletFor("admin").purchases()).length, used === true ? 1 : 0);
      assert.ok((await b.client.callTool({ name: "pay_x402", arguments: { url: `${s.url}/x` } })).structuredContent.warning, "asked again: warned");
    } finally { await b.client.close(); b.server.close(); s.server.close(); }
  }
});

test("'nothing was paid' only once the signature can't be used any more; a settlement that shows late still counts", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  for (const code of [500, 402]) {
    const clock = { ahead: 0 };
    let reads = 0;
    const b = await connectorBoot({ clock, used: () => reads++ >= 2 && !clock.ahead }), s = await shop((res) => { clock.ahead = late; res.statusCode = code; res.end("{}"); });
    let late = 0;
    try {
      const id = await b.ask(`${s.url}/x`);
      const out = await sign(b.base, id, wallet, await typed(b.base, id, wallet));
      assert.equal(out.status, "settled_no_answer", `HTTP ${code}: the chain showed it on the third read`);
      late = 11 * 60_000; // past validBefore
      const id2 = await b.ask(`${s.url}/y`);
      const t = await typed(b.base, id2, wallet);
      const over = await sign(b.base, id2, wallet, t);
      assert.equal(over.status, "failed");
      assert.match(over.error, /Nothing was paid|took no payment/);
    } finally { await b.client.close(); b.server.close(); s.server.close(); }
  }
});

test("money the owner's Concordium wallet sent still reaches the seller after 'No' or after the 15 minutes", async () => {
  for (const how of ["denied", "expired"]) {
    const clock = { ahead: 0 };
    const b = await connectorBoot({ clock }), s = await shop((res) => { res.setHeader("payment-response", Buffer.from(JSON.stringify({ success: true, transaction: "ab", network: CONCORDIUM_MAINNET })).toString("base64")); res.end("{}"); });
    try {
      const id = await b.ask(`${s.url}/ccd`);
      const sent = () => fetch(`${b.base}/connector/payments/${id}/concordium/sent`, json({ hash: randomBytes(32).toString("hex") }));
      assert.equal((await sent()).status, 409, "nothing prepared yet");
      await (await fetch(`${b.base}/connector/payments/${id}/concordium`, json({ from: s.ccd.sender }))).json();
      if (how === "denied") await fetch(`${b.base}/connector/payments/${id}/deny`, json({})); else clock.ahead = 16 * 60_000;
      assert.equal((await b.status(id)).status, how);
      assert.equal((await (await sent()).json()).status, "done");
      assert.equal((await sent()).status, 409, "once");
      assert.equal((await b.status(id)).status, "paid");
      assert.equal((await b.accounts.walletFor("admin").purchases()).length, 1);
    } finally { await b.client.close(); b.server.close(); s.server.close(); }
  }
});

test("a second tab that asks for the typed data can't put a paid request back to waiting", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  let wait = null, reached = false;
  const b = await connectorBoot({ balanceWait: () => { if (wait) { reached = true; return wait; } return null; } });
  const s = await shop((res) => { res.setHeader("payment-response", Buffer.from(JSON.stringify({ success: true, transaction: "0xok", network: "eip155:8453" })).toString("base64")); res.end("{}"); });
  try {
    const id = await b.ask(`${s.url}/x`);
    const first = await typed(b.base, id, wallet);
    let go; wait = new Promise((r) => { go = r; });
    const second = typed(b.base, id, wallet); // the other tab: reading the balance takes a while
    await until(() => reached);
    wait = null;
    assert.equal((await sign(b.base, id, wallet, first)).status, "done");
    go();
    assert.equal((await second).error, "done");
    assert.equal((await b.status(id)).status, "paid", "not waiting again: the agent would ask for a second payment");
    assert.equal((await (await fetch(`${b.base}/connector/payments/${id}/deny`, json({}))).json()).error, "done");
  } finally { await b.client.close(); b.server.close(); s.server.close(); }
});

test("a Concordium hash the page reports is looked up before it counts as sent", async () => {
  const hash = randomBytes(32).toString("hex");
  for (const [chain, status, words, receipts] of [
    [() => [], "outcome_unknown", /can't be seen on Concordium right now/, 0],
    [() => null, "outcome_unknown", /can't be seen on Concordium right now/, 0],
    [(s) => [ccdTx(s, hash, { outcome: "reject" })], "failed", /isn't a payment to this seller that went through/, 0],
    [(s) => [ccdTx(s, hash, { transferDestination: ccdAccount() })], "failed", /isn't a payment to this seller that went through/, 0],
    [(s) => [ccdTx(s, hash)], "settled_no_answer", /Your wallet sent the payment/, 1],
  ]) for (const code of [402, 500]) {
    const s = await shop((res) => { res.statusCode = code; res.end("{}"); }), b = await connectorBoot({ chain: () => chain(s) });
    try {
      const id = await b.ask(`${s.url}/ccd`);
      await fetch(`${b.base}/connector/payments/${id}/concordium`, json({ from: s.ccd.sender }));
      const out = await (await fetch(`${b.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).json();
      assert.equal(out.status, status, `HTTP ${code}`);
      assert.match(out.error, words);
      assert.equal((await b.accounts.walletFor("admin").purchases()).length, receipts, "a receipt only for money that moved");
    } finally { await b.client.close(); b.server.close(); s.server.close(); }
  }
});

test("a seller that confirms the settlement but answers an error: asked again, the owner is warned", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  let code = 500;
  const b = await connectorBoot({ used: () => true }), s = await shop((res) => { res.statusCode = code; res.setHeader("payment-response", settled("eip155:8453")); res.end("oops"); });
  try {
    const id = await b.ask(`${s.url}/x`);
    const out = await sign(b.base, id, wallet, await typed(b.base, id, wallet));
    assert.equal(out.status, "settled_no_answer");
    assert.match((await b.status(id)).error, /The payment went through, but the API answered HTTP 500/);
    const again = await askAll(b, `${s.url}/x`);
    assert.match(again.warning, /was paid .* paying again pays twice/);
    // Paid again anyway, and answered: that doesn't take the first one's warning away.
    code = 200;
    assert.equal((await sign(b.base, again.payment_id, wallet, await typed(b.base, again.payment_id, wallet))).status, "done");
    assert.match((await askAll(b, `${s.url}/x`)).warning, /pays twice/);
  } finally { await b.client.close(); b.server.close(); s.server.close(); }
});

test("two open requests for the same call: once one is paid without an answer, the other shows it before signing", async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const b = await connectorBoot({ used: () => true }), s = await shop((res) => { res.statusCode = 500; res.end("oops"); });
  try {
    const one = await b.ask(`${s.url}/x`), two = await b.ask(`${s.url}/x`);
    const before = await view(b, two);
    assert.equal(before.warning, null);
    assert.equal((await sign(b.base, one, wallet, await typed(b.base, one, wallet))).status, "settled_no_answer");
    const asked = await fetch(`${b.base}/connector/payments/${two}/typed`, json({ from: wallet.address, seen: before.seen }));
    assert.equal(asked.status, 409);
    const stop = await asked.json();
    assert.equal(stop.error, "paid_meanwhile");
    assert.match(stop.view.warning, /pays twice/);
    assert.match((await b.status(two)).warning, /pays twice/, "the agent hears it too");
    // Read, and still wanted: it can be signed.
    assert.ok((await (await fetch(`${b.base}/connector/payments/${two}/typed`, json({ from: wallet.address, seen: stop.view.seen }))).json()).typedData);
    assert.equal((await view(b, one)).warning, null, "a request doesn't warn about itself");
  } finally { await b.client.close(); b.server.close(); s.server.close(); }
});

test("with a Concordium payment made ready, 'No' and 'expired' don't say that nothing was paid", async () => {
  for (const how of ["denied", "expired"]) {
    const clock = { ahead: 0 };
    const b = await connectorBoot({ clock }), s = await shop((res) => { res.setHeader("payment-response", settled(CONCORDIUM_MAINNET, "ab")); res.end("{}"); });
    try {
      const id = await b.ask(`${s.url}/ccd`);
      await fetch(`${b.base}/connector/payments/${id}/concordium`, json({ from: s.ccd.sender }));
      if (how === "denied") await fetch(`${b.base}/connector/payments/${id}/deny`, json({})); else clock.ahead = 16 * 60_000;
      const st = await b.status(id);
      assert.equal(st.status, how);
      assert.doesNotMatch(st.note, /Nothing was paid/);
      assert.match(st.note, /the wallet may have sent it/);
      assert.equal((await view(b, id)).maybeSent, true);
      assert.match((await askAll(b, `${s.url}/ccd`)).warning, /the wallet may have sent it/);
      assert.equal((await (await fetch(`${b.base}/connector/payments/${id}/concordium/sent`, json({ hash: randomBytes(32).toString("hex") }))).json()).status, "done");
      assert.equal((await askAll(b, `${s.url}/ccd`)).warning, undefined, "it arrived and was answered: no warning any more");
    } finally { await b.client.close(); b.server.close(); s.server.close(); }
  }
});

// ---------- swaps ----------
test("a swap that was changed on the way stays 'changed'; a good one counts once toward the day's limit", async () => {
  const OWNER = "0x2222222222222222222222222222222222222222", ROUTER = "0x3333333333333333333333333333333333333333";
  const good = { chainId: 8453, from: OWNER, to: ROUTER, value: "0", data: "0x1234" };
  const chain = {};
  const engine = {
    usdOf: async () => 40,
    build: async () => ({ view: { pay: "40 USDC", expected: "0.01 WETH", atLeast: "0.009 WETH" }, txs: [{ kind: "swap", tx: good }] }),
    check: async (txs) => ({ checked: txs.map((t) => ({ ...t, verdict: "green", reasons: [], validUntil: new Date(Date.now() + 120_000).toISOString() })) }),
  };
  const told = [], days = [];
  const store = memoryStore().global, put = store.putOnce;
  store.putOnce = async (kind, id, v, ttl) => { if (kind === "swapday") days.push(v.usd); return put(kind, id, structuredClone(v), ttl); };
  const accounts = { swapSettings: async () => ({ on: true }), payer: async () => OWNER, tellOwner: async (_i, m) => { told.push(m.title); } };
  const rpc = async (method, [hash]) => { await sleep(5); return method === "eth_getTransactionByHash" ? chain[hash] ?? null : { status: "0x1" }; };
  const s = createSwapRequests({ accounts, store, usage: { record() {} }, csp: "", swapHtml: "", engine, rpc, statusWaitMs: 0 });
  const app = express(); app.use(express.json()); app.use(s.router);
  const server = app.listen(0), base = `http://127.0.0.1:${server.address().port}`;
  const ctx = { account: "acc", agent: { id: "ag", name: "Agent" }, origin: "https://wallet.test" };
  const run = async (hash) => {
    const r = await s.request(ctx, { from_token: "USDC", to_token: "WETH", amount: "40" });
    const sent = await (await fetch(`${base}/connector/swaps/${r.swap_id}/sent`, json({ kind: "swap", hash }))).json();
    const polls = await Promise.all(Array.from({ length: 4 }, async () => (await (await fetch(`${base}/connector/swaps/${r.swap_id}`)).json()).status));
    return { sent: sent.status, polls, agent: (await s.status(ctx, r.swap_id)).status };
  };
  try {
    assert.ok(TOKENS.USDC);
    const bad = `0x${"b".repeat(64)}`, ok = `0x${"a".repeat(64)}`;
    chain[bad] = { chainId: "0x2105", from: OWNER, to: ROUTER, value: "0x0", input: "0x9999" };
    const changed = await run(bad);
    assert.deepEqual(changed, { sent: "changed", polls: Array(4).fill("changed"), agent: "changed" });
    assert.equal(told.filter((t) => t === "A swap was changed").length, 1);
    assert.equal(told.filter((t) => t.startsWith("Swapped")).length, 0, "never told that it went well");
    assert.deepEqual(days, []);
    // Sent, not on chain yet; then the page and the agent see it land at the same moment.
    const r = await s.request(ctx, { from_token: "USDC", to_token: "WETH", amount: "40" });
    await fetch(`${base}/connector/swaps/${r.swap_id}/sent`, json({ kind: "swap", hash: ok }));
    chain[ok] = { chainId: "0x2105", from: OWNER, to: ROUTER, value: "0x0", input: "0x1234" };
    await Promise.all(Array.from({ length: 4 }, () => fetch(`${base}/connector/swaps/${r.swap_id}`)));
    assert.equal((await s.status(ctx, r.swap_id)).status, "done");
    assert.deepEqual(days, [40]);
    assert.equal(told.filter((t) => t.startsWith("Swapped")).length, 1);
  } finally { server.close(); }
});
