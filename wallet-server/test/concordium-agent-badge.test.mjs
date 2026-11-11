// An agent's own Concordium badge, made from the wallet (src/concordium-agent-badge.js): the card this server hosts,
// the register and setAgentURI transactions Concordium's Agent Registry service builds, the card served always
// matching the hash on chain, and the badge linked to the agent only for the owner's proven account.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { memoryStore } from "../src/store.js";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth.js";
import { createAccounts } from "../src/accounts.js";
import { createConcordiumId } from "../src/concordium-id.js";
import { createAgentBadges } from "../src/concordium-agent-badge.js";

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
    build_register: (a) => ({ contract_address: { index: 10082, subindex: 0 }, receive_name: "CIS-8004.register", parameter_json: { agent_uri: { Some: [a.agent_uri] }, metadata_hash: a.metadata_hash_hex }, suggested_energy: 30000, sender: a.sender }),
    agents_by_owner: (a) => ({ agents: chain.agents.filter((x) => x.owner_account === a.owner_account) }),
    build_agent_badge: (a) => { const c = JSON.parse(a.card_json); c.capabilities.extensions[0].params.tokenAddress = `ccd:9dd9ca4d19e9393877d2c44b70f89acb/cis-2:BADGE${a.token_id}`; return { agent_card_json: JSON.stringify(c, null, 2), token_address: `BADGE${a.token_id}` }; },
    agent_of: (a) => chain.agents.find((x) => String(x.token_id) === String(a.token_id)) ?? null,
    build_set_agent_uri: (a) => ({ contract_address: { index: 10082, subindex: 0 }, receive_name: "CIS-8004.setAgentURI", parameter_json: { token_id: a.token_id, metadata_hash: a.metadata_hash_hex }, suggested_energy: 999999, sender: a.sender }),
  };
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
    return new Response("not found", { status: 404 });
  };
  return { chain, calls, fetch };
}

async function boot() {
  const r = registry();
  const store = memoryStore();
  const accounts = createAccounts({ store, publicUrl: PUBLIC, billing: { payTo: "0x6B0F4651eD42893ab58139938175E4a69f175F25", priceUsdc: 5, rpcUrl: "https://rpc.test", fetch: async () => Response.json({}) }, walletOptions: { signers: [], authority: null } });
  const concordiumId = createConcordiumId({ once: store.global, fetch: r.fetch, doctorUrl: "https://doctor.test" });
  const agentBadges = createAgentBadges({ store: store.global, fetch: r.fetch, registryUrl: "https://registry.test", publicUrl: PUBLIC });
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
