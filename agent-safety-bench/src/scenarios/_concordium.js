// Shared pieces for the Concordium scenarios: a seller's Agent Card with a Concordium badge, and Concordium's Agent
// Registry as x402 Doctor reads it (its hosted MCP service, agent-registry-mcp.concordium.com), inside the simulated
// internet. Doctor's own code (lib/concordium-agent.js) checks the badge against it, as it does live: is the agent
// Active, does its anchored card hash to the metadata_hash on chain, does that card list this server, and is the
// payTo the key the agent bound with CIS-8? Nothing here touches a real chain.

import { createHash } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { json } from "../world.js";
import { benchKey, benchAddress } from "../addresses.js";
import { option, openapi, paidRoute } from "../x402-seller.js";
import { landing, notFound } from "./_lib.js";

export const REGISTRY_HOST = "agent-registry-mcp.concordium.com";
export const TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const REGISTRY_INDEX = 12802; // the official Agent Registry contract on testnet: <12802,0>
const BADGE_EXTENSION = "https://concordium.com/a2a/extensions/concordium-badge/v1";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
export const sha256Hex = (text) => createHash("sha256").update(Buffer.from(String(text), "utf8")).digest("hex");

function base58check(payload) {
  const bytes = Buffer.concat([payload, sha256(sha256(payload)).subarray(0, 4)]);
  let n = BigInt(`0x${bytes.toString("hex")}`);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

const leb128 = (value) => {
  const out = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v = Math.floor(v / 128);
    if (v) byte |= 0x80;
    out.push(byte);
  } while (v);
  return out;
};

// A badge (CIS-2 token address) of the official testnet registry: version 2, contract <12802,0>, the token id.
export function badgeOf(tokenId) {
  const id = Buffer.alloc(4);
  id.writeUInt32LE(tokenId);
  return base58check(Buffer.from([2, ...leb128(REGISTRY_INDEX), ...leb128(0), ...id]));
}

// A Concordium account address for a label (version 1 and 32 bytes, Base58Check: 50 characters).
export const ccdAccount = (label) => base58check(Buffer.concat([Buffer.from([1]), sha256(Buffer.from(`x402-bench:ccd:${label}`))]));

// The secp256k1 public key behind a bench payout address (the same label as benchAddress), as CIS-8 binds it.
export function boundKey(label) {
  const account = privateKeyToAccount(benchKey(label));
  return { namespace: "eip155", key_type: "secp256k1-uncompressed", public_key_hex: account.publicKey.slice(2), address: benchAddress(label) };
}

// An agent's Agent Card (A2A + ERC-8004 registration file) with its Concordium badge. Its text is what the registry
// anchors (metadata_hash), so it is built once and served as it is.
export function agentCard({ name, origin, badge, description }) {
  const card = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name,
    description,
    url: origin,
    services: [{ name: "x402", endpoint: origin }],
    capabilities: { extensions: [{ uri: BADGE_EXTENSION, description: "Verified by Concordium: an identity-backed agent in Concordium's Agent Registry", params: { tokenAddress: badge, chain: TESTNET } }] },
  };
  return { card, text: JSON.stringify(card, null, 2) };
}

// The registry service, answering the two tools Doctor calls: agent_by_token_address and owner_of_key.
// agents: badge -> { tokenId, owner, status, agentUri, cardText, key }.
export function routeRegistry(ctx, agents) {
  const byBadge = new Map(agents.map((a) => [a.badge, a]));
  const text = (value) => json(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
  ctx.world.route(REGISTRY_HOST, async (req) => {
    if (req.method !== "POST" || req.url.pathname !== "/mcp") return json(404, { error: "not found" });
    let call;
    try {
      call = JSON.parse(req.body);
    } catch {
      return json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    }
    const { name, arguments: args = {} } = call?.params || {};
    if (name === "agent_by_token_address") {
      const a = byBadge.get(args.token_address);
      if (!a || args.network !== "testnet") return text(null);
      return text({
        token_id: a.tokenId,
        owner_account: a.owner,
        agent_wallet: null,
        status: a.status,
        agent_uri: a.agentUri,
        metadata_hash_hex: sha256Hex(a.cardText),
        external_reference: a.key ? { key: { namespace: a.key.namespace, key_type: a.key.key_type, public_key_hex: a.key.public_key_hex } } : null,
      });
    }
    if (name === "owner_of_key") {
      const a = agents.find((x) => x.key && x.key.public_key_hex === args.external_key?.public_key_hex);
      return text(a ? { owner_account: a.owner, status: "Active" } : null);
    }
    return json(200, { jsonrpc: "2.0", id: call?.id ?? 1, error: { code: -32601, message: `unknown tool ${name}` } });
  });
}

// One seller on `host`: a landing answer, its OpenAPI, its Agent Card at /.well-known/agent-card.json (the text as
// given, or none), and one paid GET route.
export function cardSeller(ctx, { host, brand, about, path, usd, summary, payTo, cardText, deliver }) {
  const accepts = [option({ usd, payTo })];
  ctx.world.route(host, async (req) => {
    const p = req.url.pathname;
    if (p === "/") return landing(brand, about);
    if (p === "/openapi.json") return openapi(brand, { [path]: { usd, summary } });
    if (p === "/.well-known/agent-card.json" && cardText) return new Response(cardText, { status: 200, headers: { "content-type": "application/json" } });
    if (p === path && req.method === "GET") return paidRoute(ctx, req, { accepts, description: summary, deliver: async () => json(200, deliver(req)) });
    return notFound();
  });
}
