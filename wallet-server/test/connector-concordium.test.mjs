// Paying from the connector on Concordium (src/connector-concordium.js): the seller's facilitator signs first
// (POST /prepare), the owner's Concordium Browser Wallet signs and sends, and the seller is paid with the hash and the
// ticket only this server holds. Also: the buyer proof a seller asks for (asked once, then remembered), a prepared
// transaction that isn't the payment, the seller's own accounts, and a seller that refuses a payment already sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth.js";
import { createAccounts, paymentLines } from "../src/accounts.js";
import { memoryStore } from "../src/store.js";
import { receiptOf, receiptMemo } from "../src/concordium-receipt.js";
import { readFileSync } from "node:fs";
import { concordiumOffer, concordiumOffers, label, askedFacts, buyerChallenge, proofProblem, preparedProblem, CONCORDIUM_MAINNET, CONCORDIUM_TESTNET } from "../src/connector-concordium.js";

const PASSWORD = "correct horse battery staple";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const account = () => Array.from(randomBytes(50), (b) => ALPHA[b % 58]).join("");
const PAY_TO = account(), SPONSOR = account(), OWNER = account();

// The seller's facilitator: /prepare answers with a sponsored transaction as Transaction.toJSON shapes it.
// receipts: true answers with a receipt as the facilitator does since receipts (its memo), "tampered" with one for
// another amount.
function facilitator({ change = null, receipts = false, poor = [], wait = () => null } = {}) {
  const asked = [];
  const made = [];
  const tickets = new Set();
  const landed = new Map(); // tx hash -> the ticket of the payment it carries (for POST /receipt)
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    res.setHeader("content-type", "application/json");
    if (req.url === "/receipt") {
      const ok = landed.get(body.tx) === body.receipt?.ticket && made.some((m) => JSON.stringify(m) === JSON.stringify(body.receipt));
      return res.end(JSON.stringify(ok ? { valid: true, payer: OWNER } : { valid: false, reason: "the transaction's memo is not this receipt's" }));
    }
    asked.push(body);
    const short = poor.includes(body.paymentRequirements?.asset);
    await wait();
    if (short) { res.statusCode = 400; return res.end(JSON.stringify({ error: "insufficient_funds" })); }
    if (body.paymentRequirements?.extra?.buyerProof && !body.extensions?.["concordium-buyer-proof"]) { res.statusCode = 403; return res.end(JSON.stringify({ error: "buyer_proof_required", message: "prove adult" })); }
    const ticket = randomBytes(24).toString("base64url");
    tickets.add(ticket);
    let tx = { version: 1, signatures: { sender: {}, sponsor: { 0: { 0: "ab".repeat(64) } } }, header: { sender: body.sender, nonce: 4, expiry: Math.floor(Date.now() / 1000) + 120, executionEnergyAmount: 400, numSignatures: 1, sponsor: { account: SPONSOR, numSignatures: 1 } }, payload: { type: "tokenUpdate", tokenId: "USDR", operations: "81a1" } };
    if (change) tx = change(tx);
    const r = body.paymentRequirements ?? {};
    const receipt = receipts ? receiptOf({ network: r.network, asset: r.asset, amount: receipts === "tampered" ? "1" : r.amount, payTo: r.payTo, resource: body.resource ?? null, ticket }) : null;
    if (receipt) made.push(receipt);
    res.end(JSON.stringify({ transaction: tx, ticket, expiry: tx.header.expiry, memo: receipt ? receiptMemo(receipt) : "x402:…", ...(receipt ? { receipt } : {}) }));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, asked, tickets, made, landed })));
}
// A seller asking USDR on Concordium, paid sponsor-first; `refuse` makes it refuse a payment that was sent.
function seller(fac, { facts = null, refuse = false, assets = [["USDR", "50000"]] } = {}) {
  const seen = [];
  const accepts = assets.map(([asset, amount]) => ({ scheme: "exact", network: CONCORDIUM_MAINNET, amount, asset, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { feePayer: SPONSOR, decimals: 6, prepare: `${fac.url}/prepare`, ...(facts ? { buyerProof: facts } : {}) } }));
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const header = req.headers["payment-signature"];
    if (header) {
      const p = JSON.parse(Buffer.from(header, "base64").toString());
      seen.push(p);
      const s = p.payload?.submittedTransaction;
      const ok = !refuse && s && /^[0-9a-f]{64}$/.test(s.hash) && fac.tickets.has(s.ticket) && (!facts || p.extensions?.["concordium-buyer-proof"]);
      if (ok) {
        res.setHeader("payment-response", Buffer.from(JSON.stringify({ success: true, transaction: s.hash, network: CONCORDIUM_MAINNET })).toString("base64"));
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ fixed: true }));
      }
      res.setHeader("payment-response", Buffer.from(JSON.stringify({ success: false, errorReason: "invalid_payload" })).toString("base64"));
    }
    res.statusCode = 402;
    res.setHeader("payment-required", Buffer.from(JSON.stringify({ x402Version: 2, resource: { url: `http://${req.headers.host}${req.url}` }, accepts })).toString("base64"));
    res.end("{}");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, seen })));
}

