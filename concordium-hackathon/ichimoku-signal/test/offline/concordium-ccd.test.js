// CCD next to USDR for the signal alert on Concordium (concordium-ccd.js, CONCORDIUM_CCD=on): the same $0.05 in CCD at
// the chain's own CCD/euro rate in the 402 of GET /alert and POST /watch, paid like USDR, valued in dollars in the usage
// log, and offered by the browser page (which pays CCD when the account holds too little USDR).
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { CONCORDIUM_MAINNET } = require("../../concordium-pay");
const { usdOf } = require("../../usage-log");

const ROOT = path.join(__dirname, "..", "..");
const BASE = "eip155:8453";
const OWNER = "45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J";
const SPONSOR = "4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6";
const BUYER = "4qqrW3PcDymLrjW2xF5cRrBYhFvD8ab5rVdMaNfdRDPfWj3FU6";
const HASH = "60d661e8538f564ed4743030176f16271b1e6b6797a924043d7ff51f84dac815";
const WC_ID = "0123456789abcdef0123456789abcdef";

const servers = [];
const ccd = { verify: [], settle: [], prepare: [] };
let baseUrl;
const listen = (handler) => new Promise((resolve) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => resolve(s)); servers.push(s); });
const body = (req) => new Promise((resolve) => { let d = ""; req.on("data", (c) => { d += c; }); req.on("end", () => resolve(d ? JSON.parse(d) : {})); });
const json = (res, status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };


before(async () => {
  // The usual facilitator (Base, Solana): every payment there is refused; this file pays on Concordium only.
  const main = await listen(async (req, res) => {
    if (req.url.endsWith("/supported")) return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE }, { x402Version: 2, scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", extra: { feePayer: "11111111111111111111111111111111" } }], extensions: [], signers: {} });
    await body(req);
    return json(res, 200, req.url.endsWith("/verify") ? { isValid: false, invalidReason: "not_in_this_test" } : { success: false });
  });
  // The Concordium facilitator: names its sponsor and /prepare; accepts a submitted transaction with a ticket.
  const ccdFacilitator = await listen(async (req, res) => {
    if (req.url.endsWith("/supported")) return json(res, 200, { kinds: [{ x402Version: 2, scheme: "exact", network: CONCORDIUM_MAINNET, extra: { feePayer: SPONSOR, prepare: "https://ccd.example/prepare" } }], extensions: [], signers: {} });
    const b = await body(req);
    if (req.url.endsWith("/prepare")) { ccd.prepare.push(b); return json(res, 200, { transaction: { header: {}, payload: {} }, ticket: "the-ticket", expiry: 1, memo: "x402:abc" }); }
    const sub = b.paymentPayload && b.paymentPayload.payload && b.paymentPayload.payload.submittedTransaction;
    const ok = sub && sub.hash === HASH && sub.ticket === "the-ticket";
    if (req.url.endsWith("/verify")) { ccd.verify.push(b); return json(res, 200, ok ? { isValid: true, payer: BUYER } : { isValid: false, invalidReason: "invalid_payload" }); }
    ccd.settle.push(b);
    return json(res, 200, ok ? { success: true, transaction: HASH, network: CONCORDIUM_MAINNET, payer: BUYER } : { success: false, errorReason: "invalid_payload" });
  });

  // Concordium's wallet proxy: the chain parameters, with the CCD/euro rate of 12 Nov 2026 (about 352.5 CCD per euro).
  const walletProxy = await listen((req, res) => (req.url === "/v0/chainParameters" ? json(res, 200, { microGTUPerEuro: { denominator: 35769558433, numerator: 12608753779068010496 } }) : json(res, 404, {})));

  // Binance stub: node-fetch is only used for market data here.
  const candles = (limit) => Array.from({ length: limit }, (_, i) => { const c = 100 + i + (i * i) / 100; return [0, "0", String(c + 1), String(c - 1), String(c), "10"]; });
  const exchangeInfo = { symbols: ["BTCUSDT", "ETHUSDT"].map((symbol) => ({ symbol, status: "TRADING" })) };
  const nodeFetchPath = require.resolve("node-fetch");
  require.cache[nodeFetchPath] = {
    id: nodeFetchPath, filename: nodeFetchPath, loaded: true,
    exports: async (url, init) => {
      if (!String(url).includes("api.binance.us")) return fetch(url, init);
      if (String(url).endsWith("/exchangeInfo")) return { ok: true, status: 200, json: async () => exchangeInfo };
      return { ok: true, status: 200, json: async () => candles(Number(new URL(String(url)).searchParams.get("limit")) || 500) };
    },
  };
  Object.assign(process.env, {
    MARKET_FALLBACKS: "",
    FACILITATOR_URL: `http://127.0.0.1:${main.address().port}`,
    AGENT_PAYOUT_WALLET: "0x000000000000000000000000000000000000dEaD",
    XRPL_PAY_TO: "off",
    WATCH_STORE: "memory",
    WATCH_DELIVERY: "off",
    TELEGRAM_BOT_TOKEN: "123456789:AAH" + "x".repeat(32),
    TELEGRAM_BOT_USERNAME: "FizzlIchimokuBot",
    CONCORDIUM_PAY_TO: OWNER,
    CONCORDIUM_FACILITATOR_URL: `http://127.0.0.1:${ccdFacilitator.address().port}/`,
    WALLETCONNECT_PROJECT_ID: WC_ID,
    CONCORDIUM_CCD: "on",
    CONCORDIUM_WALLET_PROXY: `http://127.0.0.1:${walletProxy.address().port}`,
  });
  if (!process.env.DEBUG_TESTS) for (const level of ["log", "warn"]) console[level] = () => {};
  const app = require(path.join(ROOT, "app.js"));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => { for (const s of servers) s.close(); setTimeout(() => process.exit(0), 50).unref(); });

const decode = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));
const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const ALERT = "/alert?pair=eth-usdt&interval=4h&on=bearish";
const onCcd = (required) => required.accepts.filter((a) => a.network === CONCORDIUM_MAINNET);

