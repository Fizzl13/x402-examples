// A sponsor-first Concordium payment found on chain by its memo, for when the wallet's answer never reaches the
// approve page. Found in a real test (11 Nov 2026): with the Concordium app on the same iPhone, Safari is paused while
// the app is in front, and the WalletConnect reply with the transaction hash was lost. The app had paid, but the page
// never told this server, so the seller was never paid and the agent got no answer.
//
// The memo is this purchase's own: the receipt's fingerprint ("x402r:" + SHA-256, src/concordium-receipt.js) or, from
// a facilitator before receipts, "x402:" + sha256(ticket). Both hold the secret ticket, so no other transaction
// carries it. Read-only, from Concordium's wallet proxy (the paying account's recent transactions):
//   CCD     a transfer whose memo is this one;
//   tokens  (USDR) the wallet proxy shows no memo for a token transfer, so a token transfer from this account to the
//           payTo in that token is asked of the seller's facilitator (POST /receipt { receipt, tx }), which reads its
//           own node and compares the memo. Only with a receipt (a facilitator from before receipts has no /receipt).
// Returns the transaction hash, or null.

const LOOKBACK_MS = 2 * 60_000; // clocks differ; the transaction can't be older than the prepare call
const MAX_ASKED = 3;

// The memo's text: the CBOR text string, as an embedded item (tag 24 around a byte string) or plain.
function memoText(hex) {
  if (typeof hex !== "string" || !/^([0-9a-f]{2})+$/i.test(hex)) return null;
  const text = Buffer.from(hex, "hex").toString("latin1");
  return (text.match(/x402r?:[0-9a-f]{64}/) || [])[0] ?? null;
}

export async function findSent({ walletProxy, from, memo, asset, payTo, receipt = null, receiptUrl = null, since, fetch: fetchImpl, sellerFetch = fetchImpl, timeoutMs = 8000 }) {
  if (!walletProxy || !from || !memo) return null;
  const res = await fetchImpl(`${walletProxy.replace(/\/+$/, "")}/v3/accTransactions/${encodeURIComponent(from)}?limit=20&order=descending`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return null;
  const list = (await res.json())?.transactions ?? [];
  const ccd = String(asset).toUpperCase() === "CCD";
  let asked = 0;
  for (const t of list) {
    if (!t || typeof t.transactionHash !== "string" || !/^[0-9a-f]{64}$/.test(t.transactionHash)) continue;
    if ((Number(t.blockTime) || 0) * 1000 < since - LOOKBACK_MS) break; // newest first: the rest is older
    const d = t.details ?? {};
    if (d.outcome !== "success") continue;
    if (ccd) {
      if (memoText(d.memo) === memo && d.transferDestination === payTo) return t.transactionHash;
      continue;
    }
    if (d.type !== "tokenUpdate" || d.tokenId !== asset || d.transferDestination !== payTo || !receipt || !receiptUrl || asked >= MAX_ASKED) continue;
    asked++;
    try {
      const r = await sellerFetch(receiptUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ receipt, tx: t.transactionHash }), signal: AbortSignal.timeout(timeoutMs) });
      if ((await r.json().catch(() => null))?.valid === true) return t.transactionHash;
    } catch { /* the next one, or not found this time */ }
  }
  return null;
}

// Whether a transaction hash the page reports is a payment from this account to this payTo: true, false (it failed
// on chain, or it is another transaction), or null while the chain doesn't show it (yet) or can't be read. Anyone with
// the page's link can report a hash, so it is not taken as "sent" on its own.
export async function sentOnChain({ walletProxy, from, hash, payTo, fetch: fetchImpl, timeoutMs = 8000 }) {
  if (!walletProxy || !from || !hash) return null;
  const res = await fetchImpl(`${walletProxy.replace(/\/+$/, "")}/v3/accTransactions/${encodeURIComponent(from)}?limit=20&order=descending`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return null;
  const t = ((await res.json())?.transactions ?? []).find((x) => x?.transactionHash === hash);
  if (!t) return null;
  return t.details?.outcome === "success" && t.details.transferDestination === payTo;
}

export { memoText };
