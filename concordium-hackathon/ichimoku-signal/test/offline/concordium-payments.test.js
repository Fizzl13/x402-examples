// The signal alert paid in USDR on Concordium mainnet (concordium-pay.js): the option in the 402 of POST /watch and
// GET /alert (with the facilitator's sponsor and sponsor-first endpoint), a payment with a submitted transaction
// settled by the Concordium facilitator, the browser page at GET /alert/concordium and the homepage button. Off unless
// CONCORDIUM_PAY_TO and CONCORDIUM_FACILITATOR_URL are set.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { atomic6, concordiumAccept, ExactConcordiumScheme, CONCORDIUM_MAINNET } = require("../../concordium-pay");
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

test("the option: $0.05 as 50000 USDR (6 decimals) to the configured account; none under $0.05 or unconfigured", () => {
  const env = { CONCORDIUM_PAY_TO: OWNER, CONCORDIUM_FACILITATOR_URL: "https://ccd.example" };
  assert.deepEqual(concordiumAccept("$0.05", env), [{ scheme: "exact", price: { amount: "50000", asset: "USDR", extra: { decimals: 6 } }, network: CONCORDIUM_MAINNET, payTo: OWNER, maxTimeoutSeconds: 120 }]);
  assert.deepEqual(concordiumAccept("$0.02", env), [], "the sponsor's fee would be too large a share");
  assert.deepEqual(concordiumAccept("$0.05", { CONCORDIUM_PAY_TO: OWNER }), [], "no facilitator, no option");
  assert.deepEqual(concordiumAccept("$0.05", { ...env, CONCORDIUM_PAY_TO: "nope" }), []);
  assert.equal(atomic6("$0.25"), "250000");
  assert.equal(usdOf({ network: CONCORDIUM_MAINNET, asset: "USDR", amount: "50000" }), 0.05, "the usage log counts it in dollars");
  assert.equal(usdOf({ network: CONCORDIUM_MAINNET, asset: "CCD", amount: "50000" }), null, "CCD is not dollars");
});

test("the scheme copies the sponsor and an https /prepare from the facilitator, nothing else", async () => {
  const s = new ExactConcordiumScheme();
  const r = await s.enhancePaymentRequirements({ extra: { decimals: 6 } }, { extra: { feePayer: SPONSOR, prepare: "https://ccd.example/prepare" } });
  assert.deepEqual(r.extra, { decimals: 6, feePayer: SPONSOR, prepare: "https://ccd.example/prepare" });
  assert.deepEqual((await s.enhancePaymentRequirements({ extra: {} }, { extra: { feePayer: "x", prepare: "http://ccd.example/prepare" } })).extra, {});
  await assert.rejects(s.parsePrice("$0.05", CONCORDIUM_MAINNET), /asset amount/);
});

