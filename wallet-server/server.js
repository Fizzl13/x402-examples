// Agent wallet server: one budget and one set of rules for all your agents,
// approvals on the dashboard and on Telegram. It never holds keys or funds:
// agents sign and pay themselves (presign-guard-wallet with `server`).
// The owner signs in with ADMIN_PASSWORD; customers sign in with their
// wallet and get their own space (Free, or Pro paid in USDC).
//
// Environment (Render only, never in code):
//   ADMIN_PASSWORD      dashboard login (12+ characters)
//   WALLET_REDIS_URL    persistent Redis (rediss://…); without it, state is in memory (dev only)
//   PUBLIC_URL          e.g. https://wallet.fizzl.eu (for the Telegram webhook and links)
//   TELEGRAM_BOT_TOKEN  optional: a bot only this server uses
//   TELEGRAM_CHAT_ID    your Telegram user id
//   TELEGRAM_WEBHOOK_SECRET  optional; random letters/digits, checked on every webhook call
//   WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN, WHATSAPP_NUMBER
//                       optional, all five: approvals on WhatsApp next to Telegram (src/whatsapp.js; Meta's Cloud
//                       API, webhook at /whatsapp/webhook). WHATSAPP_TEMPLATE (default fizzl_payment_approval) and
//                       WHATSAPP_TEMPLATE_LANG (default en) name the approved Utility template.
//   SESSION_SECRET      optional: signs dashboard sessions (else ADMIN_PASSWORD)
//   PRO_PAY_TO          the address Pro payments go to (default: Fizzl's payout address)
//   PRO_PRICE_USDC      Pro per 30 days (default 5)
//   BASE_RPC_URL        optional: a Base RPC to check payments (default https://mainnet.base.org)
//   WALLET_SIGNIN       "off" for a private, owner-only server (no customer sign-in)
//   OPERATOR_NAME       who runs the service, shown in the privacy statement (/privacy)
//   CONTACT_EMAIL       where customers reach you about their data, shown in the privacy statement
//   OPERATOR_ADDRESS    the address you trade from (street, postcode, town), shown in the terms (consumer law asks for it)
//   SUBSCRIPTION_CONTRACT  optional: the deployed FizzlSubscription address (automatic Pro payments)
//   ETHEREUM_RPC_URL, ARBITRUM_RPC_URL, OPTIMISM_RPC_URL, POLYGON_RPC_URL
//                       optional: RPCs to check Pro payments on those networks (public ones by default)
//   X402_DISCOVERY_URL  optional: the x402 catalog the search bar searches (default Coinbase's Bazaar)
//   X402_TRUST_INDEX_URL optional: x402 Doctor's Trust Index, to rank sellers by track record (default its public file)
//   SOLANA_PAY_TO       optional: the Solana address that receives Pro payments; turns on sign-in
//                       with Phantom on Solana and paying Pro in USDC on Solana
//   ALGORAND_PAY_TO     the Algorand address that receives Pro paid in USDC (ASA 31566704) by accounts that sign in
//                       with Pera (must be opted in to USDC; default the owner's Pera address; "off" to turn it off).
//                       ALGORAND_INDEXER_URL overrides the public AlgoNode indexer.
//   XRPL_PAY_TO         the XRPL account that receives Pro paid in RLUSD (needs an RLUSD trust line; default
//                       Fizzl's Xaman account); "off" turns paying in RLUSD off
//   XAMAN_API_KEY       optional: the public API key of a Xaman app (apps.xumm.dev, redirect URI
//                       <PUBLIC_URL>/api/signin/xaman/callback); turns on signing in with Xaman (XRP Ledger)
//   FIZZL_INTERNAL_KEY  optional: presign-guard's internal key (the same value as on presign-guard); turns on swaps
//                       from the connector, each checked by presign-guard with a verdict bound to the transaction
//   XAMAN_API_SECRET    optional: that app's API secret; with it, apps connected at /mcp can ask for payments in RLUSD
//                       on the XRP Ledger that the owner signs in Xaman
//   XRPL_RPC_URL        optional: an XRPL JSON-RPC node to check those payments (default https://xrplcluster.com)
//   SOLANA_RPC_URL      optional: a Solana RPC to build and check those payments (default api.mainnet-beta.solana.com)
//   USAGE_LOG_TOKEN     optional: anonymous usage statistics to the private usage-log repo (a fine-grained
//                       GitHub token, Contents read/write on that repo only; the same as the other services)
//   USAGE_LOG_SALT, USAGE_LOG_REPO, USAGE_OWN_WALLETS  optional: see src/usage.js
//   RESEND_API_KEY      optional: turns on signing in with e-mail (a 6-digit code mailed through Resend)
//   OUTREACH_FROM       optional: sender for outreach mail to sellers, e.g. "Frits from Fizzl <frits@fizzl.eu>" (a fizzl.eu address: the domain verified at Resend)
//   OUTREACH_REPLY_TO   optional: where replies to outreach mail go (your own inbox)
//   OUTREACH_KEY        optional: long random string, the same on x402 Doctor; lets Doctor hand in drafts (never sends)
//                       and is the key the server uses to ask Doctor again right before it mails a draft about its findings
//   DOCTOR_URL          optional: x402 Doctor's base URL for that recheck (default https://x402-doctor.fizzl.eu)
//                       and for the price a seller asked Doctor (the charged-more-than-others heads-up)
//   PASS_SALE_KEY       optional: long random string, the same on x402 Doctor; lets Doctor hand in Fizzl Passes it sold
//                       over x402 (POST /hooks/pass-sale)
//   ONRAMP_KEY          optional: long random string, the same on x402 Doctor; lets owners and agents buy USDC with a card
//   DRAFT_KEY           optional: long random string, the same as the GitHub secret of the outreach-draft workflow;
//                       lets Claude hand in written messages as drafts (never sends)
//   OUTREACH_DAILY_LIMIT optional: most outreach mails per UTC day (default 10)
//   TYPESAFE_API_KEY    optional: TypeSafe's Jev ranks search results by meaning (src/jev-rank.js) and checks
//                       each purchase against the owner's plain-words spending rule (src/jev-rule.js)
//   MAIL_FROM           optional: the sender, on a domain verified at Resend (default "Fizzl wallet <noreply@fizzl.eu>")
//   VAPID_PRIVATE_KEY   optional: the key that signs phone notifications (32 bytes, base64url); by default it
//                       is derived from SESSION_SECRET / ADMIN_PASSWORD
//   ALLOWANCE_CONTRACT  optional: the deployed FizzlAgentAllowance address (on-chain limits per agent: the owner's
//                       USDC stays in their wallet, agents are topped up to a small float; ../agent-allowance)
//   CHARGER_KEY         optional: private key of a small, separate wallet with a little ETH on Base that
//                       sends the monthly charge transactions (never your payout wallet)
import { readFileSync } from "node:fs";
import { createErrorReporter } from "./src/error-report.js";
import { passKeyFrom, publicJwks } from "./src/pass.js";
import { createHash } from "node:crypto";
import { createApp, SITEMAP_PATHS } from "./src/app.js";
import indexNow from "./src/indexnow.cjs";
import { createAuth } from "./src/auth.js";
import { createSellerBadges } from "./src/concordium-badge.js";
import { createRefundRequests } from "./src/concordium-refund.js";
import { createConcordiumId, VERIFIER, WALLET_PROXY } from "./src/concordium-id.js";
import { createAgentBadges } from "./src/concordium-agent-badge.js";
import { createAllowance } from "./src/allowance.js";
import { createAccounts } from "./src/accounts.js";
import { memoryStore, redisStore } from "./src/store.js";
import { createTelegram } from "./src/telegram.js";
import { createWhatsApp } from "./src/whatsapp.js";
import { createOutreach, doctorRecheck } from "./src/outreach.js";
import { createPush } from "./src/push.js";
import { createMailer } from "./src/mail.js";
import { createAgentMessageCheck, createCatalog, createSkillChecker } from "./src/catalog.js";
import { createPriceSeen, createTrustIndex } from "./src/trust.js";
import { createUsage } from "./src/usage.js";
import { createStats } from "./src/stats.js";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createRanker } from "./src/jev-rank.js";
import { createAnswerChecker } from "./src/jev-answer.js";
import { createRuleChecker } from "./src/jev-rule.js";
import { createOnramp } from "./src/onramp.js";
import { backgroundJobsOn } from "./src/background-jobs.js";

