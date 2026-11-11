// An agent's own "Verified by Concordium" badge, made from the wallet: an entry in Concordium's Agent Registry
// (CIS-8004), owned by the Concordium account whose identity the owner proved here (src/concordium-id.js), with an
// Agent Card this server hosts and the registry anchors by its SHA-256.
//
// Two transactions, both built by Concordium's own Agent Registry service (agent-registry-mcp.concordium.com, which
// holds no keys) and signed by the owner in Concordium Wallet for Web:
//   1. register: mints the agent NFT to the owner's account, with agent_uri = this server's card URL and the hash of
//      a first card (the badge's token address isn't known before minting);
//   2. setAgentURI: once minted, the card gets its badge (build_agent_badge) and the new hash is anchored.
// The card served always matches the hash on chain: the final card is served only once Concordium's registry shows
// its hash. The wallet then links the badge as for any badge (owner == the proven account).
import { createHash, randomBytes } from "node:crypto";

export const REGISTRY_URL = "https://agent-registry-mcp.concordium.com";
const TIMEOUT_MS = 10_000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const newCardId = () => randomBytes(12).toString("base64url");

export function createAgentBadges({ store, fetch: fetchImpl = globalThis.fetch, registryUrl = REGISTRY_URL, publicUrl, now = () => Date.now(), enabled = true } = {}) {
  // One tool call on Concordium's Agent Registry service (MCP over JSON-RPC; the answer may come as one SSE event).
  async function tool(name, args) {
    let res;
    try {
      res = await fetchImpl(`${registryUrl.replace(/\/$/, "")}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "fizzl-wallet/1 (agent badge)" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) { throw fail(`Concordium's Agent Registry can't be reached right now (${err?.message ?? err}). Try again in a minute.`, 502); }
    let text = await res.text();
    if (/^\s*(event|data):/.test(text)) text = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("");
    let body;
    try { body = JSON.parse(text); } catch { throw fail(`Concordium's Agent Registry answered HTTP ${res.status}.`, 502); }
    const out = (body.result?.content ?? []).map((c) => c.text ?? "").join("");
    if (body.error || body.result?.isError) throw fail(`Concordium's Agent Registry: ${(out || body.error?.message || name).slice(0, 300)}`, 502);
    return out && out !== "null" ? JSON.parse(out) : null;
  }
  // A transaction the owner's wallet signs: only the fields the page needs, checked to be the expected entrypoint on
  // the registry contract, never more energy than the service suggests (capped).
  function tx(built, entrypoint) {
    if (!built?.parameter_json || built.receive_name !== `CIS-8004.${entrypoint}` || !Number.isInteger(built.contract_address?.index)) throw fail("Concordium's Agent Registry didn't build the transaction.", 502);
    return { contractAddress: { index: built.contract_address.index, subindex: built.contract_address.subindex ?? 0 }, receiveName: built.receive_name, parameter: built.parameter_json, energy: Math.min(Number(built.suggested_energy) || 30_000, 100_000) };
  }
  const cardUrl = (id) => `${publicUrl.replace(/\/$/, "")}/a/${id}/agent-card.json`;

  return {
    enabled: enabled && !!publicUrl,
    cardUrl,
    // The card a visitor (or Concordium's checker) reads: exactly the bytes whose hash is on chain.
    async served(id) {
      const rec = typeof id === "string" && /^[A-Za-z0-9_-]{16}$/.test(id) ? await store.getAgentCard(id) : null;
      return rec?.served ?? null;
    },

    // Step 1: the first card and the register transaction, for the agent `agent` of account `account`, owned by the
    // proven Concordium account `owner` on `network`.
    async start({ account, agent, owner, network }) {
      const id = agent.concordiumCard?.id && agent.concordiumCard.network === network && agent.concordiumCard.owner === owner && !agent.concordiumCard.tokenId ? agent.concordiumCard.id : newCardId();
      const built = await tool("build_agent_card", {
        name: agent.name,
        description: "An AI agent with a Fizzl Agent Wallet: it pays for APIs within its owner's limits, every payment checked before it signs.",
        agent_uri: cardUrl(id), owner_account: owner, provider: { organization: "Fizzl Agent Wallet", url: publicUrl }, network,
      });
      const card = String(built?.agent_card_json ?? "");
      if (!card.startsWith("{")) throw fail("Concordium's Agent Registry didn't build the Agent Card.", 502);
      const hash = sha256(card);
      await store.putAgentCard(id, { account, agentId: agent.id, owner, network, served: card, servedHash: hash, createdAt: now() });
      const register = tx(await tool("build_register", { agent_uri: cardUrl(id), metadata_hash_hex: hash, sender: owner, network }), "register");
      return { card: { id, network, owner, stage: "register", startedAt: now() }, cardUrl: cardUrl(id), tx: register };
    },

    // Step 2: once the registry shows the agent minted with this card URL, the card gets its badge and the setAgentURI
    // transaction anchors the new hash. null while the registration isn't visible yet.
    async minted({ card }) {
      const rec = await store.getAgentCard(card.id);
      if (!rec) throw fail("Start again: this card is gone.", 409);
      const list = await tool("agents_by_owner", { owner_account: card.owner, limit: 200, network: card.network });
      const found = (list?.agents ?? []).filter((a) => a.agent_uri === cardUrl(card.id)).sort((x, y) => Number(y.token_id) - Number(x.token_id))[0];
      if (!found) return null;
      const tokenId = String(found.token_id);
      const badged = await tool("build_agent_badge", { card_json: rec.served, owner_account: card.owner, token_id: tokenId, network: card.network });
      const final = String(badged?.agent_card_json ?? "");
      if (!final.startsWith("{")) throw fail("Concordium's Agent Registry didn't add the badge to the card.", 502);
      const finalHash = sha256(final);
      await store.putAgentCard(card.id, { ...rec, next: final, nextHash: finalHash, tokenId });
      const badge = String(badged?.token_address ?? "").replace(/^ccd:[0-9a-f]+\/cis-2:/i, "") || null;
      const setUri = tx(await tool("build_set_agent_uri", { token_id: tokenId, agent_uri: cardUrl(card.id), metadata_hash_hex: finalHash, sender: card.owner, network: card.network }), "setAgentURI");
      return { card: { ...card, tokenId, badge, stage: "pin" }, tx: setUri };
    },

    // Step 3: the registry shows the final hash: serve the final card. Returns the badge, or null while it isn't on chain.
    async pinned({ card }) {
      const rec = await store.getAgentCard(card.id);
      if (!rec?.next || !card.tokenId) throw fail("Start again: nothing to pin.", 409);
      const onChain = await tool("agent_of", { token_id: card.tokenId, network: card.network });
      if (String(onChain?.metadata_hash_hex ?? "").toLowerCase() !== rec.nextHash) return null;
      if (onChain.owner_account !== card.owner) throw fail("In Concordium's registry this agent belongs to another account now.", 409);
      await store.putAgentCard(card.id, { ...rec, served: rec.next, servedHash: rec.nextHash, next: null, nextHash: null, pinnedAt: now() });
      return { card: { ...card, stage: "done" }, badge: onChain.token_address ?? card.badge };
    },
  };
}