test("402 of GET /alert and POST /watch: USDR on Concordium next to the other networks, with sponsor and /prepare", async () => {
  const alert = await fetch(`${baseUrl}/alert?pair=eth-usdt&interval=4h&on=bearish`, { headers: { accept: "application/json" } });
  assert.equal(alert.status, 402);
  const required = decode(alert.headers.get("payment-required"));
  const c = required.accepts.find((a) => a.network === CONCORDIUM_MAINNET);
  assert.ok(c, JSON.stringify(required.accepts.map((a) => a.network)));
  assert.deepEqual([c.amount, c.asset, c.payTo, c.extra.feePayer, c.extra.prepare, c.extra.decimals], ["50000", "USDR", OWNER, SPONSOR, "https://ccd.example/prepare", 6]);
  assert.equal(required.accepts[0].network, BASE, "Base stays first");
  const watch = await fetch(`${baseUrl}/watch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pair: "BTC-USDT", interval: "1h", telegram: true }) });
  assert.equal(watch.status, 402);
  assert.ok(decode(watch.headers.get("payment-required")).accepts.some((a) => a.network === CONCORDIUM_MAINNET));
  const signal = await fetch(`${baseUrl}/signal/BTC-USDT`, { headers: { accept: "application/json" } });
  assert.equal(signal.status, 402);
  assert.ok(!decode(signal.headers.get("payment-required")).accepts.some((a) => a.network === CONCORDIUM_MAINNET), "the $0.02 signal stays off Concordium");
  const page = await fetch(`${baseUrl}/alert?pair=eth-usdt&interval=4h`, { headers: { accept: "text/html", "user-agent": "Mozilla/5.0" } });
  assert.equal(page.status, 402);
  assert.match(await page.text(), /<html/i, "the browser wallet page still works with the Concordium option in the 402");
  const health = await (await fetch(`${baseUrl}/`, { headers: { accept: "application/json" } })).json();
  assert.equal(health.payment.concordium.browser, "GET /alert/concordium");
});

test("paid with a submitted transaction: the facilitator verifies and settles it once, the buyer gets the alert page", async () => {
  const url = `${baseUrl}/alert?pair=eth-usdt&interval=4h&on=bearish`;
  const required = decode((await fetch(url, { headers: { accept: "application/json" } })).headers.get("payment-required"));
  const accepted = required.accepts.find((a) => a.network === CONCORDIUM_MAINNET);
  const header = encode({ x402Version: 2, resource: required.resource, accepted, payload: { submittedTransaction: { hash: HASH, ticket: "the-ticket" } } });
  const paid = await fetch(`${url}&format=html`, { headers: { accept: "text/html", "payment-signature": header } });
  const html = await paid.text();
  assert.equal(paid.status, 200, html.slice(0, 300));
  assert.match(html, /href="https:\/\/t\.me\/FizzlIchimokuBot\?start=[0-9a-f]{20}"/);
  assert.match(html, /ETH-USDT · 4h/);
  assert.equal(ccd.settle.length, 1);
  assert.deepEqual(ccd.settle[0].paymentRequirements.payTo, OWNER);
  const wrong = encode({ x402Version: 2, resource: required.resource, accepted, payload: { submittedTransaction: { hash: HASH, ticket: "guessed" } } });
  const refused = await fetch(`${url}&format=html`, { headers: { accept: "text/html", "payment-signature": wrong } });
  assert.notEqual(refused.status, 200, "a hash without its ticket buys nothing");
  assert.equal(ccd.settle.length, 1);
});

test("GET /alert/concordium: the pay page with both wallets, the alert URL only JSON-encoded; bad input refused", async () => {
  const res = await fetch(`${baseUrl}/alert/concordium?pair=eth-usdt&interval=4h&on=bearish`, { headers: { accept: "text/html" } });
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("x-robots-tag"), /noindex/);
  assert.match(html, /Pay with the Concordium app/);
  assert.match(html, /Pay with Concordium Wallet for Web/);
  assert.match(html, /ETH-USDT · 4h · 7 days/);
  assert.match(html, />0\.05 USDR</);
  const config = JSON.parse(html.match(/const CONFIG = (\{.*?\});/)[1]);
  assert.deepEqual(config, { alert: "/alert?pair=eth-usdt&interval=4h&on=bearish", walletConnect: WC_ID, price: "0.05" });
  assert.ok(!/__[A-Z]+__/.test(html), "every placeholder filled");
  const bad = await fetch(`${baseUrl}/alert/concordium?pair=%3Cscript%3E`, { headers: { accept: "text/html", "user-agent": "Mozilla/5.0" } });
  assert.equal(bad.status, 400);
  assert.ok(!(await bad.text()).includes("<script>alert"), "nothing of the bad pair is echoed as HTML");
  for (const [p, name] of [["/concordium/sdk.js", "ConcordiumSdk"], ["/concordium/wc.js", "WalletConnectSignClient"]]) {
    const js = await fetch(`${baseUrl}${p}`);
    assert.equal(js.status, 200, p);
    assert.match(js.headers.get("content-type"), /javascript/);
    assert.ok((await js.text()).includes(`window.${name}=`), p);
  }
});

test("POST /concordium/prepare: passed on to the facilitator only for the alert's own payment", async () => {
  const required = decode((await fetch(`${baseUrl}/alert?pair=eth-usdt&interval=4h`, { headers: { accept: "application/json" } })).headers.get("payment-required"));
  const req = required.accepts.find((a) => a.network === CONCORDIUM_MAINNET);
  const prepare = (paymentRequirements, sender = BUYER) => fetch(`${baseUrl}/concordium/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paymentRequirements, sender }) });
  const ok = await prepare(req);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).ticket, "the-ticket");
  assert.equal(ccd.prepare.length, 1);
  assert.deepEqual([ccd.prepare[0].sender, ccd.prepare[0].paymentRequirements.payTo], [BUYER, OWNER]);
  for (const bad of [{ ...req, payTo: SPONSOR }, { ...req, amount: "1" }, { ...req, asset: "CCD" }, { ...req, network: "ccd:4221332d34e1694168c2a0c0b3fd0f27" }]) {
    assert.equal((await prepare(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  }
  assert.equal((await prepare(req, "not-an-account")).status, 400);
  assert.equal(ccd.prepare.length, 1, "nothing else reached the facilitator");
});

test("homepage and /telegram-alerts: a second button that opens the Concordium page with the form's choices", async () => {
  for (const p of ["/", "/telegram-alerts"]) {
    const html = await (await fetch(`${baseUrl}${p}`, { headers: { accept: "text/html" } })).text();
    assert.match(html, /formaction="\/alert\/concordium">Pay with Concordium \(USDR\)/, p);
    assert.ok(!html.includes("CCD_BUY"), p);
  }
});

test("off: no Concordium option, page, scripts or button without CONCORDIUM_PAY_TO and the facilitator", () => {
  const out = execFileSync(process.execPath, ["-e", [
    'const http = require("http"); const app = require("./app");',
    'const s = app.listen(0, "127.0.0.1", async () => { const u = `http://127.0.0.1:${s.address().port}`;',
    'const r = await Promise.all(["/alert/concordium?pair=BTC-USDT", "/concordium/sdk.js"].map((p) => fetch(u + p).then((x) => x.status)));',
    'const home = await (await fetch(u + "/", { headers: { accept: "text/html" } })).text();',
    'const info = require("./signal-route").paymentInfo;',
    'console.log(JSON.stringify({ r, button: home.includes("/alert/concordium"), concordium: info.concordium, net: info.networks.includes("' + CONCORDIUM_MAINNET + '") })); process.exit(0); });',
  ].join("\n")], { cwd: ROOT, env: { PATH: process.env.PATH, XRPL_PAY_TO: "off", AGENT_PAYOUT_WALLET: "0x000000000000000000000000000000000000dEaD", FACILITATOR_URL: "http://127.0.0.1:9", TELEGRAM_BOT_TOKEN: "123456789:AAH" + "x".repeat(32), TELEGRAM_BOT_USERNAME: "FizzlIchimokuBot", WATCH_STORE: "memory", FACILITATOR_RETRY_MS: "600000" }, encoding: "utf8" });
  const o = JSON.parse(out.trim().split("\n").pop());
  assert.deepEqual(o, { r: [404, 404], button: false, concordium: null, net: false });
});