const env = process.env;
// BACKGROUND_JOBS=off (src/background-jobs.js): no hourly job, IndexNow or Telegram webhook setup in this copy.
const jobsOn = backgroundJobsOn(env);
if (!jobsOn) console.log("[jobs] BACKGROUND_JOBS=off: no hourly job (charges, reminders, catalog alerts, monitors, digest), IndexNow or Telegram webhook setup in this copy");
const store = env.WALLET_REDIS_URL ? await redisStore(env.WALLET_REDIS_URL.trim()) : (console.warn("[store] WALLET_REDIS_URL not set: state lives in memory and is lost on restart"), memoryStore());

let telegram = null;
if (env.TELEGRAM_BOT_TOKEN) {
  const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET || createHash("sha256").update(`aw-webhook:${env.TELEGRAM_BOT_TOKEN}`).digest("hex").slice(0, 48);
  telegram = createTelegram({ token: env.TELEGRAM_BOT_TOKEN.trim(), publicUrl: env.PUBLIC_URL, webhookSecret, dashboardUrl: env.PUBLIC_URL });
  if (jobsOn) telegram.setup().then((ok) => console.log(ok ? `[telegram] webhook set (@${telegram.username})` : "[telegram] PUBLIC_URL not set: messages go out, but button taps can't come back"), (err) => console.warn(`[telegram] ${err.message}`));
}

