// Connector payments on Concordium, signed and sent by the owner's own Concordium Browser Wallet (src/connector-pay.js
// uses this). That wallet signs a sponsored transaction only once the sponsor has signed it, and then sends it itself
// (sendSponsoredTransaction), so the seller's Concordium facilitator signs first: its POST /prepare (named in the
// offer's extra.prepare) builds the transfer from the owner's account, tagged with a memo for a ticket only this server
// knows, and signs it as sponsor (Fizzl13/x402-examples concordium-facilitator, SPEC "Sponsor first"). The approve
// page checks that transaction is the payment shown, the wallet signs and sends it, and this server pays the seller
// with { submittedTransaction: { hash, ticket } }; the seller's facilitator checks it on chain.
//
// The money moves when the wallet sends the transaction, before the seller answers. That is why it goes through the
// same checks first as every connector payment (the seller's record in x402 Doctor's Trust Index, the price limit).
//
// A seller may sell only to buyers who prove something about the person behind the paying account (extra.buyerProof:
// adult, eu-residence, eu-nationality, id-document-valid, outside-embargo). The approve page then asks the wallet for that
// zero-knowledge proof, for the challenge tied to the paying account; it rides along to /prepare and to the seller,
// and is kept for the owner's next payment from that account (30 days), so the wallet asks once.
import { createHash } from "node:crypto";
import { receiptOf, canonicalReceipt, receiptMemo, receiptProblem } from "./concordium-receipt.js";

export const CONCORDIUM_MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
export const CONCORDIUM_TESTNET = "ccd:4221332d34e1694168c2a0c0b3fd0f27";
const NETWORKS = { [CONCORDIUM_MAINNET]: { name: "Concordium", key: "mainnet" }, [CONCORDIUM_TESTNET]: { name: "Concordium testnet", key: "testnet" } };
// Mainnet: the dollar stablecoins x402 sellers ask for, priced 1:1, and CCD at the chain's own rate (usdPerCcd, from
// src/ccd-rate.js). Testnet: anything, worth nothing.
const MAINNET_DOLLARS = { USDR: 6 };
const isCcd = (asset) => String(asset).toUpperCase() === "CCD";
export const BUYER_PROOF_EXTENSION = "concordium-buyer-proof";
export const FACTS = ["adult", "eu-residence", "eu-nationality", "id-document-valid", "outside-embargo"];
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
export const isConcordiumAccount = (s) => typeof s === "string" && ACCOUNT_RE.test(s);

// The facts a seller asks the buyer to prove: [] none; null when it asks something this wallet can't prove.
export function askedFacts(extra) {
  const raw = extra?.buyerProof;
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.facts) ? raw.facts : null;
  if (!list || !list.length || list.some((f) => !FACTS.includes(f))) return null;
  return [...new Set(list)];
}

// The Concordium "exact" offers in an x402 v2 challenge that this wallet can pay sponsor-first, in the seller's order
// (x402 Doctor: USDR, then CCD). allowHttp: a plain-http prepare endpoint too (tests and local runs, with allowPrivate).
// usdPerCcd: dollars per CCD; without it a CCD offer on mainnet is left out.
export function concordiumOffers(challenge, { allowHttp = false, usdPerCcd = null } = {}) {
  const offers = [];
  if (!challenge || Number(challenge.x402Version) !== 2 || !Array.isArray(challenge.accepts)) return offers;
  for (const a of challenge.accepts) {
    const net = NETWORKS[a?.network];
    if (a?.scheme !== "exact" || !net) continue;
    const amount = String(a.amount ?? "");
    const extra = a.extra ?? {};
    if (!/^[1-9]\d{0,17}$/.test(amount) || !isConcordiumAccount(a.payTo) || !isConcordiumAccount(extra.feePayer) || a.payTo === extra.feePayer) continue;
    if (typeof a.asset !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(a.asset)) continue;
    let prepare;
    try { prepare = new URL(String(extra.prepare ?? "")); } catch { continue; }
    if (!(prepare.protocol === "https:" || (allowHttp && prepare.protocol === "http:")) || prepare.username || prepare.password) continue;
    const testnet = net.key === "testnet";
    const ccd = isCcd(a.asset);
    const decimals = ccd ? 6 : MAINNET_DOLLARS[a.asset];
    if (!testnet && (decimals === undefined || (ccd && !(usdPerCcd > 0)))) continue;
    const facts = askedFacts(extra);
    if (facts === null) continue;
    const price = testnet ? 0 : ccd ? Number(((Number(amount) / 1e6) * usdPerCcd).toFixed(6)) : Number(amount) / 10 ** decimals;
    offers.push({
      network: a.network, networkName: net.name, networkKey: net.key, testnet, accepted: a, resource: challenge.resource ?? null, amount, asset: a.asset,
      price, payTo: a.payTo, feePayer: extra.feePayer, prepare: prepare.href, facts,
    });
  }
  return offers;
}

// The first of those offers, or null.
export const concordiumOffer = (challenge, opts) => concordiumOffers(challenge, opts)[0] ?? null;

// The challenge a buyer proof is made for: tied to one network and the account that pays (the facilitator recomputes it).
export const buyerChallenge = (networkKey, account) => createHash("sha256").update(`concordium-x402-buyer-proof:v1|${networkKey}|${account}`).digest("hex");

