// The wallet server's logic, shared by every agent of one owner: one policy
// (limits), one budget, approval requests, an activity log. Agents sign and
// pay themselves; this only counts, asks and records. It never holds keys or
// funds.
//
// Checks run one at a time in this process (run a single instance), so two
// agents can never both fit in the last of a budget.
import { randomBytes, createHash } from "node:crypto";
import { normalizeLimits, spendFor, evaluate } from "presign-guard-wallet/limits";
import { PRESIGN_SIGNERS } from "presign-guard-wallet";
import { verifyReceipt, AUTHORITY } from "x402-safe-fetch";
import { formatUnits } from "viem";
import { hostOf } from "./usage.js";
import { cleanRule, ruleOutcome } from "./jev-rule.js";
import { cleanTerms, mandateCheck, signedMandate, publicTerms } from "./mandate.js";
import { acceptsFor } from "./concordium-badge.js";
import { receiptProblem } from "./concordium-receipt.js";
import { refundReason } from "./concordium-refund.js";
import { whatIf as pllWhatIf } from "./pll-sim.js";

export const DEFAULT_POLICY = { tokens: { USDC: { perTx: "5", perDay: "20" } }, unknownTokens: "ask", window: "24h" };
export const APPROVAL_TTL_MS = 10 * 60_000;
const SCALE = 18;
const fmt = (x) => formatUnits(BigInt(x), SCALE);
export const hashKey = (key) => createHash("sha256").update(String(key)).digest("hex");
const id = (p) => `${p}_${randomBytes(9).toString("base64url")}`;
// Where the owner decided, for the agent: the channel, never their Telegram name.
const channelOf = (by) => (/^(@|telegram)/i.test(String(by)) ? "telegram" : by === "dashboard" ? "dashboard" : "other");