// Automatic Pro payments: the subscription contract, and a small wallet that sends the monthly
// charge transactions (it only needs a little ETH on Base for gas; it never receives the payments,
// and its key can do nothing but trigger charges that are due anyway).
const rpcUrl = env.BASE_RPC_URL || "https://mainnet.base.org";
// A key as MetaMask shows it (64 hex characters, no 0x) works too. A value that isn't a key turns the charger off
// with a line in the log, instead of stopping the whole server.
const hexKey = (v) => { const k = String(v ?? "").trim(); return /^(0x)?[0-9a-fA-F]{64}$/.test(k) ? (k.startsWith("0x") ? k : `0x${k}`) : null; };
let charger = null;
if (env.CHARGER_KEY && !hexKey(env.CHARGER_KEY)) console.error("[subscription] CHARGER_KEY is not a private key (64 hex characters, with or without 0x): monthly charges and top-ups are off");
else if (env.CHARGER_KEY) {
  const account = privateKeyToAccount(hexKey(env.CHARGER_KEY));
  const client = createWalletClient({ account, chain: base, transport: http(rpcUrl) });
  charger = { address: account.address, send: (to, data) => client.sendTransaction({ to, data }) };
  console.log(`[subscription] charger ${account.address}`);
}

// On-chain limits per agent (src/allowance.js): the same charger wallet pays the gas of top-ups.
const baseRpc = async (method, params) => {
  const res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const data = await res.json().catch(() => null);
  if (!data || data.error) throw Object.assign(new Error(`Base RPC ${method}: ${data?.error?.message ?? `HTTP ${res.status}`}`), { status: 502 });
  return data.result;
};
const allowanceContract = env.ALLOWANCE_CONTRACT?.trim() || null;
if (allowanceContract && !/^0x[0-9a-fA-F]{40}$/.test(allowanceContract)) console.error("[allowance] ALLOWANCE_CONTRACT is not an 0x… address: on-chain limits are off");
const allowance = createAllowance({ contract: /^0x[0-9a-fA-F]{40}$/.test(allowanceContract ?? "") ? allowanceContract : null, rpc: baseRpc, charger });

// Notifications on phones and computers where the dashboard is installed as an app (no setup needed:
// the key comes from VAPID_PRIVATE_KEY, or else from the session secret).
const pushSeed = env.SESSION_SECRET || env.ADMIN_PASSWORD;
const push = env.VAPID_PRIVATE_KEY || pushSeed ? createPush({ privateKey: env.VAPID_PRIVATE_KEY?.trim() || null, seed: pushSeed, subject: env.PUBLIC_URL?.startsWith("https://") ? env.PUBLIC_URL.replace(/\/$/, "") : "https://wallet.fizzl.eu" }) : null;