// A buyer-proof file from the approve page, before it is passed on: the right shape, network, account and challenge,
// and every fact the seller asks. The seller's facilitator verifies the proof itself (on chain, with Concordium's
// verifier); this only keeps a wrong file from being sent. null when it is fine, else why not.
export function proofProblem(file, offer, account) {
  if (!file || typeof file !== "object" || file.type !== "concordium-x402-buyer-proof" || file.version !== 1) return "That isn't a Concordium buyer proof.";
  if (file.network !== offer.networkKey) return `That proof is for ${file.network}, not ${offer.networkKey}.`;
  if (file.account !== account) return "That proof is for another account than the one paying.";
  if (String(file.challenge).toLowerCase() !== buyerChallenge(offer.networkKey, account)) return "That proof was made for another challenge.";
  if (!Array.isArray(file.proves) || offer.facts.some((f) => !file.proves.includes(f))) return `The seller asks you to prove ${offer.facts.join(", ")}.`;
  if (!file.presentation || typeof file.presentation !== "object" || JSON.stringify(file).length > 32_000) return "That proof has no presentation.";
  return null;
}

// Ask the seller's facilitator for the sponsored transaction. Returns { transaction, ticket, expiry, receipt, memo } or
// { error }. receipt: what the transfer's memo commits to (src/concordium-receipt.js), built here from the offer and the
// ticket and taken only when the facilitator's is the same; memo: the text the page checks in the transaction. A
// facilitator from before receipts gives none: then both are null.
export async function prepareAt(offer, sender, proof, { fetch: fetchImpl, ua, timeoutMs = 20_000 }) {
  let res, j;
  try {
    res = await fetchImpl(offer.prepare, {
      method: "POST", redirect: "manual", headers: { "content-type": "application/json", "user-agent": ua },
      body: JSON.stringify({ paymentRequirements: offer.accepted, sender, ...(offer.resource?.url ? { resource: offer.resource.url } : {}), ...(proof ? { extensions: { [BUYER_PROOF_EXTENSION]: proof } } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    j = await res.json();
  } catch { return { error: "The seller's Concordium facilitator can't be reached right now. Try again in a minute." }; }
  if (res.status !== 200 || !j?.transaction || typeof j.ticket !== "string") {
    const insufficient = j?.error === "insufficient_funds";
    const why = insufficient ? "That account has too little to pay this." : j?.message || j?.error || `HTTP ${res.status}`;
    return { error: `The seller's facilitator didn't prepare the payment: ${String(why).slice(0, 300)}`, ...(insufficient ? { insufficient } : {}) };
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(j.ticket) || JSON.stringify(j.transaction).length > 16_000) return { error: "The seller's facilitator answered with something that isn't a payment." };
  let receipt = null;
  if (j.receipt !== undefined && j.receipt !== null) {
    const a = offer.accepted ?? {};
    const mine = receiptOf({ network: a.network, asset: a.asset, amount: a.amount, payTo: a.payTo, resource: offer.resource?.url ?? null, ticket: j.ticket });
    if (receiptProblem(j.receipt) || canonicalReceipt(j.receipt) !== canonicalReceipt(mine)) return { error: "The seller's facilitator gave a receipt that isn't this payment's." };
    receipt = mine;
  }
  return { transaction: j.transaction, ticket: j.ticket, expiry: Number(j.expiry) || null, receipt, memo: receipt ? receiptMemo(receipt) : null };
}

// Checks on the prepared transaction (Transaction.toJSON) that need no SDK: who sends it, who sponsors it, that the
// sponsor signed and the expiry is near. The approve page checks the transfer itself (recipient and amount) with the
// SDK before the wallet shows it; the seller's facilitator checks it again on chain.
export function preparedProblem(tx, offer, sender, nowS) {
  const h = tx?.header;
  if (tx?.version !== 1 || !h) return "That isn't a sponsored Concordium transaction.";
  const addr = (v) => (typeof v === "string" ? v : v?.address ?? v?.account ?? null);
  if (addr(h.sender) !== sender) return "The prepared transaction is from another account.";
  if (addr(h.sponsor?.account ?? h.sponsor) !== offer.feePayer) return "The prepared transaction isn't sponsored by the seller's facilitator.";
  if (!tx.signatures?.sponsor || !Object.keys(tx.signatures.sponsor).length) return "The seller's facilitator didn't sign the transaction.";
  if (tx.signatures?.sender && Object.keys(tx.signatures.sender).length) return "The prepared transaction is already signed by someone.";
  const expiry = Number(h.expiry);
  if (!(expiry > nowS) || expiry > nowS + 600) return "The prepared transaction's time limit is off.";
  return null;
}

// What the agent and page call this way to pay.
// more: the seller's other Concordium offers this wallet pays when the account holds too little of the first.
export const label = (offer, more = []) => {
  const assets = [...new Set([offer.asset, ...more.map((o) => o.asset)])].join(" or ");
  return offer.testnet ? `${assets} on Concordium testnet (Concordium Wallet)` : `${assets} on Concordium (Concordium Wallet)`;
};
