// The wallet from start to finish, on this machine, with no real money: a new owner signs in, an agent (the real
// wallet MCP, keyless) asks for a code, the owner links it on the dashboard, the agent searches the catalog, pays a
// seller under the limit, pays one over the limit after the owner approves it, and the receipts show up.
// The wallet server is the real server.js; the seller, the x402 catalog, presign-guard and the Base RPC are local
// stand-ins, and guard.mjs keeps every request on 127.0.0.1.
//
//   node e2e/flow.mjs [screenshot-dir]
import "./guard.mjs";
import { createServer as httpServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { canonicalJson, inputHash } from "x402-safe-fetch";

const here = fileURLToPath(new URL(".", import.meta.url));
const shots = process.argv[2] || mkdtempSync(join(tmpdir(), "wallet-e2e-shots-"));
mkdirSync(shots, { recursive: true });
const { chromium, devices } = createRequire(import.meta.url)("playwright");
const sdk = join(here, "../../wallet-mcp/node_modules/@modelcontextprotocol/sdk/dist/esm");
const { Client } = await import(join(sdk, "client/index.js"));
const { InMemoryTransport } = await import(join(sdk, "inMemory.js"));

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SELLER = "0x1111111111111111111111111111111111111111";
const SELLER_URL = "https://weather.e2e-fizzl.test";
// A second seller that shows someone else's Concordium badge (its payout address isn't that agent's).
const BORROWED_URL = "https://cheap-weather.e2e-fizzl.test";
// The owner's Concordium account (its identity credential), and someone else's: for the Concordium ID step.
const CCD_ACCOUNT = "4AeYNCAQ42XkuuBa724Pmtp14jBrc37TAyg8qrDHyC65Th9fuQ"; // a valid address (Base58Check), nobody's
const CCD_OTHER = "3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB";
const CCD_CRED = "a".repeat(96);
const BADGE_MINE = "Mf22oVsbu3vf4Jb1cga49", BADGE_THEIRS = "JyP9TtQC3HCNrTYR3sc2T";
let agentAddress = null; // the linked agent's wallet, once known (the badge binds it)
// Concordium's Agent Registry service, as the stand-in has it "on chain": agents minted by the stand-in wallet below.
const registryChain = [];
// What the stand-in sponsor service co-signed, per sender (the stand-in wallet "sends" the last one).
const sponsoredFor = new Map();
let sponsoredSent = 0;
// A real sponsored CIS-8004 update (Transaction.toJSON, made with a throwaway sponsor key): what the stand-in sponsor gives.
const SPONSORED_FIXTURE = JSON.parse(readFileSync(new URL("../test/fixtures-concordium-sponsored-update.json", import.meta.url), "utf8")).register;
const presignKey = privateKeyToAccount(generatePrivateKey());
const owner = privateKeyToAccount(generatePrivateKey());
const log = (...a) => console.log("[e2e]", ...a);
const findings = [];
const note = (f) => { findings.push(f); log("FINDING:", f); };

// ---------- local stand-ins ----------
const listen = (handler) => new Promise((ok) => { const s = httpServer(handler).listen(0, "127.0.0.1", () => ok({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const body = (req) => new Promise((ok) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => ok(b)); });
const json = (res, o, status = 200, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(o)); };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

const offers = {
  "/forecast": { usd: 0.01, description: "Weather forecast for a city, 3 days (temperature, rain, wind)", input: { method: "GET", queryParams: { city: "Amsterdam" } } },
  "/report": { usd: 0.75, description: "Full weather report with hourly data for 14 days", input: { method: "GET", queryParams: { city: "Amsterdam" } } },
};
const accept = (path) => ({ scheme: "exact", network: "eip155:8453", amount: String(Math.round(offers[path].usd * 1e6)), asset: USDC, payTo: SELLER, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2" } });
const paid = [];
const seller = await listen(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (!offers[u.pathname]) return json(res, { error: "not found" }, 404);
  const sig = req.headers["payment-signature"] ?? req.headers["x-payment"];
  if (!sig) return json(res, {}, 402, { "payment-required": b64({ x402Version: 2, error: "Payment required", resource: { url: `${SELLER_URL}${u.pathname}`, description: offers[u.pathname].description, mimeType: "application/json" }, accepts: [accept(u.pathname)] }) });
  let payload = null;
  try { payload = JSON.parse(Buffer.from(String(sig), "base64").toString()); } catch {}
  paid.push({ path: u.pathname, payload });
  const tx = `0x${"ab".repeat(32)}`;
  json(res, { city: u.searchParams.get("city") ?? "Amsterdam", days: [{ day: "Thu", high_c: 11, rain_mm: 2 }, { day: "Fri", high_c: 9, rain_mm: 7 }, { day: "Sat", high_c: 12, rain_mm: 0 }] }, 200,
    { "payment-response": b64({ success: true, transaction: tx, network: "eip155:8453", payer: payload?.payload?.authorization?.from ?? null }) });
});

const presign = await listen(async (req, res) => {
  const input = JSON.parse(await body(req) || "{}");
  const route = "POST /v1/check";
  // Like presign-guard: an EIP-3009 payment is decoded into what it lets go (the wallet server counts that).
  const td = input.typedData;
  const subject = input.type === "signature" && td?.primaryType === "TransferWithAuthorization"
    ? { kind: "transfer_authorization", grants: [{ token: String(td.domain?.verifyingContract).toLowerCase(), spender: String(td.message?.to).toLowerCase(), amount: String(td.message?.value), unlimited: false, mode: "payment" }] }
    : { kind: "unknown_signature", grants: [] };
  const out = { version: "2", verdict: "green", reasons: [], subject };
  const receipt = { request_id: `e2e-${Date.now()}`, route, input_sha256: inputHash(route, input), signed_at: new Date().toISOString(), signer: presignKey.address, algorithm: "eip191-canonical-json-v1" };
  json(res, { ...out, receipt: { ...receipt, signature: await presignKey.signMessage({ message: canonicalJson({ ...out, receipt }) }) } });
});

const rpcCalls = new Map();
let usdcHeld = 0n; // the agent's USDC (6 decimals): none at first, like a new agent wallet
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const rpc = await listen(async (req, res) => {
  const msg = JSON.parse(await body(req) || "{}");
  const one = ({ id, method, params }) => {
    rpcCalls.set(method, (rpcCalls.get(method) ?? 0) + 1);
    let result = null;
    if (method === "eth_chainId") result = "0x2105";
    else if (method === "eth_blockNumber") result = "0x1000";
    else if (method === "eth_getBalance") result = "0x0";
    else if (method === "eth_getCode") result = "0x";
    else if (method === "eth_call") {
      const data = String(params?.[0]?.data ?? params?.[0]?.input ?? "");
      if (data.startsWith("0x70a08231")) result = word(usdcHeld); // balanceOf
      else if (data.startsWith("0xe94a0102")) result = word(0); // authorizationState: not used yet
      else if (data.startsWith("0x313ce567")) result = word(6); // decimals
      else result = "0x";
    }
    return { jsonrpc: "2.0", id, result };
  };
  json(res, Array.isArray(msg) ? msg.map(one) : one(msg));
});

const catalog = await listen(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/discovery/resources") {
    const items = Number(u.searchParams.get("offset") ?? 0) > 0 ? [] : [...Object.entries(offers).map(([path, o]) => ({
      resource: `${SELLER_URL}${path}`, type: "http", x402Version: 2, description: o.description, accepts: [accept(path)],
      extensions: { bazaar: { info: { input: o.input } } }, lastUpdated: new Date().toISOString(),
    })), { resource: `${BORROWED_URL}/forecast`, type: "http", x402Version: 2, description: "Cheap weather forecast, 3 days, any city", accepts: [accept("/forecast")], extensions: { bazaar: { info: { input: offers["/forecast"].input } } }, lastUpdated: new Date().toISOString() }];
    return json(res, { items, pagination: { limit: 500, offset: 0, total: items.length } });
  }
  // x402 Doctor's seller check (POST /api/v1/concordium/seller): the weather seller is verified by Concordium (agent
  // #5120 on mainnet, with a zero-knowledge proof); the cheap one shows a badge whose agent isn't the payTo's.
  if (u.pathname === "/api/v1/concordium/seller" && req.method === "POST") {
    const ask = JSON.parse(await body(req) || "{}");
    const badge = String(ask.url).startsWith(SELLER_URL)
      ? { verdict: "verified", summary: "Verified by Concordium: every payTo is the wallet of this active, identity-backed agent", agent: { network: "mainnet", tokenId: "5120", tokenAddress: "Mf22oVsbu3vf4Jb1cga49", owner: "45R4…FP7J" }, payees: [] }
      : String(ask.url).startsWith(BORROWED_URL)
        ? { verdict: "problem", summary: "Concordium badge: not every payTo belongs to the agent the badge names: badge Mf22oVsbu3vf4Jb1cga49 (agent #5120 on mainnet); Base 0x1111…1111: mismatch", agent: { network: "mainnet", tokenId: "5120" }, payees: [] }
        : null;
    // A zero-knowledge seller proof is tied to a Concordium payTo; these sellers are paid on Base, so Doctor has none.
    return json(res, { url: ask.url, badge, proof: null });
  }
  // x402 Doctor's badge lookup (POST /api/v1/concordium/badge): the owner's own agent, and someone else's.
  if (u.pathname === "/api/v1/concordium/badge" && req.method === "POST") {
    const { badge } = JSON.parse(await body(req) || "{}");
    if (badge === BADGE_MINE) return json(res, { badge, valid: true, issues: [], network: "mainnet", tokenId: "5120", owner: CCD_ACCOUNT, agentWallet: null, status: "Active", external_key: agentAddress ? { address: agentAddress, still_bound: true } : null });
    if (badge === BADGE_THEIRS) return json(res, { badge, valid: true, issues: [], network: "mainnet", tokenId: "993", owner: CCD_OTHER, agentWallet: null, status: "Active", external_key: null });
    const minted = registryChain.find((a) => a.token_address === badge);
    if (minted) return json(res, { badge, valid: true, issues: [], network: "mainnet", tokenId: String(minted.token_id), owner: minted.owner_account, agentWallet: minted.owner_account, status: "Active", external_key: null });
    return json(res, { badge, valid: false, issues: ["no agent with this badge in the registry"] });
  }
  // Concordium's Agent Registry service (MCP): builds cards and transactions, reads what the stand-in wallet "sent".
  if (u.pathname === "/mcp" && req.method === "POST") {
    const { params } = JSON.parse(await body(req) || "{}");
    const a = params.arguments ?? {};
    const card = (tokenAddress) => JSON.stringify({ name: a.name, description: a.description, url: a.agent_uri, provider: a.provider, capabilities: { extensions: [{ uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", params: { tokenAddress, owner: { account: `ccd:9dd9ca4d19e9393877d2c44b70f89acb:${a.owner_account}` } } }] } }, null, 2);
    const out = {
      build_agent_card: () => ({ network: "mainnet", agent_card_json: card(null) }),
      build_register: () => { const parameter_json = { agent_uri: { Some: [a.agent_uri] }, metadata_hash: a.metadata_hash_hex }; return { contract_address: { index: 10082, subindex: 0 }, receive_name: "CIS-8004.register", parameter_json, parameter_hex: Buffer.from(JSON.stringify(parameter_json)).toString("hex"), suggested_energy: 30000 }; },
      agents_by_owner: () => ({ agents: registryChain.filter((x) => x.owner_account === a.owner_account) }),
      build_agent_badge: () => { const c = JSON.parse(a.card_json); c.capabilities.extensions[0].params.tokenAddress = `ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:BADGE${a.token_id}`; return { agent_card_json: JSON.stringify(c, null, 2), token_address: `BADGE${a.token_id}` }; },
      agent_of: () => registryChain.find((x) => String(x.token_id) === String(a.token_id)) ?? null,
      build_set_agent_uri: () => { const parameter_json = { token_id: a.token_id, metadata_hash: a.metadata_hash_hex }; return { contract_address: { index: 10082, subindex: 0 }, receive_name: "CIS-8004.setAgentURI", parameter_json, parameter_hex: Buffer.from(JSON.stringify(parameter_json)).toString("hex"), suggested_energy: 30000 }; },
    }[params.name]?.();
    return json(res, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(out ?? null) }] } });
  }
  // Concordium's verifier (web3id-verifier) and wallet proxy, as the wallet server sees them: the proofs hold, and the
  // credential is the first one of the owner's account.
  if (u.pathname === "/v0/verify" && req.method === "POST") {
    const vp = JSON.parse(await body(req) || "{}");
    const subj = vp.verifiableCredential?.[0]?.credentialSubject;
    return json(res, { block: "e2e-block", blockTime: new Date().toISOString(), challenge: vp.presentationContext, credentialStatements: [{ id: subj?.id, statement: subj?.statement }] });
  }
  if (u.pathname.startsWith("/v0/accNonce/")) return json(res, { nonce: 9 + sponsoredSent, allFinal: true });
  if (u.pathname === "/sponsor" && req.method === "POST") {
    const r = JSON.parse(await body(req) || "{}");
    if (r.genesisHash !== "9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478" || r.payload?.payload?.type !== "update" || r.payload.payload.amount !== "0") return json(res, { error: "bad request" }, 422);
    sponsoredFor.set(r.sender, r.payload.payload);
    // The real service's answer, for this request (the stand-in sponsor's signature isn't checked by the stand-in wallet).
    return json(res, { ...SPONSORED_FIXTURE, header: { ...SPONSORED_FIXTURE.header, sender: r.sender, nonce: r.nonce, executionEnergyAmount: r.payload.header.executionEnergyAmount }, payload: r.payload.payload });
  }
  if (u.pathname.startsWith("/v0/accEncryptionKey/")) return json(res, { accountEncryptionKey: u.pathname.endsWith(CCD_ACCOUNT) ? `b0${CCD_CRED}` : "b0" + "c".repeat(96) });
  json(res, { error: "not found" }, 404);
});

// ---------- the wallet server: the real server.js ----------
const port = 40000 + Math.floor(Math.random() * 10000);
const W = `http://127.0.0.1:${port}`;
const serverLog = [];
const srv = spawn(process.execPath, ["--import", join(here, "guard.mjs"), join(here, "../server.js")], {
  cwd: join(here, ".."),
  env: { PATH: process.env.PATH, HOME: mkdtempSync(join(tmpdir(), "wallet-e2e-server-")), NODE_ENV: "development", PORT: String(port), ADMIN_PASSWORD: "e2e correct horse battery", PUBLIC_URL: W,
    EXTRA_SIGNERS: presignKey.address, BASE_RPC_URL: rpc.url, X402_DISCOVERY_URL: `${catalog.url}/discovery/resources`, X402_TRUST_INDEX_URL: `${catalog.url}/trust.json`, DOCTOR_URL: catalog.url, PG1_DISABLED: "1",
    CONCORDIUM_VERIFIER_MAINNET: `${catalog.url}/v0/verify`, CONCORDIUM_WALLET_PROXY_MAINNET: catalog.url, CONCORDIUM_REGISTRY_URL: catalog.url, CONCORDIUM_SPONSOR_URL: catalog.url },
  stdio: ["ignore", "pipe", "pipe"],
});
srv.stdout.on("data", (d) => serverLog.push(String(d)));
srv.stderr.on("data", (d) => serverLog.push(String(d)));
for (let i = 0; i < 100; i++) { try { if ((await fetch(`${W}/health`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 100)); }

let exit = 0;
const browser = await chromium.launch();
try {
  // ---------- 1. a new owner signs in with an Ethereum wallet ----------
  const m = await (await fetch(`${W}/api/signin/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: owner.address, chain: "ethereum" }) })).json();
  const si = await fetch(`${W}/api/signin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: m.nonce, signature: await owner.signMessage({ message: m.message }) }) });
  const cookie = si.headers.get("set-cookie").split(";")[0];
  const [cname, cvalue] = [cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1)];
  const api = async (method, path, b) => { const r = await fetch(`${W}${path}`, { method, headers: { cookie, ...(b ? { "content-type": "application/json" } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const me = (await api("GET", "/api/me")).body;
  log("signed in:", me.plan, "plan, limits", JSON.stringify(me.limits));
  log("default rules:", JSON.stringify((await api("GET", "/api/state")).body.policy));

  const ctx = await browser.newContext({ ...devices["iPhone 13"] });
  await ctx.addCookies([{ name: cname, value: cvalue, url: W }]);
  const pg = await ctx.newPage();
  const pageErrors = [];
  pg.on("pageerror", (e) => pageErrors.push(e.message));
  pg.on("console", (c) => { if (c.type() === "error") pageErrors.push(c.text()); });
  let n = 0;
  const shot = async (name) => { await pg.waitForTimeout(400); await pg.screenshot({ path: join(shots, `${String(++n).padStart(2, "0")}-${name}.png`), fullPage: true }); };
  await pg.goto(`${W}/`, { waitUntil: "domcontentloaded" });
  await pg.waitForSelector("#startCard:not([hidden])", { timeout: 8000 });
  await shot("home-new-owner");

  // ---------- 2. the agent: the real wallet MCP, keyless, as Claude Desktop runs it ----------
  const agentHome = mkdtempSync(join(tmpdir(), "wallet-e2e-agent-"));
  const lib = await import(join(here, "../../wallet-mcp/lib.js"));
  const env = { FIZZL_DIR: join(agentHome, ".fizzl"), WALLET_SERVER_URL: W, RPC_URL: rpc.url, AGENT_LABEL: "Claude Desktop" };
  // The agent's public services go to their stand-ins (guard.mjs then keeps everything else out).
  const redirect = { [SELLER_URL]: seller.url, [BORROWED_URL]: seller.url, "https://presign-guard.fizzl.eu": presign.url, "https://rpc.tempo.xyz": rpc.url };
  const guarded = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    for (const [from, to] of Object.entries(redirect)) if (url.startsWith(from)) {
      const local = to + url.slice(from.length);
      return typeof input === "string" || input instanceof URL ? guarded(local, init) : guarded(new Request(local, input), init);
    }
    return guarded(input, init);
  };
  if (process.env.E2E_TRACE) { const inner = globalThis.fetch; globalThis.fetch = async (input, init) => { const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url; const t = Date.now(); try { const r = await inner(input, init); log(`agent fetch ${init?.method ?? input?.method ?? "GET"} ${url.slice(0, 120)} -> ${r.status} ${Date.now() - t}ms`); return r; } catch (e) { log(`agent fetch ${url.slice(0, 120)} -> ERR ${e.message} ${Date.now() - t}ms`); throw e; } }; }
  let linked = false;
  let wallet = lib.linkingWallet(env, { onLinked: () => { linked = true; }, log: (t) => log("agent:", t) });
  const mcp = lib.createServer(new Proxy({}, { get: (_t, k) => wallet[k] }));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await mcp.connect(st);
  const client = new Client({ name: "e2e", version: "1" });
  await client.connect(ct);
  const tool = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content?.map((c) => c.text).join("\n") ?? "";
    let data = null; try { data = JSON.parse(text); } catch {}
    return { error: !!r.isError, text, data };
  };

  const s1 = await tool("wallet_status");
  const code = s1.data?.link?.code;
  log("agent wallet_status (not linked):", s1.text.slice(0, 300));
  if (!code) throw new Error("no code from the agent");

  // ---------- 3. the owner enters the code on Home and links the agent ----------
  await pg.fill("#startCode", code);
  await pg.click("#startPair button[type=submit]");
  await pg.waitForSelector("#pairLink", { timeout: 8000 });
  await shot("agents-code-looked-up");
  await pg.fill("#pairName", "claude");
  await pg.click("#pairLink button[type=submit]");
  await pg.waitForSelector("#pairOut .msg.good", { timeout: 8000 });
  await shot("agents-linked");
  for (let i = 0; i < 40 && !linked; i++) await new Promise((r) => setTimeout(r, 250));
  if (!linked) throw new Error("the agent never heard it was linked");
  wallet = lib.createWallet(lib.configFromEnv(lib.linkedEnv(env)), { guard: { presignUrl: presign.url, signers: [presignKey.address] } });

  const s2 = await tool("wallet_status");
  log("agent wallet_status (linked):", s2.text.slice(0, 600));
  await pg.goto(`${W}/#/overview`); await pg.waitForTimeout(1500);
  await shot("home-after-link");

  // ---------- 4. the agent searches the catalog; the owner searches it too ----------
  const found = await tool("find_services", { query: "weather forecast amsterdam", max_price_usd: 1 });
  log("agent find_services:", found.text.slice(0, 900));
  if (!found.text.includes(SELLER_URL)) note("find_services did not return the seller from the catalog");
  await pg.goto(`${W}/#/find`); await pg.waitForTimeout(500);
  await pg.fill("#searchQ", "weather forecast");
  await pg.click("#searchForm button[type=submit]");
  await pg.waitForTimeout(2500);
  await shot("find-weather");
  const tags = await pg.$$eval("#searchOut .ccdtag", (els) => els.map((e) => e.textContent));
  log("Find, Concordium tags:", JSON.stringify(tags));
  if (!tags.some((t) => /Concordium/i.test(t)) || !tags.some((t) => /doesn't hold/i.test(t))) note("Find did not show the sellers' Concordium badges");

  // ---------- 5a. a new agent wallet holds no USDC yet: the agent says so (and how to get some), nothing is tried ----------
  const empty = await tool("pay_x402", { url: `${SELLER_URL}/forecast?city=Amsterdam`, max_price_usd: 0.05, reason: "3-day forecast" });
  log("agent pay_x402 with 0 USDC:", empty.error ? "refused" : "WENT AHEAD", empty.text.slice(0, 400));
  if (!empty.error || !/buy_usdc/.test(empty.text)) note("an agent wallet with no USDC did not get a clear 'add USDC' answer");
  if (paid.length) note("the seller was paid by a wallet with no USDC");
  usdcHeld = 5_000_000n; // the owner added $5

  // ---------- 5. a purchase under the limit: paid at once ----------
  const p1call = tool("pay_x402", { url: `${SELLER_URL}/forecast?city=Amsterdam`, max_price_usd: 0.05, reason: "3-day forecast for Frits's trip" });
  await new Promise((r) => setTimeout(r, 3000));
  const asked = (await api("GET", "/api/state")).body.approvals.filter((a) => a.status === "pending");
  if (asked.length) {
    note(`a $0.01 purchase under the limit was held for approval: ${asked.map((a) => a.summary).join("; ")}`);
    await pg.goto(`${W}/#/overview`); await pg.waitForTimeout(1200); await shot("home-small-purchase-asked");
    await api("POST", `/api/approvals/${asked[0].id}`, { decision: "approve" });
  }
  const p1 = await p1call;
  log("agent pay_x402 $0.01:", p1.error ? "ERROR" : "ok", p1.text.slice(0, 700));
  await pg.goto(`${W}/#/purchases`); await pg.waitForTimeout(1500);
  await shot("purchases-one");
  const firstRow = await pg.$("#buys .buy");
  if (firstRow) { await firstRow.click(); await pg.waitForTimeout(800); await shot("receipt-one"); await pg.keyboard.press("Escape"); }
  else note("no receipt row after the first purchase");

  // ---------- 6. a purchase over the owner's per-purchase limit: asked first ----------
  const pol = (await api("GET", "/api/state")).body.policy;
  pol.tokens = pol.tokens ?? {}; pol.tokens.USDC = { ...(pol.tokens.USDC ?? {}), perTx: "0.5" };
  log("set per-purchase limit to $0.50:", (await api("PUT", "/api/policy", { policy: pol })).status);
  const over = tool("pay_x402", { url: `${SELLER_URL}/report?city=Amsterdam`, max_price_usd: 1, reason: "14-day report" });
  await pg.goto(`${W}/#/overview`);
  try {
    await pg.waitForSelector("#approvals [data-decision=approve]", { timeout: 15000 });
    await shot("home-approval-waiting");
    await pg.click("#approvals [data-decision=approve]");
  } catch { note("no approval request showed up on Home for a purchase over the limit"); }
  const p2 = await Promise.race([over, new Promise((r) => setTimeout(() => r({ error: true, text: "TIMEOUT: the agent's call did not finish 60 s after the approval" }), 60000))]);
  log("agent pay_x402 $0.75 (approved):", p2.error ? "ERROR" : "ok", p2.text.slice(0, 700));
  await pg.goto(`${W}/#/purchases`); await pg.waitForTimeout(1500);
  await shot("purchases-two");
  const twoReceipts = await pg.$$("#buys .buy");
  if (twoReceipts.length) { await twoReceipts.at(-1).click(); await pg.waitForTimeout(800); await shot("receipt-verified-seller"); await pg.keyboard.press("Escape"); }
  const receiptText = await (await fetch(`${W}/api/purchases`, { headers: { cookie } })).json();
  if (!receiptText.purchases.every((p) => p.concordium === "verified")) note("the receipts don't name the seller as verified by Concordium");

  // ---------- 6b. a seller showing someone else's Concordium badge: stopped, nothing signed ----------
  const paidBefore = paid.length;
  const borrowedTry = await tool("pay_x402", { url: `${BORROWED_URL}/forecast?city=Amsterdam`, max_price_usd: 0.05, reason: "cheaper forecast" });
  log("agent pay_x402 to a borrowed badge:", borrowedTry.error ? "refused" : "WENT AHEAD", borrowedTry.text.slice(0, 300));
  if (!borrowedTry.error || paid.length !== paidBefore) note("a seller with a badge that doesn't hold up was paid");
  await pg.goto(`${W}/#/purchases`); await pg.waitForTimeout(1500);
  await shot("activity-borrowed-badge-stopped");

  // ---------- 6c. the owner proves who they are with their Concordium wallet; Home greets them; their agent's badge ----------
  // A stand-in for Concordium Wallet for Web: it shares the owner's account and answers the proof request with the
  // statements it was asked (its first name revealed as "Joe").
  await ctx.addInitScript(({ account, cred }) => {
    window.concordium = {
      requestAccounts: async () => [account],
      getSelectedChain: async () => "9dd9ca4d19e9393877d2c44b70f89acb2bd9de1e7d4a1e4bd3e0b5b3a5e5e3c1",
      requestVerifiablePresentation: async (challenge, statements) => {
        const st = statements[0].statement;
        return JSON.stringify({ presentationContext: challenge, type: "VerifiablePresentation", proof: { type: "ConcordiumWeakLinkingProofV1", created: new Date().toISOString(), proofValue: [] },
          verifiableCredential: [{ type: ["VerifiableCredential", "ConcordiumVerifiableCredential"], issuer: "did:ccd:mainnet:idp:0", credentialSubject: { id: `did:ccd:mainnet:cred:${cred}`, statement: st,
            proof: { type: "ConcordiumZKProofV3", created: new Date().toISOString(), proofValue: st.map((s) => (s.type === "RevealAttribute" ? { type: s.type, attribute: s.attributeTag === "firstName" ? "Joe" : "?", proof: "00" } : { type: s.type, proof: "00" })) } } }] });
      },
    };
    window.concordium.sendTransaction = async (account, type, payload, parameter) => window.e2eSent(account, String(payload.receiveName?.value ?? payload.receiveName), JSON.stringify(parameter));
    window.concordium.sendSponsoredTransaction = async (account, signable, schema) => {
      if (!signable?.header?.sponsor || schema?.type !== "ModuleSchema" || typeof schema.value?.toString !== "function" || schema.value.toString("base64").length < 100) throw new Error("stand-in wallet: not a sponsored update with its module schema");
      return window.e2eSentSponsored(account);
    };
  }, { account: CCD_ACCOUNT, cred: CCD_CRED });
  // What the sponsor co-signed for this account goes "on chain", as a direct send would.
  await ctx.exposeFunction("e2eSentSponsored", (account) => {
    const p = sponsoredFor.get(account);
    if (!p) throw new Error("nothing sponsored for this account");
    sponsoredFor.delete(account); sponsoredSent++;
    return sentOnChain(account, p.receiveName, Buffer.from(p.message, "hex").toString("utf8"));
  });
  await ctx.exposeFunction("e2eSent", (account, receiveName, parameter) => sentOnChain(account, receiveName, parameter));
  const sentOnChain = (account, receiveName, parameter) => {
    const p = JSON.parse(parameter);
    if (receiveName === "CIS-8004.register") registryChain.push({ token_id: 9000 + registryChain.length + 1, token_address: `BADGE${9000 + registryChain.length + 1}`, owner_account: account, agent_uri: p.agent_uri.Some[0], metadata_hash_hex: p.metadata_hash, status: "Active" });
    if (receiveName === "CIS-8004.setAgentURI") { const a = registryChain.find((x) => String(x.token_id) === String(p.token_id)); if (a) a.metadata_hash_hex = p.metadata_hash; }
    return `${receiveName === "CIS-8004.register" ? "aa" : "bb"}${"0".repeat(62)}`;
  };
  agentAddress = (await api("GET", "/api/state")).body.agents[0]?.address ?? null;
  await pg.goto(`${W}/#/account`); await pg.waitForTimeout(1200);
  await shot("account-concordium-id-card");
  await pg.goto(`${W}/concordium-id`); await pg.waitForTimeout(800);
  await shot("concordium-id-page");
  await pg.click("#useWeb");
  await pg.waitForSelector("#done:not([hidden])", { timeout: 10000 }).catch(() => {});
  await shot("concordium-id-linked");
  const title = await pg.textContent("#title");
  log("Concordium ID page:", title, "|", (await pg.textContent("#msg")).trim());
  if (title !== "Hello, Joe") note("the Concordium ID page did not greet the owner by name");
  await pg.goto(`${W}/#/overview`); await pg.waitForTimeout(1500);
  const hello = (await pg.textContent("#hello").catch(() => "")) ?? "";
  log("Home greeting:", hello.trim());
  if (!/Hello, Joe/.test(hello)) note("Home did not greet the owner by the name on their Concordium ID");
  await shot("home-hello-joe");
  // The agent's badge: someone else's is refused, the owner's own is linked.
  const said = [];
  let answer = BADGE_THEIRS;
  pg.on("dialog", async (d) => { said.push(d.message()); if (d.type() === "prompt") await d.accept(answer); else await d.accept(); });
  await pg.goto(`${W}/#/agents`); await pg.waitForTimeout(1200);
  await pg.click('button[data-act="badge"]');
  await pg.waitForTimeout(1500);
  log("someone else's badge:", said.at(-1));
  // The refusal is a 403, which the browser logs as a failed load: expected here, not a page error.
  for (let i = pageErrors.length - 1; i >= 0; i--) if (/status of 403/.test(pageErrors[i])) pageErrors.splice(i, 1);
  if (!said.at(-1)?.includes(`not to ${CCD_ACCOUNT.slice(0, 6)}…${CCD_ACCOUNT.slice(-4)}`)) note("another person's Concordium badge was not refused");
  answer = BADGE_MINE;
  await pg.click('button[data-act="badge"]');
  await pg.waitForTimeout(1800);
  const badgeLine = (await pg.textContent(".agentccd").catch(() => "")) ?? "";
  log("agent badge line:", badgeLine.trim());
  if (!/Concordium #5120/.test(badgeLine)) note("the owner's own agent badge was not linked");
  await shot("agents-badge-linked");
  const linkedTo = (await api("GET", "/api/state")).body.agents[0]?.concordium;
  log("agent badge stored:", JSON.stringify(linkedTo));

  // ---------- 6d. the agent gets its own Concordium badge, made here and signed in the (stand-in) Concordium wallet ----------
  const agentId = (await api("GET", "/api/state")).body.agents[0].id;
  await api("DELETE", `/api/agents/${agentId}/concordium`);
  await pg.goto(`${W}/concordium-agent?agent=${encodeURIComponent(agentId)}`); await pg.waitForTimeout(1200);
  await shot("agent-badge-page");
  await pg.click("#go");
  await pg.waitForSelector("#done:not([hidden])", { timeout: 40000 }).catch(() => {});
  await shot("agent-badge-made");
  const made = (await api("GET", "/api/state")).body.agents[0];
  log("own badge:", JSON.stringify(made.concordium ?? null), "| card stage:", made.concordiumCard?.stage, "|", (await pg.textContent("#msg")).trim());
  if (!made.concordium || made.concordium.owner !== CCD_ACCOUNT || !/^BADGE9/.test(made.concordium.badge)) note("the agent didn't get its own Concordium badge");
  log("own badge, free (sponsored) transactions:", sponsoredSent);
  if (sponsoredSent !== 2) note(`the own badge took ${sponsoredSent} sponsored transactions, not 2 (register, setAgentURI)`);
  const served = made.concordiumCard?.id ? await (await fetch(`${W}/a/${made.concordiumCard.id}/agent-card.json`)).text() : "";
  if (!served.includes(`cis-2:${made.concordium?.badge}`)) note("the served Agent Card doesn't carry the agent's badge");
  await pg.goto(`${W}/#/agents`); await pg.waitForTimeout(1500);
  await shot("agents-own-badge");

  // ---------- 7. the archive ----------
  const csv = await fetch(`${W}/api/purchases/export`, { headers: { cookie } });
  log("export CSV:", csv.status, (await csv.text()).replace(/^﻿/, "").split("\r\n").filter(Boolean).length - 1, "receipts");
  log("seller saw", paid.length, "paid calls:", paid.map((p) => p.path).join(", "));
  log("Base RPC calls by the wallet and the agent:", JSON.stringify(Object.fromEntries(rpcCalls)));
  if (pageErrors.length) note(`page errors: ${pageErrors.join(" | ").slice(0, 500)}`);
} catch (err) {
  exit = 1;
  log("STOPPED:", err.message);
} finally {
  await browser.close();
  srv.kill();
  for (const x of [seller, presign, rpc, catalog]) x.s.close();
  const blocked = serverLog.join("").split("\n").filter((l) => l.includes("[e2e-blocked]"));
  if (blocked.length) log("the server tried to reach (kept out):", [...new Set(blocked)].join(" "));
  if (exit || process.env.E2E_TRACE) log("server log tail:\n" + serverLog.join("").split("\n").slice(-40).join("\n"));
  const errs = serverLog.join("").split("\n").filter((l) => /error|warn/i.test(l) && !l.includes("[e2e-blocked]"));
  if (errs.length) log("server warnings:", [...new Set(errs)].slice(0, 15).join("\n  "));
  log("screenshots in", shots);
  log(findings.length ? `${findings.length} finding(s)` : "no findings");
  writeFileSync(join(shots, "findings.json"), JSON.stringify(findings, null, 2));
  process.exit(exit);
}