const usage = createUsage({ token: env.USAGE_LOG_TOKEN?.trim() || null, repo: env.USAGE_LOG_REPO || undefined, salt: env.USAGE_LOG_SALT || null, ownWallets: (env.USAGE_OWN_WALLETS ?? "").split(",") });
if (!usage.enabled) console.warn("[usage] USAGE_LOG_TOKEN not set: usage statistics are off");
// Fizzl Pass proofs (src/pass.js): signed with PASS_SIGNING_KEY (a 32-byte Ed25519 seed); without it the pass works, unsigned.
const passKey = passKeyFrom(env.PASS_SIGNING_KEY);
const whatsapp = env.WHATSAPP_TOKEN?.trim()
  ? createWhatsApp({ token: env.WHATSAPP_TOKEN.trim(), phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID?.trim(), appSecret: env.WHATSAPP_APP_SECRET?.trim(), verifyToken: env.WHATSAPP_VERIFY_TOKEN?.trim(), number: env.WHATSAPP_NUMBER?.trim(), template: env.WHATSAPP_TEMPLATE?.trim() || undefined, language: env.WHATSAPP_TEMPLATE_LANG?.trim() || undefined })
  : null;
if (whatsapp && !whatsapp.enabled) console.warn("[whatsapp] off: set WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN and WHATSAPP_NUMBER");
// Verified by Concordium: x402 Doctor's seller check, for Find, approvals and receipts (src/concordium-badge.js).
const sellerBadges = createSellerBadges({ doctorUrl: env.DOCTOR_URL?.trim() || undefined, enabled: env.CONCORDIUM_BADGES !== "off" });
const accounts = createAccounts({
  whatsapp,
  passKey,
  usage,
  xaman: env.XAMAN_API_KEY?.trim() ? { apiKey: env.XAMAN_API_KEY.trim() } : null,
  store,
  telegram,
  push,
  mailer: createMailer({ apiKey: env.RESEND_API_KEY?.trim() || null, from: env.MAIL_FROM?.trim() || undefined }),
  adminChatId: env.TELEGRAM_CHAT_ID?.trim() || null,
  publicUrl: env.PUBLIC_URL || `http://localhost:${env.PORT ?? 3000}`,
  billing: { payTo: env.PRO_PAY_TO || "0x6B0F4651eD42893ab58139938175E4a69f175F25", priceUsdc: Number(env.PRO_PRICE_USDC || 5), price20Usdc: Number(env.PRO20_PRICE_USDC || 9), priceUnlimitedUsdc: Number(env.PRO_UNLIMITED_PRICE_USDC || 20), rpcUrl, subscription: env.SUBSCRIPTION_CONTRACT?.trim() || null, charger,
    chains: Object.fromEntries([[1, env.ETHEREUM_RPC_URL], [42161, env.ARBITRUM_RPC_URL], [10, env.OPTIMISM_RPC_URL], [137, env.POLYGON_RPC_URL]].filter(([, u]) => u).map(([id, rpcUrl]) => [id, { rpcUrl }])),
    solana: env.SOLANA_PAY_TO?.trim() ? { payTo: env.SOLANA_PAY_TO.trim(), rpcUrl: env.SOLANA_RPC_URL || undefined } : null,
    xrpl: env.XRPL_PAY_TO === "off" ? null : { payTo: env.XRPL_PAY_TO?.trim() || "r9xmBsRr8Ao7jRgjjxreMiAwGiCK2FGwqw", rpcUrl: env.XRPL_RPC_URL || undefined },
    algorand: env.ALGORAND_PAY_TO === "off" ? null : { payTo: env.ALGORAND_PAY_TO?.trim() || "LOYVFSQ6ZTS2YWUW4GQ5L6VPP2TPIOXWYDACK53CPOHQQHLDMEMKJDXAX4", indexerUrl: env.ALGORAND_INDEXER_URL || undefined, algodUrl: env.ALGORAND_ALGOD_URL || undefined } },
  walletOptions: { sellerBadges, refunds: createRefundRequests({ doctorUrl: env.DOCTOR_URL?.trim() || undefined, enabled: env.CONCORDIUM_REFUNDS !== "off" }), pllSim: { enabled: env.CONCORDIUM_PLL_SIM === "on" }, signers: [...new Set([...(env.EXTRA_SIGNERS ?? "").split(",").map((s) => s.trim()).filter(Boolean), "0xf084Ea47Ca4D99BB4De3ECB0332b316bE6521EaE"])], ruleChecker: createRuleChecker({ apiKey: env.TYPESAFE_API_KEY }), answerChecker: createAnswerChecker({ apiKey: env.TYPESAFE_API_KEY, anthropicKey: env.ANTHROPIC_API_KEY }), mandateSecret: env.MANDATE_SECRET, priceSeen: createPriceSeen({ url: env.DOCTOR_URL?.trim() || undefined }) },
});
const auth = createAuth({ password: env.ADMIN_PASSWORD, secret: env.SESSION_SECRET, secure: env.NODE_ENV !== "development" });
// New sellers in the catalog go to the Telegram of accounts that follow their category.
const catalog = createCatalog({ url: env.X402_DISCOVERY_URL || undefined, ranker: createRanker({ apiKey: env.TYPESAFE_API_KEY }), seen: store.global, skills: createSkillChecker({ checkText: env.PG1_DISABLED === "1" ? null : createAgentMessageCheck({ url: env.PG1_MCP_URL || undefined, apiKey: env.PG1_API_KEY?.trim() || null }) }), trust: createTrustIndex({ url: env.X402_TRUST_INDEX_URL || undefined }),
  onNew: async (providers) => { const n = await accounts.alertNewProviders(providers); console.log(`[catalog] ${providers.length} new provider(s), ${n} alert(s) sent`); } });