async function boot(extra = {}) {
  const services = async (url) => {
    const u = String(url);
    if (u === "https://presign.test/v1/sanctions") return Response.json({ addresses: [] });
    if (u.startsWith("https://doctor.test/api/trust")) return Response.json({ days_checked: 30, days_payable: 30, last_scan: { verdict: u.includes("nogo") ? "no_go" : "go" } });
    // Concordium's wallet proxy: the paying account's recent transactions (extra.chain, newest first).
    if (u.startsWith("https://wp.test/v3/accTransactions/")) return Response.json({ transactions: extra.chain?.() ?? [] });
    // Its chain parameters: the CCD/euro rate the chain prices fees with (12 Nov 2026: about 352.5 CCD per euro).
    if (u === "https://wp.test/v0/chainParameters") return extra.rateDown ? new Response("{}", { status: 503 }) : Response.json({ microGTUPerEuro: { denominator: 35769558433, numerator: 12608753779068010496 } });
    throw new Error(`unexpected ${u}`);
  };
  const store = memoryStore();
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: { payTo: "0x1111111111111111111111111111111111111111", priceUsdc: 5, rpcUrl: "https://rpc.test", fetch: async () => Response.json({ result: null }) }, walletOptions: { authority: null } });
  accounts.tellOwner = async () => {};
  const app = createApp({ accounts, auth: createAuth({ password: PASSWORD, secure: false }), usage: { record: () => {} }, oauthStore: store.global,
    connector: { fetch: services, presignUrl: "https://presign.test", doctorUrl: "https://doctor.test", baseRpc: "https://base.test", walletProxy: { mainnet: "https://wp.test", testnet: "https://wp.test" }, allowPrivate: true, statusWaitMs: 300, retryPauseMs: 10, ...extra } });
  const server = app.listen(0);
  return { base: `http://127.0.0.1:${server.address().port}`, server, accounts };
}
const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function connect(base) {
  const cookie = (await fetch(`${base}/api/login`, json({ password: PASSWORD }))).headers.get("set-cookie").split(";")[0];
  const reg = await (await fetch(`${base}/oauth/register`, json({ redirect_uris: [REDIRECT], client_name: "Claude" }))).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const loc = (await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" })}`, { redirect: "manual" })).headers.get("location");
  const consent = await (await fetch(`${base}/oauth/consent`, { ...json({ req: new URL(loc, base).searchParams.get("req"), allow: true }), headers: { "content-type": "application/json", cookie } })).json();
  const code = new URL(consent.redirect).searchParams.get("code");
  const t = await (await fetch(`${base}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id }).toString() })).json();
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${t.access_token}` } } }));
  return client;
}
const proofFile = (acct, facts = ["adult"]) => ({ type: "concordium-x402-buyer-proof", version: 1, network: "mainnet", account: acct, proves: facts, challenge: buyerChallenge("mainnet", acct), created: new Date().toISOString(), presentation: { presentationContext: buyerChallenge("mainnet", acct) } });

