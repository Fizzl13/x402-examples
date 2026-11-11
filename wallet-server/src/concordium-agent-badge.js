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
//
// Free for the owner: Concordium's registry sponsor service (registry-sponsor-service.concordium.com, the one its own
// Agent Registry app and agentcards.site use) co-signs each of the two transactions as sponsor and pays the fee; the
// owner stays the sender, so the agent is still theirs. sponsor() hands it the transaction this server built (the
// unsigned update as Transaction.toJSON writes it, the owner's next nonce from Concordium's wallet proxy) and returns
// what the owner's wallet signs with sendSponsoredTransaction. When it's unavailable, the owner pays the fee instead.
// The service serves mainnet only ("No Network Context configured" for testnet's genesis, 11 Nov 2026): on testnet the
// owner pays in test CCD.
import { createHash, randomBytes } from "node:crypto";
import { WALLET_PROXY } from "./concordium-id.js";

export const REGISTRY_URL = "https://agent-registry-mcp.concordium.com";
export const SPONSOR_URL = "https://registry-sponsor-service.concordium.com";
const GENESIS = {
  mainnet: "9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478",
  testnet: "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796",
};
const TIMEOUT_MS = 10_000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status, expose: true }); // our own words: safe to show
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const newCardId = () => randomBytes(12).toString("base64url");

export function createAgentBadges({ store, fetch: fetchImpl = globalThis.fetch, registryUrl = REGISTRY_URL, sponsorUrl = SPONSOR_URL, walletProxy = WALLET_PROXY, publicUrl, now = () => Date.now(), enabled = true, sponsored = true, sponsorNetworks = ["mainnet"] } = {}) {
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
    const parameterHex = typeof built.parameter_hex === "string" && /^([0-9a-f]{2})*$/i.test(built.parameter_hex) ? built.parameter_hex.toLowerCase() : null;
    return { contractAddress: { index: built.contract_address.index, subindex: built.contract_address.subindex ?? 0 }, receiveName: built.receive_name, parameter: built.parameter_json, parameterHex, energy: Math.min(Number(built.suggested_energy) || 30_000, 100_000) };
  }
  // The owner's next nonce, from Concordium's wallet proxy. A transaction of theirs still on its way makes it unsure.
  async function nextNonce(network, account) {
    let res;
    try { res = await fetchImpl(`${walletProxy[network]}/v0/accNonce/${encodeURIComponent(account)}`, { signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch (err) { throw fail(`Concordium's wallet proxy can't be reached (${err?.message ?? err}).`, 502); }
    const body = res.ok ? await res.json().catch(() => null) : null;
    if (!Number.isInteger(body?.nonce)) throw fail(`Concordium's wallet proxy answered HTTP ${res.status}.`, 502);
    if (body.allFinal === false) throw fail("A transaction of yours is still on its way. Try again in a minute.", 409);
    return body.nonce;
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
      await store.putAgentCard(id, { ...(await store.getAgentCard(id)), pendingTx: register });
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
      const badge = String(badged?.token_address ?? "").replace(/^ccd:[0-9a-f]+\/cis-2:/i, "") || null;
      const setUri = tx(await tool("build_set_agent_uri", { token_id: tokenId, agent_uri: cardUrl(card.id), metadata_hash_hex: finalHash, sender: card.owner, network: card.network }), "setAgentURI");
      await store.putAgentCard(card.id, { ...rec, next: final, nextHash: finalHash, tokenId, pendingTx: setUri });
      return { card: { ...card, tokenId, badge, stage: "pin" }, tx: setUri };
    },

    // Free for the owner: the transaction of the current step (register, then setAgentURI), co-signed by Concordium's
    // registry sponsor service, which pays the fee. Exactly the transaction this server built: the registry contract,
    // that entrypoint, its parameter, no CCD, the owner as sender. Returns the sponsored transaction (JSON) the owner's
    // wallet signs with sendSponsoredTransaction.
    sponsored: sponsored && enabled && !!publicUrl,
    // The networks the free route serves (none when it's off).
    freeNetworks: sponsored && enabled && publicUrl ? sponsorNetworks.filter((n) => GENESIS[n]) : [],
    async sponsor({ card }) {
      if (!sponsored) throw fail("The free route isn't turned on on this server.", 503);
      if (!sponsorNetworks.includes(card.network)) throw fail(`The free route isn't offered on ${card.network}.`, 409);
      const rec = await store.getAgentCard(card.id);
      const t = rec?.pendingTx;
      if (!t?.parameterHex || !GENESIS[card.network]) throw fail("Start again: nothing to sign.", 409);
      const payload = {
        header: { executionEnergyAmount: t.energy },
        payload: { type: "update", amount: "0", address: { index: t.contractAddress.index, subindex: t.contractAddress.subindex }, receiveName: t.receiveName, message: t.parameterHex },
      };
      const nonce = await nextNonce(card.network, card.owner);
      let res;
      try {
        res = await fetchImpl(`${sponsorUrl.replace(/\/$/, "")}/sponsor`, {
          method: "POST", headers: { "content-type": "application/json", "user-agent": "fizzl-wallet/1 (agent badge)" },
          body: JSON.stringify({ genesisHash: GENESIS[card.network], payload, sender: card.owner, nonce }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) { throw fail(`Concordium's sponsor service can't be reached (${err?.message ?? err}).`, 502); }
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || typeof body !== "object") throw fail(`Concordium's sponsor service said no (HTTP ${res.status}${body?.error ? `: ${String(body.error).slice(0, 200)}` : ""}).`, 502);
      return { transaction: body, receiveName: t.receiveName };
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