test("402 of GET /alert and POST /watch: CCD right after USDR, the same payee, sponsor and /prepare", async () => {
  const required = decode((await fetch(`${baseUrl}${ALERT}`, { headers: { accept: "application/json" } })).headers.get("payment-required"));
  assert.deepEqual(onCcd(required).map((a) => [a.asset, a.amount]), [["USDR", "50000"], ["CCD", "16000000"]], "$0.05: 15.9 CCD, rounded up to 16");
  const c = onCcd(required)[1];
  assert.deepEqual([c.payTo, c.extra.feePayer, c.extra.prepare, c.extra.decimals], [OWNER, SPONSOR, "https://ccd.example/prepare", 6]);
  assert.equal(required.accepts[0].network, BASE, "Base stays first");
  const watch = await fetch(`${baseUrl}/watch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pair: "BTC-USDT", interval: "1h", telegram: true }) });
  assert.deepEqual(onCcd(decode(watch.headers.get("payment-required"))).map((a) => a.asset), ["USDR", "CCD"]);
  const health = await (await fetch(`${baseUrl}/`, { headers: { accept: "application/json" } })).json();
  assert.deepEqual(health.payment.concordium.assets, ["USDR", "CCD"]);
});

test("paid in CCD with a submitted transaction: settled for the CCD option; the usage log counts it in dollars", async () => {
  const url = `${baseUrl}${ALERT}`;
  const required = decode((await fetch(url, { headers: { accept: "application/json" } })).headers.get("payment-required"));
  const accepted = onCcd(required)[1];
  const header = encode({ x402Version: 2, resource: required.resource, accepted, payload: { submittedTransaction: { hash: HASH, ticket: "the-ticket" } } });
  const paid = await fetch(`${url}&format=html`, { headers: { accept: "text/html", "payment-signature": header } });
  assert.equal(paid.status, 200, (await paid.text()).slice(0, 300));
  assert.deepEqual([ccd.settle.at(-1).paymentRequirements.asset, ccd.settle.at(-1).paymentRequirements.amount], ["CCD", "16000000"]);
  const usd = usdOf({ network: CONCORDIUM_MAINNET, asset: "CCD", amount: "16000000" });
  assert.ok(usd > 0.05 && usd < 0.051, String(usd));
  assert.equal(usdOf({ network: CONCORDIUM_MAINNET, asset: "EURR", amount: "50000" }), null, "another token is still not dollars");
});

test("GET /alert/concordium names USDR or CCD; POST /concordium/prepare takes the CCD option only at today's amount", async () => {
  const html = await (await fetch(`${baseUrl}/alert/concordium?pair=eth-usdt&interval=4h&on=bearish`, { headers: { accept: "text/html" } })).text();
  assert.match(html, />\$0\.05 in USDR or CCD</);
  assert.match(html, /paid in USDR or CCD on Concordium/);
  assert.ok(!/__[A-Z_]+__/.test(html), "every placeholder filled");
  const required = decode((await fetch(`${baseUrl}${ALERT}`, { headers: { accept: "application/json" } })).headers.get("payment-required"));
  const c = onCcd(required)[1];
  const prepare = (paymentRequirements) => fetch(`${baseUrl}/concordium/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentRequirements, sender: BUYER }) });
  const before = ccd.prepare.length;
  assert.equal((await prepare(c)).status, 200);
  assert.equal(ccd.prepare.at(-1).paymentRequirements.asset, "CCD");
  for (const bad of [{ ...c, amount: "50000" }, { ...c, amount: "1" }, { ...c, payTo: SPONSOR }]) assert.equal((await prepare(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  assert.equal(ccd.prepare.length, before + 1, "nothing else reached the facilitator");
});

test("homepage: the Concordium button names USDR or CCD", async () => {
  const html = await (await fetch(`${baseUrl}/`, { headers: { accept: "text/html" } })).text();
  assert.match(html, /formaction="\/alert\/concordium">Pay with Concordium \(USDR or CCD\)/);
});