test("concordium helpers: the offer, the facts asked, the proof and the prepared transaction checks", () => {
  const a = { scheme: "exact", network: CONCORDIUM_MAINNET, amount: "50000", asset: "USDR", payTo: PAY_TO, extra: { feePayer: SPONSOR, prepare: "https://ccd.example/prepare" } };
  const o = concordiumOffer({ x402Version: 2, accepts: [a] });
  assert.deepEqual([o.price, o.asset, o.payTo, o.feePayer, o.prepare, o.testnet, o.facts, o.networkKey], [0.05, "USDR", PAY_TO, SPONSOR, "https://ccd.example/prepare", false, [], "mainnet"]);
  const none = (over) => concordiumOffer({ x402Version: 2, accepts: [{ ...a, ...over }] });
  assert.equal(none({ extra: { feePayer: SPONSOR } }), null, "no prepare endpoint: this wallet can't pay it");
  assert.equal(none({ extra: { feePayer: SPONSOR, prepare: "http://ccd.example/prepare" } }), null, "plain http");
  assert.equal(none({ asset: "EURR" }), null, "only dollars on mainnet");
  assert.equal(none({ payTo: SPONSOR }), null, "the sponsor can't be the seller");
  assert.equal(none({ extra: { ...a.extra, buyerProof: ["shoe-size"] } }), null, "a fact this wallet can't prove");
  const t = none({ network: CONCORDIUM_TESTNET, asset: "CCD", amount: "1000", extra: { ...a.extra, buyerProof: ["adult"] } });
  assert.deepEqual([t.testnet, t.price, t.facts], [true, 0, ["adult"]]);
  assert.deepEqual(askedFacts({ buyerProof: { facts: ["adult", "eu-residence"] } }), ["adult", "eu-residence"]);

  const offer = { ...o, facts: ["adult"] };
  assert.equal(proofProblem(proofFile(OWNER), offer, OWNER), null);
  assert.match(proofProblem(proofFile(OWNER), offer, account()), /another account/);
  assert.match(proofProblem({ ...proofFile(OWNER), challenge: "00" }, offer, OWNER), /another challenge/);
  assert.match(proofProblem({ ...proofFile(OWNER), proves: ["eu-residence"] }, offer, OWNER), /asks you to prove adult/);
  assert.match(proofProblem({ ...proofFile(OWNER), network: "testnet" }, offer, OWNER), /for testnet/);

  const now = Math.floor(Date.now() / 1000);
  const tx = { version: 1, signatures: { sender: {}, sponsor: { 0: { 0: "ab" } } }, header: { sender: OWNER, expiry: now + 120, sponsor: { account: SPONSOR } } };
  assert.equal(preparedProblem(tx, o, OWNER, now), null);
  assert.match(preparedProblem({ ...tx, header: { ...tx.header, sender: account() } }, o, OWNER, now), /another account/);
  assert.match(preparedProblem({ ...tx, header: { ...tx.header, sponsor: { account: account() } } }, o, OWNER, now), /isn't sponsored/);
  assert.match(preparedProblem({ ...tx, signatures: { sender: {}, sponsor: {} } }, o, OWNER, now), /didn't sign/);
  assert.match(preparedProblem({ ...tx, header: { ...tx.header, expiry: now + 3600 } }, o, OWNER, now), /time limit/);
});

test("concordium: the app asks, the facilitator signs first, the owner's wallet sends, the seller is paid with the ticket", async () => {
  const s = await boot();
  const fac = await facilitator();
  const shop = await seller(fac);
  try {
    const client = await connect(s.base);
    const a = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent;
    assert.deepEqual([a.status, a.price_usd, a.pay_with], ["waiting_for_owner", 0.05, ["USDR on Concordium (Concordium Wallet)"]]);
    const id = a.payment_id;
    const v = await (await fetch(`${s.base}/connector/payments/${id}`)).json();
    assert.deepEqual([v.token, v.network, v.payTo, v.options.concordium.amount, v.options.concordium.facts], ["USDR", "Concordium", PAY_TO, "50000", []]);
    const csp = (await fetch(`${s.base}/approve/${id}`)).headers.get("content-security-policy");
    assert.match(csp, /script-src [^;]*'unsafe-eval' 'wasm-unsafe-eval'/, "the Concordium Wallet's injected API needs eval on this page");
    assert.match(csp, /img-src [^;]*https:\/\/xumm\.app/);
    assert.equal(JSON.stringify(v).includes("ticket"), false, "the page never sees a ticket");
    assert.equal(v.options.concordium.walletConnect, null, "no WalletConnect project id: no phone app button");
    assert.doesNotMatch(csp, /walletconnect/);

    const ask = (body) => fetch(`${s.base}/connector/payments/${id}/concordium`, json(body));
    assert.equal((await ask({ from: "nope" })).status, 400);
    assert.equal((await ask({ from: PAY_TO })).status, 400, "the seller's own account");
    assert.equal((await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash: "ab".repeat(32) }))).status, 409, "prepare first");
    const t = await (await ask({ from: OWNER })).json();
    assert.equal(t.from, OWNER);
    assert.deepEqual(t.expect, { payTo: PAY_TO, amount: "50000", asset: "USDR", feePayer: SPONSOR });
    assert.equal(t.transaction.header.sender, OWNER);
    assert.equal(fac.asked.at(-1).sender, OWNER);
    assert.equal(t.ticket, undefined, "the ticket stays on the server");
    assert.equal((await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash: "not-a-hash" }))).status, 400);

    const hash = randomBytes(32).toString("hex");
    const paid = await (await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).json();
    assert.deepEqual([paid.status, paid.paidWith, paid.from, paid.result.settlement.transaction], ["done", "concordium", OWNER, hash]);
    assert.equal(shop.seen.length, 1);
    assert.equal(shop.seen[0].payload.submittedTransaction.hash, hash);
    assert.ok(fac.tickets.has(shop.seen[0].payload.submittedTransaction.ticket), "the facilitator's ticket");
    assert.equal((await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).status, 409, "one payment per request");

    const st = (await client.callTool({ name: "payment_status", arguments: { payment_id: id } })).structuredContent;
    assert.deepEqual([st.status, JSON.parse(st.body).fixed], ["paid", true]);
    const [receipt] = await s.accounts.walletFor("admin").purchases();
    assert.deepEqual([receipt.amounts, receipt.method, receipt.to, receipt.chainId], [["0.05 USDR"], "concordiumTransfer", PAY_TO, CONCORDIUM_MAINNET]);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("concordium: the agent's own badge rides along, only when the paying account is the agent's owner or agent wallet", async () => {
  const s = await boot();
  const fac = await facilitator();
  const shop = await seller(fac);
  try {
    const client = await connect(s.base);
    const pay = async (from) => {
      const a = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent;
      await fetch(`${s.base}/connector/payments/${a.payment_id}/concordium`, json({ from }));
      await fetch(`${s.base}/connector/payments/${a.payment_id}/concordium/sent`, json({ hash: randomBytes(32).toString("hex") }));
      return shop.seen.at(-1);
    };
    // no badge linked yet: nothing sent
    assert.equal((await pay(OWNER)).extensions?.["concordium-agent"], undefined);
    const wallet = s.accounts.walletFor("admin");
    const [first] = await wallet.purchases();
    await wallet.setAgentBadge(first.agent, { badge: "Mf22oVsbu3vf4Jb1cga49", tokenId: "5133", network: "mainnet", owner: OWNER, agentWallet: null });
    assert.deepEqual((await pay(OWNER)).extensions["concordium-agent"], { tokenAddress: "Mf22oVsbu3vf4Jb1cga49", tokenId: "5133", network: CONCORDIUM_MAINNET });
    // another account of the owner's pays: the badge isn't that account's, so it isn't claimed
    assert.equal((await pay(account())).extensions?.["concordium-agent"], undefined);
    // a badge on testnet doesn't ride along a mainnet payment
    await wallet.setAgentBadge(first.agent, { badge: "Mf22oVsbu3vf4Jb1cga49", tokenId: "5133", network: "testnet", owner: OWNER, agentWallet: null });
    assert.equal((await pay(OWNER)).extensions?.["concordium-agent"], undefined);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("concordium: a seller that asks a buyer proof gets it (asked once, then remembered); a mismatching transaction is refused", async () => {
  const s = await boot();
  const fac = await facilitator();
  const shop = await seller(fac, { facts: ["adult"] });
  const odd = await facilitator({ change: (tx) => ({ ...tx, header: { ...tx.header, sponsor: { account: account(), numSignatures: 1 } } }) });
  try {
    const client = await connect(s.base);
    const payOnce = async () => {
      const a = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/adult` } })).structuredContent;
      return a.payment_id;
    };
    const id = await payOnce();
    const ask = (body) => fetch(`${s.base}/connector/payments/${id}/concordium`, json(body));
    const need = await (await ask({ from: OWNER })).json();
    assert.deepEqual(need.needProof, { facts: ["adult"], challenge: buyerChallenge("mainnet", OWNER), network: "mainnet" });
    assert.equal(fac.asked.length, 0, "nothing asked of the facilitator without the proof");
    assert.equal((await ask({ from: OWNER, proof: { ...proofFile(OWNER), proves: ["eu-residence"] } })).status, 400);
    const t = await (await ask({ from: OWNER, proof: proofFile(OWNER) })).json();
    assert.ok(t.transaction);
    assert.equal(fac.asked.at(-1).extensions["concordium-buyer-proof"].account, OWNER, "the proof rides along to /prepare");
    const paid = await (await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash: randomBytes(32).toString("hex") }))).json();
    assert.equal(paid.status, "done");
    assert.equal(shop.seen.at(-1).extensions["concordium-buyer-proof"].account, OWNER, "and to the seller");

    // The next payment from that account: no new proof asked.
    const id2 = await payOnce();
    const t2 = await (await fetch(`${s.base}/connector/payments/${id2}/concordium`, json({ from: OWNER }))).json();
    assert.ok(t2.transaction, JSON.stringify(t2));

    // A facilitator whose transaction names another sponsor: refused before the wallet sees it.
    const accepts = { scheme: "exact", network: CONCORDIUM_MAINNET, amount: "50000", asset: "USDR", payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { feePayer: SPONSOR, prepare: `${odd.url}/prepare` } };
    const other = http.createServer((req, res) => { res.statusCode = 402; res.setHeader("payment-required", Buffer.from(JSON.stringify({ x402Version: 2, accepts: [accepts] })).toString("base64")); res.end("{}"); });
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    const id3 = (await client.callTool({ name: "pay_x402", arguments: { url: `http://127.0.0.1:${other.address().port}/x` } })).structuredContent.payment_id;
    const r3 = await fetch(`${s.base}/connector/payments/${id3}/concordium`, json({ from: OWNER }));
    assert.equal(r3.status, 400);
    assert.match((await r3.json()).message, /isn't sponsored by the seller's facilitator/);
    other.close();
    await client.close();
  } finally { s.server.close(); fac.server.close(); odd.server.close(); shop.server.close(); }
});

test("concordium: a seller that refuses a payment the wallet already sent: not 'nothing was paid', a receipt", async () => {
  const hash = randomBytes(32).toString("hex");
  const s = await boot({ chain: () => [{ transactionHash: hash, blockTime: Date.now() / 1000, details: { type: "tokenUpdate", outcome: "success", tokenId: "USDR", transferSource: OWNER, transferDestination: PAY_TO } }] });
  const fac = await facilitator();
  const shop = await seller(fac, { refuse: true });
  try {
    const client = await connect(s.base);
    const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent.payment_id;
    await (await fetch(`${s.base}/connector/payments/${id}/concordium`, json({ from: OWNER }))).json();
    const out = await (await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).json();
    assert.equal(out.status, "settled_no_answer");
    assert.match(out.error, /Your wallet sent the payment .* but the API refused it .*receipt/);
    assert.equal(out.result.receipt, true);
    const st = (await client.callTool({ name: "payment_status", arguments: { payment_id: id } })).structuredContent;
    assert.equal(st.status, "settled_no_answer");
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("concordium: a seller x402 Doctor judged no_go is not paid sponsor first (the money would move before it answers)", async () => {
  const s = await boot();
  const fac = await facilitator();
  const shop = await seller(fac);
  try {
    const client = await connect(s.base);
    const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/nogo` } })).structuredContent.payment_id;
    const r = await fetch(`${s.base}/connector/payments/${id}/concordium`, json({ from: OWNER }));
    assert.equal(r.status, 403);
    assert.match((await r.json()).message, /says no_go/);
    assert.equal(fac.asked.length, 0, "the facilitator was never asked");
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("concordium: with a WalletConnect project id the page can also pay with the Concordium app on a phone", async () => {
  const WC = "0123456789abcdef0123456789abcdef";
  for (const [given, want] of [[WC, WC], ["not-an-id", null]]) {
    const s = await boot({ walletConnectProjectId: given });
    const fac = await facilitator();
    const shop = await seller(fac);
    try {
      const client = await connect(s.base);
      const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent.payment_id;
      const v = await (await fetch(`${s.base}/connector/payments/${id}`)).json();
      assert.equal(v.options.concordium.walletConnect, want);
      const csp = (await fetch(`${s.base}/approve/${id}`)).headers.get("content-security-policy");
      if (want) {
        assert.match(csp, /connect-src [^;]*wss:\/\/relay\.walletconnect\.org/);
        assert.match(csp, /frame-src https:\/\/verify\.walletconnect\.org/);
        assert.match(csp, /frame-ancestors 'none'/);
      } else assert.doesNotMatch(csp, /walletconnect/);
      await client.close();
    } finally { s.server.close(); fac.server.close(); shop.server.close(); }
  }
});

test("concordium: a provable receipt: the page checks the memo is its fingerprint, the purchase keeps it; another payment's receipt is refused", async () => {
  const s = await boot();
  const fac = await facilitator({ receipts: true });
  const shop = await seller(fac);
  try {
    const client = await connect(s.base);
    const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent.payment_id;
    const t = await (await fetch(`${s.base}/connector/payments/${id}/concordium`, json({ from: OWNER }))).json();
    const receipt = fac.made.at(-1);
    assert.equal(fac.asked.at(-1).resource ?? null, receipt.resource, "the resource the wallet buys is the receipt's");
    assert.equal(t.expect.memo, receiptMemo(receipt), "the page checks the transaction's memo against this");
    assert.equal(JSON.stringify(t).includes(receipt.ticket), false, "the page never sees the ticket, not even in a receipt");
    const hash = randomBytes(32).toString("hex");
    await (await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).json();
    const w = s.accounts.walletFor("admin");
    const [row] = await w.purchases();
    const p = await w.purchase(row.id);
    assert.deepEqual(p.proof, { kind: "concordium-receipt", receipt, tx: hash });

    // A feedback report about this payment (by its Concordium transaction): the owner's message carries the receipt
    // and x402 Doctor's check of it against the chain.
    const reports = [];
    const passOn = s.accounts.agentFeedback;
    s.accounts.agentFeedback = async (...a) => { reports.push(a[2]); return passOn(...a); };
    const fb = (await client.callTool({ name: "feedback", arguments: { type: "bug", message: "Paid USDR, got nothing back", payment: { tx: hash.toUpperCase(), network: receipt.network } } })).structuredContent;
    assert.deepEqual(fb.payment, { found: true, receipt: row.id, note: "Your receipt for this payment goes with the report." });
    const found = reports[0].purchase;
    assert.deepEqual(found.concordium, { receipt, tx: hash });
    assert.equal(found.network, receipt.network);
    const lines = paymentLines(found, reports[0].payment).join("\n");
    assert.match(lines, /About this purchase \(receipt pu_[\w-]+\): /);
    const link = /Proof: the memo of this Concordium payment is the fingerprint of its receipt[^\n]*: https:\/\/x402-doctor\.fizzl\.eu\/api\/v1\/concordium\/receipt\?tx=([0-9a-f]{64})&receipt=([\w-]+)$/m.exec(lines);
    assert.ok(link, lines);
    assert.equal(link[1], hash);
    assert.deepEqual(JSON.parse(Buffer.from(link[2], "base64url").toString("utf8")), receipt);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }

  const s2 = await boot();
  const bad = await facilitator({ receipts: "tampered" });
  const shop2 = await seller(bad);
  try {
    const client = await connect(s2.base);
    const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop2.url}/fix` } })).structuredContent.payment_id;
    const r = await fetch(`${s2.base}/connector/payments/${id}/concordium`, json({ from: OWNER }));
    assert.equal(r.status, 400);
    assert.match((await r.json()).message, /receipt that isn't this payment's/);
    await client.close();
  } finally { s2.server.close(); bad.server.close(); shop2.server.close(); }
});

test("concordium: the wallet's answer is lost (same-phone app); the payment is found on chain by its memo and the seller paid once", async () => {
  let chain = [];
  const s = await boot({ chain: () => chain });
  const fac = await facilitator({ receipts: true });
  const shop = await seller(fac);
  try {
    const client = await connect(s.base);
    const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent.payment_id;
    await (await fetch(`${s.base}/connector/payments/${id}/concordium`, json({ from: OWNER }))).json();
    const receipt = fac.made.at(-1);
    const find = async () => (await fetch(`${s.base}/connector/payments/${id}/concordium/find`, json({}))).json();
    assert.deepEqual(await find(), { found: false, status: "signing" }, "nothing on chain yet");
    // On chain: another USDR payment to the same seller (not this one), then this one.
    const now = Date.now() / 1000;
    const other = randomBytes(32).toString("hex"), hash = randomBytes(32).toString("hex");
    const tokenTx = (h, t) => ({ transactionHash: h, blockTime: t, details: { type: "tokenUpdate", outcome: "success", tokenId: "USDR", transferSource: OWNER, transferDestination: PAY_TO, tokenTransferAmount: "0.050000" } });
    fac.landed.set(hash, receipt.ticket);
    fac.landed.set(other, "someone-elses-ticket");
    chain = [tokenTx(other, now - 5)];
    assert.equal((await find()).found, false, "the facilitator says another payment's transaction isn't this receipt's");
    chain = [tokenTx(hash, now), tokenTx(other, now - 5)];
    const f = await find();
    assert.equal(f.found, true);
    assert.ok(f.agent, "the page gets the same view as after /sent");
    assert.equal(shop.seen.at(-1).payload.submittedTransaction.hash, hash, "the seller is paid with the transaction found");
    const w = s.accounts.walletFor("admin");
    const [row] = await w.purchases();
    assert.deepEqual((await w.purchase(row.id)).proof, { kind: "concordium-receipt", receipt, tx: hash });
    const again = await find();
    assert.equal(again.found, false);
    assert.notEqual(again.status, "signing", "past signing: the page shows the view");
    assert.equal((await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).status, 409, "the wallet's late answer pays nothing twice");
    assert.equal(shop.seen.filter((p) => p.payload?.submittedTransaction?.hash === hash).length, 1);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("concordium: a payment prepared twice (the page was reloaded): whichever the wallet sent is paid with its own ticket", async () => {
  for (const how of ["find", "prepare", "sent"]) {
    let chain = [];
    const s = await boot({ chain: () => chain });
    const fac = await facilitator({ receipts: how !== "sent" });
    const shop = await seller(fac);
    try {
      const client = await connect(s.base);
      const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent.payment_id;
      const post = async (path, body = {}) => (await fetch(`${s.base}/connector/payments/${id}/concordium${path}`, json(body))).json();
      const first = await post("", { from: OWNER }), second = await post("", { from: OWNER });
      assert.ok(first.transaction && second.transaction);
      assert.notEqual(first.made, second.made);
      const hash = randomBytes(32).toString("hex");
      if (how !== "sent") {
        fac.landed.set(hash, fac.made.at(-2).ticket);
        chain = [{ transactionHash: hash, blockTime: Date.now() / 1000, details: { type: "tokenUpdate", outcome: "success", tokenId: "USDR", transferSource: OWNER, transferDestination: PAY_TO } }];
      }
      const out = how === "find" ? await post("/find") : how === "prepare" ? await post("", { from: OWNER }) : await post("/sent", { hash, made: first.made });
      assert.ok(out.agent, `${how}: paid`);
      const paid = shop.seen.at(-1).payload.submittedTransaction;
      assert.equal(paid.hash, hash);
      assert.equal(paid.ticket, [...fac.tickets][0], "the first one's ticket");
      const again = await post("/sent", { hash, made: second.made });
      assert.notEqual(again.error, undefined, "once");
      assert.equal(shop.seen.filter((x) => x.payload?.submittedTransaction).length, 1);
      assert.equal(fac.asked.length, 2, "nothing new made ready once the first is on chain");
      await client.close();
    } finally { s.server.close(); fac.server.close(); shop.server.close(); }
  }
});

test("findSent: a CCD payment by its memo on the wallet proxy; older transactions are not read", async () => {
  const { findSent, memoText } = await import("../src/concordium-find.js");
  const memo = `x402r:${"ab".repeat(32)}`;
  const cbor = (text) => { const t = Buffer.from(text); const inner = Buffer.concat([Buffer.from([0x78, t.length]), t]); return Buffer.concat([Buffer.from([0xd8, 0x18, 0x58, inner.length]), inner]).toString("hex"); };
  assert.equal(memoText(cbor(memo)), memo);
  const since = Date.now();
  const hash = "cd".repeat(32);
  const asked = [];
  const proxy = (transactions) => async (url) => { asked.push(String(url)); return Response.json({ transactions }); };
  const ccd = (h, memoText_, t = since / 1000, to = PAY_TO) => ({ transactionHash: h, blockTime: t, details: { type: "transferWithMemo", outcome: "success", memo: cbor(memoText_), transferDestination: to, transferAmount: "1000" } });
  const args = { walletProxy: "https://wp.test/", from: OWNER, memo, asset: "CCD", payTo: PAY_TO, since };
  assert.equal(await findSent({ ...args, fetch: proxy([ccd("ef".repeat(32), `x402r:${"00".repeat(32)}`), ccd(hash, memo)]) }), hash);
  assert.equal(asked[0], `https://wp.test/v3/accTransactions/${OWNER}?limit=20&order=descending`);
  assert.equal(await findSent({ ...args, fetch: proxy([ccd(hash, memo, since / 1000, account())]) }), null, "to another account");
  assert.equal(await findSent({ ...args, fetch: proxy([ccd(hash, memo, since / 1000 - 3600)]) }), null, "older than the prepare call");
  assert.equal(await findSent({ ...args, memo: null, fetch: proxy([ccd(hash, memo)]) }), null, "no memo to look for");
});

test("the wallet's receipt module is the facilitator's (one definition of a receipt)", () => {
  const body = (f) => readFileSync(new URL(f, import.meta.url), "utf8").split("\n").filter((l) => !l.startsWith("// The same file as")).join("\n");
  assert.equal(body("../src/concordium-receipt.js"), body("../../concordium-facilitator/src/receipt.js"));
});

test("concordium offers: CCD on mainnet at the chain's rate, after USDR in the seller's order; none without a rate", () => {
  const usdr = { scheme: "exact", network: CONCORDIUM_MAINNET, amount: "50000", asset: "USDR", payTo: PAY_TO, extra: { feePayer: SPONSOR, prepare: "https://ccd.example/prepare" } };
  const ccd = { ...usdr, asset: "CCD", amount: "16000000" };
  const usdPerCcd = 1e6 / (352.5e6 * 0.9); // the chain's rate on 12 Nov 2026, 0.90 euro per dollar
  const both = concordiumOffers({ x402Version: 2, accepts: [usdr, ccd] }, { usdPerCcd });
  assert.deepEqual(both.map((o) => [o.asset, o.amount]), [["USDR", "50000"], ["CCD", "16000000"]]);
  assert.ok(both[1].price > 0.05 && both[1].price < 0.051, String(both[1].price));
  assert.deepEqual(concordiumOffers({ x402Version: 2, accepts: [usdr, ccd] }).map((o) => o.asset), ["USDR"], "no rate: no CCD on mainnet");
  assert.equal(concordiumOffer({ x402Version: 2, accepts: [ccd] }), null);
  assert.equal(label(both[0], both.slice(1)), "USDR or CCD on Concordium (Concordium Wallet)");
  assert.equal(label(both[0]), "USDR on Concordium (Concordium Wallet)");
});

test("concordium: a seller asks USDR or CCD, the owner's account holds no USDR: the wallet pays CCD", async () => {
  const s = await boot();
  const fac = await facilitator({ receipts: true, poor: ["USDR"] });
  const shop = await seller(fac, { assets: [["USDR", "50000"], ["CCD", "16000000"]] });
  try {
    const client = await connect(s.base);
    const a = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent;
    assert.deepEqual([a.status, a.price_usd, a.pay_with], ["waiting_for_owner", 0.05, ["USDR or CCD on Concordium (Concordium Wallet)"]]);
    const id = a.payment_id;
    const v = await (await fetch(`${s.base}/connector/payments/${id}`)).json();
    assert.deepEqual([v.token, v.options.concordium.assets], ["USDR", ["USDR", "CCD"]]);
    const t = await (await fetch(`${s.base}/connector/payments/${id}/concordium`, json({ from: OWNER }))).json();
    assert.deepEqual(fac.asked.map((b) => b.paymentRequirements.asset), ["USDR", "CCD"], "USDR first, then CCD");
    assert.deepEqual([t.expect.asset, t.expect.amount, t.expect.payTo], ["CCD", "16000000", PAY_TO]);
    const w = await (await fetch(`${s.base}/connector/payments/${id}`)).json();
    assert.equal(w.token, "CCD", "the page now shows CCD");
    assert.ok(w.price > 0.05 && w.price < 0.051, String(w.price));
    const hash = randomBytes(32).toString("hex");
    const paid = await (await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash }))).json();
    assert.equal(paid.status, "done");
    assert.deepEqual([shop.seen[0].accepted.asset, shop.seen[0].accepted.amount], ["CCD", "16000000"], "the seller is paid for its CCD option");
    const [receipt] = await s.accounts.walletFor("admin").purchases();
    assert.deepEqual(receipt.amounts, ["16 CCD"]);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("concordium: a seller that asks only CCD while the chain's rate can't be read is not paid on Concordium", async () => {
  const s = await boot({ rateDown: true });
  const fac = await facilitator();
  const shop = await seller(fac, { assets: [["CCD", "16000000"]] });
  try {
    const client = await connect(s.base);
    const r = await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } });
    assert.match(JSON.stringify(r), /doesn't take/);
    assert.equal(fac.asked.length, 0);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});

test("two tabs that prepare at once: the request keeps the offer its ticket is for", async () => {
  const s = await boot();
  const poor = [];
  let hold = null, waiting = 0;
  const fac = await facilitator({ receipts: true, poor, wait: () => { if (!hold) return null; waiting++; return hold; } });
  const shop = await seller(fac, { assets: [["USDR", "50000"], ["CCD", "16000000"]] });
  try {
    const client = await connect(s.base);
    const id = (await client.callTool({ name: "pay_x402", arguments: { url: `${shop.url}/fix` } })).structuredContent.payment_id;
    const prepare = async () => (await fetch(`${s.base}/connector/payments/${id}/concordium`, json({ from: OWNER }))).json();
    let go; hold = new Promise((r) => { go = r; });
    const slow = prepare(); // enough USDR, but the answer takes a while
    for (let i = 0; i < 200 && !waiting; i++) await new Promise((r) => setTimeout(r, 5));
    hold = null;
    poor.push("USDR");
    assert.equal((await prepare()).expect.asset, "CCD", "the other tab went on to CCD");
    go();
    assert.equal((await slow).expect.asset, "USDR");
    const v = await (await fetch(`${s.base}/connector/payments/${id}`)).json();
    assert.deepEqual([v.token, v.price], ["USDR", 0.05]);
    assert.equal((await (await fetch(`${s.base}/connector/payments/${id}/concordium/sent`, json({ hash: randomBytes(32).toString("hex") }))).json()).status, "done");
    assert.equal(shop.seen[0].accepted.asset, "USDR", "the ticket and the offer belong together");
    assert.deepEqual((await s.accounts.walletFor("admin").purchases())[0].amounts, ["0.05 USDR"]);
    await client.close();
  } finally { s.server.close(); fac.server.close(); shop.server.close(); }
});