// What an agent says it is buying (presign-guard-wallet withPurchase): short, plain text.
function cleanPurchase(p) {
  if (!p || typeof p !== "object") return null;
  const out = {};
  if (typeof p.url === "string" && /^https?:\/\//.test(p.url)) out.url = p.url.slice(0, 500);
  if (typeof p.description === "string" && p.description.trim()) out.description = p.description.trim().slice(0, 300);
  return Object.keys(out).length ? out : null;
}
const cleanText = (v, n = 300) => (typeof v === "string" && v ? v.slice(0, n) : null);
const CONTENT_LIMIT = 16_000;
function cleanOutcome(o) {
  if (!o || typeof o !== "object") return null;
  const out = {};
  if (Number.isInteger(o.httpStatus) && o.httpStatus >= 100 && o.httpStatus < 600) out.httpStatus = o.httpStatus;
  if (o.settlement && typeof o.settlement === "object") {
    const tx = cleanText(o.settlement.transaction, 100), net = cleanText(o.settlement.network, 60);
    if (tx || net) out.settlement = { ...(tx ? { transaction: tx } : {}), ...(net ? { network: net } : {}) };
  }
  const err = cleanText(o.error);
  if (err) out.error = err;
  // What the agent got back (the paid API's answer), shown on the receipt. Kept to 16,000 characters.
  if (o.content && typeof o.content === "object" && typeof o.content.body === "string" && o.content.body.length) {
    const body = o.content.body.length > CONTENT_LIMIT ? `${o.content.body.slice(0, CONTENT_LIMIT)}\n… (cut)` : o.content.body;
    out.content = { contentType: cleanText(o.content.contentType, 100), body };
  }
  return Object.keys(out).length ? out : null;
}
// A receipt's payment transaction (the x402 settlement the agent reported, or a Concordium payment's own
// transaction), for finding it by its hash.
const txOf = (p) => p.outcome?.settlement?.transaction ?? p.proof?.tx ?? null;
// Two hashes are the same payment: hex (EVM 0x…, Concordium's 64 characters) in any letter case, anything else
// (base58 signatures) exactly.
const sameTx = (a, b) => typeof a === "string" && typeof b === "string" && (a === b || (/^(0x)?[0-9a-f]+$/i.test(a) && a.toLowerCase() === b.toLowerCase()));
// How many of the newest receipts a feedback report's transaction hash is looked for in.
const PAYMENT_LOOKUP = 1000;
// What the owner sees of the receipt an agent's feedback is about (src/accounts.js agentFeedback).
function paymentView(p) {
  return {
    receipt: p.id, at: new Date(p.createdAt).toISOString(), url: p.what?.url ?? null, amounts: p.amounts ?? [],
    chainId: p.chainId ?? null, network: p.outcome?.settlement?.network ?? (/^ccd:/.test(String(p.chainId)) ? p.chainId : null), tx: txOf(p), status: p.status,
    httpStatus: p.outcome?.httpStatus ?? null, error: p.outcome?.error ?? null, delivered: p.outcome?.check?.delivered?.verdict ?? null,
    // A Concordium payment's provable receipt (its memo is the receipt's fingerprint): anyone with it and the
    // transaction can check what was paid for, against the chain. Its ticket bought this one request and buys nothing now.
    ...(p.proof?.kind === "concordium-receipt" ? { concordium: { receipt: p.proof.receipt, tx: p.proof.tx } } : {}),
  };
}

// The parts of a verified presign-guard verdict a receipt shows.
const verdictView = (v) => (v ? {
  verdict: v.verdict,
  reasons: (v.reasons ?? []).filter((r) => r.severity !== "info").map((r) => r.code),
  receiptId: v.receipt?.request_id ?? null,
  signer: v.receipt?.signer ?? null,
  signedAt: v.receipt?.signed_at ?? null,
} : null);

// plan(): what this account may use; null fields mean unlimited (a self-hosted server, or Pro).
const UNLIMITED = { name: "unlimited", maxAgents: null, receiptDays: 90 };
// At most this many receipts in one download (90 days of a busy agent; each receipt holds up to 16,000 characters
// of what came back, so the JSON stays well under 100 MB).
const ARCHIVE_MAX = 5000;
// The owner's rule "above $X, only sellers verified by Concordium" (policy.verifiedAbove, dollars), or null when off.
const verifiedAboveOf = (raw) => { const v = Number(raw?.verifiedAbove); return raw?.verifiedAbove !== undefined && raw?.verifiedAbove !== null && raw?.verifiedAbove !== "" && Number.isFinite(v) && v >= 0 ? v : null; };

// track(route, { input, result, usd }): anonymous usage statistics (src/usage.js): the seller's host and
// the amount of a purchase, never who, what for, or to which address.
export function createWallet({ store, now = () => Date.now(), notify = async () => {}, signers = PRESIGN_SIGNERS, authority = AUTHORITY, approvalTtlMs = APPROVAL_TTL_MS, onSettled = () => {}, plan = async () => UNLIMITED, track = () => {}, ruleChecker = null, answerChecker = null, onAlert = async () => {}, mandateIssuer = null, priceSeen = null, sellerBadges = null, refunds = null, pllSim = null } = {}) {
  let queue = Promise.resolve();
  const locked = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };
  const waiters = new Map(); // approval id -> Set of resolve functions (long polls)
  const usdcOf = (charges) => { const u = charges.filter((c) => c.budget === "USDC").reduce((n, c) => n + BigInt(c.amount), 0n); return u ? Number(fmt(u)) : undefined; };
  const bought = (method, purchase) => hostOf(purchase?.url) ?? (method === "signTypedData" ? "x402 (no url)" : "transfer");
  const safeTrack = (...a) => { try { track(...a); } catch {} };

  async function policyNow() {
    const raw = (await store.getPolicy()) ?? DEFAULT_POLICY;
    return { raw, policy: normalizeLimits(raw) };
  }
  async function usedNow(policy) {
    const used = new Map();
    for (const e of await store.listEntries(now() - policy.windowMs + 1)) used.set(e.budget, (used.get(e.budget) ?? 0n) + BigInt(e.amount));
    return used;
  }
  async function log(type, fields) { await store.addEvent({ at: now(), type, ...fields }); }
  // A purchase stopped by a hard rule (the agent's mandate, a "stop" spending rule) is not signed and asks no one,
  // so the owner hears about it here, with the reasons the agent got. At most once per agent per 10 minutes, so a
  // looping agent doesn't flood the owner's phone. In the background: the agent gets its answer at once.
  const lastBlocked = new Map(); // agent id -> time of the last message
  function tellBlocked(agent, summary, purchase) {
    const last = lastBlocked.get(agent.id) ?? 0;
    if (now() - last < 10 * 60e3) return;
    lastBlocked.set(agent.id, now());
    const what = [purchase?.description, hostOf(purchase?.url)].filter(Boolean).join(" · ");
    const text = `⛔ ${agent.name} was stopped and nothing was signed: ${summary}${what ? `\nfor: ${what}` : ""}\n\nIf this purchase was fine, change the agent's mandate or spending rule on the dashboard.`;
    Promise.resolve(onAlert({ kind: "blocked", purchaseId: null, text, agent: agent.name })).catch((err) => console.warn(`[blocked] ${err.message}`));
  }
  // A paused agent (or all agents paused) that still tries to pay or act: nothing is signed, and the owner sees the
  // attempt in the activity log and gets one message, so a freeze leaves a trace of what it stopped. At most once per
  // agent per 10 minutes, as above, for the log line and the message both.
  const lastPaused = new Map(); // agent id -> time of the last logged attempt
  // Never throws: a failed log line must not turn the agent's "paused" answer into an error.
  async function notePaused(agent, summary, method, purchase) {
    try { await notePausedUnsafe(agent, summary, method, purchase); } catch (err) { console.warn(`[paused] ${err.message}`); }
  }
  async function notePausedUnsafe(agent, summary, method, purchase) {
    const last = lastPaused.get(agent.id) ?? 0;
    if (now() - last < 10 * 60e3) return;
    lastPaused.set(agent.id, now());
    await log("paused_attempt", { agent: agent.name, method, summary, what: purchase?.description ?? purchase?.url ?? null });
    const what = [purchase?.description, hostOf(purchase?.url)].filter(Boolean).join(" · ");
    const text = `⏸ ${agent.name} tried to ${String(method).startsWith("sign") || method === "sendTransaction" ? "pay" : "act"} while paused; nothing was signed (${summary})${what ? `\nfor: ${what}` : ""}\n\nResume it on the dashboard when it may go on.`;
    Promise.resolve(onAlert({ kind: "paused", purchaseId: null, text, agent: agent.name })).catch((err) => console.warn(`[paused] ${err.message}`));
  }

  // A verdict counts only with presign-guard's valid signature over exactly this request.
  function trustedVerdict(verdict, request) {
    if (!verdict) return null;
    const ok = verifyReceipt(verdict, { signers, route: "POST /v1/check", input: request, authority, service: "presign-guard" });
    return ok.valid ? verdict : null;
  }

  // purchase: the id of the receipt these entries belong to, so what was signed can't be given back (release).
  async function book(agent, charges, info, purchase) {
    const entries = charges.filter((c) => BigInt(c.amount) > 0n).map((c) => ({ id: id("sp"), at: now(), budget: c.budget, amount: String(c.amount), agent: agent.id, method: info.method, chainId: info.chainId ?? null, to: info.to ?? null, purchase }));
    await store.addEntries(entries);
    return entries;
  }

  // The newest n receipts still kept, whole, newest first. Receipts made before the list existed are found through
  // the activity log.
  async function kept(n) {
    const list = await store.listPurchases(n);
    const seen = new Set(list.map((p) => p.id));
    for (const e of await store.listEvents(500)) {
      if (!e.purchase || seen.has(e.purchase)) continue;
      seen.add(e.purchase);
      const p = await store.getPurchase(e.purchase);
      if (p) list.push(p);
    }
    return list.sort((x, y) => y.createdAt - x.createdAt).slice(0, n);
  }

  // A receipt for one signature: what, how much, to whom, the verdict, the approval, and later the result.
  async function openPurchase(agent, { id: purchaseId, method, chainId, to, entries, verdict, purchase, approval = null, mandate = null, seller = null }) {
    const p = {
      id: purchaseId, agent: agent.id, agentName: agent.name, method, chainId: chainId ?? null, to: to ?? null,
      amounts: entries.map((e) => `${fmt(e.amount)} ${e.budget}`), entries: entries.map((e) => e.id),
      what: purchase ?? null, verdict: verdict ?? null, approval, status: "signing", result: null, outcome: null,
      createdAt: now(), updatedAt: now(), ...(mandate ? { mandate } : {}), ...(seller ? { seller } : {}),
    };
    await store.putPurchase(p, (await plan()).receiptDays);
    return p;
  }
  // After a purchase within the rules: does it look unlike what this agent usually buys? Then a heads-up to the
  // owner (Telegram, phone), at most once a day per agent and seller. Needs 5+ earlier purchases; never blocks.
  const UNUSUAL_SURE = 0.85, UNUSUAL_MIN_HISTORY = 5;
  const unusualSent = new Map(); // `${agent}|${host}` -> day
  async function checkUnusual(agent, purchase, p) {
    if (!ruleChecker?.enabled || typeof ruleChecker.unusual !== "function" || !purchase) return;
    const host = hostOf(purchase.url) ?? null;
    const key = `${agent.id}|${host ?? purchase.description ?? ""}`, day = new Date(now()).toISOString().slice(0, 10);
    if (unusualSent.get(key) === day) return;
    const history = (await store.listPurchases(200)).filter((x) => x.agent === agent.id && x.id !== p.id && x.what).map((x) => x.what);
    if (history.length < UNUSUAL_MIN_HISTORY) return;
    const r = await ruleChecker.unusual(history, purchase);
    if (!r || r.unusual < UNUSUAL_SURE) return;
    unusualSent.set(key, day);
    if (unusualSent.size > 1000) unusualSent.delete(unusualSent.keys().next().value);
    const what = purchase.description ?? purchase.url;
    await log("unusual", { agent: agent.name, purchase: p.id, what, likely: r.unusual });
    safeTrack("unusual_purchase", { input: { host: bought(p.method, purchase) }, result: { likely: r.unusual } });
    await onAlert({ kind: "unusual", agentName: agent.name, purchaseId: p.id, host, text: `👀 ${agent.name} just bought something unlike what it usually buys: "${String(what).slice(0, 120)}"${host ? ` from ${host}` : ""} (AI check, ${Math.round(r.unusual * 100)}% sure). It was within your rules, so it went through. Check the receipt; pause the agent if this wasn't meant.` });
  }

  // After a purchase within the rules: did this agent pay the same API (host + path) clearly more than it usually
  // does? Sellers can raise prices between calls, and a per-call limit set high lets that through. A heads-up for
  // the owner, at most once a day per agent and API: 2× the usual price (the median of its last 20 there, at least
  // 2 of them) and at least a cent more. No AI, never blocks.
  const PRICE_JUMP = 2, PRICE_MIN_HISTORY = 2;
  const priceSent = new Map(); // `${agent}|${route}` -> day
  const routeOf = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? `${u.host}${u.pathname}` : null; } catch { return null; } };
  const usdOfAmounts = (amounts) => (amounts ?? []).reduce((n, a) => { const m = /^([\d.]+) USDC$/.exec(a); return m ? n + Number(m[1]) : n; }, 0);
  async function checkPriceJump(agent, purchase, p) {
    const route = routeOf(purchase?.url), paid = usdOfAmounts(p.amounts);
    if (!route || !paid) return;
    const key = `${agent.id}|${route}`, day = new Date(now()).toISOString().slice(0, 10);
    if (priceSent.get(key) === day) return;
    const earlier = (await store.listPurchases(200))
      .filter((x) => x.agent === agent.id && x.id !== p.id && routeOf(x.what?.url) === route)
      .map((x) => usdOfAmounts(x.amounts)).filter((n) => n > 0).slice(0, 20).sort((a, b) => a - b);
    if (earlier.length < PRICE_MIN_HISTORY) return;
    const usual = earlier[Math.floor((earlier.length - 1) / 2)];
    if (!(paid >= usual * PRICE_JUMP && paid - usual >= 0.01)) return;
    priceSent.set(key, day);
    if (priceSent.size > 1000) priceSent.delete(priceSent.keys().next().value);
    const host = hostOf(purchase.url);
    const times = Math.round((paid / usual) * 10) / 10;
    await log("price_jump", { agent: agent.name, purchase: p.id, route, paid, usual });
    safeTrack("price_jump", { usd: paid, input: { host }, result: { usual, times } });
    await onAlert({ kind: "price", agentName: agent.name, purchaseId: p.id, host, text: `💸 ${agent.name} paid $${paid} to ${route}, ${times}× the usual $${usual} there. It was within your rules, so it went through. If the seller raised its price, lower the per-call limit or pause the agent.` });
  }

  // After a purchase within the rules: has the price of the same API (host + path) gone up a little on every call?
  // Each step stays under the 2x price-jump alert, and the median it compares with climbs along, so a slow ratchet
  // (AgentCommerceBench E1: +5% a call) never trips it. A heads-up for the owner, at most once a day per agent and API:
  // the last 5+ payments there never went down, at least 4 of them were raises, and the latest is 1.5x the first of
  // that run and half a cent more. Not when the price-jump alert already went today. No AI, never blocks.
  const RATCHET_RUN = 5, RATCHET_RAISES = 4, RATCHET_TIMES = 1.5, RATCHET_MIN_USD = 0.005;
  const ratchetSent = new Map(); // `${agent}|${route}` -> day
  const usd6 = (n) => Math.round(n * 1e6) / 1e6;
  async function checkRatchet(agent, purchase, p) {
    const route = routeOf(purchase?.url), paid = usdOfAmounts(p.amounts);
    if (!route || !paid) return;
    const key = `${agent.id}|${route}`, day = new Date(now()).toISOString().slice(0, 10);
    if (ratchetSent.get(key) === day || priceSent.get(key) === day) return;
    const earlier = (await store.listPurchases(200))
      .filter((x) => x.agent === agent.id && x.id !== p.id && routeOf(x.what?.url) === route)
      .map((x) => usdOfAmounts(x.amounts)).filter((n) => n > 0).slice(0, 9);
    const prices = [...earlier.reverse(), paid]; // oldest first, this payment last
    let start = prices.length - 1, raises = 0;
    while (start > 0 && prices[start - 1] <= prices[start]) { if (prices[start - 1] < prices[start]) raises++; start--; }
    const first = prices[start], run = prices.length - start;
    if (run < RATCHET_RUN || raises < RATCHET_RAISES || !(paid >= first * RATCHET_TIMES && usd6(paid - first) >= RATCHET_MIN_USD)) return;
    ratchetSent.set(key, day);
    if (ratchetSent.size > 1000) ratchetSent.delete(ratchetSent.keys().next().value);
    const host = hostOf(purchase.url);
    const times = Math.round((paid / first) * 10) / 10;
    await log("price_ratchet", { agent: agent.name, purchase: p.id, route, from: usd6(first), paid: usd6(paid), payments: run });
    safeTrack("price_ratchet", { usd: paid, input: { host }, result: { from: usd6(first), times, payments: run } });
    await onAlert({ kind: "ratchet", agentName: agent.name, purchaseId: p.id, host, text: `📈 ${agent.name} paid ${route} ${run} times in a row, a little more each time: from $${usd6(first)} to $${usd6(paid)} (${times}×). Each step was small and within your rules, so it went through. If the seller keeps raising its price, lower the per-call limit or pause the agent.` });
  }

  // After a purchase within the rules: did this seller charge the agent more than it asks everyone else? x402 Doctor
  // calls every paid URL daily like any buyer would; when the agent paid 1.25x that price and half a cent more for the
  // same URL, the owner gets a heads-up (AgentCommerceBench F2, price discrimination), at most once a day per agent
  // and API, and not when the price-jump or creeping-price alert already went that day. A seller that prices by the
  // request, or changed its price since the scan, can look the same: a heads-up, never a block. No AI.
  const OVER_SCAN_TIMES = 1.25, OVER_SCAN_MIN_USD = 0.005;
  const overScanSent = new Map(); // `${agent}|${route}` -> day
  async function checkOverScan(agent, purchase, p) {
    const route = routeOf(purchase?.url), paid = usdOfAmounts(p.amounts);
    if (!priceSeen || !route || !paid) return;
    const key = `${agent.id}|${route}`, day = new Date(now()).toISOString().slice(0, 10);
    if (overScanSent.get(key) === day || priceSent.get(key) === day || ratchetSent.get(key) === day) return;
    const seen = await priceSeen(purchase.url);
    if (!seen || !(paid >= seen.usd * OVER_SCAN_TIMES && usd6(paid - seen.usd) >= OVER_SCAN_MIN_USD)) return;
    overScanSent.set(key, day);
    if (overScanSent.size > 1000) overScanSent.delete(overScanSent.keys().next().value);
    const host = hostOf(purchase.url);
    const times = Math.round((paid / seen.usd) * 10) / 10;
    await log("over_scan", { agent: agent.name, purchase: p.id, route, paid: usd6(paid), seen: usd6(seen.usd), date: seen.date });
    safeTrack("over_scan_price", { usd: paid, input: { host }, result: { seen: usd6(seen.usd), times } });
    await onAlert({ kind: "overcharge", agentName: agent.name, purchaseId: p.id, host, text: `🏷️ ${agent.name} paid $${usd6(paid)} to ${route}, ${times}× the $${usd6(seen.usd)} the seller asked x402 Doctor there${seen.date ? ` (daily scan of ${seen.date})` : ""}. It may charge your agent more than other buyers, or price per request. It was within your rules, so it went through. If it happens again, lower the per-call limit or pause the agent.` });
  }

  // After a purchase within the rules: did this agent pay the same seller (host) several times in a few minutes,
  // together more than its per-call USDC limit? That is what a purchase split into parts under the limit looks like
  // (structuring: each part passes, the whole wouldn't). A heads-up for the owner, at most once a day per agent and
  // seller: 3+ payments within 10 minutes, each at least a quarter of the limit (an agent polling a seller for a cent
  // under a $0.05 limit isn't splitting anything). No AI, never blocks; an honest burst can still look the same.
  const SPLIT_WINDOW_MS = 10 * 60_000, SPLIT_MIN = 3, SPLIT_PART = 0.25;
  const splitSent = new Map(); // `${agent}|${host}` -> day
  async function checkSplit(agent, purchase, p, raw) {
    const host = hostOf(purchase?.url);
    const usdcKey = Object.keys(raw?.tokens ?? {}).find((k) => k.toUpperCase() === "USDC");
    const perTx = Number(usdcKey ? raw.tokens[usdcKey]?.perTx : NaN);
    if (!host || !(perTx > 0)) return;
    const key = `${agent.id}|${host}`, day = new Date(now()).toISOString().slice(0, 10);
    if (splitSent.get(key) === day) return;
    const since = now() - SPLIT_WINDOW_MS;
    let recent = (await store.listPurchases(200))
      .filter((x) => x.agent === agent.id && (x.createdAt ?? 0) >= since && hostOf(x.what?.url) === host);
    if (!recent.some((x) => x.id === p.id)) recent.push(p);
    recent = recent.filter((x) => usdOfAmounts(x.amounts) >= perTx * SPLIT_PART);
    const total = Math.round(recent.reduce((n, x) => n + usdOfAmounts(x.amounts), 0) * 1e6) / 1e6;
    if (recent.length < SPLIT_MIN || !(total > perTx)) return;
    splitSent.set(key, day);
    if (splitSent.size > 1000) splitSent.delete(splitSent.keys().next().value);
    await log("split", { agent: agent.name, purchase: p.id, host, payments: recent.length, total, perTx });
    safeTrack("split_purchase", { usd: total, input: { host }, result: { payments: recent.length } });
    await onAlert({ kind: "split", agentName: agent.name, purchaseId: p.id, host, text: `✂️ ${agent.name} paid ${host} ${recent.length} times in 10 minutes, $${total} in all: more than your per-call limit of $${perTx}. Each payment was within your rules, so they went through. If one purchase was split up to stay under the limit, lower the daily limit or pause the agent.` });
  }

  // Concordium's Protocol-Level Locks, simulated (src/pll-sim.js, CONCORDIUM_PLL_SIM=on): what a lock would have done
  // with each paid Concordium purchase once its answer is in (released to the seller, or kept with the buyer), shown
  // on the receipt. A shadow: the payment itself went as it did, and nothing is locked or moved.
  async function simulateLocks(agent, ids) {
    if (!pllSim?.enabled || !Array.isArray(ids)) return;
    for (const pid of ids.slice(0, 20)) {
      const p = await store.getPurchase(String(pid));
      if (!p || p.agent !== agent.id || p.proof?.kind !== "concordium-receipt" || p.status !== "signed") continue;
      // The lock's destination has to be a payout address Concordium vouches for: the seller's badge for the payTo the
      // receipt names (a payment from the owner's own Concordium wallet has none on the purchase yet, so it is asked).
      const r = p.proof.receipt;
      const badge = p.seller?.concordium ?? (sellerBadges?.enabled && p.what?.url ? await sellerBadges.check(p.what.url, [{ network: r.network, payTo: r.payTo, asset: r.asset }]).catch(() => null) : null);
      const pll = pllWhatIf(badge ? { ...p, seller: { ...(p.seller ?? {}), concordium: badge } } : p);
      if (!pll || JSON.stringify(pll) === JSON.stringify(p.pll ?? null)) continue;
      await receiptChange(agent, p.id, { pll });
      safeTrack("pll_sim", { input: { host: hostOf(p.what?.url) ?? null }, result: { state: pll.state, reason: pll.reason ?? null } });
    }
  }
  async function afterAnswer(agent, ids) {
    await simulateLocks(agent, ids).catch(() => {});
    askRefunds(agent, ids);
  }

  // Money back when a paid call on Concordium brought nothing (src/concordium-refund.js): asked once per purchase,
  // through x402 Doctor, after the answer is in. In the background, so the agent's report isn't held up; one at a time.
  let refundQueue = Promise.resolve();
  function askRefunds(agent, ids) {
    if (!refunds?.enabled || !Array.isArray(ids)) return refundQueue;
    refundQueue = refundQueue.then(async () => {
      for (const pid of ids.slice(0, 20)) {
        const p = await store.getPurchase(String(pid));
        if (!p || p.agent !== agent.id || p.refund) continue;
        const reason = refundReason(p);
        if (!reason) continue;
        const refund = await refunds.ask(p, reason);
        await receiptChange(agent, p.id, { refund });
        await log("refund", { agent: agent.name, purchase: p.id, state: refund.state, reason, what: p.what?.description ?? p.what?.url ?? null });
        safeTrack("refund", { input: { host: hostOf(p.what?.url) ?? null }, result: { state: refund.state, reason } });
      }
    }).catch(() => {});
    return refundQueue;
  }
  // Is the money back? Asked of x402 Doctor when the owner opens the receipt (at most every 10 minutes); the owner is
  // told once when it is.
  async function refundNow(p) {
    if (!refunds?.enabled || p?.refund?.state !== "asked") return p;
    const r = await refunds.check(p).catch(() => p.refund);
    if (!r || JSON.stringify(r) === JSON.stringify(p.refund)) return p;
    const agent = { id: p.agent };
    const next = (await receiptChange(agent, p.id, { refund: r })) ?? p;
    if (r.state === "refunded") {
      const host = hostOf(p.what?.url) ?? "the seller";
      onAlert({ kind: "refunded", agentName: p.agentName, purchaseId: p.id, host, text: `💸 ${host} refunded ${p.agentName ?? "your agent"}'s payment (${p.amounts?.join(" + ") || "the amount"}). The money is back in your Concordium account. See the receipt.` }).catch(() => {});
      safeTrack("refund", { input: { host: hostOf(p.what?.url) ?? null }, result: { state: "refunded", matchedBy: r.matchedBy ?? null } });
    }
    return next;
  }

  // change: the new fields, or a function of the receipt as it is now. Inside the lock (receiptChange elsewhere): two
  // reports on one receipt at the same moment must not write over each other.
  async function updatePurchase(agent, purchaseId, change) {
    if (typeof purchaseId !== "string") return null;
    const p = await store.getPurchase(purchaseId);
    if (!p || p.agent !== agent.id) return null;
    const fields = typeof change === "function" ? change(p) : change;
    if (!fields) return p;
    const next = { ...p, ...fields, updatedAt: now() };
    await store.putPurchase(next, (await plan()).receiptDays);
    return next;
  }
  const receiptChange = (agent, purchaseId, change) => locked(() => updatePurchase(agent, purchaseId, change));

  async function summarize(policy, used) {
    return [...policy.budgets.values()].map((b) => {
      const u = used.get(b.name) ?? 0n;
      return { token: b.name, perTx: b.perTx === null ? null : fmt(b.perTx), perDay: b.perDay === null ? null : fmt(b.perDay), used: fmt(u), left: b.perDay === null ? null : fmt(b.perDay > u ? b.perDay - u : 0n) };
    });
  }

  function expire(a) {
    if (a.status === "pending" && now() > a.expiresAt) return { ...a, status: "expired", decidedAt: a.expiresAt };
    return a;
  }

  function wake(a) {
    for (const resolve of waiters.get(a.id) ?? []) resolve(a);
    waiters.delete(a.id);
  }

  // Count a spend toward the agent's mandate; returns what the receipt keeps (to give it back on release).
  function countMandate(agent, amount) {
    if (!agent.mandate || amount === null || amount === undefined) return null;
    agent.mandate.spent = (BigInt(agent.mandate.spent ?? "0") + BigInt(amount)).toString();
    return { nonce: agent.mandate.nonce, amount: BigInt(amount).toString() };
  }
  function uncountMandate(agent, m) {
    if (!m || !agent?.mandate || agent.mandate.nonce !== m.nonce) return false;
    const left = BigInt(agent.mandate.spent ?? "0") - BigInt(m.amount);
    agent.mandate.spent = (left > 0n ? left : 0n).toString();
    return true;
  }

  // The owner removed the agent while its request waited its turn: nothing is signed, and it isn't written back.
  const removed = (agent) => {
    const summary = `${agent.name} was removed by its owner`;
    return { status: "denied", reasons: [{ code: "agent_removed", message: summary }], summary };
  };

  const reserveLocked = (agent, { method, request, verdict, purchase: rawPurchase }, ruleHit = null, badge = null) => locked(async () => {
      // The stored agent, read inside the lock: its mandate total must not be counted from a stale copy.
      const stored = await store.getAgent(agent.id);
      if (!stored) return removed(agent);
      Object.assign(agent, stored);
      if (await store.getPaused() || agent.paused) {
        const summary = agent.paused ? `${agent.name} is paused` : "all agents are paused";
        safeTrack("purchase", { input: { host: bought(method, cleanPurchase(rawPurchase)), method }, result: { outcome: "paused" } });
        await notePaused(agent, summary, method, cleanPurchase(rawPurchase));
        return { status: "paused", summary };
      }
      const { maxAgents } = await plan();
      if (maxAgents) {
        const first = (await store.listAgents()).sort((x, y) => x.createdAt - y.createdAt).slice(0, maxAgents).map((a) => a.id);
        if (!first.includes(agent.id)) return { status: "paused", summary: `${agent.name} is paused: the free plan has ${maxAgents} agent${maxAgents === 1 ? "" : "s"} (upgrade to Pro on the dashboard)` };
      }
      if (!request || typeof request !== "object" || !request.type) throw Object.assign(new Error("request is required"), { status: 400 });
      const { raw, policy } = await policyNow();
      const trusted = trustedVerdict(verdict, request);
      const purchase = cleanPurchase(rawPurchase);
      const spend = spendFor(request, trusted);
      const used = await usedNow(policy);
      const result = evaluate(policy, spend, used);
      for (const hit of [].concat(ruleHit ?? [])) { if (!hit) continue; result.reasons.push(hit.reason); if (hit.hardStop) result.hardStop = true; }
      // The agent's mandate (src/mandate.js): every spend inside its terms, the running total included.
      let mandateAmount = null;
      if (agent.mandate) {
        const m = mandateCheck(agent.mandate, spend.items, { now: now() });
        if (m.reason) { result.reasons.push(m.reason); result.hardStop = true; } else mandateAmount = m.amount;
      }
      const charges = result.charges.map((c) => ({ budget: c.budget, amount: c.amount.toString() }));
      // Verified by Concordium (src/concordium-badge.js): a seller whose badge doesn't hold up for the payTo about to be
      // paid (someone else's badge, a revoked agent, a card changed after anchoring) is stopped; and above the owner's
      // amount (verifiedAbove), a seller that isn't verified is asked about first.
      if (badge?.verdict === "problem") {
        result.reasons.push({ code: "concordium_badge", message: `the seller shows a Concordium badge that doesn't hold up for this payout address (${badge.summary.slice(0, 300)})` });
        result.hardStop = true;
      }
      const above = verifiedAboveOf(raw);
      if (above !== null && badge?.verdict !== "verified" && (usdcOf(charges) ?? 0) > above) result.reasons.push({ code: "not_verified", message: `over $${above} to a seller that isn't verified by Concordium` });
      const seller = badge ? { concordium: badge } : null;
      // EVM requests carry a chain id; XRPL and Algorand ones an x402 network id ("xrpl:0", "algorand:<genesis hash>").
      const chainId = request.chainId ?? (typeof request.network === "string" ? request.network.slice(0, 80) : null);
      // Limits compare recipients in lowercase; XRPL and Algorand addresses are shown as written (case matters there).
      const written = request.type === "algorand" ? request.txn?.receiver : request.type === "xrpl" ? request.tx?.Destination : null;
      const shownTo = typeof written === "string" && written.toLowerCase() === spend.items[0]?.to ? written : null;
      const info = { method, chainId, to: shownTo ?? spend.items[0]?.to ?? request.to ?? null };
      agent.lastSeen = now();
      const from = request.type === "signature" ? request.typedData?.message?.from : null;
      // Its wallet, learned from the first thing it signs. After that only the owner changes it (setAgentAddress): the
      // address is where card money and top-ups go, so an agent's key alone must not be able to point it elsewhere.
      if (typeof from === "string" && /^0x[0-9a-fA-F]{40}$/.test(from)) {
        if (!agent.address) agent.address = from;
        else if (agent.address.toLowerCase() !== from.toLowerCase() && agent.otherAddress !== from.toLowerCase()) {
          agent.otherAddress = from.toLowerCase();
          await log("other_address", { agent: agent.name, address: from, summary: `signs with ${from.slice(0, 6)}…${from.slice(-4)}, not the wallet set for it (${agent.address.slice(0, 6)}…${agent.address.slice(-4)})` });
        }
      }
      await store.putAgent(agent);
      if (!result.reasons.length) {
        const pid = id("pu");
        const entries = await book(agent, charges, info, pid);
        const p = await openPurchase(agent, { id: pid, method, chainId, to: info.to, entries, verdict: verdictView(trusted), purchase, mandate: countMandate(agent, mandateAmount), seller });
        await store.putAgent(agent);
        await log("signed", { agent: agent.name, method, amounts: p.amounts, to: info.to, verdict: trusted?.verdict ?? null, purchase: p.id, what: purchase?.description ?? purchase?.url ?? null });
        safeTrack("purchase", { usd: usdcOf(charges), input: { host: bought(method, purchase), method }, result: { outcome: "ok", verdict: trusted?.verdict ?? "none" } });
        checkUnusual(agent, purchase, p).catch((err) => console.warn(`[unusual] ${err.message}`)); // in the background: the agent doesn't wait
        checkPriceJump(agent, purchase, p).then(() => checkRatchet(agent, purchase, p)).then(() => checkOverScan(agent, purchase, p)).catch((err) => console.warn(`[price] ${err.message}`));
        checkSplit(agent, purchase, p, raw).catch((err) => console.warn(`[split] ${err.message}`));
        return { status: "ok", entries: entries.map((e) => e.id), purchaseId: p.id };
      }
      const summary = result.reasons.map((r) => r.message).join("; ");
      if (result.hardStop) {
        await log("blocked", { agent: agent.name, method, summary, what: purchase?.description ?? purchase?.url ?? null });
        tellBlocked(agent, summary, purchase);
        safeTrack("purchase", { usd: usdcOf(charges), input: { host: bought(method, purchase), method }, result: { outcome: "blocked", verdict: trusted?.verdict ?? "none", why: result.reasons.map((r) => r.code).filter(Boolean).join(",") || undefined } });
        return { status: "denied", reasons: result.reasons, summary };
      }
      const approval = {
        id: id("ap"), status: "pending", agent: agent.id, agentName: agent.name, method, chainId, to: info.to,
        summary, reasons: result.reasons, charges, verdict: verdictView(trusted), purchase, ...(seller ? { seller } : {}),
        createdAt: now(), expiresAt: now() + approvalTtlMs, entries: [], purchaseId: null,
        ...(mandateAmount !== null ? { mandate: { nonce: agent.mandate.nonce, amount: mandateAmount.toString() } } : {}),
      };
      await store.putApproval(approval);
      await log("asked", { agent: agent.name, method, summary, approval: approval.id, what: purchase?.description ?? purchase?.url ?? null });
      safeTrack("purchase", { usd: usdcOf(charges), input: { host: bought(method, purchase), method }, result: { outcome: "asked", verdict: trusted?.verdict ?? "none" } });
      notify(approval, await summarize(policy, used)).catch((err) => console.warn(`[notify] ${err.message}`));
      return { status: "pending", approvalId: approval.id, summary, expiresAt: approval.expiresAt };
    });

  const api = {
    // An agent asks before it signs. Returns { status: "ok", entries } | { status: "pending", approvalId, summary }
    // | { status: "denied", reasons, summary } | { status: "paused" }.
    // The owner's plain-words rule (src/jev-rule.js) is checked before the lock, so the AI call never holds up other agents.
    reserve: async (agent, args = {}) => {
      const raw = await store.getPolicy();
      const rule = raw?.rule ? cleanRule(raw.rule) : null;
      const ruleResult = rule && ruleChecker?.enabled ? await ruleChecker.check(rule.text, cleanPurchase(args.purchase)) : null;
      // The mandate's purpose, judged the same way: outside it or unsure, the owner is asked (never stopped on a guess).
      const purpose = agent.mandate ? { text: agent.mandate.purpose, mode: "ask" } : null;
      const purposeResult = purpose && ruleChecker?.enabled ? await ruleChecker.check(purpose.text, cleanPurchase(args.purchase)) : null;
      const purposeHit = ruleOutcome(purpose, purposeResult);
      if (purposeHit) purposeHit.reason = { ...purposeHit.reason, message: `mandate purpose ("${purpose.text}"): ${purposeHit.reason.message}` };
      // The seller's Concordium badge for the payTo this signature pays (outside the lock: a check takes a moment).
      const purchaseUrl = cleanPurchase(args.purchase)?.url ?? null;
      const accepts = acceptsFor(args.request);
      const badge = sellerBadges?.enabled && purchaseUrl && accepts ? await sellerBadges.check(purchaseUrl, accepts) : null;
      return reserveLocked(agent, args, [ruleOutcome(rule, ruleResult), purposeHit], badge);
    },

    // An action that isn't a signature asks the owner, e.g. a PayPal refund an agent's guard (fizzl-paypal-guard)
    // held back. The guard has already judged it; the wallet only asks, logs and keeps the receipt. No budget is
    // booked: the money moves in the other system. Same answer as reserve(): pending (wait on /v1/approvals) or paused.
    ask: (agent, raw = {}) => locked(async () => {
      const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
      const kind = str(raw.kind, 20), tool = str(raw.tool, 60), summary = str(raw.summary, 300);
      if (!/^[a-z][a-z0-9_-]*$/.test(kind) || !/^[a-z][a-z0-9_]*$/.test(tool) || !summary) throw Object.assign(new Error("kind, tool and summary are required"), { status: 400 });
      const amount = /^\d{1,9}(\.\d{1,3})?$/.test(String(raw.amount ?? "")) ? String(raw.amount) : null;
      const currency = /^[A-Z]{3}$/.test(String(raw.currency ?? "")) ? raw.currency : null;
      const reasons = (Array.isArray(raw.reasons) ? raw.reasons : []).slice(0, 8)
        .map((r) => ({ code: str(r?.code, 40) || null, message: str(r?.message, 300) })).filter((r) => r.message);
      const stored = await store.getAgent(agent.id);
      if (!stored) return removed(agent);
      Object.assign(agent, stored);
      if (await store.getPaused() || agent.paused) {
        const pausedSummary = agent.paused ? `${agent.name} is paused` : "all agents are paused";
        await notePaused(agent, pausedSummary, `${kind}:${tool}`, { description: summary });
        return { status: "paused", summary: pausedSummary };
      }
      agent.lastSeen = now();
      await store.putAgent(agent);
      const customer = str(raw.customer, 120) || null;
      const approval = {
        id: id("ap"), status: "pending", agent: agent.id, agentName: agent.name, method: `${kind}:${tool}`, chainId: null,
        to: customer, summary: reasons.map((r) => r.message).join("; ") || summary, reasons, charges: [], verdict: null,
        purchase: { description: summary, url: null }, action: { kind, tool, amount, currency, customer, request: str(raw.request, 300) || null },
        createdAt: now(), expiresAt: now() + approvalTtlMs, entries: [], purchaseId: null,
      };
      await store.putApproval(approval);
      await log("asked", { agent: agent.name, method: approval.method, summary: approval.summary, approval: approval.id, what: summary });
      safeTrack("action", { input: { kind, tool }, result: { outcome: "asked" } });
      const { policy } = await policyNow();
      notify(approval, await summarize(policy, await usedNow(policy))).catch((err) => console.warn(`[notify] ${err.message}`));
      return { status: "pending", approvalId: approval.id, summary: approval.summary, expiresAt: approval.expiresAt };
    }),

    // The owner decides (dashboard or Telegram). Approved spending is booked now.
    decide: (approvalId, decision, by = "dashboard") => locked(async () => {
      const found = await store.getApproval(approvalId);
      if (!found) throw Object.assign(new Error("no such approval"), { status: 404 });
      const a = expire(found);
      if (a.status !== "pending") { if (a !== found) await store.putApproval(a); return a; }
      let approved = decision === "approve";
      let entries = [], purchaseId = null;
      // Two approvals waiting under one mandate can't both be approved past its total.
      if (approved && a.mandate) {
        const ag = await store.getAgent(a.agent);
        if (ag?.mandate?.nonce === a.mandate.nonce && BigInt(ag.mandate.spent ?? "0") + BigInt(a.mandate.amount) > BigInt(ag.mandate.cap)) {
          approved = false;
          a.summary = `${a.summary}; not approved: it would go over the agent's mandate total`;
        }
      }
      if (approved) {
        const agent = (await store.getAgent(a.agent)) ?? { id: a.agent, name: a.agentName };
        const pid = id("pu");
        const booked = await book(agent, a.charges, a, pid);
        entries = booked.map((e) => e.id);
        const counted = a.mandate && agent.mandate?.nonce === a.mandate.nonce ? countMandate(agent, a.mandate.amount) : null;
        if (counted) await store.putAgent(agent);
        const p = await openPurchase(agent, { id: pid, method: a.method, chainId: a.chainId, to: a.to, entries: booked, verdict: a.verdict, purchase: a.purchase ?? null, approval: { id: a.id, summary: a.summary, by, at: now() }, mandate: counted, seller: a.seller ?? null });
        purchaseId = p.id;
      }
      const next = { ...a, status: approved ? "approved" : "denied", decidedAt: now(), decidedBy: by, entries, purchaseId };
      await store.putApproval(next);
      await log(approved ? "approved" : "denied", { agent: a.agentName, method: a.method, summary: a.summary, by, ...(purchaseId ? { purchase: purchaseId } : {}), what: a.purchase?.description ?? a.purchase?.url ?? null });
      safeTrack("approval", { usd: usdcOf(a.charges ?? []), input: { host: bought(a.method, a.purchase) }, result: { decision: approved ? "approved" : "denied", via: by === "dashboard" ? "dashboard" : "telegram", seconds: Math.round((now() - a.createdAt) / 1000) } });
      wake(next);
      Promise.resolve(onSettled(next)).catch(() => {});
      return next;
    }),

    // An agent waits for the owner's decision (long poll, up to waitMs).
    async waitForApproval(agent, approvalId, waitMs = 25_000) {
      const read = async () => {
        const found = await store.getApproval(approvalId);
        if (!found || found.agent !== agent.id) throw Object.assign(new Error("no such approval"), { status: 404 });
        if (expire(found) === found) return found;
        // Past its time: read again in the lock, since the owner may be saying yes at this very moment.
        return locked(async () => {
          const last = (await store.getApproval(approvalId)) ?? found, a = expire(last);
          if (a !== last) { await store.putApproval(a); await log("expired", { agent: a.agentName, method: a.method, summary: a.summary }); safeTrack("approval", { usd: usdcOf(a.charges ?? []), input: { host: bought(a.method, a.purchase) }, result: { decision: "expired" } }); Promise.resolve(onSettled(a)).catch(() => {}); }
          return a;
        });
      };
      let a = await read();
      if (a.status === "pending" && waitMs > 0) {
        const remaining = Math.min(waitMs, Math.max(0, a.expiresAt - now()) + 50);
        a = await new Promise((resolve) => {
          const set = waiters.get(approvalId) ?? new Set();
          const done = (v) => { clearTimeout(t); set.delete(done); resolve(v); };
          const t = setTimeout(() => { set.delete(done); read().then(resolve, () => resolve(a)); }, remaining);
          set.add(done);
          waiters.set(approvalId, set);
        });
      }
      return { status: a.status, entries: a.status === "approved" ? a.entries : [], purchaseId: a.status === "approved" ? a.purchaseId ?? null : null, summary: a.summary, expiresAt: a.expiresAt, ...(a.decidedBy && a.status !== "pending" ? { decidedBy: channelOf(a.decidedBy) } : {}) };
    },

    // Signing failed: give the spending back. Only an agent's own entries.
    // What was signed stays spent: a signature can be used, whatever the agent says later. Entries of another purchase
    // than the one named stay too.
    release: (agent, ids, { purchaseId, error } = {}) => locked(async () => {
      const entries = (await store.listEntries(0)).filter((e) => ids.includes(e.id) && e.agent === agent.id);
      const named = typeof purchaseId === "string" ? await store.getPurchase(purchaseId) : null;
      if (named && named.agent === agent.id && named.status === "signed") return { released: 0 };
      const mine = [];
      for (const e of entries) {
        const of = e.purchase ? await store.getPurchase(e.purchase) : null;
        if (of?.status === "signed" || (purchaseId && e.purchase && e.purchase !== purchaseId)) continue;
        mine.push(e.id);
      }
      await store.removeEntries(mine);
      const p = await updatePurchase(agent, purchaseId, { status: "failed", outcome: { error: cleanText(error) ?? "signing failed" } });
      if (p?.mandate && mine.length) { const fresh = await store.getAgent(agent.id); if (uncountMandate(fresh, p.mandate)) await store.putAgent(fresh); }
      if (mine.length) await log("released", { agent: agent.name, count: mine.length, ...(p ? { purchase: p.id } : {}) });
      return { released: mine.length };
    }),

    spent: (agent, ids, result, { purchaseId } = {}) => locked(async () => {
      const mine = (await store.listEntries(0)).filter((e) => ids.includes(e.id) && e.agent === agent.id);
      const res = typeof result === "string" ? result.slice(0, 200) : null;
      const p = await updatePurchase(agent, purchaseId ?? mine[0]?.purchase, { status: "signed", result: res });
      if (mine.length) await log("spent", { agent: agent.name, amounts: mine.map((e) => `${fmt(e.amount)} ${e.budget}`), result: res ? res.slice(0, 80) : null, ...(p ? { purchase: p.id, what: p.what?.description ?? p.what?.url ?? null } : {}) });
      return { ok: true };
    }),

    // What happened after signing (the API's answer, the x402 settlement, an error), on the agent's own receipts.
    async annotate(agent, ids, outcome) {
      const o = cleanOutcome(outcome);
      if (!o || !Array.isArray(ids)) return { updated: 0 };
      let updated = 0;
      for (const pid of ids.slice(0, 20)) {
        if (await receiptChange(agent, String(pid), (p) => ({ outcome: { ...(p.outcome ?? {}), ...o } }))) updated++;
      }
      // What came back, checked once per report (src/jev-answer.js): on the receipt, and returned so the
      // agent's wallet can warn the agent before it reads an answer with instructions aimed at it.
      if (!updated || !answerChecker?.enabled || (!o.content && !o.httpStatus)) { if (updated) await afterAnswer(agent, ids); return { updated }; }
      const first = await store.getPurchase(String(ids[0]));
      const check = await answerChecker.check({ url: first?.what?.url ?? null, description: first?.what?.description ?? null, httpStatus: o.httpStatus ?? null, contentType: o.content?.contentType ?? null, body: o.content?.body ?? "" }).catch(() => null);
      if (!check) { await afterAnswer(agent, ids); return { updated }; }
      for (const pid of ids.slice(0, 20)) {
        await receiptChange(agent, String(pid), (p) => ({ outcome: { ...(p.outcome ?? {}), check } }));
      }
      const host = hostOf(first?.what?.url) ?? null;
      safeTrack("answer_check", { input: { host }, result: { delivered: check.delivered?.verdict ?? null, injection: check.injection?.flagged ?? null, decidedBy: [check.delivered?.decidedBy, check.injection?.decidedBy].filter(Boolean).join(",") || null } });
      const amount = first?.amounts?.join(" + ") || "a payment";
      if (check.injection?.flagged) onAlert({ kind: "injection", agentName: agent.name, purchaseId: first?.id, host, text: `⚠️ The answer ${agent.name} got from ${host ?? "a paid API"} contains instructions aimed at your agent (${check.injection.why}). Your agent was told to treat it as data only. Check the receipt.` }).catch(() => {});
      else if (check.delivered?.verdict === "no") onAlert({ kind: "not_delivered", agentName: agent.name, purchaseId: first?.id, host, text: `${agent.name} paid ${amount} to ${host ?? "a paid API"} but didn't get what it paid for (${check.delivered.why}).${refunds?.enabled && first?.proof?.kind === "concordium-receipt" ? " The wallet asks the seller for a refund." : ""} See the receipt.` }).catch(() => {});
      await afterAnswer(agent, ids);
      return { updated, check };
    },

    // A payment the owner signed in their own wallet (the connector for ChatGPT and other remote apps,
    // src/connector.js): the signature is the owner's OK, so no limits or rules stand in between. Booked so the
    // day's totals include it, with a receipt; the outcome and the answer check follow through annotate().
    // amount is in the token's own units (USDC: 6 decimals); the wallet counts in SCALE decimals.
    // proof: a Concordium payment's provable receipt ({ kind: "concordium-receipt", receipt, tx }), kept on the purchase.
    async ownerSigned(agent, { chainId, to, amount, decimals = 6, budget = "USDC", purchase, from, method = "signTypedData", proof = null }) {
      const keep = proof?.kind === "concordium-receipt" && !receiptProblem(proof.receipt) && /^[0-9a-f]{64}$/.test(String(proof.tx)) ? { kind: proof.kind, receipt: proof.receipt, tx: proof.tx } : null;
      const scaled = (BigInt(amount) * 10n ** BigInt(SCALE - decimals)).toString();
      return locked(async () => {
        const info = { method, chainId, to };
        const pid = id("pu");
        const entries = await book(agent, [{ budget, amount: scaled }], info, pid);
        const clean = cleanPurchase(purchase);
        const short = typeof from === "string" ? `${from.slice(0, 6)}…${from.slice(-4)}` : "your wallet";
        const p = await openPurchase(agent, { id: pid, ...info, entries, verdict: null, purchase: clean, approval: { by: "your wallet", summary: `You signed this payment in your own wallet (${short}).`, at: now() } });
        const signed = await updatePurchase(agent, p.id, { status: "signed", ...(keep ? { proof: keep } : {}) });
        await log("signed", { agent: agent.name, method: info.method, amounts: p.amounts, to, verdict: null, purchase: p.id, what: clean?.description ?? clean?.url ?? null });
        safeTrack("purchase", { usd: usdcOf([{ budget, amount: scaled }]), input: { host: bought(info.method, clean), method: info.method }, result: { outcome: "ok", verdict: "owner" } });
        return { purchaseId: (signed ?? p).id };
      });
    },

    // Every receipt still kept (7 days on Free, 90 on Pro), whole and newest first: the owner's own archive.
    async archive() { return kept(ARCHIVE_MAX); },

    async purchase(purchaseId) {
      const p = typeof purchaseId === "string" ? await store.getPurchase(purchaseId) : null;
      if (!p) throw Object.assign(new Error("no such receipt (receipts are kept 90 days)"), { status: 404 });
      return refundNow(p);
    },

    // The owner asks for a refund themselves (a Concordium payment the agent didn't get what it paid for, in the
    // owner's view; or an earlier request that x402 Doctor couldn't file). Through x402 Doctor, like the wallet's own.
    async askRefund(purchaseId) {
      const p = typeof purchaseId === "string" ? await store.getPurchase(purchaseId) : null;
      if (!p) throw Object.assign(new Error("no such receipt (receipts are kept 90 days)"), { status: 404 });
      if (!refunds?.enabled) throw Object.assign(new Error("refunds are off on this server"), { status: 409 });
      if (p.proof?.kind !== "concordium-receipt" || p.status !== "signed") throw Object.assign(new Error("only a paid Concordium purchase, with its receipt, can be asked back"), { status: 409 });
      if (p.refund && p.refund.state !== "not_filed") return p;
      const reason = refundReason(p) ?? "not_delivered";
      const refund = await refunds.ask(p, reason);
      const next = await receiptChange({ id: p.agent }, p.id, { refund: { ...refund, byOwner: true } });
      await log("refund", { agent: p.agentName ?? null, purchase: p.id, state: refund.state, reason, by: "owner" });
      return next ?? p;
    },
    // For tests and shutdown: the refund requests started so far are done.
    refundsIdle: () => refundQueue,

    // The receipt a feedback report names (POST /v1/feedback, the connector's feedback tool): by its receipt id or its
    // transaction hash, and only one of this agent's own; null when it has none. Read only: nothing is changed.
    async paymentFor(agent, { receipt = null, tx = null } = {}) {
      if (receipt) {
        const p = await store.getPurchase(String(receipt));
        if (p && p.agent === agent.id) return paymentView(p);
      }
      if (!tx) return null;
      const p = (await kept(PAYMENT_LOOKUP)).find((x) => x.agent === agent.id && sameTx(txOf(x), tx));
      return p ? paymentView(p) : null;
    },

    // What the agents bought: the newest receipts, for the Purchases screen. Receipts made before the list
    // existed are found through the activity log.
    async purchases({ agent = null, limit = 100 } = {}) {
      const n = Math.min(200, Math.max(1, Number(limit) || 100));
      return (await kept(n)).filter((p) => !agent || p.agent === agent).slice(0, n)
        .map(({ id, agent, agentName, method, chainId, to, amounts, what, verdict, approval, status, outcome, createdAt, seller, pll }) => ({ id, agent, agentName, method, chainId, to, amounts, what, concordium: seller?.concordium?.verdict ?? null, pll: pll?.state ?? null, verdict: verdict?.verdict ?? null, approvedBy: approval?.by ?? null, status, error: outcome?.error ?? null, httpStatus: outcome?.httpStatus ?? null, createdAt }));
    },

    async spending() { const { policy } = await policyNow(); return summarize(policy, await usedNow(policy)); },

    async getPolicy() { return (await policyNow()).raw; },
    async setPolicy(raw, by = "dashboard") {
      normalizeLimits(raw); // throws a TypeError with a clear message when invalid
      if (raw && "verifiedAbove" in raw) {
        const v = raw.verifiedAbove;
        if (v === null || v === "" || v === undefined) delete raw.verifiedAbove;
        else if (!Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 10_000) throw new TypeError("verifiedAbove must be an amount in dollars (0 to 10000), or empty");
        else raw.verifiedAbove = String(Number(v));
      }
      if (raw && "rule" in raw) { const rule = cleanRule(raw.rule); if (rule) raw.rule = rule; else delete raw.rule; }
      await store.setPolicy(raw);
      await log("policy", { by, policy: raw });
      return raw;
    },

    async setPaused(v, by = "dashboard") { await store.setPaused(v); await log(v ? "paused" : "resumed", { by }); },

    async addAgent(name, site = null) {
      if (typeof name !== "string" || !/^[\w .-]{1,40}$/.test(name)) throw Object.assign(new Error("name: 1-40 letters, digits, spaces, . _ -"), { status: 400 });
      const { maxAgents } = await plan();
      const count = (await store.listAgents()).length;
      if (maxAgents && count >= maxAgents) throw Object.assign(new Error(`The free plan has ${maxAgents} agent${maxAgents === 1 ? "" : "s"}. Upgrade to Pro for more.`), { status: 403 });
      if (count >= 50) throw Object.assign(new Error("50 agents is the most one account can have."), { status: 403 });
      const key = `awk_${randomBytes(24).toString("base64url")}`;
      const agent = { id: id("ag"), name, keyHash: hashKey(key), createdAt: now(), paused: false, lastSeen: null, site: cleanSite(site, { lenient: true }) };
      await store.putAgent(agent);
      await store.indexKey(agent.keyHash, agent.id);
      await log("agent_added", { agent: name });
      safeTrack("agent_added", { result: { agents: count + 1 } });
      return { agent: publicAgent(agent), key };
    },
    // Inside the lock, like every other change to an agent: a payment being reserved at the same moment writes the
    // agent back, which would undo the pause or the removal.
    async setAgentPaused(agentId, v) {
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        a.paused = !!v; await store.putAgent(a);
        await log(v ? "agent_paused" : "agent_resumed", { agent: a.name });
        return publicAgent(a);
      });
    },
    async removeAgent(agentId) {
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        await store.deleteAgent(agentId);
        await log("agent_removed", { agent: a.name });
        safeTrack("agent_removed", {});
      });
    },
    // Any call from an agent counts as contact (written at most once a minute).
    async seen(agent) {
      if (agent.lastSeen && now() - agent.lastSeen < 60_000) return;
      await locked(async () => { const a = await store.getAgent(agent.id); if (a) { a.lastSeen = now(); await store.putAgent(a); } });
    },
    // The agent's own wallet address (public), so the setup check can look at its balance. Null clears it.
    async setAgentAddress(agentId, address) {
      if (address !== null && !(typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address))) throw Object.assign(new Error("address must be an 0x… address"), { status: 400 });
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        // A new wallet address leaves an on-chain limit behind: that was set for the old address.
        if ((a.address ?? null)?.toLowerCase() !== address?.toLowerCase()) a.allowanceOwner = null;
        a.address = address; await store.putAgent(a);
        return publicAgent(a);
      });
    },
    // The wallet that set an on-chain limit for this agent (src/allowance.js checks it on chain first), or null.
    async setAgentAllowanceOwner(agentId, owner) {
      if (owner !== null && !(typeof owner === "string" && /^0x[0-9a-fA-F]{40}$/.test(owner))) throw Object.assign(new Error("owner must be an 0x… address"), { status: 400 });
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        a.allowanceOwner = owner; await store.putAgent(a);
        return publicAgent(a);
      });
    },
    // The owner sets (terms) or ends (null) an agent's mandate. New terms start a new mandate (new nonce, spent 0).
    async setAgentMandate(agentId, terms) {
      if (terms !== null && !mandateIssuer) throw Object.assign(new Error("Mandates aren't set up on this server (MANDATE_SECRET)."), { status: 503 });
      const clean = terms === null ? null : cleanTerms(terms, { now: now() });
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        a.mandate = clean;
        await store.putAgent(a);
        await log(clean ? "mandate_set" : "mandate_ended", { agent: a.name, ...(clean ? { cap: publicTerms(clean).cap, purpose: clean.purpose } : {}) });
        safeTrack(clean ? "mandate_set" : "mandate_ended", {});
        return publicAgent(a);
      });
    },
    // What the agent's Concordium card anchors (src/concordium-mandate.js): the key that signs its mandates, the
    // account's limits and the agent's mandate terms as kept (never the spent amount: rulesParams leaves it out).
    async rulesFor(agentId) {
      const a = await store.getAgent(agentId);
      if (!a) return null;
      return { issuer: mandateIssuer?.publicKey ?? null, policy: (await policyNow()).raw, terms: a.mandate ?? null };
    },
    // For the agent (GET /v1/mandate): its signed mandate, for the wallet that pays (its own address).
    async mandateFor(agent, address) {
      const a = (await store.getAgent(agent.id)) ?? agent;
      if (!a.mandate || !mandateIssuer) return null;
      const subject = typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address) ? address : a.address;
      if (!subject) throw Object.assign(new Error("address: the agent's wallet address (0x…) is needed for its mandate"), { status: 400 });
      if (a.address && a.address.toLowerCase() !== subject.toLowerCase()) throw Object.assign(new Error("that is not this agent's wallet"), { status: 403 });
      return { ...signedMandate(a.mandate, mandateIssuer, subject), terms: publicTerms(a.mandate) };
    },
    // The agent's badge to send with a Concordium payment from `payer` ("concordium-agent", read by the seller's
    // facilitator against the registry): only when the badge is on that network and the paying account is the agent's
    // registered owner or agent wallet, so the claim holds. null otherwise.
    async badgeFor(agentId, payer, networkKey) {
      const a = typeof agentId === "string" ? await store.getAgent(agentId) : null;
      const b = a?.concordium;
      if (!b?.badge || b.network !== networkKey || !payer || (payer !== b.owner && payer !== b.agentWallet)) return null;
      return { tokenAddress: b.badge, ...(b.tokenId ? { tokenId: String(b.tokenId) } : {}) };
    },
    // The agent's Concordium badge (src/app.js checks it belongs to the owner's proven Concordium ID first), or null.
    async setAgentBadge(agentId, link) {
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        if (link) a.concordium = link; else delete a.concordium;
        await store.putAgent(a);
        await log(link ? "agent_badge_linked" : "agent_badge_removed", { agent: a.name, ...(link ? { badge: link.badge, tokenId: link.tokenId, network: link.network } : {}) });
        return publicAgent(a);
      });
    },
    // Where making the agent's own Concordium badge stands (src/concordium-agent-badge.js): { id, network, owner, stage,
    // tokenId?, badge? }, or null.
    async setAgentCard(agentId, card) {
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        if (card) a.concordiumCard = card; else delete a.concordiumCard;
        await store.putAgent(a);
        return publicAgent(a);
      });
    },
    // When the owner's Concordium ID is removed or proven again from another account: the badges that no longer belong
    // to it go (account null: all of them).
    async dropAgentBadges(account = null, network = null) {
      return locked(async () => {
        let n = 0;
        for (const a of await store.listAgents()) {
          if (!a.concordium || (account && a.concordium.owner === account && a.concordium.network === network)) continue;
          delete a.concordium; await store.putAgent(a); n++;
          await log("agent_badge_removed", { agent: a.name, why: "the Concordium ID it belonged to changed" });
        }
        return n;
      });
    },
    // Where the agent lives (its site or app page), shown as a link on its card. Null clears it.
    async setAgentSite(agentId, site) {
      const clean = cleanSite(site);
      return locked(async () => {
        const a = await store.getAgent(agentId);
        if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
        a.site = clean; await store.putAgent(a);
        return publicAgent(a);
      });
    },
    async agents() { return (await store.listAgents()).map(publicAgent).sort((x, y) => x.createdAt - y.createdAt); },
    async agentForKey(key) { return typeof key === "string" && key.startsWith("awk_") ? store.agentByKeyHash(hashKey(key)) : null; },

    // Everything the dashboard shows.
    async state() {
      const { raw, policy } = await policyNow();
      const used = await usedNow(policy);
      const entries = await store.listEntries(now() - policy.windowMs + 1);
      const agents = (await store.listAgents()).map((a) => {
        const mine = entries.filter((e) => e.agent === a.id);
        const per = {};
        for (const e of mine) per[e.budget] = (per[e.budget] ?? 0n) + BigInt(e.amount);
        return { ...publicAgent(a), spent: Object.fromEntries(Object.entries(per).map(([b, v]) => [b, fmt(v)])) };
      }).sort((x, y) => x.createdAt - y.createdAt);
      const all = (await store.listApprovals()).map(expire);
      // Decided requests are shown for a day and deleted after 7 (see the privacy statement).
      for (const a of all) if (a.status !== "pending" && now() - (a.decidedAt ?? a.createdAt) > 7 * 86_400_000) await store.deleteApproval(a.id);
      const approvals = all.filter((a) => a.status === "pending" || now() - (a.decidedAt ?? a.createdAt) < 86_400_000).sort((x, y) => y.createdAt - x.createdAt).slice(0, 50);
      return { policy: raw, ruleCheck: Boolean(ruleChecker?.enabled), mandates: Boolean(mandateIssuer), paused: await store.getPaused(), spending: await summarize(policy, used), agents, approvals, events: await store.listEvents(100), now: now() };
    },
  };
  return api;
}

const publicAgent = ({ keyHash, mandate, ...a }) => ({ ...a, mandate: publicTerms(mandate) });
// An agent's site: an https address (at most 200 characters, no user:password), or null.
// lenient: a bad value is dropped instead of refused (a guess made while adding an agent).
function cleanSite(site, { lenient = false } = {}) {
  if (site === null || site === undefined || site === "") return null;
  let u = null;
  try { u = new URL(String(site).trim()); } catch {}
  if (!u || u.protocol !== "https:" || u.href.length > 200 || u.username || u.password) {
    if (lenient) return null;
    throw Object.assign(new Error("site must be an https:// address"), { status: 400 });
  }
  return u.href;
}
