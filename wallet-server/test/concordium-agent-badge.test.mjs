// An agent's own Concordium badge, made from the wallet (src/concordium-agent-badge.js): the card this server hosts,
// the register and setAgentURI transactions Concordium's Agent Registry service builds, the card served always
// matching the hash on chain, and the badge linked to the agent only for the owner's proven account.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { memoryStore } from "../src/store.js";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth.js";
import { createAccounts } from "../src/accounts.js";
import { createConcordiumId } from "../src/concordium-id.js";
import { createAgentBadges } from "../src/concordium-agent-badge.js";
import { MANDATE_EXT, rulesOf, rulesParams, withRules, mandateMatchesRules } from "../src/concordium-mandate.js";
import { cleanTerms, signedMandate, issuerFor } from "../src/mandate.js";

const OWNER = "45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J";
const PUBLIC = "https://wallet.test";
const sha = (s) => createHash("sha256").update(s).digest("hex");

// Concordium's Agent Registry service (MCP tools/call) and x402 Doctor's badge lookup, as fetch sees them.
function registry() {
  const chain = { agents: [] }; // what the registry "has on chain"
  const calls = [];
  const card = (args, tokenAddress = null) => JSON.stringify({ name: args.name ?? "agent", url: args.agent_uri, capabilities: { extensions: [{ uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", params: { tokenAddress, owner: { account: `ccd:9dd9ca4d19e9393877d2c44b70f89acb:${args.owner_account}` } } }] } }, null, 2);
  const tools = {
    build_agent_card: (a) => ({ network: a.network, agent_card_json: card(a) }),
    build_register: (a) => ({ contract_address: { index: 10082, subindex: 0 }, receive_name: "CIS-8004.register", parameter_json: { agent_uri: { Some: [a.agent_uri] }, metadata_hash: a.metadata_hash_hex }, parameter_hex: `00${a.metadata_hash_hex}`, suggested_energy: 30000, sender: a.sender }),
    agents_by_owner: (a) => ({ agents: chain.agents.filter((x) => x.owner_account === a.owner_account) }),
    build_agent_badge: (a) => { const c = JSON.parse(a.card_json); c.capabilities.extensions[0].params.tokenAddress = `ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:BADGE${a.token_id}`; return { agent_card_json: JSON.stringify(c, null, 2), token_address: `BADGE${a.token_id}` }; },
    agent_of: (a) => chain.agents.find((x) => String(x.token_id) === String(a.token_id)) ?? null,
    build_set_agent_uri: (a) => ({ contract_address: { index: 10082, subindex: 0 }, receive_name: "CIS-8004.setAgentURI", parameter_json: { token_id: a.token_id, metadata_hash: a.metadata_hash_hex }, parameter_hex: `01${a.metadata_hash_hex}`, suggested_energy: 999999, sender: a.sender }),
  };
  // Concordium's wallet proxy (the owner's next nonce) and its registry sponsor service, as fetch sees them.
  const proxy = { nonce: 9, allFinal: true };
  const sponsor = { requests: [], status: 200 };
  const fetch = async (url, init) => {
    url = String(url);
    if (url.endsWith("/mcp")) {
      const { params } = JSON.parse(init.body);
      calls.push({ name: params.name, args: params.arguments });
      const out = tools[params.name]?.(params.arguments);
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(out ?? null) }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (url.endsWith("/api/v1/concordium/badge")) {
      const { badge } = JSON.parse(init.body);
      const a = chain.agents.find((x) => x.token_address === badge);
      return Response.json(a ? { badge, valid: a.status === "Active", issues: a.status === "Active" ? [] : [`registry status ${a.status}`], network: "mainnet", tokenId: String(a.token_id), owner: a.owner_account, status: a.status } : { badge, valid: false, issues: ["no agent with this badge in the registry"] });
    }
    if (url.startsWith("https://proxy.test/v0/accNonce/")) return Response.json({ nonce: proxy.nonce, allFinal: proxy.allFinal });
    if (url === "https://sponsor.test/sponsor") {
      const req = JSON.parse(init.body);
      sponsor.requests.push(req);
      return sponsor.status === 200 ? Response.json({ version: 1, header: { sender: req.sender, nonce: req.nonce }, payload: req.payload, signatures: { sender: {}, sponsor: { 0: { 0: "ab" } } } }) : Response.json({ error: "body/payload rejected" }, { status: sponsor.status });
    }
    return new Response("not found", { status: 404 });
  };
  return { chain, calls, fetch, proxy, sponsor };
}

async function boot({ sponsored = true } = {}) {
  const r = registry();
  const store = memoryStore();
  const accounts = createAccounts({ store, publicUrl: PUBLIC, billing: { payTo: "0x6B0F4651eD42893ab58139938175E4a69f175F25", priceUsdc: 5, rpcUrl: "https://rpc.test", fetch: async () => Response.json({}) }, walletOptions: { signers: [], authority: null, mandateSecret: "test-mandate-secret-0123456789" } });
  const concordiumId = createConcordiumId({ once: store.global, fetch: r.fetch, doctorUrl: "https://doctor.test" });
  const agentBadges = createAgentBadges({ store: store.global, fetch: r.fetch, registryUrl: "https://registry.test", sponsorUrl: "https://sponsor.test", walletProxy: { mainnet: "https://proxy.test", testnet: "https://proxy-testnet.test" }, publicUrl: PUBLIC, sponsored });
  const app = createApp({ agentBadges, concordiumId, accounts, auth: createAuth({ password: "correct horse battery staple", secure: false }) });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "correct horse battery staple" }) });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { r, accounts, server, base, call };
}

test("an agent's own badge: register with the hosted card, pin the card with its badge, linked for the proven account", async () => {
  const { r, accounts, server, base, call } = await boot();
  try {
    const { body: { agent } } = await call("POST", "/api/agents", { name: "claude" });
    const path = `/api/agents/${agent.id}/concordium`;
    assert.equal((await call("POST", `${path}/start`, {})).status, 409, "no Concordium ID yet");
    await accounts.setConcordiumId("admin", { network: "mainnet", account: OWNER, credential: "a".repeat(96), firstName: "Frits", facts: ["adult"], provedAt: Date.now() });

    // 1. register: the transaction is the registry's register entrypoint, sent by the proven account; the card is served
    const start = await call("POST", `${path}/start`, {});
    assert.equal(start.status, 200);
    assert.equal(start.body.tx.receiveName, "CIS-8004.register");
    assert.equal(start.body.owner, OWNER);
    assert.equal(r.calls.find((c) => c.name === "build_register").args.sender, OWNER);
    const cardUrl = start.body.cardUrl;
    assert.match(cardUrl, /^https:\/\/wallet\.test\/a\/[A-Za-z0-9_-]{16}\/agent-card\.json$/);
    const cardPath = new URL(cardUrl).pathname;
    const first = await (await fetch(base + cardPath)).text();
    assert.equal(sha(first), r.calls.find((c) => c.name === "build_register").args.metadata_hash_hex, "the served card is the one registered");
    assert.equal(JSON.parse(first).name, "claude");
    assert.equal((await call("POST", `${path}/minted`, {})).body.pending, true, "not on chain yet");

    // 2. minted: the card gets its badge; the setAgentURI transaction anchors the new hash (energy capped)
    r.chain.agents.push({ token_id: 7001, token_address: "BADGE7001", owner_account: OWNER, agent_uri: cardUrl, metadata_hash_hex: sha(first), status: "Active" });
    const minted = await call("POST", `${path}/minted`, {});
    assert.equal(minted.status, 200);
    assert.equal(minted.body.tx.receiveName, "CIS-8004.setAgentURI");
    assert.equal(minted.body.tx.energy, 100000);
    assert.equal(minted.body.badge, "BADGE7001");
    const finalHash = r.calls.find((c) => c.name === "build_set_agent_uri").args.metadata_hash_hex;
    assert.equal(await (await fetch(base + cardPath)).text(), first, "until the new hash is on chain, the registered card is served");
    assert.equal((await call("POST", `${path}/pinned`, {})).body.pending, true);

    // 3. pinned: the final card is served, and the badge is linked for the proven account
    r.chain.agents[0].metadata_hash_hex = finalHash;
    const pinned = await call("POST", `${path}/pinned`, {});
    assert.equal(pinned.status, 200);
    assert.equal(pinned.body.badge, "BADGE7001");
    assert.equal(pinned.body.agent.concordium.tokenId, "7001");
    assert.equal(pinned.body.agent.concordium.owner, OWNER);
    const served = await (await fetch(base + cardPath)).text();
    assert.equal(sha(served), finalHash);
    assert.match(JSON.parse(served).capabilities.extensions[0].params.tokenAddress, /cis-2:BADGE7001$/);
    assert.equal((await call("POST", `${path}/start`, {})).status, 409, "already has a badge");
    assert.equal((await fetch(`${base}/a/nope/agent-card.json`)).status, 404);
  } finally { server.close(); }
});

test("the registry naming another owner, or a wrong entrypoint, is refused", async () => {
  const { r, accounts, server, call } = await boot();
  try {
    const { body: { agent } } = await call("POST", "/api/agents", { name: "claude" });
    const path = `/api/agents/${agent.id}/concordium`;
    await accounts.setConcordiumId("admin", { network: "mainnet", account: OWNER, credential: "a".repeat(96), firstName: "Frits", facts: [], provedAt: Date.now() });
    const start = await call("POST", `${path}/start`, {});
    r.chain.agents.push({ token_id: 7002, token_address: "BADGE7002", owner_account: OWNER, agent_uri: start.body.cardUrl, metadata_hash_hex: "x", status: "Active" });
    await call("POST", `${path}/minted`, {});
    const finalHash = r.calls.filter((c) => c.name === "build_set_agent_uri").at(-1).args.metadata_hash_hex;
    Object.assign(r.chain.agents[0], { metadata_hash_hex: finalHash, owner_account: "3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB" });
    const moved = await call("POST", `${path}/pinned`, {});
    assert.equal(moved.status, 409);
    assert.match(moved.body.message, /belongs to another account/);

    const badges = createAgentBadges({ store: memoryStore().global, publicUrl: PUBLIC, registryUrl: "https://registry.test", fetch: async () => new Response(`data: ${JSON.stringify({ result: { content: [{ type: "text", text: JSON.stringify({ agent_card_json: "{}", receive_name: "CIS-8004.transfer", parameter_json: {}, contract_address: { index: 1 } }) }] } })}`) });
    await assert.rejects(badges.start({ account: "a", agent: { id: "ag", name: "x" }, owner: OWNER, network: "mainnet" }), /didn't build the transaction/);
  } finally { server.close(); }
});

test("free: Concordium's sponsor service co-signs exactly the transaction this server built, with the owner's next nonce", async () => {
  const { r, accounts, server, call } = await boot();
  try {
    assert.deepEqual((await call("GET", "/api/config")).body.agentBadgesFree, ["mainnet"], "Concordium's sponsor service serves mainnet only");
    const { body: { agent } } = await call("POST", "/api/agents", { name: "claude" });
    const path = `/api/agents/${agent.id}/concordium`;
    await accounts.setConcordiumId("admin", { network: "mainnet", account: OWNER, credential: "a".repeat(96), firstName: "Frits", facts: [], provedAt: Date.now() });
    assert.equal((await call("POST", `${path}/sponsor`, {})).status, 409, "nothing started");
    const start = await call("POST", `${path}/start`, {});
    const reg = r.calls.find((c) => c.name === "build_register").args;

    const one = await call("POST", `${path}/sponsor`, {});
    assert.equal(one.status, 200);
    assert.deepEqual(r.sponsor.requests[0], {
      genesisHash: "9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478",
      payload: { header: { executionEnergyAmount: 30000 }, payload: { type: "update", amount: "0", address: { index: 10082, subindex: 0 }, receiveName: "CIS-8004.register", message: `00${reg.metadata_hash_hex}` } },
      sender: OWNER, nonce: 9,
    });
    assert.equal(one.body.receiveName, "CIS-8004.register");
    assert.equal(one.body.transaction.header.sender, OWNER, "what the wallet signs comes back as the service gave it");
    assert.equal(start.body.tx.parameterHex, `00${reg.metadata_hash_hex}`);

    // step 2: the setAgentURI transaction, energy capped as for a direct send
    r.chain.agents.push({ token_id: 7003, token_address: "BADGE7003", owner_account: OWNER, agent_uri: start.body.cardUrl, metadata_hash_hex: reg.metadata_hash_hex, status: "Active" });
    await call("POST", `${path}/minted`, {});
    r.proxy.nonce = 10;
    assert.equal((await call("POST", `${path}/sponsor`, {})).status, 200);
    const two = r.sponsor.requests[1];
    assert.equal(two.payload.payload.receiveName, "CIS-8004.setAgentURI");
    assert.equal(two.payload.header.executionEnergyAmount, 100000);
    assert.equal(two.nonce, 10);

    // a transaction of the owner's still on its way, or the service saying no: said, nothing signed
    r.proxy.allFinal = false;
    const pending = await call("POST", `${path}/sponsor`, {});
    assert.equal(pending.status, 409);
    assert.match(pending.body.message, /still on its way/);
    r.proxy.allFinal = true; r.sponsor.status = 422;
    const no = await call("POST", `${path}/sponsor`, {});
    assert.equal(no.status, 502);
    assert.match(no.body.message, /sponsor service said no \(HTTP 422: body\/payload rejected\)/);

    // testnet: the sponsor service doesn't serve it; the owner pays in test CCD
    const badges = createAgentBadges({ store: memoryStore().global, publicUrl: PUBLIC, fetch: r.fetch, registryUrl: "https://registry.test", sponsorUrl: "https://sponsor.test", walletProxy: { mainnet: "https://proxy.test", testnet: "https://proxy.test" } });
    const t = await badges.start({ account: "a", agent: { id: "ag", name: "x" }, owner: OWNER, network: "testnet" });
    await assert.rejects(badges.sponsor({ card: t.card }), /isn't offered on testnet/);
  } finally { server.close(); }
});

test("the free route off: no sponsor step; the page says the owner pays the fee", async () => {
  const { accounts, server, call } = await boot({ sponsored: false });
  try {
    assert.deepEqual((await call("GET", "/api/config")).body.agentBadgesFree, []);
    const { body: { agent } } = await call("POST", "/api/agents", { name: "claude" });
    await accounts.setConcordiumId("admin", { network: "mainnet", account: OWNER, credential: "a".repeat(96), firstName: "Frits", facts: [], provedAt: Date.now() });
    await call("POST", `/api/agents/${agent.id}/concordium/start`, {});
    assert.equal((await call("POST", `/api/agents/${agent.id}/concordium/sponsor`, {})).status, 503);
  } finally { server.close(); }
});

test("the page's SDK reads a sponsored contract update and gives the wallet the module schema as a Buffer", () => {
  const window = {};
  const ctx = vm.createContext({ window, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView, BigInt, console, crypto: globalThis.crypto, setTimeout, clearTimeout, URL });
  vm.runInContext(readFileSync(new URL("../public/app/concordium.js", import.meta.url), "utf8"), ctx);
  const sdk = window.ConcordiumSdk;
  const fx = JSON.parse(readFileSync(new URL("./fixtures-concordium-sponsored-update.json", import.meta.url), "utf8"));
  const tx = sdk.Transaction.signableFromJSON(fx.register);
  assert.equal(tx.header.sender.address, fx.register.header.sender);
  assert.equal(tx.payload.receiveName.value, "CIS-8004.register");
  const schema = readFileSync(new URL("../public/app/cis8004-schema.b64", import.meta.url), "utf8").trim();
  const value = sdk.Buffer.from(schema, "base64");
  assert.equal(value.toString("base64"), schema, "the wallet calls value.toString('base64')");
  assert.ok(sdk.Buffer.isBuffer(value));
});

// Badge made up to "done" for agent `name`, for the rules tests below.
async function badged(r, accounts, call, base, name = "claude") {
  const { body: { agent, key } } = await call("POST", "/api/agents", { name });
  const path = `/api/agents/${agent.id}/concordium`;
  await accounts.setConcordiumId("admin", { network: "mainnet", account: OWNER, credential: "a".repeat(96), firstName: "Frits", facts: ["adult"], provedAt: Date.now() });
  const start = await call("POST", `${path}/start`, {});
  const tokenId = 7100 + r.chain.agents.length;
  r.chain.agents.push({ token_id: tokenId, token_address: `BADGE${tokenId}`, owner_account: OWNER, agent_uri: start.body.cardUrl, metadata_hash_hex: "x", status: "Active" });
  await call("POST", `${path}/minted`, {});
  r.chain.agents.at(-1).metadata_hash_hex = r.calls.filter((c) => c.name === "build_set_agent_uri").at(-1).args.metadata_hash_hex;
  const pinned = await call("POST", `${path}/pinned`, {});
  assert.equal(pinned.status, 200);
  return { agent, key, path, cardPath: new URL(start.body.cardUrl).pathname, chainAgent: r.chain.agents.at(-1) };
}

test("the owner's spending rules go in the agent's card, pinned on chain with it", async () => {
  const { r, accounts, server, base, call } = await boot();
  try {
    await call("PUT", "/api/policy", { policy: { tokens: { USDC: { perTx: "2", perDay: "10" } }, unknownTokens: "ask", window: "24h" } });
    const { cardPath, path } = await badged(r, accounts, call, base);
    const served = await (await fetch(base + cardPath)).text();
    const rules = rulesOf(served);
    assert.ok(rules, "the card carries the rules extension");
    assert.equal(JSON.parse(served).capabilities.extensions.filter((e) => e.uri === MANDATE_EXT).length, 1);
    assert.match(JSON.parse(served).capabilities.extensions[0].params.tokenAddress, /cis-2:BADGE/, "the badge extension stays first");
    assert.deepEqual(rules.limits.tokens, { USDC: { perTx: "2", perDay: "10" } });
    assert.match(rules.issuer, /^[A-Za-z0-9_-]{43}$/, "the key that signs the agent's mandates");
    assert.equal(rules.mandate, null);
    assert.equal(sha(served), r.chain.agents.at(-1).metadata_hash_hex, "the served card is the one on chain");
    const st = await call("GET", `${path}/rules`);
    assert.equal(st.status, 200);
    assert.equal(st.body.changed, false);
  } finally { server.close(); }
});

test("rules changed: the dashboard says so, one setAgentURI pins the new card, the old one is served until then", async () => {
  const { r, accounts, server, base, call } = await boot();
  try {
    const { agent, key, cardPath, path, chainAgent } = await badged(r, accounts, call, base);
    const before = await (await fetch(base + cardPath)).text();
    assert.equal((await call("POST", `${path}/rules`, {})).status, 409, "nothing changed: nothing to pin");

    // the owner gives the agent a mandate and lowers the per-payment limit
    await call("PUT", `/api/agents/${agent.id}/mandate`, { terms: { cap: "3", perPayment: "1.5", recipients: ["*"], days: 7, purpose: "crypto market data" } });
    await call("PUT", "/api/policy", { policy: { tokens: { USDC: { perTx: "1", perDay: "5" } }, unknownTokens: "ask", window: "24h" } });
    const st = await call("GET", `${path}/rules`);
    assert.equal(st.body.changed, true);
    assert.equal(st.body.now.mandate.cap, "3");
    assert.equal(st.body.now.mandate.purpose, "crypto market data");
    assert.equal(st.body.now.mandate.sellers, "any");
    assert.ok(!JSON.stringify(st.body.now).includes("spent"), "never the spent amount");

    const up = await call("POST", `${path}/rules`, {});
    assert.equal(up.status, 200);
    assert.equal(up.body.tx.receiveName, "CIS-8004.setAgentURI");
    const newHash = r.calls.filter((c) => c.name === "build_set_agent_uri").at(-1).args.metadata_hash_hex;
    assert.equal(await (await fetch(base + cardPath)).text(), before, "until the new hash is on chain, the pinned card is served");
    assert.equal((await call("POST", `${path}/pinned`, {})).body.pending, true);
    assert.equal((await call("GET", `${path}/rules`)).body.pending, true);

    chainAgent.metadata_hash_hex = newHash;
    const done = await call("POST", `${path}/pinned`, {});
    assert.equal(done.status, 200);
    assert.equal(done.body.rules, true);
    const after = await (await fetch(base + cardPath)).text();
    assert.equal(sha(after), newHash);
    assert.deepEqual(rulesOf(after).limits.tokens.USDC, { perTx: "1", perDay: "5" });
    assert.equal(rulesOf(after).mandate.perPayment, "1.5");
    assert.equal((await call("GET", `${path}/rules`)).body.changed, false);

    // the mandate the agent shows a seller matches the one anchored: same key, nonce and terms
    const res = await fetch(`${base}/v1/mandate?address=0x2222222222222222222222222222222222222222`, { headers: { authorization: `Bearer ${key}` } });
    assert.equal(res.status, 200);
    const envelope = await res.json();
    assert.equal(envelope.mandate.issuer, rulesOf(after).issuer);
    assert.deepEqual(mandateMatchesRules(envelope, rulesOf(after)), { match: true });
  } finally { server.close(); }
});

test("rules helpers: replacing the extension, matching a mandate to the anchored rules", () => {
  const issuer = issuerFor("test-mandate-secret-0123456789", "acct");
  const terms = cleanTerms({ cap: "3", perPayment: "1.5", recipients: ["*"], days: 7, purpose: "data" });
  const params = rulesParams({ issuer: issuer.publicKey, policy: { tokens: { USDC: { perTx: "2", perDay: "10" } } }, terms });
  const card = JSON.stringify({ name: "a", capabilities: { extensions: [{ uri: "https://docs.concordium.com/a2a-extensions/concordium-badge/v1", params: {} }] } });
  const once = withRules(card, params);
  const twice = withRules(once, params);
  assert.equal(JSON.parse(twice).capabilities.extensions.length, 2, "one rules extension, replaced, never duplicated");
  assert.equal(once, twice);
  assert.equal(rulesOf("not json"), null);
  const envelope = signedMandate(terms, issuer, "0x2222222222222222222222222222222222222222");
  assert.deepEqual(mandateMatchesRules(envelope, params), { match: true });
  const other = issuerFor("another-secret-0123456789abcdef", "acct");
  assert.equal(mandateMatchesRules(signedMandate(terms, other, "0x2222222222222222222222222222222222222222"), params).match, false);
  const newer = cleanTerms({ cap: "3", perPayment: "1.5", recipients: ["*"], days: 7, purpose: "data" });
  assert.match(mandateMatchesRules(signedMandate(newer, issuer, "0x2222222222222222222222222222222222222222"), params).reason, /another nonce/);
  assert.match(mandateMatchesRules(envelope, { ...params, mandate: null }).reason, /anchors no mandate/);
});
