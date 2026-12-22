// Accounts on a hosted wallet server: customers sign in with their wallet
// (Sign-In with Ethereum, a free signature, no password), each with their own
// agents, rules, receipts and log. One Telegram bot serves everyone; a
// customer links their chat with a one-time code. Plans: Free (1 agent,
// receipts kept 7 days) and Pro (paid in USDC on Base, straight from the
// customer's wallet to the owner's address; checked on-chain here, so nothing
// about a payment has to be trusted from the browser).
//
// The owner of the server signs in with ADMIN_PASSWORD as "admin": unlimited,
// with the Telegram chat from TELEGRAM_CHAT_ID. That is the original
// single-owner setup, unchanged.
import { AsyncLocalStorage } from "node:async_hooks";
import { cleanSwapSettings } from "./swap.js";
import { issuerFor } from "./mandate.js";
import { friendlyName } from "./concordium-id.js";
import { WALLET_MCP } from "./mcp-package.js";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isSolanaAddress, isSolanaSignature, verifySolanaSignature, usdcTransferMessage, usdcPaid, USDC_MINT } from "./solana.js";
import { getAddress, isAddress, verifyMessage, padHex, encodeFunctionData, decodeFunctionResult, encodeDeployData, erc20Abi } from "viem";
import { createWallet, hashKey } from "./wallet.js";
import { destinationTag, rlusdPaid, isXrplAddress, isXrplHash, RLUSD_ISSUER } from "./xrpl-pay.js";
import { pkcePair, authUrl, accountFor } from "./xaman.js";
import { isAlgorandAddress, verifyAlgorandSignature, algorandAuthTxn, verifyAlgorandAuthTxn, isAlgorandTxId, algoUsdcPaid, ALGO_USDC } from "./algorand.js";
import { ADMIN } from "./store.js";
import { CATEGORIES } from "./catalog.js";
import { noUsage, fizzlSite } from "./usage.js";
import { weekOf, formatDigest } from "./digest.js";
import { createAlertHook, createEndpointMonitor, hookKind, urlProblem } from "./monitor.js";
import { cleanSubscription } from "./push.js";
import { readRegistration, readAssertion } from "./passkey.js";
import { PASS_TIERS, signPass, walletKey, isWallet, PASS_FOREVER } from "./pass.js";

// Categories an account can follow for new-provider alerts ("all" = every new seller).
const FOLLOWABLE = new Set(["all", "other", ...CATEGORIES.map((c) => c.id)]);

export const PLANS = {
  free: { name: "free", maxAgents: 1, receiptDays: 7, maxMonitors: 1 },
  pro: { name: "pro", maxAgents: null, receiptDays: 90, maxMonitors: 10 },
  // Pro with room for more watched endpoints (for sellers with many routes); the rest is Pro.
  pro20: { name: "pro", tier: "pro20", maxAgents: null, receiptDays: 90, maxMonitors: 20 },
  // "Unlimited" watched endpoints, with a fair-use ceiling so one account can't fill the hourly round.
  unlimited: { name: "pro", tier: "unlimited", maxAgents: null, receiptDays: 90, maxMonitors: 250 },
  admin: { name: "owner", maxAgents: null, receiptDays: 90, maxMonitors: 50 },
};
const DAY = 86_400_000;
export const PERIOD_MS = 30 * DAY;
export const GRACE_MS = 3 * DAY;
export const REMIND_BEFORE_MS = 3 * DAY;
export const WITHDRAW_MS = 14 * DAY;
const NONCE_TTL_S = 600;
const LINK_TTL_S = 900;
const DEVICE_TTL_S = 600; // a code to sign in the installed app on a phone
const EMAIL_CODE_TTL_S = 600; // a code mailed to sign in with e-mail
// E-mail: we keep a fingerprint (hash) of the address and a hint like "f…@gmail.com", never the address itself.
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;
const cleanEmail = (e) => String(e ?? "").trim().toLowerCase();
const emailId = (e) => `em:${createHash("sha256").update(`aw-email:${cleanEmail(e)}`).digest("hex").slice(0, 40)}`;
const emailHint = (e) => { const [u, d] = cleanEmail(e).split("@"); return `${u[0]}…@${d}`; };
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
// A payment on its chain's explorer, for the owner's message about an agent's feedback; the bare hash otherwise.
export function txLink(network, chainId, tx) {
  const evm = /^eip155:(\d+)$/.exec(network ?? "")?.[1] ?? (Number.isInteger(chainId) ? String(chainId) : null);
  if (evm && PAY_CHAINS[evm]?.explorer && /^0x[0-9a-fA-F]{64}$/.test(tx)) return `${PAY_CHAINS[evm].explorer}/tx/${tx}`;
  if (/^solana(:|$)/.test(network ?? "") && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(tx)) return `https://solscan.io/tx/${tx}`;
  if (network === "xrpl:0" && /^[0-9A-Fa-f]{64}$/.test(tx)) return `https://livenet.xrpl.org/transactions/${tx}`;
  return tx;
}
const STATUS_WORD = { signed: "paid", signing: "not finished", failed: "failed" };
// x402 Doctor's check of a Concordium receipt against the chain (the same link as the receipt screen's).
const concordiumCheck = ({ receipt, tx }) => `https://x402-doctor.fizzl.eu/api/v1/concordium/receipt?tx=${encodeURIComponent(tx)}&receipt=${Buffer.from(JSON.stringify(receipt)).toString("base64url")}`;
// The payment an agent's feedback names: its own receipt for it (src/wallet.js paymentFor), or a note that it has none.
export function paymentLines(found, named) {
  if (!named) return [];
  if (!found) {
    const ref = named.tx ? `transaction ${named.tx.length > 20 ? `${named.tx.slice(0, 10)}…${named.tx.slice(-6)}` : named.tx}` : `receipt ${named.receipt}`;
    return ["", `It names a payment that isn't on this agent's receipts (${ref}${named.network ? ` on ${named.network}` : ""}).`];
  }
  let host = null;
  try { host = found.url ? new URL(found.url).host : null; } catch { host = null; }
  const how = [STATUS_WORD[found.status] ?? found.status, found.httpStatus ? `answer HTTP ${found.httpStatus}` : null, found.delivered ? `delivered: ${found.delivered}` : null, found.error ? `error: ${String(found.error).slice(0, 120)}` : null].filter(Boolean).join(", ");
  return [
    "", `About this purchase (receipt ${found.receipt}): ${found.amounts.join(" + ") || "a payment"} to ${host ?? "an API"} on ${found.at.slice(0, 16).replace("T", " ")} UTC; ${how}.`,
    ...(found.tx ? [`Transaction: ${txLink(found.network, found.chainId, found.tx)}`] : []),
    ...(found.concordium ? [`Proof: the memo of this Concordium payment is the fingerprint of its receipt, so what was paid for can be checked against the chain: ${concordiumCheck(found.concordium)}`] : []),
  ];
}

