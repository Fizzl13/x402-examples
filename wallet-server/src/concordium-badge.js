// Verified by Concordium, for the sellers an agent finds and pays: x402 Doctor's seller check
// (POST /api/v1/concordium/seller) reads the seller's Agent Card, its badge's agent in Concordium's Agent Registry and
// the payTo against it, and a zero-knowledge seller proof when one is served. The wallet shows it next to a seller
// (Find, approvals, receipts) and stops a payment whose seller shows a badge that doesn't hold up for that payTo.
//
//   check(url, accepts?, networks?) -> null (no badge, or the check couldn't be done) or
//     { verdict: "verified" | "partial" | "problem", summary, network, tokenId, tokenAddress, owner, facts: ["adult", …] }
//
// Answers are kept a while (a seller's badge doesn't change by the minute), a failed or slow check never stops or
// slows a payment for long: after `timeoutMs` it counts as no badge, and it is asked again a few minutes later.
export const DOCTOR_URL = "https://x402-doctor.fizzl.eu";
// The chains this wallet pays on where a badge can speak for the payout address: EVM, Solana (USDC from the owner's
// Phantom or Solflare) and Concordium (from the owner's phone). Find asks Doctor about the payout addresses there only.
// Concordium's Agent Registry binds keys of these chains with ordinary wallet signatures (CIS-8 "tier 1" in
// agent-registry.concordium.com/chains.json; Doctor reads Solana ed25519 bindings). It lists no XRP Ledger, and
// Algorand and Stellar only with raw signatures (tier 2), so a seller that also takes payment there would otherwise
// never show as verified.
export const FIND_NETWORKS = ["eip155", "solana", "ccd"];
const KEEP_MS = { verified: 6 * 3600_000, partial: 6 * 3600_000, problem: 3600_000, none: 24 * 3600_000, error: 5 * 60_000 };

export function createSellerBadges({ doctorUrl = DOCTOR_URL, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 6000, enabled = true } = {}) {
  const cache = new Map(); // key -> { at, keep, value }
  const inFlight = new Map();
  const keyOf = (url, accepts, networks) => `${url}|${(accepts ?? []).map((a) => `${a.network}:${String(a.payTo).toLowerCase()}`).sort().join(",")}|${(networks ?? []).join(",")}`;

  async function ask(url, accepts, networks) {
    const res = await fetchImpl(`${doctorUrl.replace(/\/$/, "")}/api/v1/concordium/seller`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": "fizzl-wallet/1 (seller badge)" },
      body: JSON.stringify({ url, ...(accepts?.length ? { accepts } : {}), ...(networks?.length ? { networks } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`x402 Doctor answered HTTP ${res.status}`);
    const j = await res.json();
    const b = j?.badge;
    if (!b || !["verified", "partial", "problem"].includes(b.verdict)) return null;
    const facts = j.proof?.status === "verified" && Array.isArray(j.proof.facts) ? j.proof.facts.filter((f) => typeof f === "string").slice(0, 8) : [];
    return {
      verdict: b.verdict,
      summary: String(b.summary ?? "").slice(0, 600),
      network: b.agent?.network ?? null,
      tokenId: b.agent?.tokenId ?? null,
      tokenAddress: b.agent?.tokenAddress ?? null,
      owner: b.agent?.owner ?? null,
      facts,
    };
  }

  return {
    enabled,
    // The seller's badge for this URL (and, at payment time, the payTo about to be paid; in Find, the payTos on the
    // chains this wallet pays on). Never throws.
    async check(url, accepts = null, networks = null) {
      if (!enabled || typeof url !== "string" || !/^https:\/\//i.test(url)) return null;
      const key = keyOf(url, accepts, networks);
      const hit = cache.get(key);
      if (hit && now() - hit.at < hit.keep) return hit.value;
      if (inFlight.has(key)) return inFlight.get(key);
      const p = ask(url, accepts, networks)
        .then((value) => { cache.set(key, { at: now(), keep: KEEP_MS[value?.verdict ?? "none"], value }); return value; })
        .catch(() => { cache.set(key, { at: now(), keep: KEEP_MS.error, value: null }); return null; })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, p);
      if (cache.size > 5000) cache.delete(cache.keys().next().value);
      return p;
    },
    // Only what is already known, without asking (for a page that lists many sellers at once).
    known(url, accepts = null, networks = null) { const hit = cache.get(keyOf(url, accepts, networks)); return hit && now() - hit.at < hit.keep ? hit.value : undefined; },
  };
}

// The payTos an EVM payment signature pays (an EIP-3009 transfer authorization): what Doctor checks the badge against.
export function acceptsFor(request) {
  const td = request?.type === "signature" ? request.typedData : null;
  if (!td || td.primaryType !== "TransferWithAuthorization" || typeof td.message?.to !== "string" || !request.chainId) return null;
  return [{ network: `eip155:${request.chainId}`, payTo: td.message.to, ...(typeof td.domain?.verifyingContract === "string" ? { asset: td.domain.verifyingContract } : {}) }];
}