const stats = createStats({ token: env.USAGE_LOG_TOKEN?.trim() || null, repo: env.USAGE_LOG_REPO || undefined });
// Outreach to sellers (drafts from x402 Doctor or the dashboard; mailed only when the owner taps Send).
const outreachMailer = createMailer({ apiKey: env.RESEND_API_KEY?.trim() || null });
const outreach = createOutreach({ store, mailer: outreachMailer, telegram, adminChatId: env.TELEGRAM_CHAT_ID?.trim() || null, from: env.OUTREACH_FROM?.trim() || null, replyTo: env.OUTREACH_REPLY_TO?.trim() || null, dailyLimit: Number(env.OUTREACH_DAILY_LIMIT || 10), dashboardUrl: env.PUBLIC_URL ? `${env.PUBLIC_URL.replace(/\/$/, "")}/#stats` : null, logoUrl: `${env.PUBLIC_URL?.startsWith("https://") ? env.PUBLIC_URL.replace(/\/$/, "") : "https://wallet.fizzl.eu"}/icons/fizzl.png`, recheck: doctorRecheck({ baseUrl: env.DOCTOR_URL?.trim() || undefined, key: env.OUTREACH_KEY?.trim() || null }) });
// Load the catalog at once rather than with the first hourly run a minute from now: it takes ~40 s on Render (80+
// pages) and a search waits for the first load, so after a deploy the slow searches end ~40 s after the start
// instead of ~100 s. (Holding /health at 503 until then was dropped: Render stops routing to an instance after 15 s of
// failed checks, which after a crash would refuse agents' payment calls too.)
catalog.refresh().catch((err) => console.warn(`[catalog] ${err.message}`));
// Errors (5xx, crashes) to Sentry when SENTRY_DSN is set: never request data (src/error-report.js).
const errorReporter = createErrorReporter({ dsn: env.SENTRY_DSN, service: "fizzl-wallet-server", release: JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version });
errorReporter.installProcessHooks();
// Concordium ID: the owner proves who they are with their Concordium wallet (src/concordium-id.js). The verifier and
// wallet proxy can be pointed elsewhere for a local run; CONCORDIUM_ID=off turns it off.
const concordiumId = createConcordiumId({
  once: store.global,
  enabled: env.CONCORDIUM_ID !== "off",
  doctorUrl: env.DOCTOR_URL?.trim() || undefined,
  verifier: { mainnet: env.CONCORDIUM_VERIFIER_MAINNET?.trim() || VERIFIER.mainnet, testnet: env.CONCORDIUM_VERIFIER_TESTNET?.trim() || VERIFIER.testnet },
  walletProxy: { mainnet: env.CONCORDIUM_WALLET_PROXY_MAINNET?.trim() || WALLET_PROXY.mainnet, testnet: env.CONCORDIUM_WALLET_PROXY_TESTNET?.trim() || WALLET_PROXY.testnet },
});
// An agent's own Concordium badge (src/concordium-agent-badge.js): Agent Cards hosted at PUBLIC_URL/a/<id>/agent-card.json,
// transactions built by Concordium's Agent Registry service (CONCORDIUM_REGISTRY_URL for a local run), the fees paid by
// Concordium's registry sponsor service (CONCORDIUM_SPONSOR_URL for a local run; CONCORDIUM_SPONSOR=off: the owner pays).
const agentBadges = createAgentBadges({
  store: store.global,
  publicUrl: /^https?:\/\//.test(env.PUBLIC_URL ?? "") ? env.PUBLIC_URL : null,
  registryUrl: env.CONCORDIUM_REGISTRY_URL?.trim() || undefined,
  sponsorUrl: env.CONCORDIUM_SPONSOR_URL?.trim() || undefined,
  walletProxy: { mainnet: env.CONCORDIUM_WALLET_PROXY_MAINNET?.trim() || WALLET_PROXY.mainnet, testnet: env.CONCORDIUM_WALLET_PROXY_TESTNET?.trim() || WALLET_PROXY.testnet },
  enabled: env.CONCORDIUM_ID !== "off",
  sponsored: env.CONCORDIUM_SPONSOR !== "off",
  sponsorNetworks: (env.CONCORDIUM_SPONSOR_NETWORKS?.trim() || "mainnet").split(",").map((n) => n.trim()).filter(Boolean),
});
const app = createApp({ agentBadges, concordiumId, sellerBadges, errorReporter, passJwks: passKey ? publicJwks(passKey) : null, accounts, auth, telegram, whatsapp, catalog, usage, stats, outreach, allowance, likes: store.global, oauthStore: store.global, connector: { internalKey: env.FIZZL_INTERNAL_KEY?.trim() || null, xaman: env.XAMAN_API_KEY?.trim() && env.XAMAN_API_SECRET?.trim() ? { apiKey: env.XAMAN_API_KEY.trim(), apiSecret: env.XAMAN_API_SECRET.trim() } : null, xrplRpc: env.XRPL_RPC_URL || undefined, solanaRpc: env.SOLANA_RPC_URL || undefined, walletConnectProjectId: env.WALLETCONNECT_PROJECT_ID?.trim() || null }, publicUrl: env.PUBLIC_URL?.startsWith("https://") ? env.PUBLIC_URL : null, outreachKey: env.OUTREACH_KEY?.trim() || null, draftKey: env.DRAFT_KEY?.trim() || null, passSaleKey: env.PASS_SALE_KEY?.trim() || null, onramp: env.ONRAMP_KEY?.trim() ? createOnramp({ key: env.ONRAMP_KEY.trim() }) : null, ownerChatId: env.TELEGRAM_CHAT_ID?.trim() || null, signInWithWallet: env.WALLET_SIGNIN !== "off", operator: { name: env.OPERATOR_NAME?.trim() || null, email: env.CONTACT_EMAIL?.trim() || null, address: env.OPERATOR_ADDRESS?.trim() || null } });
const port = Number(env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`[wallet-server] on :${port}${telegram ? " · telegram on" : ""}`);
  // Tell Bing (and so ChatGPT search and Copilot) about the public pages; on Render only (src/indexnow.cjs).
  if (jobsOn) indexNow.scheduleIndexNow({ host: "wallet.fizzl.eu", urls: SITEMAP_PATHS.map((p) => `https://wallet.fizzl.eu${p}`) });
});

// Every hour: take automatic payments that are due, send Pro reminders (and refund reminders to you) on Telegram, look for new sellers in the catalog, check the sellers' watched x402 endpoints, and on Monday morning send you the weekly summary.
const hourly = async () => {
  try { const r = await accounts.chargeDue(); if (r.charged || r.failed) console.log(`[subscription] charged ${r.charged}, failed ${r.failed}`); } catch (err) { console.warn(`[subscription] ${err.message}`); }
  try { await accounts.remind(); } catch (err) { console.warn(`[remind] ${err.message}`); }
  try { await accounts.remindRefunds(); } catch (err) { console.warn(`[refunds] ${err.message}`); }
  try { await catalog.refresh(); } catch (err) { console.warn(`[catalog] ${err.message}`); }
  try { const n = await accounts.checkMonitors(); if (n) console.log(`[monitor] checked ${n} endpoint(s)`); } catch (err) { console.warn(`[monitor] ${err.message}`); }
  try { await accounts.weeklyDigest({ summary: stats.enabled ? () => stats.summary(7) : null }); } catch (err) { console.warn(`[digest] ${err.message}`); }
};
if (jobsOn) {
  setTimeout(hourly, 60_000).unref();
  setInterval(hourly, 3_600_000).unref();
}