// The networks Pro can be paid on from an Ethereum wallet: USDC (native, 6 decimals) to the same payout
// address on each. Base is the default; each RPC can be replaced (billing.chains[id].rpcUrl).
export const PAY_CHAINS = {
  8453: { name: "Base", usdc: USDC_BASE, rpcUrl: "https://mainnet.base.org", explorer: "https://basescan.org", nativeSymbol: "ETH" },
  1: { name: "Ethereum", usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", rpcUrl: "https://ethereum-rpc.publicnode.com", explorer: "https://etherscan.io", nativeSymbol: "ETH" },
  42161: { name: "Arbitrum", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", rpcUrl: "https://arb1.arbitrum.io/rpc", explorer: "https://arbiscan.io", nativeSymbol: "ETH" },
  10: { name: "Optimism", usdc: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", rpcUrl: "https://mainnet.optimism.io", explorer: "https://optimistic.etherscan.io", nativeSymbol: "ETH" },
  137: { name: "Polygon", usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", rpcUrl: "https://polygon-rpc.com", explorer: "https://polygonscan.com", nativeSymbol: "POL" },
};
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// The subscription contract (../subscription): automatic Pro payments.
const SUBSCRIPTION = JSON.parse(readFileSync(new URL("./subscription-artifact.json", import.meta.url), "utf8"));
const rand = (n = 12) => randomBytes(n).toString("base64url").replace(/[-_]/g, "x");
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
// A code to type over (sign in the phone app, link an agent): 8 letters and digits that can't be mixed up, as ABCD-2345.
const CODE_ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const newCode = () => [...randomBytes(8)].map((b) => CODE_ABC[b % CODE_ABC.length]).join("").replace(/^(.{4})/, "$1-");
const cleanCode = (c) => { const s = String(c ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^(.{4})/, "$1-"); return s.length === 9 ? s : null; };
const short =(a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
// A WhatsApp number as the dashboard shows it: only its first two and last two digits.
const maskNumber = (waId) => { const d = String(waId ?? "").replace(/\D/g, ""); return d.length > 6 ? `+${d.slice(0, 2)} ••• ${d.slice(-2)}` : "your WhatsApp"; };
const date = (t) => new Date(t).toISOString().slice(0, 10);

/**
 * @param {object} o
 * @param {object} o.store  memoryStore() or redisStore(): .scope(account) and .global
 * @param {object} [o.telegram]  createTelegram(): sends to any chat
 * @param {string} [o.adminChatId]  the owner's Telegram chat (TELEGRAM_CHAT_ID)
 * @param {object} o.billing  { payTo, priceUsdc, rpcUrl, fetch, subscription?: contract address, charger?: { address, send(to, data) -> tx hash },
 *   solana?: { payTo: Solana address that receives Pro payments, rpcUrl } }
 * @param {string} o.publicUrl  e.g. https://wallet.fizzl.eu (the sign-in domain)
 */
// The welcome e-mail: what to do next, in the order the dashboard's setup check asks for it.
export function welcomeMail(origin) {
  return {
    subject: "Welcome to the Fizzl Agent Wallet: 4 steps to your agent's first payment",
    text: [
      "Welcome! Your Fizzl Agent Wallet account is ready. Your agent can pay for APIs (x402) by itself, within the limits you set, and asks you first when something is unusual.",
      "",
      "Four steps to get started (each one is on your dashboard):",
      "",
      `1. Add an agent and connect it. Dashboard → Agents → Add agent, then copy the setup for your app (Claude Desktop, Claude Code, Cursor or any MCP client). It runs the wallet MCP server: npx -y ${WALLET_MCP}. Restart your app and ask your agent: "what is my wallet status?"`,
      "",
      "2. Put a few dollars in your agent's wallet. The address and the networks it pays on are shown with your agent on the dashboard. A few dollars of USDC lasts a long time: most calls cost a cent or less.",
      "",
      "3. Set your limits: a maximum per call and per day. Above your limit, or for anything unusual, the wallet asks you first. No answer means no payment.",
      "",
      "4. Get approvals on your phone: connect Telegram on your dashboard. Then you approve or deny a payment with one tap.",
      "",
      'When that\'s done, press "Test my setup" on the dashboard: it shows what is still missing.',
      "",
      `Your dashboard: ${origin}`,
      "How it works and examples: https://fizzl.eu/agents/",
      "",
      "Fizzl Agent Wallet",
    ].join("\n"),
  };
}

export function createAccounts({ store, telegram = null, whatsapp = null, adminChatId = null, billing, publicUrl, now = () => Date.now(), walletOptions = {}, usage = noUsage, endpointMonitor = createEndpointMonitor(), alertHook = createAlertHook(), push = null, mailer = null, xaman = null, passKey = null }) {
  const g = store.global;
  const wallets = new Map();
  const queues = new Map(); // account -> promise: account changes run one at a time
  const telegramTests = new Map(); // account -> when the last setup-check message went out
  // A change that needs the same account's queue from inside its own turn (reading the account syncs its subscription,
  // which saves it) runs right there: waiting for its own turn to end would hang that account for good.
  const turn = new AsyncLocalStorage(); // { id, open, outer }: the queues this call is in
  const inTurn = (id) => { for (let t = turn.getStore(); t; t = t.outer) if (t.id === id && t.open) return true; return false; };
  const serial = (id, fn) => {
    if (inTurn(id)) return (async () => fn())();
    const mine = { id, open: true, outer: turn.getStore() ?? null };
    const start = () => turn.run(mine, async () => { try { return await fn(); } finally { mine.open = false; } });
    const run = (queues.get(id) ?? Promise.resolve()).then(start, start);
    queues.set(id, run.catch(() => {}));
    return run;
  };
  const site = new URL(publicUrl || "http://localhost");
  // An origin from the request (scheme + Host), if it looks like one; otherwise PUBLIC_URL.
  const siteFor = (origin) => {
    try {
      const u = new URL(origin);
      if (/^https?:$/.test(u.protocol) && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(u.host) && u.pathname === "/" && !u.username) return u;
    } catch {}
    return site;
  };
  if (!billing?.payTo || !isAddress(billing.payTo)) throw new Error("billing.payTo must be the address that receives Pro payments");
  const payTo = getAddress(billing.payTo);
  const priceUnits = BigInt(Math.round(Number(billing.priceUsdc ?? 5) * 1e6));
  // The bigger plans: Pro with more watched endpoints, paid per month or year (not automatically).
  const TIERS = {
    pro20: { label: "Pro 20", units: BigInt(Math.round(Number(billing.price20Usdc ?? 9) * 1e6)) },
    unlimited: { label: "Pro Unlimited", units: BigInt(Math.round(Number(billing.priceUnlimitedUsdc ?? 20) * 1e6)) },
    // Fizzl Pass Silver and Gold: one payment buys 90 or 180 days (3 or 6 periods) of the pass, with Pro for that time.
    silver: { label: PASS_TIERS.silver.label, units: BigInt(Math.round(Number(billing.priceSilverUsdc ?? PASS_TIERS.silver.usdc) * 1e6)), periods: 3 },
    gold: { label: PASS_TIERS.gold.label, units: BigInt(Math.round(Number(billing.priceGoldUsdc ?? PASS_TIERS.gold.usdc) * 1e6)), periods: 6 },
  };
  const periodsOf = (tier) => TIERS[tier]?.periods ?? 1;
  // The prices the dashboard shows, per plan.
  const prices = () => ({ priceUsdc: Number(priceUnits) / 1e6, price20Usdc: Number(TIERS.pro20.units) / 1e6, priceUnlimitedUsdc: Number(TIERS.unlimited.units) / 1e6, priceSilverUsdc: Number(TIERS.silver.units) / 1e6, priceGoldUsdc: Number(TIERS.gold.units) / 1e6 });
  const unitOf = (tier) => TIERS[tier]?.units ?? priceUnits;
  const labelOf = (tier) => TIERS[tier]?.label ?? "Pro";
  const tierActive = (a, tier) => (a?.tierUntil?.[tier] ?? 0) + GRACE_MS > now();
  const token = billing.token ? getAddress(billing.token) : USDC_BASE; // USDC on Base (another token only in tests)
  const rpcFetch = billing.fetch ?? globalThis.fetch;
  // Per network: its USDC and RPC. Base keeps billing.token / billing.rpcUrl (tests use another token there).
  const chains = Object.fromEntries(Object.entries(PAY_CHAINS).map(([id, c]) => [id, { ...c, ...(billing.chains?.[id] ?? {}), ...(Number(id) === 8453 ? { usdc: token, rpcUrl: billing.rpcUrl ?? c.rpcUrl } : {}) }]));
  // For the dashboard, cheapest fees first and Ethereum last (the RPC is the public one, for adding the network to a wallet).
  const chainList = [8453, 42161, 10, 137, 1].map((id) => ({ chainId: id, name: chains[id].name, usdc: chains[id].usdc, explorer: chains[id].explorer, nativeSymbol: chains[id].nativeSymbol, rpcUrl: PAY_CHAINS[id].rpcUrl }));
  // Optional: Solana accounts (sign in with Phantom) and Pro paid in USDC on Solana.
  if (billing.solana?.payTo && !isSolanaAddress(billing.solana.payTo)) throw new Error("billing.solana.payTo must be a Solana address");
  const solPayTo = billing.solana?.payTo ?? null;
  // Solana: signed in with a Solana wallet, or an e-mail account that connected one to pay with.
  const isSol = (a) => a?.chain === "solana" || a?.payChain === "solana";
  // Signed in with Xaman: an XRPL account (r…). Pays Pro in RLUSD; no Base billing, no automatic payment.
  const isXrplAcct = (a) => a?.chain === "xrpl";
  const isAlgoAcct = (a) => a?.chain === "algorand";
  const xamanRedirect = xaman?.apiKey ? `${String(publicUrl).replace(/\/$/, "")}/api/signin/xaman/callback` : null;
  // Optional: Pro paid in RLUSD on the XRP Ledger, to the owner's XRPL account with the account's destination tag.
  if (billing.xrpl?.payTo && !isXrplAddress(billing.xrpl.payTo)) throw new Error("billing.xrpl.payTo must be an XRPL address (r…)");
  const xrplPayTo = billing.xrpl?.payTo ?? null;
  if (billing.algorand?.payTo && !isAlgorandAddress(billing.algorand.payTo)) throw new Error("billing.algorand.payTo must be an Algorand address (58 characters)");
  const algoPayTo = billing.algorand?.payTo ?? null;
  const algoIndexer = String(billing.algorand?.indexerUrl ?? "https://mainnet-idx.algonode.cloud").replace(/\/$/, "");
  // An algod node for the current round of a Defly sign-in transaction (public AlgoNode by default).
  const algoAlgod = String(billing.algorand?.algodUrl ?? "https://mainnet-api.algonode.cloud").replace(/\/$/, "");

  async function account(id) {
    if (id === ADMIN) { const rec = await g.getAccount(ADMIN); return { id: ADMIN, admin: true, follow: rec?.follow ?? [], alertHook: rec?.alertHook ?? null, push: rec?.push ?? [], passkeys: rec?.passkeys ?? [], concordiumId: rec?.concordiumId ?? null, telegram: adminChatId ? { chatId: String(adminChatId), userId: String(adminChatId) } : null }; }
    return g.getAccount(id);
  }
  // A withdrawal (EU 14-day right) ends Pro on the spot, until the customer pays again.
  const paidCount = (a) => (a?.payments?.length ?? 0) + (a?.autoPayments?.length ?? 0);
  // The withdrawal goes along when a deleted account signs in again: it is once per account, and the owner's list of
  // refunds still to send reads it from the record.
  const withdrawalKept = (existing) => (existing?.withdrawal ? { withdrawal: existing.withdrawal } : {});
  // The same for a record that becomes another way into an account, or stops being one: a deleted account's payments
  // are kept 7 years, whatever its address or e-mail is used for next.
  const paymentsKept = (existing) => ({
    ...(existing?.payments?.length ? { payments: existing.payments } : {}),
    ...(existing?.autoPayments?.length ? { autoPayments: existing.autoPayments } : {}),
    ...withdrawalKept(existing),
  });
  const dropAlias = async (x) => g.putAccount({ id: x, deletedAt: now(), ...paymentsKept(await g.getAccount(x)) });
  const withdrawn = (a) => Boolean(a?.withdrawal) && paidCount(a) <= a.withdrawal.paidCount;
  // Pro lasts until the later of what was paid by hand and what the subscription contract took.
  // The contract goes on counting a period that was refunded: with the wallet linked to another account, only what it
  // took after that counts (refundedThrough).
  const autoUntil = (a) => ((a?.auto?.paidThrough ?? 0) > (a?.refundedThrough ?? 0) ? a.auto.paidThrough : 0);
  const refundedThrough = (w) => (w ? w.paidThrough ?? w.at + PERIOD_MS : 0);
  const proUntil = (a) => { const end = Math.max(a?.paidUntil ?? 0, autoUntil(a)); return withdrawn(a) ? Math.min(end, a.withdrawal.at) : end; };
  function planOf(a) {
    if (!a) return PLANS.free;
    if (a.admin) return PLANS.admin;
    if (withdrawn(a)) return PLANS.free;
    if (proUntil(a) + GRACE_MS <= now()) return PLANS.free;
    return tierActive(a, "unlimited") ? PLANS.unlimited : tierActive(a, "pro20") ? PLANS.pro20 : PLANS.pro;
  }
  // The EU right of withdrawal: within 14 days of the first Pro payment, once. The refund is the
  // part of what was paid that hasn't been used yet (Pro started right away, at the customer's request).
  function withdrawalOf(a) {
    if (!a || a.admin) return null;
    const paid = [...(a.payments ?? []), ...(a.autoPayments ?? [])].sort((x, y) => x.at - y.at);
    if (!paid.length) return null;
    if (a.withdrawal) return { done: true, at: a.withdrawal.at, refundUsdc: a.withdrawal.refundUsdc, refunded: Boolean(a.withdrawal.refundedAt) };
    const deadline = paid[0].at + WITHDRAW_MS;
    if (now() > deadline) return null;
    const total = paid.reduce((n, p) => n + (Number(p.amount) || 0), 0);
    const used = ((Number(unitOf(paid[0].tier)) / 1e6 / periodsOf(paid[0].tier)) * (now() - paid[0].at)) / PERIOD_MS; // pro rata at the price of the plan first paid for
    return { done: false, deadline, refundUsdc: Math.max(0, Math.floor((total - used) * 100) / 100) };
  }
  const subscription = billing.subscription && isAddress(billing.subscription) ? getAddress(billing.subscription) : null;

  // The account's state in the subscription contract (and what its approval still allows), cached on the account.
  async function syncAuto(a, { maxAgeMs = 60_000 } = {}) {
    if (!subscription || !a?.address || a.admin || isSol(a) || isXrplAcct(a) || isAlgoAcct(a)) return a;
    if (a.auto?.checkedAt && now() - a.auto.checkedAt < maxAgeMs) return a;
    const [dueAt, paidThrough] = await Promise.all(["dueAt", "paidThrough"].map((fn) => call(subscription, SUBSCRIPTION.abi, fn, [a.address])));
    const [allowance, balance] = await Promise.all([call(token, erc20Abi, "allowance", [a.address, subscription]), call(token, erc20Abi, "balanceOf", [a.address])]);
    const auto = { ...(a.auto ?? {}), dueAt: Number(dueAt) * 1000, paidThrough: Number(paidThrough) * 1000, allowance: allowance.toString(), balance: balance.toString(), checkedAt: now() };
    return serial(a.id, async () => touch((await g.getAccount(a.id)) ?? a, { auto }));
  }
  async function call(to, abi, functionName, args, from) {
    const data = await rpc("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }), ...(from ? { from } : {}) }, "latest"]);
    return decodeFunctionResult({ abi, functionName, data });
  }

  function walletFor(id) {
    if (wallets.has(id)) return wallets.get(id);
    const w = createWallet({
      ...walletOptions,
      // Signs this account's agent mandates (src/mandate.js); off without MANDATE_SECRET.
      mandateIssuer: issuerFor(walletOptions.mandateSecret, id),
      store: store.scope(id),
      now,
      plan: async () => planOf(await account(id)),
      track: (route, fields) => { account(id).then((a) => usage.record(route, { account: id, ref: a?.ref, ...fields }), () => usage.record(route, { account: id, ...fields })); },
      notify: async (approval, spending) => {
        const a = await account(id);
        if (telegram && a?.telegram?.chatId) await telegram.notify(a.telegram.chatId, approval, spending);
        if (whatsapp?.enabled && a?.whatsapp?.waId) await whatsapp.notify(a.whatsapp.waId, approval, spending).catch((err) => console.warn(`[approval] whatsapp: ${err.message}`));
        // On the phone: tapping opens the dashboard on the approval; Android also shows Approve / Deny buttons.
        const host = (() => { try { return new URL(approval.purchase?.url).host; } catch { return null; } })();
        const forWhat = [approval.purchase?.description, host].filter(Boolean).join(" · ");
        const checked = approval.action ? `${approval.action.kind === "paypal" ? "PayPal" : approval.action.kind}${approval.action.customer ? ` · customer ${approval.action.customer}` : ""}` : `presign-guard: ${approval.verdict?.verdict ?? "no verified verdict"}`;
        await pushAll(id, { title: `${approval.agentName} asks for your OK`, body: `${approval.summary}${forWhat ? `\nfor: ${forWhat}` : ""}\n${checked}`, url: "/#/overview", tag: `approval-${approval.id}`, approval: approval.id, requireInteraction: true });
        // A webhook can't take an answer: it says what's waiting and links to the dashboard.
        const hook = a?.alertHook;
        if (hook) {
          const what = [approval.purchase?.description, approval.purchase?.url].filter(Boolean).join(" · ");
          const text = `🔔 ${approval.agentName} ${approval.action ? "asks your OK for" : "wants to sign something over your limit:"} ${approval.summary}${what ? `\nfor: ${what}` : ""}\n${checked}\n\nApprove or deny on ${site.origin}/#/overview (no answer means ${approval.action ? "it isn't done" : "no payment"}).`;
          await alertHook.send(hook.url, text, { type: "approval", agent: approval.agentName, summary: approval.summary, url: approval.purchase?.url ?? null, dashboard: `${site.origin}/#/overview`, at: now() }).catch((err) => console.warn(`[approval] webhook: ${err.message}`));
        }
      },
      // A paid answer that wasn't what was paid for, or that tries to instruct the agent (src/jev-answer.js), or a
      // purchase unlike what the agent usually buys (src/jev-rule.js unusual).
      onAlert: async ({ kind, purchaseId, text }) => {
        const a = await account(id);
        if (telegram && a?.telegram?.chatId) await telegram.send(a.telegram.chatId, text).catch((err) => console.warn(`[answer] telegram: ${err.message}`));
        await pushAll(id, { title: kind === "injection" ? "Instructions aimed at your agent" : kind === "paused" ? "A paused agent tried to go on" : kind === "unusual" ? "An unusual purchase by your agent" : kind === "price" ? "A seller charged your agent more than usual" : kind === "split" ? "Your agent paid one seller several times in a row" : kind === "ratchet" ? "A seller keeps raising its price" : kind === "overcharge" ? "A seller charged your agent more than others" : kind === "blocked" ? "Your agent was stopped" : kind === "refunded" ? "A seller gave your agent's payment back" : "Your agent didn't get what it paid for", body: text, url: kind === "blocked" ? "/#/overview" : "/#/purchases", tag: `${kind === "unusual" || kind === "price" || kind === "split" || kind === "ratchet" || kind === "overcharge" || kind === "blocked" ? kind : "answer"}-${purchaseId ?? kind}` });
      },
      onSettled: (approval) => telegram?.decided(approval),
    });
    wallets.set(id, w);
    return w;
  }

  async function touch(a, change) {
    const next = { ...a, ...change };
    await g.putAccount(next);
    return next;
  }
  // The same for the owner's own record, which also holds the tester codes and the passes given away: one at a time.
  const setAdmin = (change) => serial(ADMIN, async () => touch((await g.getAccount(ADMIN)) ?? { id: ADMIN }, change));

  // Notifications on the devices where the account installed the dashboard as an app (Web Push).
  // Devices that unsubscribed or expired are forgotten. Returns how many devices got it.
  async function pushAll(id, message) {
    const devices = push ? (await account(id))?.push ?? [] : [];
    if (!devices.length) return 0;
    const results = await Promise.all(devices.map((d) => push.send(d, message).catch((err) => (console.warn(`[push] ${err.message}`), "error"))));
    const gone = new Set(devices.filter((_, i) => results[i] === "gone").map((d) => d.endpoint));
    if (gone.size) await serial(id, async () => { const rec = await g.getAccount(id); if (rec?.push) await g.putAccount({ ...rec, push: rec.push.filter((d) => !gone.has(d.endpoint)) }); });
    return results.filter((r) => r === "ok").length;
  }
  const pushText = (text, event = {}) => ({ title: "Fizzl wallet", body: text.length > 400 ? `${text.slice(0, 399)}…` : text, url: event.type?.startsWith("monitor") || event.type === "test" ? "/#/account" : "/#/overview", tag: event.type ?? "message" });

  // Where an account's messages go: its Telegram chat, its Discord/Slack/other webhook if it set one,
  // and the devices where it turned on notifications.
  // Returns how many channels got it (0: none set, or all failed; callers that remember "sent" retry later).
  async function tell(id, text, event = {}) {
    const a = await account(id);
    let got = 0;
    if (telegram && a?.telegram?.chatId) await telegram.send(a.telegram.chatId, text).then(() => got++, (err) => console.warn(`[tell] telegram: ${err.message}`));
    if (a?.alertHook) await alertHook.send(a.alertHook.url, text, { ...event, at: now() }).then(() => got++, (err) => console.warn(`[tell] webhook: ${err.message}`));
    if (await pushAll(id, pushText(text, event))) got++;
    return got;
  }
  const reachable = (a) => !!(a?.telegram?.chatId || (whatsapp?.enabled && a?.whatsapp?.waId) || a?.alertHook || (push && a?.push?.length));

  // A signed sign-in message: checks the signature and gives { address, chain }, once.
  async function verifySigned(nonce, signature) {
    const pending = typeof nonce === "string" ? await g.takeOnce("siwe", nonce) : null;
    if (!pending) throw Object.assign(new Error("sign-in expired, try again"), { status: 401 });
    let ok = false;
    if (pending.chain === "solana") ok = verifySolanaSignature(pending.address, pending.message, signature);
    else if (pending.chain === "algorand") ok = pending.txn ? verifyAlgorandAuthTxn(pending.address, Buffer.from(pending.txn, "base64"), signature) : verifyAlgorandSignature(pending.address, pending.message, signature);
    else {
      try { ok = await verifyMessage({ address: pending.address, message: pending.message, signature }); } catch { ok = false; }
      if (!ok && billing.publicClient) { try { ok = await billing.publicClient.verifyMessage({ address: pending.address, message: pending.message, signature }); } catch { ok = false; } }
    }
    if (!ok) throw Object.assign(new Error("that signature does not match"), { status: 401 });
    return pending;
  }
  // Other ways into an account: an e-mail linked to a wallet account, or a wallet linked to an e-mail account.
  // Stored as a small record { id, alias } under the other id; the account lists them in `aliases`.
  async function aliasOf(id) {
    const rec = await g.getAccount(id);
    if (!rec?.alias || rec.deletedAt) return null;
    const target = await g.getAccount(rec.alias);
    return target && !target.deletedAt ? rec.alias : null;
  }
  const sendsPerEmail = new Map(); // email id -> { n, since }: at most 5 codes an hour per address
  const feedbackSent = new Map(); // account -> { n, since }: at most 5 feedback messages an hour

  // A welcome e-mail with the steps to get started, once per account: on sign-up, or on the next e-mail sign-in
  // for accounts made before it existed (the address itself is never stored, so that's the only moment we have it).
  async function welcome(id, email) {
    if (!mailer) return;
    const a = await g.getAccount(id);
    if (!a || a.welcomedAt) return;
    await g.putAccount({ ...a, welcomedAt: now() });
    const { subject, text } = welcomeMail(site.origin);
    mailer.send(cleanEmail(email), subject, text).catch((err) => console.warn(`[mail] welcome: ${err.message}`));
    usage.record("welcome_sent", { account: id });
  }

  const api = {
    walletFor,
    // The Ethereum address an account signs in with, or linked to an e-mail account; null: none (the server
    // owner's account, e-mail without a wallet, Solana, XRPL, Algorand). The connector's payments are signed from
    // it; without one the owner picks the wallet on the page where they sign.
    async payer(id) {
      if (/^0x[0-9a-f]{40}$/.test(id)) return id;
      const a = await account(id);
      return a?.payChain === "ethereum" && /^0x[0-9a-fA-F]{40}$/.test(a.address ?? "") ? a.address.toLowerCase() : null;
    },
    // The Xaman user token from the owner's last signature in Xaman (connector payments): the next sign request
    // is pushed to their phone with it. Xaman ends it after 30 days without use.
    async xamanToken(id) { return (await g.getAccount(id))?.xamanToken?.token ?? null; },
    async setXamanToken(id, token) {
      if (typeof token !== "string" || !/^[0-9a-f-]{36}$/i.test(token)) return;
      if (id === ADMIN) { await setAdmin({ xamanToken: { token, at: now() } }); return; }
      await serial(id, async () => { const a = await g.getAccount(id); if (a && !a.deletedAt) await g.putAccount({ ...a, xamanToken: { token, at: now() } }); });
    },
    // A message to the owner on their phone (Telegram if linked, and the installed app): the connector's payment
    // requests (src/connector.js), with the link to sign them.
    async tellOwner(id, { title, text, url, tag }) {
      const a = await account(id);
      const link = new URL(url, site.origin).toString();
      if (telegram && a?.telegram?.chatId) await telegram.send(a.telegram.chatId, `${text}\n\n${link}`).catch((err) => console.warn(`[connector] telegram: ${err.message}`));
      await pushAll(id, { title, body: text, url, tag, requireInteraction: true }).catch((err) => console.warn(`[connector] push: ${err.message}`));
    },
    emailEnabled: !!mailer,
    solanaEnabled: !!solPayTo,
    xamanEnabled: !!xamanRedirect,
    algorandEnabled: true,

    // ---------- sign in with Xaman (OAuth2 + PKCE; the XRPL account is the identity) ----------
    async xamanStart({ ref = null } = {}) {
      if (!xamanRedirect) throw Object.assign(new Error("signing in with Xaman is not set up on this server"), { status: 404 });
      const { verifier, challenge } = pkcePair();
      const state = rand(18);
      await g.putOnce("xaman", state, { verifier, ...(ref ? { ref: String(ref).slice(0, 60) } : {}) }, NONCE_TTL_S);
      return { url: authUrl({ apiKey: xaman.apiKey, redirectUri: xamanRedirect, state, challenge }) };
    },
    async xamanSignIn(code, state) {
      if (!xamanRedirect) throw Object.assign(new Error("signing in with Xaman is not set up on this server"), { status: 404 });
      const pending = typeof state === "string" && typeof code === "string" ? await g.takeOnce("xaman", state) : null;
      if (!pending) throw Object.assign(new Error("sign-in expired, try again"), { status: 401 });
      const { account: address } = await accountFor({ apiKey: xaman.apiKey, redirectUri: xamanRedirect, code, verifier: pending.verifier, fetch: xaman.fetch });
      const id = `xrpl:${address}`;
      const existing = await g.getAccount(id);
      const fresh = !existing || existing.deletedAt;
      if (fresh) await g.putAccount({ id, chain: "xrpl", address, createdAt: now(), paidUntil: 0, payments: existing?.payments ?? [], autoPayments: existing?.autoPayments ?? [], telegram: null, ...withdrawalKept(existing), ...(pending.ref ? { ref: pending.ref } : {}) });
      usage.record(fresh ? "signup" : "signin", { account: id, ref: fresh ? fizzlSite(pending.ref) : existing.ref, input: { chain: "xrpl" } });
      return id;
    },
    xrplEnabled: !!xrplPayTo,
    account,
    planOf,

    // ---------- sign-in with Ethereum (EIP-4361) ----------
    // The domain in the message is the one the visitor actually opened (wallet.fizzl.eu, or the
    // onrender.com address): wallets compare it with the address bar and warn when they differ.
    // style "txn" (Algorand, Defly): the message travels as the note of a transaction that is never sent.
    async signInMessage(address, origin, chain = "ethereum", chainId = null, style = null) {
      if (chain === "solana") return solanaSignInMessage(address, origin);
      if (chain === "algorand") return style === "txn" ? algorandSignInTxn(address, origin) : algorandSignInMessage(address, origin);
      // The network the wallet is on right now: some wallets (Phantom) refuse to sign a sign-in
      // message that names another chain. It changes nothing else; the signature is checked the same.
      const cid = Number.isSafeInteger(Number(chainId)) && Number(chainId) > 0 ? Number(chainId) : 8453;
      if (!isAddress(address ?? "", { strict: false })) throw Object.assign(new Error("address must be an 0x… address"), { status: 400 });
      const addr = getAddress(address);
      const nonce = rand(12);
      const issued = new Date(now()).toISOString(), expires = new Date(now() + NONCE_TTL_S * 1000).toISOString();
      const where = siteFor(origin);
      const message = `${where.host} wants you to sign in with your Ethereum account:\n${addr}\n\nSign in to Fizzl Agent Wallet. This is free: it is not a transaction and moves no money.\n\nURI: ${where.origin}\nVersion: 1\nChain ID: ${cid}\nNonce: ${nonce}\nIssued At: ${issued}\nExpiration Time: ${expires}`;
      await g.putOnce("siwe", nonce, { address: addr, message }, NONCE_TTL_S);
      return { nonce, message };
    },
    // Returns the account id (lowercase address) for a valid signature over a message this server made.
    // ref: the Fizzl site the visitor came from (kept on a new account, for the owner's statistics).
    async signIn(nonce, signature, { ref = null } = {}) {
      const pending = await verifySigned(nonce, signature);
      // A wallet linked to an account made with e-mail signs in to that account.
      const linked = await aliasOf(pending.chain === "solana" ? `sol:${pending.address}` : pending.chain === "algorand" ? `algo:${pending.address}` : pending.address.toLowerCase());
      if (linked) { usage.record("signin", { account: linked, input: { chain: pending.chain ?? "ethereum" } }); return linked; }
      if (pending.chain === "solana") return solanaSignIn(pending, fizzlSite(ref));
      if (pending.chain === "algorand") return algorandSignIn(pending, fizzlSite(ref));
      const id = pending.address.toLowerCase();
      const existing = await g.getAccount(id);
      const fresh = !existing || existing.deletedAt;
      if (fresh) await g.putAccount({ id, address: pending.address, createdAt: now(), paidUntil: 0, payments: existing?.payments ?? [], autoPayments: existing?.autoPayments ?? [], telegram: null, ...withdrawalKept(existing), ...(fizzlSite(ref) ? { ref: fizzlSite(ref) } : {}) });
      usage.record(fresh ? "signup" : "signin", { account: id, ref: fresh ? fizzlSite(ref) : existing.ref, input: { chain: "ethereum" } });
      return id;
    },

    // ---------- e-mail: sign in with a 6-digit code (no password, no link to tap) ----------
    // purpose "signin": anyone; purpose "link": add this e-mail to the signed-in account (id).
    async emailCode(email, { purpose = "signin", id = null } = {}) {
      if (!mailer) throw Object.assign(new Error("Signing in with e-mail isn't available on this server."), { status: 503 });
      const addr = cleanEmail(email);
      if (!EMAIL_RE.test(addr) || addr.length > 254) throw Object.assign(new Error("That doesn't look like an e-mail address."), { status: 400 });
      const key = emailId(addr), s = sendsPerEmail.get(key);
      if (s && now() - s.since < 3_600_000 && s.n >= 5) throw Object.assign(new Error("We sent several codes to that address already. Wait a while, or use the last one."), { status: 429 });
      sendsPerEmail.set(key, s && now() - s.since < 3_600_000 ? { n: s.n + 1, since: s.since } : { n: 1, since: now() });
      if (purpose === "link") {
        const taken = await g.getAccount(key);
        if (taken && !taken.deletedAt && taken.alias !== id) throw Object.assign(new Error(taken.alias ? "That e-mail already signs in to another account." : "That e-mail already has its own account. Sign in with it and delete that account first, or use another address."), { status: 409 });
      }
      const code = String(randomBytes(4).readUInt32BE(0) % 1_000_000).padStart(6, "0");
      await g.putOnce("emailcode", key, { code: createHash("sha256").update(`${key}:${code}`).digest("hex"), purpose, id, tries: 0, until: now() + EMAIL_CODE_TTL_S * 1000 }, EMAIL_CODE_TTL_S);
      const what = purpose === "link" ? "add this e-mail address to your Fizzl wallet account" : "sign in to your Fizzl wallet";
      await mailer.send(addr, `${code} is your Fizzl wallet code`, `Your code to ${what}:\n\n${code}\n\nIt works for 10 minutes. Didn't ask for it? Ignore this e-mail; nothing happens without the code.\n\nFizzl Agent Wallet · ${site.origin}`)
        .catch((err) => {
          console.warn(`[mail] ${err.message}`);
          // The owner's setup (domain not verified yet, a wrong or restricted key) says so, instead of "try again".
          const setup = err.status === 401 || err.status === 403 || err.status === 422;
          throw Object.assign(new Error(setup ? `The e-mail couldn't be sent: the mail service refused it${err.why ? ` (${err.why})` : ""}. The server's mail setup needs a look.` : "The e-mail couldn't be sent right now. Try again in a minute."), { status: 502, expose: true });
        });
      return { ok: true, expiresIn: EMAIL_CODE_TTL_S };
    },
    async emailCheck(email, code, purpose) {
      const key = emailId(email);
      const pending = await g.takeOnce("emailcode", key);
      if (!pending || pending.purpose !== purpose) throw Object.assign(new Error("That code has expired. Ask for a new one."), { status: 401 });
      const good = createHash("sha256").update(`${key}:${String(code ?? "").replace(/\D/g, "")}`).digest("hex") === pending.code;
      if (!good) {
        const left = Math.floor((pending.until - now()) / 1000);
        if (pending.tries < 4 && left > 0) await g.putOnce("emailcode", key, { ...pending, tries: pending.tries + 1 }, left);
        throw Object.assign(new Error(pending.tries < 4 ? "That code isn't right. Check the e-mail and try again." : "Too many wrong codes. Ask for a new one."), { status: 401 });
      }
      return { key, pending };
    },
    async emailSignIn(email, code, { ref = null } = {}) {
      const { key } = await api.emailCheck(email, code, "signin");
      const linked = await aliasOf(key);
      if (linked) { usage.record("signin", { account: linked, input: { chain: "email" } }); return linked; }
      const existing = await g.getAccount(key);
      const fresh = !existing || existing.deletedAt;
      if (fresh) await g.putAccount({ id: key, chain: "email", address: null, emailHint: emailHint(email), createdAt: now(), paidUntil: 0, payments: existing?.payments ?? [], autoPayments: existing?.autoPayments ?? [], telegram: null, ...withdrawalKept(existing), ...(fizzlSite(ref) ? { ref: fizzlSite(ref) } : {}) });
      usage.record(fresh ? "signup" : "signin", { account: key, ref: fresh ? fizzlSite(ref) : existing.ref, input: { chain: "email" } });
      await welcome(key, email);
      return key;
    },
    // Add an e-mail address to a wallet account, so it can sign in with either.
    async emailLink(id, email, code) {
      if (id === ADMIN) throw Object.assign(new Error("The owner signs in with the password."), { status: 400 });
      const { key, pending } = await api.emailCheck(email, code, "link");
      if (pending.id !== id) throw Object.assign(new Error("That code was asked for by another account."), { status: 401 });
      return serial(id, async () => {
        const a = await g.getAccount(id);
        if (a.chain === "email") throw Object.assign(new Error("This account already signs in with e-mail."), { status: 400 });
        const old = (a.aliases ?? []).find((x) => x.startsWith("em:"));
        if (old && old !== key) await dropAlias(old);
        await g.putAccount({ id: key, alias: id, at: now(), ...paymentsKept(await g.getAccount(key)) });
        await g.putAccount({ ...a, emailHint: emailHint(email), aliases: [...new Set([...(a.aliases ?? []).filter((x) => x !== old), key])] });
        return api.me(id);
      });
    },
    async emailUnlink(id) {
      return serial(id, async () => {
        const a = await g.getAccount(id);
        if (!a || a.chain === "email") throw Object.assign(new Error("This account signs in with e-mail; that can't be removed."), { status: 400 });
        for (const x of (a.aliases ?? []).filter((x) => x.startsWith("em:"))) await dropAlias(x);
        const { emailHint: _h, ...rest } = a;
        await g.putAccount({ ...rest, aliases: (a.aliases ?? []).filter((x) => !x.startsWith("em:")) });
        return api.me(id);
      });
    },
    // An account made with e-mail connects the wallet it pays Pro from (one free signature).
    async walletLink(id, nonce, signature) {
      const pending = await verifySigned(nonce, signature);
      if (pending.chain === "algorand") throw Object.assign(new Error("Pro can't be paid on Algorand yet: connect an Ethereum or Solana wallet, or pay in RLUSD on the XRP Ledger."), { status: 400 });
      const walletId = pending.chain === "solana" ? `sol:${pending.address}` : pending.address.toLowerCase();
      return serial(id, async () => {
        const a = await g.getAccount(id);
        if (!a || a.chain !== "email") throw Object.assign(new Error("Only accounts made with e-mail connect a wallet here."), { status: 400 });
        if (a.address) throw Object.assign(new Error("A wallet is connected already."), { status: 409 });
        const other = await g.getAccount(walletId);
        if (other && !other.deletedAt && other.alias !== id) throw Object.assign(new Error("That wallet has its own Fizzl account. Sign in with the wallet and add your e-mail there instead."), { status: 409 });
        await g.putAccount({ id: walletId, alias: id, at: now(), ...paymentsKept(other) });
        await g.putAccount({ ...a, address: pending.address, payChain: pending.chain === "solana" ? "solana" : "ethereum", ...(other?.withdrawal ? { refundedThrough: Math.max(a.refundedThrough ?? 0, refundedThrough(other.withdrawal)) } : {}), aliases: [...new Set([...(a.aliases ?? []), walletId])] });
        return api.me(id);
      });
    },

    // What the dashboard shows about the account itself.
    async me(id, { fresh = false } = {}) {
      let a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      try { a = await syncAuto(a, fresh ? { maxAgeMs: 0 } : {}); } catch (err) { console.warn(`[subscription] ${err.message}`); }
      const plan = planOf(a);
      if (passOf(a)) indexPass(id).catch(() => {}); // agents' wallets learned since are covered too
      return {
        id, admin: !!a.admin, address: a.address ?? null, plan: plan.name, tier: plan.tier ?? null, tierUntil: plan.tier ? a.tierUntil[plan.tier] : null, limits: { maxAgents: plan.maxAgents, receiptDays: plan.receiptDays, maxMonitors: plan.maxMonitors },
        pass: passOf(a), paidUntil: a.paidUntil ?? null, proUntil: proUntil(a) || null, graceUntil: proUntil(a) ? proUntil(a) + GRACE_MS : null,
        chain: a.admin ? null : isXrplAcct(a) ? "xrpl" : isAlgoAcct(a) ? "algorand" : isSol(a) ? "solana" : "ethereum",
        signedInWith: a.admin ? "password" : a.chain === "email" ? "email" : isXrplAcct(a) ? "xaman" : isAlgoAcct(a) ? "pera" : isSol(a) ? "solana" : "ethereum",
        email: a.emailHint ?? null, emailSignIn: !!mailer,
        needsWallet: a.chain === "email" && !a.address,
        proPriceUsdc: Number(priceUnits) / 1e6,
        promo: a.promo ?? null,
        passkeys: (a.passkeys ?? []).map((k) => ({ id: k.id, label: k.label, at: k.at, usedAt: k.usedAt ?? null })),
        auto: subscription && !a.admin && a.address && !isSol(a) && !isXrplAcct(a) && !isAlgoAcct(a) ? { contract: subscription, on: (a.auto?.dueAt ?? 0) > 0, nextCharge: a.auto?.dueAt || null, paidThrough: a.auto?.paidThrough || null, monthsApproved: a.auto ? Number(BigInt(a.auto.allowance ?? "0") / priceUnits) : 0, balanceUsdc: a.auto ? Number(BigInt(a.auto.balance ?? "0")) / 1e6 : null } : null,
        payments: (a.payments ?? []).slice(-24).reverse(),
        withdrawal: withdrawalOf(a),
        telegram: a.telegram ? { linked: true, username: a.telegram.username ?? null } : { linked: false },
        // The number is shown masked: the dashboard only needs to say which phone it is.
        whatsapp: a.whatsapp ? { linked: true, number: maskNumber(a.whatsapp.waId) } : { linked: false, available: !!whatsapp?.enabled && !a.admin },
        pushDevices: push ? (a.push ?? []).length : 0,
        follow: a.follow ?? [],
        // Whether the connector tells sellers why it didn't pay (refusal extension): off until the owner turns it on.
        tellSellers: a.tellSellers === true,
        // Swaps from the connector: off by default; the owner's own wallet sends each one.
        swaps: cleanSwapSettings(a.swaps ?? {}),
        // The person behind the account, proven with their Concordium wallet (src/concordium-id.js): the first name
        // the dashboard greets them with, what was proven, and from which Concordium account.
        concordiumId: a.concordiumId ? { firstName: a.concordiumId.firstName, name: friendlyName(a.concordiumId.firstName) ?? a.concordiumId.firstName, facts: a.concordiumId.facts ?? [], network: a.concordiumId.network, account: a.concordiumId.account, provedAt: a.concordiumId.provedAt } : null,
        // RLUSD on the XRP Ledger: any account can pay (no XRPL wallet to connect), with its own destination tag.
        xrplPay: a.admin || !xrplPayTo ? null : { payTo: xrplPayTo, destinationTag: destinationTag(a.id), token: "RLUSD", issuer: RLUSD_ISSUER, ...prices(), periodDays: PERIOD_MS / DAY },
        // USDC on Algorand: for accounts that signed in with Pera (the payment must come from that address).
        algoPay: isAlgoAcct(a) && algoPayTo ? { payTo: algoPayTo, asset: ALGO_USDC, token: "USDC", ...prices(), periodDays: PERIOD_MS / DAY } : null,
        billing: a.admin || !a.address || isXrplAcct(a) || isAlgoAcct(a) ? null : isSol(a)
          ? (solPayTo ? { chain: "solana", payTo: solPayTo, ...prices(), token: "USDC", mint: USDC_MINT, periodDays: PERIOD_MS / DAY } : null)
          : { chain: "base", payTo, ...prices(), token: "USDC", chainId: 8453, tokenAddress: token, periodDays: PERIOD_MS / DAY, chains: chainList },
      };
    },

    // The account's pass: tier, end, the wallets it covers, and a signed proof (when PASS_SIGNING_KEY is set).
    async pass(id) {
      const p = await indexPass(id);
      if (!p) return { pass: null, how: `Fizzl Pass Bronze comes with Pro ($${Number(priceUnits) / 1e6} for 30 days); Silver is $${Number(TIERS.silver.units) / 1e6} for 90 days and Gold $${Number(TIERS.gold.units) / 1e6} for 180 days, Pro included.` };
      const t = PASS_TIERS[p.tier];
      const token = passKey ? signPass({ iss: "wallet.fizzl.eu", tier: p.tier, until: p.until, wallets: p.wallets, iat: now() }, passKey) : null;
      return { pass: { tier: p.tier, name: t.label, until: p.until, wallets: p.wallets, token } };
    },
    // The account's signed pass proof, for the X-Fizzl-Pass header on calls to Fizzl's services (higher free limits).
    // Kept 10 minutes per account; null without a pass or a signing key.
    async passToken(id) {
      const hit = passTokens.get(id);
      if (hit && hit.at > now() - 10 * 60_000 && (!hit.until || hit.until > now())) return hit.token;
      const p = passKey ? (await api.pass(id).catch(() => null))?.pass : null;
      const token = p?.token ?? null;
      passTokens.set(id, { token, until: p?.until ?? null, at: now() });
      if (passTokens.size > 5000) passTokens.delete(passTokens.keys().next().value);
      return token;
    },
    // Anyone: is this wallet covered by a pass? Only the tier and the end, never whose it is. A wallet can have an
    // account's pass and one it bought itself over x402 (passSale): the higher tier counts.
    async passStatus(wallet) {
      const w = walletKey(wallet);
      if (!isWallet(w)) throw Object.assign(new Error("wallet must be a wallet address (EVM 0x…, Solana, XRPL r… or Algorand)"), { status: 400 });
      const v = await currentPass(w);
      return { wallet: w, pass: v ? { tier: v.tier, name: PASS_TIERS[v.tier]?.label ?? v.tier, until: v.until } : null };
    },
    // x402 Doctor sold a pass over x402 to this wallet (after the payment settled): the pass is the wallet's own,
    // without an account. Extends a pass of the same tier; another tier starts now. The signed proof waits under the
    // buyer's claim id (GET /v1/pass/claim/<id>) until the pass ends. Once per payment.
    async passSale({ wallet, tier, tx, claim } = {}) {
      const w = walletKey(wallet);
      const t = PASS_TIERS[tier];
      if (!isWallet(w) || !t || typeof tx !== "string" || !tx || tx.length > 200 || !/^[A-Za-z0-9_-]{22,64}$/.test(String(claim ?? ""))) throw Object.assign(new Error("needs wallet, tier (bronze, silver or gold), tx and claim"), { status: 400 });
      if (!(await g.claimTx(`passsale:${tx}`))) return { ok: true, duplicate: true, claim: await g.peekOnce("passclaim", claim) };
      const prev = await g.peekOnce("walletpass", w);
      const start = prev && prev.tier === tier && prev.until > now() ? prev.until : now();
      const until = start + t.days * DAY;
      const ttl = Math.ceil((until - now()) / 1000);
      await g.putOnce("walletpass", w, { tier, until }, ttl);
      const token = passKey ? signPass({ iss: "wallet.fizzl.eu", tier, until, wallets: [w], iat: now() }, passKey) : null;
      await g.putOnce("passclaim", claim, { wallet: w, tier, until, token }, ttl);
      usage.record("pass_sold", { usd: t.usdc, input: { tier, via: "x402" } });
      return { ok: true, pass: { tier, until, wallet: w } };
    },
    // ---------- passes the owner gives away (a partner, a project): no payment, revocable ----------
    // A grant covers one wallet, Gold unless another tier is asked, with no end date unless days is given. Its id
    // (gid) is in the signed proof; revoking it puts the id in the list /.well-known/fizzl-pass.json publishes, and
    // the services refuse that proof from their next key refresh (at most 6 hours). The proof is signed with the
    // grant's own time, so it is the same text every time the owner looks it up.
    async passGrant({ wallet, tier = "gold", days = null, note = "" } = {}) {
      const w = walletKey(wallet);
      if (!isWallet(w)) throw Object.assign(new Error("wallet must be a wallet address (EVM 0x…, Solana, XRPL r… or Algorand)"), { status: 400 });
      if (!PASS_TIERS[tier]) throw Object.assign(new Error("tier must be bronze, silver or gold"), { status: 400 });
      const d = days === null || days === undefined || days === "" || Number(days) === 0 ? null : Math.floor(Number(days));
      if (d !== null && !(d >= 1 && d <= 3650)) throw Object.assign(new Error("days must be 1 to 3650, or empty for no end date"), { status: 400 });
      const who = String(note ?? "").replace(/[^\p{L}\p{N} @·.,()/_-]/gu, "").trim().slice(0, 60);
      return serial(ADMIN, async () => {
        const rec = (await g.getAccount(ADMIN)) ?? { id: ADMIN };
        const grants = rec.passGrants ?? [];
        if (grants.some((x) => x.wallet === w && !x.revokedAt && x.until > now())) throw Object.assign(new Error("This wallet has a pass from you already: revoke that one first."), { status: 409 });
        if (grants.length >= 500) throw Object.assign(new Error("Too many passes given away (500)."), { status: 409 });
        const grant = { id: `g_${randomBytes(9).toString("base64url")}`, wallet: w, tier, until: d ? now() + d * DAY : PASS_FOREVER, at: now(), ...(who ? { note: who } : {}) };
        await g.putAccount({ ...rec, passGrants: [...grants, grant] });
        usage.record("pass_granted", { input: { tier, forever: !d } });
        return api.passGrants();
      });
    },
    async passGrants() {
      const grants = (await g.getAccount(ADMIN))?.passGrants ?? [];
      return { grants: grants.slice().reverse().map((x) => ({ ...x, forever: x.until >= PASS_FOREVER, token: !x.revokedAt && passKey ? grantToken(x) : null })) };
    },
    async passRevoke(gid) {
      return serial(ADMIN, async () => {
        const rec = await g.getAccount(ADMIN);
        if (!(rec?.passGrants ?? []).some((x) => x.id === gid && !x.revokedAt)) throw Object.assign(new Error("No such pass, or it was revoked already."), { status: 404 });
        await g.putAccount({ ...rec, passGrants: rec.passGrants.map((x) => (x.id === gid ? { ...x, revokedAt: now() } : x)) });
        return api.passGrants();
      });
    },
    // The ids of revoked grants that would otherwise still be valid: published with the public key.
    async passRevoked() {
      return ((await g.getAccount(ADMIN))?.passGrants ?? []).filter((x) => x.revokedAt && x.until > now()).map((x) => x.id);
    },
    // The buyer's proof after an x402 purchase; null until x402 Doctor has passed the sale on.
    async passClaim(claim) {
      if (!/^[A-Za-z0-9_-]{22,64}$/.test(String(claim ?? ""))) return null;
      const c = await g.peekOnce("passclaim", claim);
      return c && c.until > now() ? c : null;
    },

    // ---------- agents (routing an agent key to its account) ----------
    async agentForKey(key) {
      if (typeof key !== "string" || !key.startsWith("awk_")) return null;
      const h = hashKey(key);
      const owner = (await g.getKeyOwner(h)) ?? ADMIN;
      const agent = await store.scope(owner).agentByKeyHash(h);
      return agent ? { account: owner, agent } : null;
    },

    // ---------- Telegram ----------
    async telegramLink(id) {
      if (!telegram?.username) throw Object.assign(new Error("Telegram is not set up on this server"), { status: 503 });
      if (id === ADMIN) throw Object.assign(new Error("the owner's Telegram chat is set with TELEGRAM_CHAT_ID"), { status: 400 });
      const code = rand(16);
      await g.putOnce("tg", code, { account: id }, LINK_TTL_S);
      return { url: `https://t.me/${telegram.username}?start=${code}`, expiresInS: LINK_TTL_S };
    },
    async telegramUnlink(id) {
      const a = await account(id);
      if (!a || a.admin) return { ok: true };
      await serial(id, async () => touch((await g.getAccount(id)) ?? a, { telegram: null }));
      usage.record("telegram_unlinked", { account: id });
      return { ok: true };
    },
    // /start <code> from a private chat: link it. Returns the reply text.
    async telegramStart(code, chat, from) {
      if (!code) return "Hi! Open your Fizzl wallet dashboard and click “Connect Telegram” to get approvals here.";
      const pending = await g.takeOnce("tg", code);
      if (!pending) return "That link has expired. Click “Connect Telegram” on the dashboard again.";
      if (chat?.type !== "private") return "Please open the link in a private chat with me.";
      const a = await account(pending.account);
      if (!a) return "That account no longer exists.";
      await serial(a.id, async () => touch((await g.getAccount(a.id)) ?? a, { telegram: { chatId: String(chat.id), userId: String(from.id), username: from.username ?? null, linkedAt: now() } }));
      usage.record("telegram_linked", { account: a.id });
      return `Connected ✓ Approval requests for ${a.address ? short(a.address) : a.emailHint ?? "your account"} come here now. You can disconnect on the dashboard.`;
    },
    // A button tap: only the linked user of the account the approval belongs to may decide.
    async telegramDecide(approvalId, decision, from) {
      const owner = (await g.getApprovalOwner(approvalId)) ?? ADMIN;
      const a = await account(owner);
      if (!a?.telegram || String(from?.id) !== String(a.telegram.userId)) return { refused: true };
      const who = from.username ? `@${from.username}` : "Telegram";
      return walletFor(owner).decide(approvalId, decision, who);
    },

    // ---------- WhatsApp (src/whatsapp.js): approvals as a template with Approve / Deny buttons ----------
    async whatsappLink(id) {
      if (!whatsapp?.enabled) throw Object.assign(new Error("WhatsApp is not set up on this server"), { status: 503 });
      if (id === ADMIN) throw Object.assign(new Error("the owner gets approvals on Telegram (TELEGRAM_CHAT_ID)"), { status: 400 });
      const code = rand(16);
      await g.putOnce("wa", code, { account: id }, LINK_TTL_S);
      return { url: whatsapp.linkUrl(code), code, expiresInS: LINK_TTL_S };
    },
    async whatsappUnlink(id) {
      const a = await account(id);
      if (!a || a.admin) return { ok: true };
      await serial(id, async () => touch((await g.getAccount(id)) ?? a, { whatsapp: null }));
      usage.record("whatsapp_unlinked", { account: id });
      return { ok: true };
    },
    // A message to our number: with a link code, link the sender's number. Returns the reply text.
    async whatsappStart(code, from) {
      if (!code) return "Hi! Open your Fizzl wallet dashboard and click “Connect WhatsApp” to get approvals here.";
      const pending = await g.takeOnce("wa", code);
      if (!pending) return "That code has expired. Click “Connect WhatsApp” on the dashboard again.";
      const a = await account(pending.account);
      if (!a) return "That account no longer exists.";
      await serial(a.id, async () => touch((await g.getAccount(a.id)) ?? a, { whatsapp: { waId: String(from.waId), name: from.name ?? null, linkedAt: now() } }));
      usage.record("whatsapp_linked", { account: a.id });
      return `Connected ✓ Approval requests for ${a.address ? short(a.address) : a.emailHint ?? "your account"} come here now, with Approve and Deny buttons. You can disconnect on the dashboard.`;
    },
    // A button tap: only the number linked to the account the approval belongs to may decide.
    async whatsappDecide(approvalId, decision, from) {
      const owner = (await g.getApprovalOwner(approvalId)) ?? ADMIN;
      const a = await account(owner);
      if (!a?.whatsapp || String(from?.waId) !== String(a.whatsapp.waId)) return { refused: true };
      return walletFor(owner).decide(approvalId, decision, "WhatsApp");
    },

    // ---------- "Test my setup": everything an agent needs, checked without paying anything ----------
    // Returns { checks: [{ id, status: "ok" | "warn" | "fail", title, detail, fix? }] } in the order a
    // newcomer sets things up. Sends one Telegram test message when `telegram` is true (once a minute).
    async setupCheck(id, { agentId = null, telegram: testTelegram = false } = {}) {
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      const w = walletFor(id), plan = planOf(a), checks = [];
      const add = (cid, status, title, detail, fix = null) => checks.push({ id: cid, status, title, detail, ...(fix ? { fix } : {}) });
      const agents = await w.agents();
      const allowed = plan.maxAgents ? agents.slice(0, plan.maxAgents).map((x) => x.id) : agents.map((x) => x.id);
      const agent = agents.find((x) => x.id === agentId) ?? agents.find((x) => x.lastSeen) ?? agents[0] ?? null;

      if (!agent) add("agent", "fail", "An agent key", "You have no agent yet.", "Type a name under Your agents and click Add agent. Put the key it shows in your agent's settings as WALLET_SERVER_KEY.");
      else add("agent", "ok", "An agent key", `${agent.name} has a key.${agents.length > 1 ? ` (${agents.length} agents; this test looks at ${agent.name}.)` : ""}`);

      if (agent) {
        const ago = agent.lastSeen ? now() - agent.lastSeen : null;
        if (ago === null) add("contact", "fail", "Your agent reaches the wallet", `${agent.name} has never contacted the wallet.`, `Check that WALLET_SERVER_URL is ${site.origin} and WALLET_SERVER_KEY is the key of ${agent.name}, restart your agent (for Claude Desktop: quit and open it again), then ask it "what is my wallet status?" and run this test again.`);
        else add("contact", ago < 7 * DAY ? "ok" : "warn", "Your agent reaches the wallet", `Last contact from ${agent.name}: ${ago < 120_000 ? "just now" : ago < 2 * 3_600_000 ? `${Math.round(ago / 60_000)} minutes ago` : ago < 2 * DAY ? `${Math.round(ago / 3_600_000)} hours ago` : `${Math.round(ago / DAY)} days ago`}.`, ago < 7 * DAY ? null : `Ask your agent "what is my wallet status?" and run this test again.`);
      }

      const state = await w.state();
      const usdc = state.spending.find((b) => b.token === "USDC");
      if (state.paused) add("rules", "fail", "Your agents may spend", "All agents are paused: nothing is signed.", "Click Resume all agents at the top.");
      else if (agent?.paused) add("rules", "fail", "Your agents may spend", `${agent.name} is paused.`, `Click Resume on ${agent.name} under Your agents.`);
      else if (agent && !allowed.includes(agent.id)) add("rules", "fail", "Your agents may spend", `The free plan has ${plan.maxAgents} agent; ${agent.name} is paused until you upgrade.`, "Upgrade to Pro under Your account (at the bottom of the dashboard), or remove the other agent.");
      else if (!usdc) add("rules", "warn", "Your agents may spend", "There is no USDC rule, so every USDC payment asks you first.", "Set your price rule (section 01).");
      else if (usdc.left !== null && Number(usdc.left) <= 0) add("rules", "warn", "Your agents may spend", `Today's budget of $${usdc.perDay} is used up: purchases ask you until it frees up.`, "Wait, or raise the daily budget (section 01).");
      else add("rules", "ok", "Your agents may spend", `Up to $${usdc.perTx ?? "any amount"} per purchase on their own${usdc.left !== null ? `, $${usdc.left} left today` : ""}. Above that, they ask you.`);

      if (agent?.address) {
        try {
          const bal = Number(await call(token, erc20Abi, "balanceOf", [agent.address])) / 1e6;
          const where = `${agent.address.slice(0, 6)}…${agent.address.slice(-4)}`;
          // No money yet is a tip, not a blocker: without USDC the agent can already reach the wallet, check its status
          // and find services, so a newcomer can try everything up to the first purchase before funding it.
          if (bal <= 0) add("balance", "warn", "Money to pay with", `${agent.name}'s wallet (${where}) has no USDC on Base yet. It can already check its wallet and find services for free; it needs USDC before it buys anything.`, `Send a few dollars of USDC on Base to ${agent.address} when you want it to buy. Only what it may spend: it's your agent's wallet, not your main one.`);
          else add("balance", bal < 1 ? "warn" : "ok", "Money to pay with", `${agent.name}'s wallet (${where}) has ${bal.toFixed(2)} USDC on Base.`, bal < 1 ? "That's enough for small calls only. Add a few dollars of USDC on Base if your agent needs more." : null);
        } catch (err) { add("balance", "warn", "Money to pay with", `The balance couldn't be read right now (${err.message}).`, "Try again in a minute."); }
      } else if (agent) add("balance", "warn", "Money to pay with", `The wallet doesn't know ${agent.name}'s address yet, so it can't see its balance.`, "Paste your agent's wallet address (0x…, public, not the private key) below, or it's filled in after its first purchase.");

      const devices = push ? (a.push ?? []).map((d) => d.label) : [];
      if (whatsapp?.enabled && a.whatsapp?.waId && !a.telegram?.chatId) add("telegram", "ok", "Approvals on your phone", `WhatsApp is connected${devices.length ? `, and notifications are on for ${devices.join(", ")}` : ""}.`);
      else if (devices.length && !a.telegram?.chatId) add("telegram", "ok", "Approvals on your phone", `Notifications are on for ${devices.join(", ")}.`);
      else if (!telegram && !devices.length) add("telegram", "warn", "Approvals on your phone", "Notifications aren't on: purchases over your rule wait for you on this dashboard only.", "Install the wallet on your phone and tap Turn on (Account tab, On your phone).");
      else if (!telegram) add("telegram", "ok", "Approvals on your phone", `Notifications are on for ${devices.join(", ")}.`);
      else if (!a.telegram?.chatId) add("telegram", "warn", "Approvals on your phone", "Neither the phone app nor Telegram is on: purchases over your rule wait for you on this dashboard only.", "Install the wallet on your phone and tap Turn on (Account tab, On your phone), or click Connect Telegram.");
      else if (!testTelegram) add("telegram", "ok", "Approvals on your phone", "Telegram is connected.");
      else {
        const last = telegramTests.get(id) ?? 0;
        if (now() - last < 60_000) add("telegram", "ok", "Approvals on your phone", "Telegram is connected (a test message was sent less than a minute ago).");
        else {
          telegramTests.set(id, now());
          try { await telegram.send(a.telegram.chatId, "✓ Test from your Fizzl Agent Wallet: approval requests over your rule come here, with Approve and Deny buttons. Nothing was paid."); add("telegram", "ok", "Approvals on your phone", "Telegram is connected: we just sent you a test message."); }
          catch (err) { add("telegram", "fail", "Approvals on your phone", `The test message didn't arrive (${err.message}).`, "Did you block the bot? Disconnect Telegram and connect it again."); }
        }
      }
      const ids = (st) => checks.filter((c) => c.status === st).map((c) => c.id).join(",");
      usage.record("setup_check", { account: id, result: { ready: checks.every((c) => c.status !== "fail"), fail: ids("fail") || "none", warn: ids("warn") || "none", telegram_test: testTelegram || undefined } });
      return { agent: agent ? { id: agent.id, name: agent.name, address: agent.address ?? null } : null, checks, ready: checks.every((c) => c.status !== "fail") };
    },

    // ---------- new providers in the x402 catalog, on Telegram, for the categories an account follows ----------
    // Telling sellers why the connector didn't pay (the draft refusal extension, x402-foundation/x402#4087) is the owner's
    // choice: off until they turn it on. A report carries the reason only: no amounts, no wallet, nothing about the owner.
    // The owner's Concordium ID (src/concordium-id.js verified it), or null to remove it. Kept on the account record,
    // so deleting the account deletes it too.
    async setConcordiumId(id, value) {
      const keep = value ? { network: value.network, account: value.account, credential: value.credential, issuer: value.issuer ?? null, firstName: value.firstName, facts: value.facts ?? [], provedAt: value.provedAt, block: value.block ?? null } : null;
      if (id === ADMIN) { await setAdmin({ concordiumId: keep }); return keep; }
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      await serial(id, async () => touch((await g.getAccount(id)) ?? a, { concordiumId: keep }));
      usage.record(keep ? "concordium_id_linked" : "concordium_id_removed", { account: id, input: keep ? { network: keep.network, facts: keep.facts.join(",") } : {} });
      return keep;
    },
    async concordiumIdOf(id) { return (await account(id))?.concordiumId ?? null; },
    async setTellSellers(id, on) {
      if (typeof on !== "boolean") throw Object.assign(new Error("on: true or false"), { status: 400 });
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      if (id === ADMIN) await setAdmin({ tellSellers: on });
      else await serial(id, async () => touch((await g.getAccount(id)) ?? a, { tellSellers: on }));
      usage.record("tell_sellers", { account: id, input: { on } });
      return { tellSellers: on };
    },
    // Swaps from the connector (src/connector-swap.js): off until the owner turns them on, with their own limits.
    async setSwapSettings(id, settings) {
      if (!settings || typeof settings !== "object") throw Object.assign(new Error("settings: {on, perSwapUsd, perDayUsd, slipBps}"), { status: 400 });
      const clean = cleanSwapSettings(settings);
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      if (id === ADMIN) await setAdmin({ swaps: clean });
      else await serial(id, async () => touch((await g.getAccount(id)) ?? a, { swaps: clean }));
      usage.record("swap_settings", { account: id, input: { on: clean.on } });
      return { swaps: clean };
    },
    async swapSettings(id) {
      const a = id ? await g.getAccount(id).catch(() => null) : null;
      return cleanSwapSettings(a?.swaps ?? {});
    },
    async tellsSellers(id) {
      const a = id ? await g.getAccount(id).catch(() => null) : null;
      return a?.tellSellers === true;
    },
    async setFollow(id, categories) {
      if (!Array.isArray(categories) || categories.length > 20 || categories.some((c) => !FOLLOWABLE.has(c))) throw Object.assign(new Error(`categories: a list of ${[...FOLLOWABLE].join(", ")}`), { status: 400 });
      const follow = [...new Set(categories)];
      if (id === ADMIN) { await setAdmin({ follow }); usage.record("follow", { account: id, input: { categories: follow.join(",") || "none" } }); return { follow }; }
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      await serial(id, async () => touch((await g.getAccount(id)) ?? a, { follow }));
      usage.record("follow", { account: id, input: { categories: follow.join(",") || "none" } });
      return { follow };
    },
    // `providers`: sellers that just appeared ({ origin, host, category, description, cheapest, networks, skill }).
    // One message per account, with the ones in the categories it follows. Returns how many messages went out.
    async alertNewProviders(providers) {
      if (!telegram || !providers?.length) return 0;
      const names = Object.fromEntries([...CATEGORIES.map((c) => [c.id, `${c.icon} ${c.name}`]), ["other", "✨ Other"]]);
      const money = (n) => (n < 0.01 ? `$${+n.toFixed(4)}` : `$${n.toFixed(2)}`);
      const list = [...(await g.listAccounts()).filter((a) => a.id !== ADMIN && !a.deletedAt), await account(ADMIN)];
      let sent = 0;
      for (const a of list) {
        const follow = new Set(a?.follow ?? []);
        if (!follow.size || !reachable(a)) continue;
        const mine = providers.filter((p) => follow.has("all") || follow.has(p.category));
        if (!mine.length) continue;
        const lines = [`🆕 ${mine.length === 1 ? "A new provider" : `${mine.length} new providers`} in the x402 catalog`, ""];
        for (const p of mine.slice(0, 8)) {
          lines.push(`${names[p.category] ?? names.other} · ${p.host}`);
          if (p.description) lines.push(p.description.length > 160 ? `${p.description.slice(0, 157)}…` : p.description);
          lines.push(`from ${money(p.cheapest)} · ${p.networks.join(", ")}${p.skill ? ` · skill.md: ${p.skill.replace(/^https:\/\//, "")}${p.skillCheck?.verdict === "suspicious" ? " (⚠ flagged by an injection check: read it before your agent does)" : ""}` : ""}`, "");
        }
        if (mine.length > 8) lines.push(`…and ${mine.length - 8} more.`, "");
        lines.push(`Listings are written by the sellers, not recommendations. Search them in your wallet: ${site.origin}`, "Change which categories you follow there, under Find services.");
        if (await tell(a.id, lines.join("\n"), { type: "new_providers", count: mine.length })) sent++;
      }
      usage.record("alerts_sent", { result: { providers: providers.length, messages: sent } });
      return sent;
    },

    // ---------- deleting an account (GDPR erasure) ----------
    // Everything goes: agents and their keys, rules, approvals, receipts, log, Telegram link.
    // Only the payment records stay (bookkeeping law: 7 years). Automatic payment must be off first,
    // because the subscription lives on-chain and only the customer can cancel it.
    async deleteAccount(id) {
      if (id === ADMIN) throw Object.assign(new Error("the owner's account can't be deleted here"), { status: 400 });
      // Read inside the queue: a withdrawal or payment that is being written at this moment is kept too.
      return serial(id, async () => {
        const a = await syncAuto(await account(id), { maxAgeMs: 0 }).catch(() => null) ?? (await account(id));
        if (!a) return { ok: true };
        if ((a.auto?.dueAt ?? 0) > 0) throw Object.assign(new Error("Turn off automatic payment first (it lives on-chain, so only your wallet can stop it)."), { status: 409 });
        await store.wipe(id);
        wallets.delete(id);
        for (const x of a.aliases ?? []) await dropAlias(x);
        usage.record("account_deleted", { account: id });
        const kept = { id, address: a.address, deletedAt: now(), payments: a.payments ?? [], autoPayments: a.autoPayments ?? [], paidUntil: 0, ...(a.withdrawal ? { withdrawal: a.withdrawal } : {}) };
        await g.putAccount(kept);
        return { ok: true };
      });
    },

    // ---------- the EU right of withdrawal (the "withdraw" button on the dashboard) ----------
    // Pro ends right away; the owner is told on Telegram and refunds by hand (this server holds no
    // money), in USDC to the address the customer paid from. Automatic payment must be off first.
    async withdraw(id) {
      return serial(id, async () => {
        let a = await account(id);
        if (!a || a.admin) throw Object.assign(new Error("nothing to withdraw from"), { status: 400 });
        try { a = await syncAuto(a, { maxAgeMs: 0 }); } catch {}
        const w = withdrawalOf(a);
        if (w?.done) return api.me(id);
        if (!w) throw Object.assign(new Error("The 14 days after your first Pro payment have passed, or you haven't paid for Pro."), { status: 409 });
        if ((a.auto?.dueAt ?? 0) > 0) throw Object.assign(new Error("Turn off automatic payment first (it lives on-chain, so only your wallet can stop it)."), { status: 409 });
        const paid = [...(a.payments ?? []), ...(a.autoPayments ?? [])];
        const network = [...new Set(paid.map((p) => (p.chain === "xrpl" ? "XRP Ledger (RLUSD)" : p.chain === "algorand" ? "Algorand (USDC)" : p.chain === "solana" || isSol(a) ? "Solana" : chains[p.chainId ?? 8453]?.name ?? "Base")))].join(", ");
        // Paid only in RLUSD (or no wallet connected): the refund goes back to the XRPL account it came from.
        const xrplFrom = [...paid].reverse().find((p) => p.chain === "xrpl" && p.from)?.from ?? null;
        const to = paid.every((p) => p.chain === "xrpl") && xrplFrom ? xrplFrom : a.address ?? xrplFrom;
        await touch(a, { withdrawal: { at: now(), refundUsdc: w.refundUsdc, to, network, paidCount: paidCount(a), paidThrough: a.auto?.paidThrough ?? 0 } });
        await store.scope(id).addEvent({ at: now(), type: "plan", summary: `Withdrew from Pro: ${w.refundUsdc} USDC will be refunded to ${to}` });
        usage.record("pro_withdrawn", { account: id, ref: a.ref, usd: w.refundUsdc, input: { network } });
        if (telegram && adminChatId) await telegram.send(adminChatId, `Withdrawal (EU 14-day right): refund ${w.refundUsdc} USDC on ${network} to ${to} within 14 days. Pro has ended for this account. Mark it refunded on the owner dashboard once sent.`).catch(() => {});
        await tell(id, `We received your withdrawal from Fizzl wallet Pro. You'll get ${w.refundUsdc} ${network === "XRP Ledger (RLUSD)" ? "RLUSD" : "USDC"} back at ${to} within 14 days. Your account stays, on the free plan.`, { type: "pro_withdrawn" });
        return api.me(id);
      });
    },
    // Hourly: remind the owner of refunds still to send (day 10 and day 13 of the 14 the law allows).
    async remindRefunds() {
      if (!telegram || !adminChatId) return 0;
      let sent = 0;
      for (const a of await g.listAccounts()) {
        const w = a.withdrawal;
        if (!w || w.refundedAt) continue;
        const age = now() - w.at, stage = age >= 13 * DAY ? "13" : age >= 10 * DAY ? "10" : null;
        if (!stage || w.reminded === stage) continue;
        const left = Math.max(0, Math.ceil((w.at + WITHDRAW_MS - now()) / DAY));
        try {
          await telegram.send(adminChatId, `Refund still to send: ${w.refundUsdc} USDC on ${w.network} to ${w.to} (withdrawal of ${date(w.at)}). ${left ? `${left} day${left === 1 ? "" : "s"} left of the 14 the law allows.` : "The 14 days are up today."} Mark it refunded on the owner dashboard once sent.`);
          sent++;
          await serial(a.id, async () => { const cur = await g.getAccount(a.id); if (cur?.withdrawal) await touch(cur, { withdrawal: { ...cur.withdrawal, reminded: stage } }); });
        } catch (err) { console.warn(`[refunds] ${err.message}`); }
      }
      return sent;
    },
    // ---------- endpoint monitor (sellers: is my x402 endpoint still payable?) ----------
    // Up to plan.maxMonitors endpoints per account, checked every hour; an alert on Telegram after
    // two failed checks in a row, and again when it works again.
    async monitors(id) {
      const a = await account(id);
      const plan = planOf(a), list = (id === ADMIN ? (await g.getAccount(ADMIN))?.monitors : a?.monitors) ?? [];
      const hook = (await g.getAccount(id))?.alertHook ?? null;
      return { max: plan.maxMonitors, telegram: !!(a?.telegram?.chatId), push: !!(push && a?.push?.length), hook: hook ? { kind: hook.kind, host: new URL(hook.url).hostname } : null, monitors: list.map((m, i) => ({ ...m, paused: i >= plan.maxMonitors })) };
    },
    // Alerts also to a Discord/Slack/other webhook (one per account). Empty url: remove it.
    async setAlertHook(id, url) {
      const raw = String(url ?? "").trim();
      if (raw) { const problem = urlProblem(raw); if (problem) throw Object.assign(new Error(problem), { status: 400 }); }
      await serial(id, async () => {
        const rec = (await g.getAccount(id)) ?? { id };
        const { alertHook: _old, ...rest } = rec;
        await g.putAccount(raw ? { ...rec, alertHook: { url: new URL(raw).href, kind: hookKind(raw), at: now() } } : rest);
      });
      return api.monitors(id);
    },
    async testAlertHook(id) {
      const hook = (await g.getAccount(id))?.alertHook;
      if (!hook) throw Object.assign(new Error("No webhook set."), { status: 404 });
      try { await alertHook.send(hook.url, "✅ Test from the Fizzl endpoint monitor: alerts about your x402 endpoints will arrive here.", { type: "test", at: now() }); }
      catch (err) { throw Object.assign(new Error(err.message), { status: 502 }); }
      return { ok: true };
    },
    // ---------- tester codes: the owner hands out free Pro time (e.g. 30 days for the first 20 testers) ----------
    async promoCreate(days, uses, note = "") {
      const d = Math.round(Number(days)), u = Math.round(Number(uses));
      if (!(d >= 1 && d <= 365) || !(u >= 1 && u <= 1000)) throw Object.assign(new Error("Days must be 1 to 365 and uses 1 to 1000."), { status: 400 });
      const ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
      const code = `TEST-${[...randomBytes(6)].map((b) => ABC[b % ABC.length]).join("")}`;
      return serial(ADMIN, async () => {
        const rec = (await g.getAccount(ADMIN)) ?? { id: ADMIN };
        const who = String(note ?? "").replace(/[^\p{L}\p{N} @·.,()/_-]/gu, "").trim().slice(0, 60);
        await g.putAccount({ ...rec, promos: [...(rec.promos ?? []), { code, days: d, uses: u, used: 0, at: now(), ...(who ? { note: who } : {}) }] });
        return api.promoList();
      });
    },
    async promoList() {
      return { promos: ((await g.getAccount(ADMIN))?.promos ?? []).slice().reverse() };
    },
    async promoStop(code) {
      return serial(ADMIN, async () => {
        const rec = await g.getAccount(ADMIN);
        if (rec?.promos) await g.putAccount({ ...rec, promos: rec.promos.map((p) => (p.code === code ? { ...p, stopped: true } : p)) });
        return api.promoList();
      });
    },
    // A customer redeems a code once: that many days of Pro, added to any Pro they have.
    async promoRedeem(id, code) {
      if (id === ADMIN) throw Object.assign(new Error("The owner has no plan to pay for."), { status: 400 });
      const clean = String(code ?? "").toUpperCase().replace(/[^A-Z0-9-]/g, "").trim();
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      // The whole of it in the account's own queue: the same code sent several times at once counts once.
      const days = await serial(id, async () => {
        const fresh = await g.getAccount(id);
        if (!fresh || fresh.deletedAt) throw Object.assign(new Error("no such account"), { status: 401 });
        if (fresh.promo) throw Object.assign(new Error("You used a tester code already."), { status: 409 });
        const days = await serial(ADMIN, async () => {
          const rec = await g.getAccount(ADMIN);
          const p = (rec?.promos ?? []).find((x) => x.code === clean);
          if (!p || p.stopped) throw Object.assign(new Error("That code isn't valid."), { status: 404 });
          if (p.used >= p.uses) throw Object.assign(new Error("That code has been used up."), { status: 410 });
          await g.putAccount({ ...rec, promos: rec.promos.map((x) => (x.code === clean ? { ...x, used: x.used + 1 } : x)) });
          return p.days;
        });
        const from = Math.max(now(), fresh.paidUntil ?? 0, autoUntil(fresh));
        await g.putAccount({ ...fresh, paidUntil: from + days * DAY, promo: { code: clean, days, at: now() }, reminded: null });
        await store.scope(id).addEvent({ at: now(), type: "plan", summary: `Tester code: ${days} days of Pro, until ${date(from + days * DAY)}` });
        return days;
      });
      usage.record("promo_redeemed", { account: id, input: { days } });
      const note = ((await g.getAccount(ADMIN))?.promos ?? []).find((x) => x.code === clean)?.note;
      if (telegram && adminChatId) await telegram.send(adminChatId, `🎁 Tester code ${clean}${note ? ` (${note})` : ""} redeemed: ${days} days of Pro for an account.`).catch(() => {});
      return api.me(id);
    },

    // ---------- feedback from the dashboard, to the owner's Telegram ----------
    async feedback(id, text) {
      const msg = String(text ?? "").replace(/\s+/g, " ").trim();
      if (msg.length < 3) throw Object.assign(new Error("Write a few words first."), { status: 400 });
      if (msg.length > 1000) throw Object.assign(new Error("Keep it under 1000 characters."), { status: 400 });
      const f = feedbackSent.get(id);
      if (f && now() - f.since < 3_600_000 && f.n >= 5) throw Object.assign(new Error("Thanks! That's a lot of feedback for one hour; send more later."), { status: 429 });
      feedbackSent.set(id, f && now() - f.since < 3_600_000 ? { n: f.n + 1, since: f.since } : { n: 1, since: now() });
      const a = await account(id);
      const who = id === ADMIN ? "you (owner)" : a?.emailHint ?? (a?.address ? short(a.address) : id);
      const plan = planOf(a).name;
      usage.record("feedback", { account: id, input: { length: msg.length } });
      const sent = await tell(ADMIN, `💬 Feedback from ${who} (${plan}):\n\n${msg}`, { type: "feedback" });
      if (!sent) console.log(`[feedback] ${who}: ${msg}`);
      return { ok: true };
    },
    // An agent's report (POST /v1/feedback or the connector's feedback tool, src/app.js): to this server's owner, with
    // the account it came from. The text is the agent's, untrusted: shown as it is, never acted on.
    async agentFeedback(id, agent, report) {
      const a = await account(id);
      const who = id === ADMIN ? "you (owner)" : a?.emailHint ?? (a?.address ? short(a.address) : id);
      const name = String(agent?.name ?? "agent").replace(/\s+/g, " ").slice(0, 40);
      const head = `🤖 Agent feedback (${report.type}${report.endpoint ? `, ${report.endpoint}` : ""}) from "${name}"${id === ADMIN ? ", your own agent" : ` of ${who} (${planOf(a).name})`}:`;
      const text = [head, "", report.message, ...(report.contact ? ["", `Contact: ${report.contact}`] : []), ...paymentLines(report.purchase, report.payment), "", `Report ${report.id}`].join("\n");
      const sent = await tell(ADMIN, text, { type: "feedback" });
      if (!sent) console.log(`[feedback] agent "${name}" of ${who}: ${report.message.slice(0, 300)}`);
      return { ok: true };
    },

    // ---------- passkeys: sign in with Face ID, Touch ID or a fingerprint ----------
    // The passkey's user handle is the account id, so signing in needs no name typed first.
    async passkeyOptions(id, rpId) {
      const a = await account(id);
      if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
      const challenge = rand(32);
      await g.putOnce("pkreg", challenge, { id }, 300);
      const name = id === ADMIN ? "owner" : a.emailHint ?? (a.address ? `${a.address.slice(0, 6)}…${a.address.slice(-4)}` : id);
      return {
        challenge, rp: { name: "Fizzl wallet", id: rpId }, user: { id: Buffer.from(id).toString("base64url"), name, displayName: `Fizzl wallet · ${name}` },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        excludeCredentials: (a.passkeys ?? []).map((k) => ({ type: "public-key", id: k.id })), attestation: "none", timeout: 120_000,
      };
    },
    async passkeyAdd(id, answer, label, where) {
      const { challenge, credential } = readRegistration(answer ?? {}, where);
      const pending = await g.takeOnce("pkreg", challenge);
      if (!pending || pending.id !== id) throw Object.assign(new Error("That took too long. Try again."), { status: 401 });
      const name = String(label ?? "").replace(/[^\p{L}\p{N} ·.,()/-]/gu, "").trim().slice(0, 40) || "This device";
      await serial(id, async () => {
        const rec = (await g.getAccount(id)) ?? { id };
        const list = rec.passkeys ?? [];
        if (list.length >= 10) throw Object.assign(new Error("You have 10 passkeys already. Remove one first."), { status: 409 });
        if (list.some((k) => k.id === credential.id)) throw Object.assign(new Error("That passkey is added already."), { status: 409 });
        await g.putAccount({ ...rec, passkeys: [...list, { ...credential, label: name, at: now() }] });
      });
      usage.record("passkey_added", { account: id });
      return api.me(id);
    },
    async passkeyRemove(id, credentialId) {
      await serial(id, async () => {
        const rec = await g.getAccount(id);
        if (rec?.passkeys) await g.putAccount({ ...rec, passkeys: rec.passkeys.filter((k) => k.id !== credentialId) });
      });
      return api.me(id);
    },
    async passkeyLoginOptions(rpId) {
      const challenge = rand(32);
      await g.putOnce("pklogin", challenge, { at: now() }, 300);
      return { challenge, rpId, userVerification: "required", timeout: 120_000 };
    },
    async passkeyLogin(answer, where) {
      let id;
      try { id = Buffer.from(String(answer?.userHandle ?? ""), "base64url").toString("utf8"); } catch { id = ""; }
      const rec = id ? await g.getAccount(id) : null;
      const key = rec && !rec.deletedAt && !rec.alias ? (rec.passkeys ?? []).find((k) => k.id === answer?.id) : null;
      if (!key) throw Object.assign(new Error("This passkey isn't known here (removed, or for another account). Sign in another way."), { status: 401 });
      const { challenge, counter } = readAssertion(answer, key, where);
      if (!(await g.takeOnce("pklogin", challenge))) throw Object.assign(new Error("That took too long. Try again."), { status: 401 });
      await serial(id, async () => {
        const fresh = await g.getAccount(id);
        await g.putAccount({ ...fresh, passkeys: (fresh.passkeys ?? []).map((k) => (k.id === key.id ? { ...k, counter, usedAt: now() } : k)) });
      });
      usage.record("signin", { account: id, input: { chain: "passkey" } });
      return id;
    },

    // ---------- signing in the installed app on a phone ----------
    // The app on the Home Screen has no wallet in it. It shows a code; the customer signs in with
    // their wallet app (its own browser) and confirms that code there; the app then gets its own
    // session. The code alone is useless without the secret token the app keeps; both last 10 minutes.
    async deviceStart(label) {
      const code = newCode();
      const token = rand(24);
      const name = String(label ?? "").replace(/[^\p{L}\p{N} ·.,()/-]/gu, "").trim().slice(0, 40) || "A device";
      await g.putOnce("devreq", code, { tokenHash: sha256(token), label: name, at: now() }, DEVICE_TTL_S);
      return { code, token, expiresIn: DEVICE_TTL_S };
    },
    async deviceApprove(id, code) {
      const clean = cleanCode(code);
      const req = clean ? await g.takeOnce("devreq", clean) : null;
      if (!req) throw Object.assign(new Error("That code is wrong or has expired. Get a new one in the app."), { status: 404 });
      await g.putOnce("devok", req.tokenHash, { account: id }, DEVICE_TTL_S);
      return { ok: true, label: req.label };
    },
    async devicePoll(token) {
      if (typeof token !== "string" || token.length < 16 || token.length > 64) return null;
      const done = await g.takeOnce("devok", sha256(token));
      return done?.account ?? null;
    },

    // ---------- linking an agent with a code ----------
    // wallet-mcp without keys makes its own wallet on the customer's computer and asks for a code with that
    // wallet's address. The customer enters the code where they are signed in and names the agent; the agent
    // then gets its key by polling with the secret token it kept. The code alone is useless without that token,
    // and the key goes out once; both last 10 minutes.
    async pairStart(address, label) {
      if (typeof address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(address)) throw Object.assign(new Error("address: the agent wallet's 0x… address"), { status: 400 });
      const code = newCode();
      const token = rand(24);
      const name = String(label ?? "").replace(/[^\w .-]/g, "").trim().slice(0, 40) || "agent";
      await g.putOnce("pairreq", code, { tokenHash: sha256(token), address, label: name, at: now() }, DEVICE_TTL_S);
      return { code, token, expiresIn: DEVICE_TTL_S };
    },
    async pairPeek(code) {
      const clean = cleanCode(code);
      const req = clean ? await g.peekOnce("pairreq", clean) : null;
      if (!req) throw Object.assign(new Error("That code is wrong or has expired: a code works for 10 minutes. Ask your agent \"what is my wallet status?\" again for a new one."), { status: 404 });
      return { code: clean, address: req.address, label: req.label, at: req.at };
    },
    async pairApprove(id, code, name) {
      const clean = cleanCode(code);
      const req = clean ? await g.peekOnce("pairreq", clean) : null;
      if (!req) throw Object.assign(new Error("That code is wrong or has expired: a code works for 10 minutes. Ask your agent \"what is my wallet status?\" again for a new one."), { status: 404 });
      const wallet = walletFor(id);
      const { agent, key } = await wallet.addAgent(String(name ?? "").trim() || req.label); // the plan or the name can say no: the code stays
      if (!(await g.takeOnce("pairreq", clean))) { await wallet.removeAgent(agent.id); throw Object.assign(new Error("That code was just used."), { status: 409 }); }
      const linked = await wallet.setAgentAddress(agent.id, req.address);
      await g.putOnce("pairok", req.tokenHash, { key, agent: agent.name }, DEVICE_TTL_S);
      usage.record("pair", { account: id });
      return { agent: linked };
    },
    async pairPoll(token) {
      if (typeof token !== "string" || token.length < 16 || token.length > 64) return null;
      return g.takeOnce("pairok", sha256(token));
    },

    // ---------- notifications on this device (the dashboard installed as an app) ----------
    pushKey: () => push?.publicKey ?? null,
    async pushDevices(id) {
      const devices = (await account(id))?.push ?? [];
      return { enabled: !!push, key: push?.publicKey ?? null, devices: devices.map((d) => ({ endpoint: d.endpoint, label: d.label, at: d.at })) };
    },
    async pushSubscribe(id, subscription, label) {
      if (!push) throw Object.assign(new Error("Notifications are not available on this server."), { status: 503 });
      const sub = cleanSubscription(subscription);
      const name = String(label ?? "").replace(/[^\p{L}\p{N} ·.,()/-]/gu, "").trim().slice(0, 40) || "This device";
      await serial(id, async () => {
        const rec = (await g.getAccount(id)) ?? { id };
        const others = (rec.push ?? []).filter((d) => d.endpoint !== sub.endpoint);
        await g.putAccount({ ...rec, push: [...others, { ...sub, label: name, at: now() }].slice(-5) });
      });
      return api.pushDevices(id);
    },
    async pushUnsubscribe(id, endpoint) {
      await serial(id, async () => {
        const rec = await g.getAccount(id);
        if (rec?.push) await g.putAccount({ ...rec, push: rec.push.filter((d) => d.endpoint !== endpoint) });
      });
      return api.pushDevices(id);
    },
    async pushTest(id) {
      if (!push) throw Object.assign(new Error("Notifications are not available on this server."), { status: 503 });
      const n = await pushAll(id, { title: "Fizzl wallet", body: "✅ Notifications work. Approvals and alerts will show up here.", url: "/#/account", tag: "test" });
      if (!n) throw Object.assign(new Error("No device got it. Turn notifications on again on this device."), { status: 404 });
      return { ok: true, devices: n };
    },

    async addMonitor(id, { url, method = "GET" } = {}) {
      const problem = urlProblem(url);
      if (problem) throw Object.assign(new Error(problem), { status: 400 });
      if (!["GET", "POST"].includes(method)) throw Object.assign(new Error('method must be "GET" or "POST"'), { status: 400 });
      const clean = new URL(String(url).trim()).href;
      return serial(id, async () => {
        const a = await account(id), rec = (id === ADMIN ? await g.getAccount(ADMIN) : a) ?? { id };
        const list = rec.monitors ?? [], plan = planOf(a);
        if (list.some((m) => m.url === clean && (m.method === method || m.switchedFrom === method))) throw Object.assign(new Error("You're already watching that endpoint."), { status: 409 });
        if (list.length >= plan.maxMonitors) throw Object.assign(new Error(plan.name === "free" ? "The free plan watches 1 endpoint. Pro watches up to 10, Pro 20 up to 20, Pro Unlimited as many as you need." : plan.maxMonitors === 10 ? "Pro watches up to 10 endpoints. Pro 20 watches 20, Pro Unlimited as many as you need." : plan.maxMonitors === 20 ? "Pro 20 watches up to 20 endpoints. Pro Unlimited watches as many as you need." : `You can watch up to ${plan.maxMonitors} endpoints.`), { status: 403 });
        const last = await endpointMonitor.check(clean, method).catch((err) => ({ state: "down", status: 0, ms: 0, note: err.message }));
        const works = last.method && last.method !== method ? last.method : method;
        const m = { id: rand(6), url: clean, method: works, ...(works !== method ? { switchedFrom: method } : {}), addedAt: now(), last: { ...last, at: now() }, fails: last.state === "down" ? 1 : 0, alerted: false };
        await g.putAccount({ ...rec, monitors: [...list, m] });
        usage.record("monitor_added", { account: id, input: { host: new URL(clean).host }, result: { state: last.state } });
        return api.monitors(id);
      });
    },
    async removeMonitor(id, monitorId) {
      return serial(id, async () => {
        const rec = (await g.getAccount(id)) ?? { id };
        await g.putAccount({ ...rec, monitors: (rec.monitors ?? []).filter((m) => m.id !== monitorId) });
        return api.monitors(id);
      });
    },
    // One check (now, or the hourly round): updates the record and sends an alert when it changes.
    async checkMonitor(id, monitorId, { alert = true } = {}) {
      const rec = await g.getAccount(id);
      const m = rec?.monitors?.find((x) => x.id === monitorId);
      if (!m) throw Object.assign(new Error("no such endpoint"), { status: 404 });
      const r = await endpointMonitor.check(m.url, m.method).catch((err) => ({ state: "down", status: 0, ms: 0, note: err.message }));
      const fails = r.state === "down" ? (m.fails ?? 0) + 1 : 0;
      let alerted = m.alerted, message = null, type = null;
      if (fails >= 2 && !m.alerted) { alerted = true; type = "down"; message = `⚠️ Your x402 endpoint stopped working for paying agents:\n${m.method} ${m.url}\n${r.note}\n\nChecked twice, an hour apart. Diagnose it for free: https://x402-doctor.fizzl.eu/?url=${encodeURIComponent(m.url)}`; }
      if (r.state === "ok" && m.alerted) { alerted = false; type = "up"; message = `✅ Your x402 endpoint works again:\n${m.method} ${m.url}\n${r.note}`; }
      await serial(id, async () => {
        const cur = await g.getAccount(id);
        await g.putAccount({ ...cur, monitors: (cur.monitors ?? []).map((x) => (x.id === monitorId ? { ...x, ...(r.state === "ok" && r.method && r.method !== x.method ? { method: r.method, switchedFrom: x.method } : {}), last: { ...r, at: now() }, fails, alerted } : x)) });
      });
      if (message && alert) {
        await tell(id, message, { type, url: m.url, method: m.method, note: r.note, status: r.status });
        usage.record("monitor_alert", { account: id, input: { host: new URL(m.url).host }, result: { state: r.state } });
      }
      return r;
    },
    async checkMonitors() {
      let checked = 0;
      for (const rec of await g.listAccounts()) {
        if (!rec.monitors?.length) continue;
        const plan = planOf(await account(rec.id));
        for (const m of rec.monitors.slice(0, plan.maxMonitors)) {
          if (m.last?.at && now() - m.last.at < 50 * 60_000) continue; // checked within the hour ("Check now")
          try { await api.checkMonitor(rec.id, m.id); checked++; } catch (err) { console.warn(`[monitor] ${err.message}`); }
        }
      }
      return checked;
    },

    // The owner's weekly summary on Telegram: Monday from 9:00 Amsterdam time, once per week
    // (remembered on the owner's record, so a restart doesn't send it twice). force: send now.
    async weeklyDigest({ summary = null, force = false } = {}) {
      if (!telegram || !adminChatId) return { sent: false, reason: "Telegram isn't set up for you (TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)." };
      const { monday, due } = weekOf(now());
      const rec = (await g.getAccount(ADMIN)) ?? { id: ADMIN };
      if (!force && (!due || rec.digestWeek === monday)) return { sent: false, reason: "not due" };
      // `summary` may be a function, so the usage log is only read when the digest actually goes out.
      if (typeof summary === "function") summary = await summary().catch(() => null);
      const text = formatDigest({ summary, refunds: await api.withdrawals(), dashboardUrl: /^https:\/\//.test(publicUrl || "") ? publicUrl : null });
      await telegram.send(adminChatId, text);
      if (!force) await setAdmin({ digestWeek: monday });
      return { sent: true, text };
    },
    // For the owner: withdrawals and whether they've been refunded.
    async withdrawals() {
      return (await g.listAccounts()).filter((a) => a.withdrawal).map((a) => ({ id: a.id, address: a.address, ...a.withdrawal })).sort((x, y) => y.at - x.at);
    },
    async markRefunded(id, tx = null) {
      return serial(id, async () => {
        const a = await g.getAccount(id);
        if (!a?.withdrawal) throw Object.assign(new Error("no withdrawal for this account"), { status: 404 });
        await touch(a, { withdrawal: { ...a.withdrawal, refundedAt: now(), ...(tx ? { refundTx: String(tx).slice(0, 120) } : {}) } });
        usage.record("pro_refunded", { account: id, ref: a.ref, usd: a.withdrawal.refundUsdc, input: { network: a.withdrawal.network, days: Math.round((now() - a.withdrawal.at) / DAY) } });
        await tell(id, `Your refund of ${a.withdrawal.refundUsdc} USDC for Fizzl wallet Pro has been sent to ${a.withdrawal.to}.`, { type: "pro_refunded" });
        return { ok: true };
      });
    },

    // ---------- billing: Pro, paid straight from the customer's wallet ----------
    // One payment at a time per account, so two claims can't overwrite each other's months.
    // tier: "pro20" or "unlimited" for the bigger plans; left out, a payment that is only a whole number of
    // Pro 20 months counts as Pro 20 (Unlimited has to be asked for: $20 is also 4 months of Pro).
    claimPayment: (id, txHash, chainId, tier) => serial(id, () => claim(id, txHash, chainId, tier)),
    // A Solana account paying for Pro: the transaction for its wallet to sign and send (USDC to the owner).
    async solanaPayment(id, months = 1, tier = null) {
      const a = await account(id);
      if (!a || !isSol(a) || !a.address) throw Object.assign(new Error("only for accounts signed in with a Solana wallet"), { status: 400 });
      if (!solPayTo) throw Object.assign(new Error("paying on Solana is not set up on this server"), { status: 503 });
      const m = Math.min(Math.floor(12 / periodsOf(tier)), Math.max(1, Math.floor(Number(months) || 1)));
      const { value } = await solRpc("getLatestBlockhash", [{ commitment: "confirmed" }]);
      const unit = unitOf(tier);
      return { message: usdcTransferMessage({ from: a.address, to: solPayTo, amount: unit * BigInt(m), blockhash: value.blockhash }), amountUsdc: (Number(unit) * m) / 1e6, months: m, payTo: solPayTo };
    },

    // Hourly: remind before Pro ends, and say so when it has ended. Each message once per period.
    async remind() {
      let sent = 0;
      const usd = `$${Number(priceUnits) / 1e6}`;
      for (const a of await g.listAccounts()) {
        const end = proUntil(a);
        if (!end || !reachable(a) || withdrawn(a)) continue;
        const left = end - now();
        const auto = (a.auto?.dueAt ?? 0) > 0;
        let kind = null, text = null;
        if (auto && left <= REMIND_BEFORE_MS && left > 0) {
          kind = "autosoon";
          const short = BigInt(a.auto.allowance ?? "0") < priceUnits ? " Your approval is used up: renew it on the dashboard, or it can't be paid." : BigInt(a.auto.balance ?? "0") < priceUnits ? ` Your wallet has less than ${usd} USDC on Base: top it up, or it can't be paid.` : "";
          text = `On ${date(a.auto.dueAt)}, ${usd} in USDC will be paid automatically from your wallet for Fizzl wallet Pro.${short} You can turn automatic payment off on the dashboard.`;
        }
        else if (left <= REMIND_BEFORE_MS && left > 0) { kind = "soon"; text = `Your Fizzl wallet Pro ends on ${date(end)}. Pay ${usd} on the dashboard (or turn on automatic payment) to keep unlimited agents and 90-day receipts.`; }
        else if (left <= 0 && left > -GRACE_MS) { kind = "grace"; text = `Your Fizzl wallet Pro has ended. Everything keeps working for 3 more days; pay on the dashboard to continue. After that you're on the free plan (1 agent); nothing is deleted.`; }
        else if (left <= -GRACE_MS && left > -GRACE_MS - 7 * DAY) { kind = "free"; text = "You're on the free plan now: one agent keeps working, the others are paused until you upgrade again."; }
        const tag = kind && `${kind}:${end}`;
        if (!tag || a.reminded === tag) continue;
        if (await tell(a.id, text, { type: `pro_${kind}` })) { sent++; await serial(a.id, async () => touch((await g.getAccount(a.id)) ?? a, { reminded: tag })); }
      }
      return sent;
    },

    // Hourly: take the payments that are due through the subscription contract. A charge that
    // would fail (approval used up, not enough USDC) is not sent; the customer is told once.
    async chargeDue() {
      if (!subscription || !billing.charger) return { charged: 0, failed: 0 };
      let charged = 0, failed = 0;
      for (const listed of await g.listAccounts()) {
        if (!(listed.auto?.dueAt > 0) || listed.auto.dueAt > now()) continue;
        let a;
        try { a = await syncAuto(listed, { maxAgeMs: 0 }); } catch (err) { console.warn(`[charge] ${err.message}`); continue; }
        if (!(a.auto.dueAt > 0) || a.auto.dueAt > now()) continue;
        const data = encodeFunctionData({ abi: SUBSCRIPTION.abi, functionName: "charge", args: [a.address] });
        let why = null;
        try { await rpc("eth_call", [{ from: billing.charger.address, to: subscription, data }, "latest"]); } catch (err) { why = BigInt(a.auto.allowance ?? "0") < priceUnits ? "your approval is used up" : BigInt(a.auto.balance ?? "0") < priceUnits ? "there isn't enough USDC on Base in your wallet" : err.message; }
        if (why) {
          failed++;
          const tag = `fail:${a.auto.dueAt}`;
          if (a.chargeNotice !== tag && reachable(a)) {
            await tell(a.id, `Automatic payment for Fizzl wallet Pro didn't go through: ${why}. Renew the approval or pay on the dashboard; Pro keeps working for 3 days.`, { type: "auto_payment_failed" });
            await serial(a.id, async () => touch((await g.getAccount(a.id)) ?? a, { chargeNotice: tag }));
          }
          continue;
        }
        try {
          const tx = await billing.charger.send(subscription, data);
          for (let i = 0; i < 30; i++) { const r = await rpc("eth_getTransactionReceipt", [tx]); if (r) break; await new Promise((ok) => setTimeout(ok, billing.pollMs ?? 2000)); }
          const after = await syncAuto(a, { maxAgeMs: 0 });
          charged++;
          await store.scope(a.id).addEvent({ at: now(), type: "plan", summary: `Pro paid automatically: ${Number(priceUnits) / 1e6} USDC, until ${date(after.auto.paidThrough)}` });
          await serial(a.id, async () => touch((await g.getAccount(a.id)) ?? after, { autoPayments: [...((await g.getAccount(a.id))?.autoPayments ?? []), { tx, amount: (Number(priceUnits) / 1e6).toString(), at: now(), paidThrough: after.auto.paidThrough }] }));
          usage.record("pro_paid", { account: a.id, ref: a.ref, usd: Number(priceUnits) / 1e6, input: { network: "Base", months: 1, automatic: true } });
          await tell(a.id, `Paid automatically: ${Number(priceUnits) / 1e6} USDC for Fizzl wallet Pro, until ${date(after.auto.paidThrough)}. Thank you!`, { type: "auto_payment" });
        } catch (err) { failed++; console.warn(`[charge] ${a.address}: ${err.message}`); }
      }
      return { charged, failed };
    },

    async refreshAuto(id) { return api.me(id, { fresh: true }); },

    // For the owner: the transaction that deploys the subscription contract, and the charger's state.
    async subscriptionSetup() {
      const args = [token, payTo, priceUnits, BigInt(PERIOD_MS / 1000)];
      const charger = billing.charger ? { address: billing.charger.address, balanceEth: Number(BigInt(await rpc("eth_getBalance", [billing.charger.address, "latest"]).catch(() => "0x0"))) / 1e18 } : null;
      return { contract: subscription, deployData: encodeDeployData({ abi: SUBSCRIPTION.abi, bytecode: SUBSCRIPTION.bytecode, args }), args: { token: token, payee: payTo, priceUsdc: Number(priceUnits) / 1e6, periodDays: PERIOD_MS / DAY }, charger, compiler: SUBSCRIPTION.compiler };
    },

    // Every Pro payment, for the owner's bookkeeping.
    async allPayments() {
      const rows = [];
      for (const a of await g.listAccounts()) {
        for (const p of a.payments ?? []) rows.push({ account: a.address ?? a.id, ...p });
        for (const p of a.autoPayments ?? []) rows.push({ account: a.address ?? a.id, months: 1, paidUntil: p.paidThrough, auto: true, ...p });
      }
      return rows.sort((x, y) => x.at - y.at);
    },
  };

  // ---------- Solana: sign in (a message signed by the wallet) and Pro paid in USDC on Solana ----------
  async function solanaSignInMessage(address, origin) {
    if (!isSolanaAddress(address)) throw Object.assign(new Error("address must be a Solana address"), { status: 400 });
    const nonce = rand(12);
    const issued = new Date(now()).toISOString(), expires = new Date(now() + NONCE_TTL_S * 1000).toISOString();
    const where = siteFor(origin);
    const message = `${where.host} wants you to sign in with your Solana account:\n${address}\n\nSign in to Fizzl Agent Wallet. This is free: it is not a transaction and moves no money.\n\nURI: ${where.origin}\nVersion: 1\nChain ID: mainnet\nNonce: ${nonce}\nIssued At: ${issued}\nExpiration Time: ${expires}`;
    await g.putOnce("siwe", nonce, { address, message, chain: "solana" }, NONCE_TTL_S);
    return { nonce, message };
  }
  // ---------- Algorand: sign in with Pera (signData over the message, "MX"-prefixed, checked here) ----------
  async function algorandSignInMessage(address, origin) {
    if (!isAlgorandAddress(address)) throw Object.assign(new Error("address must be an Algorand address"), { status: 400 });
    const nonce = rand(12);
    const issued = new Date(now()).toISOString(), expires = new Date(now() + NONCE_TTL_S * 1000).toISOString();
    const where = siteFor(origin);
    const message = `${where.host} wants you to sign in with your Algorand account:\n${address}\n\nSign in to Fizzl Agent Wallet. This is free: it is not a transaction and moves no money.\n\nURI: ${where.origin}\nVersion: 1\nChain ID: mainnet\nNonce: ${nonce}\nIssued At: ${issued}\nExpiration Time: ${expires}`;
    await g.putOnce("siwe", nonce, { address, message, chain: "algorand" }, NONCE_TTL_S);
    return { nonce, message };
  }
  // Defly: the same sign-in, as the note of a 0 ALGO payment to itself with a fee of 0 (see src/algorand.js).
  async function algorandSignInTxn(address, origin) {
    if (!isAlgorandAddress(address)) throw Object.assign(new Error("address must be an Algorand address"), { status: 400 });
    let params;
    try {
      const res = await rpcFetch(`${algoAlgod}/v2/transactions/params`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      params = await res.json();
    } catch (err) { throw Object.assign(new Error(`Could not reach Algorand (${err.message}). Try again in a moment.`), { status: 502 }); }
    const round = Number(params["last-round"]);
    if (!Number.isSafeInteger(round) || round < 1 || typeof params["genesis-hash"] !== "string" || typeof params["genesis-id"] !== "string") throw Object.assign(new Error("Algorand answered something unexpected. Try again in a moment."), { status: 502 });
    const nonce = rand(12);
    const issued = new Date(now()).toISOString(), expires = new Date(now() + NONCE_TTL_S * 1000).toISOString();
    const where = siteFor(origin);
    const message = `${where.host} wants you to sign in with your Algorand account:\n${address}\n\nSign in to Fizzl Agent Wallet. This is free: the transaction sends 0 ALGO to yourself with a fee of 0, and it is never submitted, so it moves no money.\n\nURI: ${where.origin}\nNonce: ${nonce}\nIssued At: ${issued}\nExpiration Time: ${expires}`;
    const txn = algorandAuthTxn({ address, note: message, firstValid: round, lastValid: round + 1000, genesisHash: params["genesis-hash"], genesisId: params["genesis-id"] }).toString("base64");
    await g.putOnce("siwe", nonce, { address, message, chain: "algorand", wallet: "defly", txn }, NONCE_TTL_S);
    return { nonce, message, txn };
  }
  async function algorandSignIn(pending, ref) {
    const id = `algo:${pending.address}`;
    const existing = await g.getAccount(id);
    const fresh = !existing || existing.deletedAt;
    if (fresh) await g.putAccount({ id, chain: "algorand", address: pending.address, createdAt: now(), paidUntil: 0, payments: existing?.payments ?? [], autoPayments: existing?.autoPayments ?? [], telegram: null, ...withdrawalKept(existing), ...(ref ? { ref } : {}) });
    usage.record(fresh ? "signup" : "signin", { account: id, ref: fresh ? ref : existing.ref, input: { chain: "algorand", ...(pending.wallet ? { wallet: pending.wallet } : {}) } });
    return id;
  }
  async function solanaSignIn(pending, ref) {
    const id = `sol:${pending.address}`;
    const existing = await g.getAccount(id);
    const fresh = !existing || existing.deletedAt;
    if (fresh) await g.putAccount({ id, chain: "solana", address: pending.address, createdAt: now(), paidUntil: 0, payments: existing?.payments ?? [], autoPayments: existing?.autoPayments ?? [], telegram: null, ...withdrawalKept(existing), ...(ref ? { ref } : {}) });
    usage.record(fresh ? "signup" : "signin", { account: id, ref: fresh ? ref : existing.ref, input: { chain: "solana" } });
    return id;
  }
  // Which plan a payment buys: the one asked for, or (asked for nothing, e.g. a pasted hash) Pro 20 when the
  // amount is a whole number of Pro 20 months and not of Pro months.
  const tierFor = (tier, paid) => (["pro", "pro20", "unlimited", "silver", "gold"].includes(tier) ? tier : paid >= TIERS.pro20.units && paid % TIERS.pro20.units === 0n && paid % priceUnits !== 0n ? "pro20" : "pro");
  async function claimSolana(a, signature, tier) {
    if (!solPayTo) throw Object.assign(new Error("paying on Solana is not set up on this server"), { status: 503 });
    if (!isSolanaSignature(signature)) throw Object.assign(new Error("that is not a Solana transaction signature"), { status: 400 });
    if ((a.payments ?? []).some((p) => p.tx === signature)) return api.me(a.id);
    const tx = await solRpc("getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
    if (!tx) throw Object.assign(new Error("not confirmed yet: try again in a few seconds"), { status: 409 });
    if (tx.meta?.err) throw Object.assign(new Error("that transaction failed on-chain"), { status: 400 });
    const paid = usdcPaid(tx, { payer: a.address, payee: solPayTo }) ?? 0n;
    const t = tierFor(tier, paid);
    if (paid < unitOf(t)) throw Object.assign(new Error(`no payment of ${Number(unitOf(t)) / 1e6} USDC from ${short(a.address)} to ${short(solPayTo)} in that transaction`), { status: 400 });
    if ((tx.blockTime ?? 0) * 1000 < now() - 7 * DAY) throw Object.assign(new Error("that payment is older than 7 days; contact the owner"), { status: 400 });
    if (!(await g.claimTx(`sol:${signature}`))) throw Object.assign(new Error("that payment was already used"), { status: 409 });
    return credit(a, signature, paid, null, t);
  }
  async function solRpc(method, params) {
    const res = await rpcFetch(billing.solana?.rpcUrl ?? "https://api.mainnet-beta.solana.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const data = await res.json().catch(() => null);
    if (!data || data.error) throw Object.assign(new Error(`Solana RPC ${method}: ${data?.error?.message ?? `HTTP ${res.status}`}`), { status: 502 });
    return data.result;
  }
  // Pro for what was paid (whole months, at most 12), after any time already paid for. Months of a bigger plan
  // also add time on that plan (from now, or after what's left of it); the Pro time they add comes after any Pro left.
  async function credit(a, tx, paid, chainId = null, tier = "pro", from = null) {
    const months = Math.min(12, Number(paid / unitOf(tier)) * periodsOf(tier));
    const start = Math.max(now(), proUntil(a));
    const paidUntil = start + months * PERIOD_MS;
    const bigger = TIERS[tier] ? { tierUntil: { ...(a.tierUntil ?? {}), [tier]: Math.max(now(), a.tierUntil?.[tier] ?? 0) + months * PERIOD_MS } } : {};
    await touch(a, { paidUntil, ...bigger, payments: [...(a.payments ?? []), { tx, amount: (Number(paid) / 1e6).toString(), months, at: now(), paidUntil, ...(TIERS[tier] ? { tier } : {}), ...(chainId === "xrpl" ? { chain: "xrpl", ...(from ? { from } : {}) } : chainId === "algorand" ? { chain: "algorand", ...(from ? { from } : {}) } : isSol(a) ? { chain: "solana" } : chainId && chainId !== 8453 ? { chainId } : {}) }], reminded: null });
    usage.record("pro_paid", { account: a.id, ref: a.ref, usd: Number(paid) / 1e6, input: { network: netName(a, chainId), months, ...(TIERS[tier] ? { tier } : {}) } });
    indexPass(a.id).catch((err) => console.warn(`[pass] ${err.message}`)); // the pass is checkable at once
    await store.scope(a.id).addEvent({ at: now(), type: "plan", summary: `${labelOf(tier)} paid: ${Number(paid) / 1e6} ${chainId === "xrpl" ? "RLUSD on the XRP Ledger" : chainId === "algorand" ? "USDC on Algorand" : `USDC${isSol(a) ? " on Solana" : chainId && chainId !== 8453 ? ` on ${chains[chainId].name}` : ""}`}, ${months} month${months === 1 ? "" : "s"}, until ${date(paidUntil)}` });
    return api.me(a.id);
  }

  // ---------- Fizzl Pass (src/pass.js) ----------
  const TIER_RANK = { bronze: 1, silver: 2, gold: 3 };
  // The wallet's pass now: the account's (with Bronze after a Silver or Gold that ended) or the one it bought itself.
  const grantToken = (x) => signPass({ iss: "wallet.fizzl.eu", tier: x.tier, until: x.until, wallets: [x.wallet], iat: x.at, gid: x.id }, passKey);
  async function currentPass(w) {
    const given = ((await g.getAccount(ADMIN))?.passGrants ?? []).find((x) => x.wallet === w && !x.revokedAt && x.until > now());
    const other = await accountOrBoughtPass(w);
    if (!given) return other;
    return other && TIER_RANK[other.tier] > TIER_RANK[given.tier] ? other : { tier: given.tier, until: given.until };
  }
  async function accountOrBoughtPass(w) {
    const e = await g.peekOnce("pass", w);
    const fromAccount = e && e.until > now() ? e : e?.next && e.next.until > now() ? e.next : null;
    const own = await g.peekOnce("walletpass", w);
    const bought = own && own.until > now() ? own : null;
    if (!fromAccount || !bought) return fromAccount ?? bought;
    return TIER_RANK[bought.tier] > TIER_RANK[fromAccount.tier] ? bought : fromAccount;
  }
  const passTokens = new Map(); // account -> { token, until, at }
  // Phase 1: Pro is the Bronze pass. It covers the account's own wallet and its agents' wallets, indexed by wallet
  // until the pass ends, so GET /v1/pass/status answers without knowing the account.
  // Gold or Silver while bought (and Pro, which they include, hasn't been withdrawn); otherwise Pro is Bronze.
  const passOf = (a) => {
    const until = proUntil(a);
    if (!a || a.admin || !(until > now())) return null;
    for (const tier of ["gold", "silver"]) { const end = Math.min(a.tierUntil?.[tier] ?? 0, until); if (end > now()) return { tier, until: end }; }
    return { tier: "bronze", until };
  };
  async function passWallets(a) {
    const agents = await store.scope(a.id).listAgents().catch(() => []);
    return [...new Set([a.address, ...agents.map((x) => x.address)].filter((w) => w && isWallet(w)).map(walletKey))];
  }
  async function indexPass(id) {
    const a = await account(id);
    const p = passOf(a);
    if (!p) return null;
    const wallets = await passWallets(a);
    // Silver or Gold that ends before Pro does: Bronze follows, so the public check stays right without a new index.
    const end = proUntil(a);
    const next = p.tier !== "bronze" && end > p.until ? { tier: "bronze", until: end } : null;
    const ttl = Math.max(60, Math.ceil(((next?.until ?? p.until) - now()) / 1000));
    for (const w of wallets) await g.putOnce("pass", w, { tier: p.tier, until: p.until, ...(next ? { next } : {}) }, ttl);
    return { ...p, wallets };
  }

  const netName = (a, chainId) => (chainId === "xrpl" ? "XRPL" : chainId === "algorand" ? "Algorand" : isSol(a) ? "Solana" : chains[chainId ?? 8453]?.name ?? "Base");

  // RLUSD on the XRP Ledger: a validated Payment to the owner's account with this account's destination tag.
  async function claimXrpl(a, hash, tier) {
    if (!xrplPayTo) throw Object.assign(new Error("paying in RLUSD is not set up on this server"), { status: 503 });
    if (!isXrplHash(hash)) throw Object.assign(new Error("that is not an XRP Ledger transaction hash (64 letters and digits)"), { status: 400 });
    const h = hash.toUpperCase();
    if ((a.payments ?? []).some((p) => p.tx === h)) return api.me(a.id);
    const res = await rpcFetch(billing.xrpl?.rpcUrl ?? "https://xrplcluster.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ method: "tx", params: [{ transaction: h, binary: false }] }) });
    const data = await res.json().catch(() => null);
    if (!data?.result) throw Object.assign(new Error(`XRP Ledger: HTTP ${res.status}`), { status: 502 });
    const tag = destinationTag(a.id);
    const r = rlusdPaid(data.result, { payTo: xrplPayTo, tag });
    const why = {
      not_found: "not found on the XRP Ledger yet: try again in a few seconds",
      not_validated: "not validated yet: try again in a few seconds",
      failed: "that transaction failed on the XRP Ledger",
      not_to_us: `that is not a payment to ${short(xrplPayTo)}`,
      wrong_tag: `that payment has another destination tag; yours is ${tag}`,
      not_rlusd: "that payment did not deliver RLUSD (from Ripple)",
    };
    if (r.error) throw Object.assign(new Error(why[r.error]), { status: r.error === "not_found" || r.error === "not_validated" ? 409 : 400 });
    const t = tierFor(tier, r.units);
    if (r.units < unitOf(t)) throw Object.assign(new Error(`that payment delivered ${Number(r.units) / 1e6} RLUSD; ${labelOf(t)} is ${Number(unitOf(t)) / 1e6} RLUSD`), { status: 400 });
    if (!r.at || r.at < now() - 7 * DAY) throw Object.assign(new Error("that payment is older than 7 days; contact the owner"), { status: 400 });
    if (!(await g.claimTx(`xrpl:${h}`))) throw Object.assign(new Error("that payment was already used"), { status: 409 });
    return credit(a, h, r.units, "xrpl", t, r.from);
  }

  // USDC on Algorand from the account's own address: a pasted transaction id, or (none pasted) the newest unused
  // transfer from that address to the owner in the last 7 days, found through the public indexer.
  async function claimAlgorand(a, txId, tier) {
    if (!algoPayTo) throw Object.assign(new Error("paying on Algorand is not set up on this server"), { status: 503 });
    if (!isAlgoAcct(a)) throw Object.assign(new Error("Paying on Algorand is for accounts that signed in with Pera."), { status: 400 });
    const get = async (path) => {
      const res = await rpcFetch(`${algoIndexer}${path}`, { headers: { accept: "application/json" } });
      if (res.status === 404) return null;
      if (!res.ok) throw Object.assign(new Error(`Algorand indexer: HTTP ${res.status}`), { status: 502 });
      return res.json();
    };
    let candidates;
    if (txId) {
      if (!isAlgorandTxId(txId)) throw Object.assign(new Error("that is not an Algorand transaction id (52 letters and digits)"), { status: 400 });
      if ((a.payments ?? []).some((p) => p.tx === txId)) return api.me(a.id);
      const data = await get(`/v2/transactions/${txId}`);
      candidates = [data?.transaction ?? null];
    } else {
      const after = new Date(now() - 7 * DAY).toISOString();
      const data = await get(`/v2/accounts/${algoPayTo}/transactions?asset-id=${ALGO_USDC}&tx-type=axfer&address-role=receiver&after-time=${encodeURIComponent(after)}&limit=50`);
      // Only USDC transfers from this account that it hasn't used, newer than its last Algorand payment.
      const used = new Set((a.payments ?? []).map((p) => p.tx));
      const lastPaid = Math.max(0, ...(a.payments ?? []).filter((p) => p.chain === "algorand").map((p) => p.at ?? 0));
      candidates = (data?.transactions ?? [])
        .filter((tx) => tx.sender === a.address && !used.has(tx.id) && !algoUsdcPaid(tx, { payTo: algoPayTo }).error && Number(tx["round-time"] ?? 0) * 1000 > lastPaid - 60_000)
        .sort((x, y) => (y["round-time"] ?? 0) - (x["round-time"] ?? 0));
      if (!candidates.length) throw Object.assign(new Error(`no new USDC payment from ${short(a.address)} to ${short(algoPayTo)} found yet: wait a few seconds and check again`), { status: 409 });
    }
    const why = {
      not_found: "not found on Algorand yet: try again in a few seconds",
      not_confirmed: "not confirmed yet: try again in a few seconds",
      not_usdc: "that is not a USDC transfer on Algorand",
      not_to_us: `that is not a payment to ${short(algoPayTo)}`,
    };
    let last = null;
    for (const tx of candidates) {
      const r = algoUsdcPaid(tx, { payTo: algoPayTo });
      if (r.error) { last = Object.assign(new Error(why[r.error]), { status: r.error === "not_found" || r.error === "not_confirmed" ? 409 : 400 }); continue; }
      if (r.from !== a.address) { last = Object.assign(new Error(`that payment came from ${short(r.from)}, not from your Pera account ${short(a.address)}`), { status: 400 }); continue; }
      if ((a.payments ?? []).some((p) => p.tx === r.id)) { last = Object.assign(new Error("that payment was already used"), { status: 409 }); continue; }
      const t = tierFor(tier, r.units);
      if (r.units < unitOf(t)) { last = Object.assign(new Error(`that payment was ${Number(r.units) / 1e6} USDC; ${labelOf(t)} is ${Number(unitOf(t)) / 1e6} USDC`), { status: 400 }); continue; }
      if (!r.at || r.at < now() - 7 * DAY) { last = Object.assign(new Error("that payment is older than 7 days; contact the owner"), { status: 400 }); continue; }
      if (!(await g.claimTx(`algo:${r.id}`))) { last = Object.assign(new Error("that payment was already used"), { status: 409 }); continue; }
      return credit(a, r.id, r.units, "algorand", t, r.from);
    }
    throw last;
  }

  async function claim(id, txHash, chainId = 8453, tier = null) {
    if (id === ADMIN) throw Object.assign(new Error("the owner's server has no plan to pay for"), { status: 400 });
    const sa = await account(id);
    if (chainId === "xrpl" && sa && !sa.admin) return claimXrpl(sa, txHash, tier);
    if (!sa?.address) throw Object.assign(new Error("Connect the wallet you pay from first (Your plan)."), { status: 400 });
    if (isSol(sa)) return claimSolana(sa, txHash, tier);
    if (isXrplAcct(sa)) return claimXrpl(sa, txHash, tier);
    if (isAlgoAcct(sa)) return claimAlgorand(sa, txHash, tier);
    if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw Object.assign(new Error("txHash must be a transaction hash"), { status: 400 });
    const cid = Number(chainId ?? 8453), net = chains[cid];
    if (!net) throw Object.assign(new Error(`Pro can be paid on ${Object.values(chains).map((c) => c.name).join(", ")}`), { status: 400 });
    const hash = txHash.toLowerCase();
    // The same hash can't be claimed twice; on another network than Base it is kept with the network.
    const claimKey = cid === 8453 ? hash : `${cid}:${hash}`;
    const a = await account(id);
    if (!a) throw Object.assign(new Error("no such account"), { status: 401 });
    if ((a.payments ?? []).some((p) => p.tx === hash && (p.chainId ?? 8453) === cid)) return api.me(id);
    const receipt = await rpc("eth_getTransactionReceipt", [hash], cid);
    if (!receipt) throw Object.assign(new Error("not confirmed yet: try again in a few seconds"), { status: 409 });
    if (receipt.status !== "0x1") throw Object.assign(new Error("that transaction failed on-chain"), { status: 400 });
    const from = padHex(a.address.toLowerCase(), { size: 32 }).toLowerCase(), to = padHex(payTo.toLowerCase(), { size: 32 }).toLowerCase();
    let paid = 0n;
    for (const log of receipt.logs ?? []) {
      if (log.address?.toLowerCase() !== net.usdc.toLowerCase() || log.topics?.[0] !== TRANSFER_TOPIC) continue;
      if (log.topics[1]?.toLowerCase() === from && log.topics[2]?.toLowerCase() === to) paid += BigInt(log.data);
    }
    const t = tierFor(tier, paid);
    if (paid < unitOf(t)) throw Object.assign(new Error(`no payment of ${Number(unitOf(t)) / 1e6} USDC on ${net.name} from ${short(a.address)} to ${short(payTo)} in that transaction`), { status: 400 });
    const block = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false], cid);
    const at = Number(BigInt(block?.timestamp ?? "0x0")) * 1000;
    if (at < now() - 7 * DAY) throw Object.assign(new Error("that payment is older than 7 days; contact the owner"), { status: 400 });
    if (!(await g.claimTx(claimKey))) throw Object.assign(new Error("that payment was already used"), { status: 409 });
    return credit(a, hash, paid, cid, t);
  }

  async function rpc(method, params, chainId = 8453) {
    const res = await rpcFetch(chains[chainId].rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const data = await res.json().catch(() => null);
    if (!data || data.error) throw Object.assign(new Error(`${chains[chainId].name} RPC ${method}: ${data?.error?.message ?? `HTTP ${res.status}`}`), { status: 502 });
    return data.result;
  }

  return api;
}
