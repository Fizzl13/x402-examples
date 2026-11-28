// The owner's spending rules for an agent, anchored on Concordium: an extension in the Agent Card this server hosts
// for an agent's own Verified by Concordium badge (src/concordium-agent-badge.js). The card's SHA-256 is pinned in
// Concordium's Agent Registry (CIS-8004) by the owner's own account, the one they proved their identity with, so the
// rules in it are the owner's, on chain, and anyone can check them without asking this server:
//   - issuer: the public key that signs the agent's x402 mandates (src/mandate.js, x402-mandate/1). A seller or a
//     pre-sign check that is shown a mandate can see the key belongs to a person Concordium verified;
//   - limits: the owner's limits per token (per payment, per day; one budget for all their agents) and what happens
//     above them (the owner is asked);
//   - mandate: the agent's current mandate (budget, per payment, until when, what for, how many sellers, its nonce), so a
//     mandate shown later can be matched to the one anchored. Never the spent amount, balances or seller addresses.
// When the rules change, the card no longer matches: the dashboard offers to pin the new card (setAgentURI, signed by
// the owner, free through Concordium's registry sponsor service).
import { jcs } from "./mandate.js";
import { formatUnits } from "viem";

export const MANDATE_EXT = "https://fizzl.eu/a2a/spending-rules/v1";

const amount = (v) => (v === null || v === undefined || v === "" ? null : String(v));
const atomic = (v) => (v === null || v === undefined ? null : formatUnits(BigInt(v), 6));

// The extension's params from the wallet's rules. policy: the account's raw policy ({ tokens: { SYMBOL: { perTx,
// perDay } }, unknownTokens, window, allow? }); terms: the agent's mandate as kept (src/mandate.js cleanTerms) or null.
export function rulesParams({ issuer = null, policy = null, terms = null }) {
  const tokens = {};
  for (const [token, l] of Object.entries(policy?.tokens ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    tokens[token] = { perTx: amount(l?.perTx), perDay: amount(l?.perDay) };
  }
  const allow = policy?.allow ?? policy?.allowList ?? null;
  return {
    v: "1",
    issuer: issuer ?? null,
    limits: {
      tokens,
      window: String(policy?.window ?? "24h"),
      otherTokens: String(policy?.unknownTokens ?? "ask"),
      sellers: Array.isArray(allow) && allow.length ? `an allow list of ${allow.length}` : "any",
      aboveLimits: "the owner approves or denies on their phone or dashboard; no answer means not paid",
      sharedBy: "all of the owner's agents in this wallet (one budget)",
    },
    mandate: terms ? {
      v: "x402-mandate/1",
      cap: atomic(terms.cap),
      perPayment: atomic(terms.perPayment),
      asset: "USDC on Base",
      sellers: terms.recipients?.[0] === "*" ? "any" : `${terms.recipients?.length ?? 0}`,
      notAfter: terms.notAfter,
      purpose: terms.purpose,
      nonce: terms.nonce,
    } : null,
  };
}

// The card with the rules extension (replacing an older one), as the exact text that will be hashed and served.
export function withRules(cardJson, params) {
  const card = JSON.parse(cardJson);
  if (!card || typeof card !== "object") throw new Error("not an Agent Card");
  card.capabilities = card.capabilities && typeof card.capabilities === "object" ? card.capabilities : {};
  const ext = Array.isArray(card.capabilities.extensions) ? card.capabilities.extensions.filter((e) => e?.uri !== MANDATE_EXT) : [];
  ext.push({
    uri: MANDATE_EXT,
    description: "The owner's spending rules for this agent, pinned on Concordium with this card: the key that signs its x402 mandates, the limits per token, and its current mandate.",
    required: false,
    params,
  });
  card.capabilities.extensions = ext;
  return JSON.stringify(card, null, 2);
}

// The rules a card carries, or null.
export function rulesOf(cardJson) {
  try {
    const card = JSON.parse(cardJson);
    return card?.capabilities?.extensions?.find?.((e) => e?.uri === MANDATE_EXT)?.params ?? null;
  } catch { return null; }
}

export const sameRules = (a, b) => (a ?? null) !== null && (b ?? null) !== null && jcs(a) === jcs(b);

// Does a signed x402-mandate/1 envelope match the rules a pinned card carries? For a seller or a pre-sign check that
// is shown a mandate: same issuer key, same nonce, same budget and per-payment limit, same end date. The signature
// itself is checked as usual (src/mandate.js); this says whose it is.
export function mandateMatchesRules(envelope, params) {
  const m = envelope?.mandate ?? envelope;
  if (!m || !params?.issuer || !params?.mandate) return { match: false, reason: "the card anchors no mandate" };
  if (m.issuer !== params.issuer) return { match: false, reason: "signed by another key than the one the owner anchored" };
  if (m.nonce !== params.mandate.nonce) return { match: false, reason: "not the mandate the owner anchored (another nonce)" };
  if (atomic(m.cap) !== params.mandate.cap || atomic(m.perPayment ?? null) !== params.mandate.perPayment || m.notAfter !== params.mandate.notAfter) {
    return { match: false, reason: "its terms differ from the anchored ones" };
  }
  return { match: true };
}
