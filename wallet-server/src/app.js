// HTTP routes. Agents use /v1/* with "Authorization: Bearer awk_…"; the
// dashboard uses /api/* with the session cookie (the owner with the password,
// customers with their wallet); Telegram posts button taps and /start links
// to /telegram/webhook. Every request works only on its own account.
import { friendlyName } from "./concordium-id.js";
import express from "express";
import { PASS_TIERS } from "./pass.js";
import { PAY_CHAINS } from "./accounts.js";
import { noUsage, agentOf, fizzlSite } from "./usage.js";
import { readFileSync } from "node:fs";
import qrcode from "qrcode-generator";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getHeapStatistics } from "node:v8";
import indexNow from "./indexnow.cjs";
import { WALLET_MCP, WALLET_MCPB, WALLET_MCP_VERSION } from "./mcp-package.js";
import { createConnector } from "./connector.js";
import feedbackModule from "./feedback.cjs";
import { receiptsCsv } from "./receipts.js";
import { FIND_NETWORKS } from "./concordium-badge.js";
import { rulesParams } from "./concordium-mandate.js";

const DASHBOARD = fileURLToPath(new URL("../public/index.html", import.meta.url));
// A dated comparison with Coinbase for Agents (Coinbase MCP and Coinbase Wallet MCP), with its sources.
const COMPARE_COINBASE = fileURLToPath(new URL("../public/compare-coinbase.html", import.meta.url));
const PASS_PAGE = fileURLToPath(new URL("../public/pass.html", import.meta.url));
const CONNECTOR_GUIDE = fileURLToPath(new URL("../public/connector.html", import.meta.url));
const GROK_GUIDE = fileURLToPath(new URL("../public/grok.html", import.meta.url));
// The consent page of the connector for ChatGPT, Grok and other remote MCP apps (src/connector.js).
const CONNECT = fileURLToPath(new URL("../public/connect.html", import.meta.url));
const APPROVE = fileURLToPath(new URL("../public/approve.html", import.meta.url));
const SWAP = fileURLToPath(new URL("../public/swap.html", import.meta.url));

const CONCORDIUM_ID_PAGE = fileURLToPath(new URL("../public/concordium-id.html", import.meta.url));
const CONCORDIUM_AGENT_PAGE = fileURLToPath(new URL("../public/concordium-agent.html", import.meta.url));
const LEGAL = { "/privacy": fileURLToPath(new URL("../public/privacy.html", import.meta.url)), "/terms": fileURLToPath(new URL("../public/terms.html", import.meta.url)) };
const SKILL = fileURLToPath(new URL("../public/skill.md", import.meta.url));
const LLMS = fileURLToPath(new URL("../public/llms.txt", import.meta.url));
// The public pages, for the sitemap and IndexNow (server.js).
export const SITEMAP_PATHS = ["/", "/skill.md", "/llms.txt", "/privacy", "/terms", "/compare/coinbase", "/connector", "/grok", "/pass"];
const COUNTER = fileURLToPath(new URL("../public/s.js", import.meta.url));
const COUNT_OFF = fileURLToPath(new URL("../public/count-off.html", import.meta.url)); // turn the website counter off (or on) for this browser
const AGENTKEY = fileURLToPath(new URL("../public/agentkey.js", import.meta.url)); // makes an agent wallet in the browser
// The owner's Stats tab and outreach to sellers: not in the public page, sent only to the signed-in owner.
const OWNER_HTML = fileURLToPath(new URL("../owner/owner.html", import.meta.url));
const OWNER_JS = fileURLToPath(new URL("../owner/owner.js", import.meta.url));
const FONTS = fileURLToPath(new URL("../public/fonts", import.meta.url));
const ICONS = fileURLToPath(new URL("../public/icons", import.meta.url)); // wallet logos (MetaMask, Phantom) for the sign-in buttons
const APP = fileURLToPath(new URL("../public/app", import.meta.url)); // the dashboard as an installable app: icons
const MANIFEST = fileURLToPath(new URL("../public/manifest.webmanifest", import.meta.url));
const WORKER = fileURLToPath(new URL("../public/sw.js", import.meta.url)); // service worker: notifications
// connect-src: Pera Connect (sign in with Pera) talks to Pera's WalletConnect bridge and reads its animations;
// Defly Connect uses the same bridges and reads its list of them from static.defly.app.
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https://s3.amazonaws.com/wc.perawallet.app/; connect-src 'self' data: https://wc.perawallet.app https://*.perawallet.app wss://*.perawallet.app https://s3.amazonaws.com/wc.perawallet.app/ https://static.defly.app; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
// The sign-in page shows the film from YouTube, but only after a press on play (the still comes from /media).
const CSP_HOME = `${CSP}; frame-src 'self' https://www.youtube-nocookie.com`;
const MEDIA = fileURLToPath(new URL("../public/media", import.meta.url));
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// How many proxies in front append to X-Forwarded-For. This server runs in Render's Frankfurt region, where a request
// from a client that sent none arrives with two entries (the client, then Render's hop: logged 11 Nov 2026 by the
// "[proxy]" line below). x402 Doctor and the exam server, in Oregon, see three and trust 3. Express takes the address
// that many hops in from the socket, so an X-Forwarded-For the client writes itself can't pick it; trusting more hops
// than there are takes the leftmost entry, which the client can write. With 1, req.ip was the Render hop, shared by
// everyone: per-address limits and sign-in lockouts were shared, and Coinbase Onramp needs the buyer's own IP
// (clientIp). TRUST_PROXY_HOPS overrides it (0 to 10).
export function trustProxyHops(value = process.env.TRUST_PROXY_HOPS) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 10 && String(value ?? "").trim() !== "" ? n : 2;
}

// "https://wallet.fizzl.eu/x" or "wallet.fizzl.eu" -> "wallet.fizzl.eu"; null for anything else.
function hostName(v) {
  if (typeof v !== "string" || !v.trim()) return null;
  try { return new URL(/^https?:\/\//i.test(v.trim()) ? v.trim() : `https://${v.trim()}`).host.toLowerCase(); } catch { return null; }
}

// knownHosts: more names this server answers on, next to PUBLIC_URL's and Render's own.
export function createApp({ knownHosts = [], agentBadges = null, concordiumId = null, sellerBadges = null, errorReporter = null, accounts, auth, telegram = null, whatsapp = null, signInWithWallet = true, operator = {}, catalog = null, usage = noUsage, stats = null, outreach = null, outreachKey = null, draftKey = null, ownerChatId = null, likes = null, allowance = null, oauthStore = null, publicUrl = null, connector = {}, passJwks = null, passSaleKey = null, vaultFetch = globalThis.fetch, vaultUrl = "https://x402-doctor.fizzl.eu/api/v1/vault", onramp = null, proxyHops = trustProxyHops() }) {
  const wcProjectId = /^[0-9a-f]{32}$/.test(String(connector?.walletConnectProjectId ?? "")) ? connector.walletConnectProjectId : null;
  let ID_CSP = CSP.replace(/script-src ([^;]*)/, "script-src $1 'unsafe-eval' 'wasm-unsafe-eval'");
  if (wcProjectId) ID_CSP = ID_CSP.replace(/connect-src ([^;]*)/, "connect-src $1 wss://relay.walletconnect.org wss://relay.walletconnect.com https://verify.walletconnect.org https://verify.walletconnect.com").replace(/frame-ancestors/, "frame-src https://verify.walletconnect.org https://verify.walletconnect.com; frame-ancestors");
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", proxyHops);
  // X-Forwarded-Host is only believed when it names this server: Express reads req.host from it behind a proxy, and
  // that host goes into the sign-in message a wallet shows, the links an agent gets and the passkey check. A client
  // can write the header itself, so with any other value it is dropped and the Host the request came in on counts.
  const ownHosts = new Set([...knownHosts, publicUrl, process.env.PUBLIC_URL, process.env.RENDER_EXTERNAL_HOSTNAME].map(hostName).filter(Boolean));
  app.use((req, _res, next) => {
    const said = req.headers["x-forwarded-host"];
    if (said !== undefined && !ownHosts.has(String(said).trim().toLowerCase())) delete req.headers["x-forwarded-host"];
    next();
  });
  // Once per start: how many X-Forwarded-For entries the first proxied request carried (never the addresses), so the
  // logs show whether the hop count matches the proxies in front (entries = hops - 1, plus any the client sent).
  let hopsLogged = false;
  app.use((req, _res, next) => {
    const xff = req.get("x-forwarded-for");
    if (!hopsLogged && xff) { hopsLogged = true; console.log(`[proxy] x-forwarded-for has ${xff.split(",").length} entries; trusting ${proxyHops} proxy hops`); }
    next();
  });
  app.use(express.json({ limit: "64kb", verify: (req, _res, buf) => { if (req.originalUrl?.startsWith("/whatsapp/webhook")) req.rawBody = buf; } }));
  app.use((req, res, next) => {
    res.set("x-content-type-options", "nosniff");
    res.set("referrer-policy", "no-referrer");
    res.set("strict-transport-security", "max-age=31536000"); // ignored over plain http (local runs)
    next();
  });

  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    const status = err.status ?? (err instanceof TypeError ? 400 : 500);
    if (status >= 500 && !err.expose) console.error(err); // exposed errors were already logged in one line where they happened
    res.status(status).json({ error: status >= 500 ? "server_error" : "bad_request", message: status >= 500 && !err.expose ? "Something went wrong." : err.message });
  });

  // Memory too, so a leak shows before Render stops the server: on 22 Oct 2026 it exited with 134 (out of memory).
  // heap_limit_mb is where V8 gives up, which can sit well below the plan's 512 MB.
  app.get("/health", (_req, res) => {
    const { rss, heapUsed, heapTotal, external } = process.memoryUsage();
    const mb = (n) => Math.round(n / 1048576);
    res.json({ ok: true, memory: { rss_mb: mb(rss), heap_mb: mb(heapUsed), heap_total_mb: mb(heapTotal), heap_limit_mb: mb(getHeapStatistics().heap_size_limit), external_mb: mb(external) }, uptime_s: Math.round(process.uptime()) });
  });
  // What the sign-in page offers.
  app.get("/api/config", (_req, res) => res.json({ wallet: signInWithWallet, solana: signInWithWallet && !!accounts.solanaEnabled, xaman: signInWithWallet && !!accounts.xamanEnabled, algorand: signInWithWallet && !!accounts.algorandEnabled, xrpl: !!accounts.xrplEnabled, email: signInWithWallet && !!accounts.emailEnabled, password: auth.hasPassword, telegram: !!telegram?.username, whatsapp: !!whatsapp?.enabled, onramp: !!onramp?.enabled, concordiumId: !!concordiumId?.enabled, agentBadges: !!agentBadges?.enabled, agentBadgesFree: agentBadges?.freeNetworks ?? [] }));

  // ---------- feedback ----------
  // POST /feedback (anyone) and POST /v1/feedback (an agent, with its key; the connector's MCP tool feedback uses the
  // same): what is missing or broken, for a person to read (src/feedback.cjs, the file Fizzl's other services share).
  // Free; nothing in a report is run or changed automatically, and its text is untrusted data. A keyed agent's report
  // also reaches this server's owner (Telegram or the app), since it comes from a real account; an anonymous one only
  // reaches the usage log and the server log. At most 10 reports an hour per IP, or per account for a keyed agent.
  let feedbackFrom = null; // who sent the report being recorded: set around the synchronous submit() below
  const feedback = feedbackModule.createFeedback({
    service: "wallet",
    agentOf,
    // A payment the report names is kept as its network only (never the hash or receipt id: usage.js keeps no receipts).
    record: (e) => usage.record("feedback", { account: feedbackFrom?.account ?? null, via: e.via, agent: e.agent, input: { type: e.feedback.type, endpoint: e.feedback.endpoint, agent_name: feedbackFrom?.agentName, message: e.feedback.message, id: e.feedback.id, ...(e.feedback.payment ? { payment: e.feedback.payment.network ?? "given" } : {}) } }),
  });
  // A keyed agent's report. When it names a payment (payment.tx or payment.receipt), the wallet looks for this agent's
  // own receipt for it and puts that in the owner's message, so the report comes with what was paid, to whom and what
  // came back; the agent hears whether it was found. Nothing is refunded or changed because of a report.
  async function agentFeedback({ account, agent }, input, { userAgent, via }) {
    feedbackFrom = { account, agentName: String(agent?.name ?? "").slice(0, 40) || undefined };
    let out;
    try { out = feedback.submit(input, { ip: `account:${account}`, userAgent, via }); } finally { feedbackFrom = null; }
    if (!out.ok) return out;
    const report = { ...feedbackModule.parseFeedback(input).value, id: out.body.id };
    const purchase = report.payment ? await accounts.walletFor(account).paymentFor(agent, report.payment).catch((err) => { console.error(`[feedback] receipt lookup: ${err.message}`); return null; }) : null;
    await accounts.agentFeedback?.(account, agent, { ...report, purchase }).catch((err) => console.error(`[feedback] not passed on: ${err.message}`));
    if (!report.payment) return out;
    return { ...out, body: { ...out.body, payment: purchase ? { found: true, receipt: purchase.receipt, note: "Your receipt for this payment goes with the report." } : { found: false, note: "None of your receipts has this payment, so the report went without one." } } };
  }
  app.use(feedback.router(express));

  // ---------- agents ----------
  const agentOnly = async (req, res, next) => {
    try {
      const key = /^Bearer (awk_[A-Za-z0-9_-]+)$/.exec(req.get("authorization") ?? "")?.[1];
      const found = key && (await accounts.agentForKey(key));
      if (!found) return res.status(401).json({ error: "unauthorized", message: "Send Authorization: Bearer <agent key>. Keys are made on the dashboard." });
      req.agent = found.agent;
      req.account = found.account;
      req.wallet = accounts.walletFor(found.account);
      req.wallet.seen(found.agent).catch(() => {}); // for "Test my setup": the agent got through
      next();
    } catch (err) { console.error(err); res.status(500).json({ error: "server_error" }); }
  };
  const v1 = express.Router();
  v1.use(agentOnly);
  v1.post("/feedback", wrap(async (req, res) => {
    const out = await agentFeedback({ account: req.account, agent: req.agent }, req.body, { userAgent: req.get("user-agent"), via: "http" });
    res.status(out.status).json(out.body);
  }));
  v1.get("/policy", wrap(async (req, res) => res.json({ policy: await req.wallet.getPolicy() })));
  // The owner's Fizzl Pass proof, for the agent to send as X-Fizzl-Pass to Fizzl's services (higher free limits).
  v1.get("/pass", wrap(async (req, res) => res.set("cache-control", "no-store").json({ token: (await accounts.passToken?.(req.account)) ?? null })));
  v1.post("/reserve", wrap(async (req, res) => res.json(await req.wallet.reserve(req.agent, req.body ?? {}))));
  // An action that isn't a signature (a PayPal refund held back by fizzl-paypal-guard): ask the owner.
  v1.post("/actions", wrap(async (req, res) => res.json(await req.wallet.ask(req.agent, req.body ?? {}))));
  v1.get("/approvals/:id", wrap(async (req, res) => {
    const wait = Math.min(25_000, Math.max(0, Number(req.query.wait ?? 0) * 1000 || 0));
    res.json(await req.wallet.waitForApproval(req.agent, req.params.id, wait));
  }));
  const ids = (v) => (Array.isArray(v) ? v.map(String) : []);
  v1.post("/release", wrap(async (req, res) => res.json(await req.wallet.release(req.agent, ids(req.body?.entries), { purchaseId: req.body?.purchaseId, error: req.body?.error }))));
  v1.post("/spent", wrap(async (req, res) => res.json(await req.wallet.spent(req.agent, ids(req.body?.entries), req.body?.result, { purchaseId: req.body?.purchaseId }))));
  v1.post("/purchases/annotate", wrap(async (req, res) => res.json(await req.wallet.annotate(req.agent, ids(req.body?.ids), req.body?.outcome))));
  v1.get("/spending", wrap(async (req, res) => res.json({ spending: await req.wallet.spending() })));
  // Buy USDC with a card for this agent's own wallet (src/onramp.js): only the address linked to its key, never one it names.
  v1.get("/onramp", wrap(async (req, res) => {
    if (!onramp) return res.status(503).json({ error: "unavailable", message: "Buying with a card isn't set up on this server." });
    if (!/^0x[0-9a-fA-F]{40}$/.test(req.agent.address ?? "")) return res.status(409).json({ error: "no_address", message: "This agent has no wallet address on Base yet: link it with a code (npx x402-safe-fetch connect) or set it on the dashboard." });
    res.set("cache-control", "no-store").json(await onramp.link(req.account, req.agent.address, req.query.amount, req.ip, "agents"));
  }));
  // On-chain limits (src/allowance.js): the agent's wallet is low or short for a payment; the charger tops it up from
  // the owner's wallet, within the limit the owner set on chain, to the address the owner set (never one the agent names).
  v1.get("/onchain", wrap(async (req, res) => {
    const a = req.agent;
    if (!allowance?.enabled || !a.address || !a.allowanceOwner) return res.json({ on: false, reason: allowance?.enabled ? "the owner hasn't turned it on for this agent (Agents → On-chain limit)" : "not set up on this server" });
    res.json(await allowance.status(a.allowanceOwner, a.address));
  }));
  v1.post("/topup", wrap(async (req, res) => {
    if (!allowance?.enabled) return res.status(503).json({ error: "unavailable", message: "On-chain limits aren't set up on this server." });
    const a = req.agent;
    if (!a.address || !a.allowanceOwner) return res.json({ toppedUp: 0, reason: "this agent has no on-chain limit: the owner turns it on in the dashboard (Agents → On-chain limit)" });
    res.json(await allowance.topUp(a.allowanceOwner, a.address, { needUsdc: req.body?.needUsdc }));
  }));
  // The agent's signed spending mandate (src/mandate.js), for the wallet it pays from; 404 without one.
  v1.get("/mandate", wrap(async (req, res) => {
    const m = await req.wallet.mandateFor(req.agent, typeof req.query.address === "string" ? req.query.address : null);
    if (!m) return res.status(404).json({ error: "no_mandate", message: "This agent has no mandate." });
    res.json(m);
  }));
  // Linking an agent with a code (wallet-mcp without keys): the agent asks for a code with its wallet's address,
  // the customer enters it on the dashboard, the agent polls with its secret token and gets its key once.
  // Before v1's agent check: the agent has no key yet.
  const pairTries = new Map();
  const tooMany = (who, most) => {
    const now = Date.now(), h = pairTries.get(who);
    if (!h || now - h.since > 600_000) { pairTries.set(who, { n: 1, since: now }); if (pairTries.size > 10_000) pairTries.clear(); return false; }
    return ++h.n > most;
  };
  const originOf = (req) => {
    const host = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(req.host ?? "") ? req.host : "wallet.fizzl.eu";
    return `${req.protocol === "http" && !/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "https" : req.protocol}://${host}`;
  };
  app.post("/v1/pair/start", wrap(async (req, res) => {
    if (tooMany(`ip:${req.ip}`, 20)) return res.status(429).json({ error: "slow_down", message: "Too many codes. Wait ten minutes." });
    const p = await accounts.pairStart(req.body?.address, req.body?.label);
    res.json({ ...p, interval: 3, url: `${originOf(req)}/pair?code=${p.code}` });
  }));
  app.post("/v1/pair/poll", wrap(async (req, res) => {
    const done = await accounts.pairPoll(req.body?.token);
    res.json(done ? { status: "linked", key: done.key, agent: done.agent } : { status: "waiting" });
  }));
  // The wallet for Claude Desktop in one file (the pinned version's .mcpb): open it and Claude Desktop installs it.
  app.get("/download/claude-desktop", (_req, res) => res.set("cache-control", "public, max-age=300").redirect(302, WALLET_MCPB));
  app.get("/pair", (req, res) => res.redirect(302, `/?pair=${String(req.query.code ?? "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 12)}#/agents`));
  // Fizzl Pass (public, before the agent API's key check) (src/pass.js): anyone can check a wallet's pass; the public key checks a signed proof offline.
  app.get("/v1/pass/status", (req, res, next) => slowDown(req, res, next), wrap(async (req, res) => {
    res.set({ "access-control-allow-origin": "*", "cache-control": "public, max-age=60" });
    res.json(await accounts.passStatus(String(req.query.wallet ?? "")));
  }));
  // A pass bought over x402 at x402 Doctor: the buyer fetches its signed proof with the claim id Doctor gave it.
  app.get("/v1/pass/claim/:claim", (req, res, next) => slowDown(req, res, next), wrap(async (req, res) => {
    res.set({ "access-control-allow-origin": "*", "cache-control": "no-store" });
    const c = await accounts.passClaim(req.params.claim);
    if (!c) return res.status(404).json({ status: "pending", message: "Not here (yet): x402 Doctor passes the sale on once the payment has settled, usually within seconds. Try again shortly; a claim id that never works was mistyped." });
    res.json({ pass: { tier: c.tier, name: PASS_TIERS[c.tier]?.label ?? c.tier, until: c.until, wallets: [c.wallet] }, token: c.token, how: "Send the token as the X-Fizzl-Pass header to Fizzl's services (x402-doctor.fizzl.eu, presign-guard.fizzl.eu, ichimoku-signal.fizzl.eu, buy.fizzl.eu): higher free limits, and paid calls paid from the pass's credit when it holds enough. Keep it secret: it works like a key to that credit. More: https://wallet.fizzl.eu/pass" });
  }));
  // x402 Doctor hands in a pass it sold over x402 (only with PASS_SALE_KEY, the same on both servers).
  const passSaleKeyHash = passSaleKey ? createHash("sha256").update(passSaleKey).digest() : null;
  app.post("/hooks/pass-sale", express.json({ limit: "4kb" }), wrap(async (req, res) => {
    if (!passSaleKeyHash) return res.status(404).json({ error: "not_found" });
    const given = createHash("sha256").update(String(req.get("authorization") ?? "").replace(/^Bearer\s+/i, "")).digest();
    if (!timingSafeEqual(given, passSaleKeyHash)) { console.warn("[pass] a sale with a wrong PASS_SALE_KEY was refused"); return res.status(401).json({ error: "unauthorized" }); }
    res.json(await accounts.passSale(req.body ?? {}));
  }));
  app.get("/.well-known/fizzl-pass.json", wrap(async (_req, res) => {
    if (!passJwks) return res.status(404).json({ error: "no pass signing key on this server" });
    // revoked: ids (claim gid) of passes the owner gave away and took back; refuse a proof whose gid is listed.
    const revoked = (await accounts.passRevoked?.().catch(() => [])) ?? [];
    res.set({ "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" }).json({ ...passJwks, revoked, format: "fzp1.<base64url JSON claims>.<base64url Ed25519 signature over 'fzp1.<claims>'>", claims: ["iss", "tier", "until (ms)", "wallets", "iat", "kid", "gid (a pass the owner gave away; refuse it when listed in revoked)"] });
 }));
  app.use("/v1", v1);

  // ---------- the search bar: paid APIs in the public x402 catalog ----------
  // The same routes for signed-in users (/api/services/…) and, read-only and rate-limited, for the
  // public demo (/api/public/services/…). Searching never writes anything an outsider could steer.
  const services = express.Router();
  const unavailable = (res) => res.status(503).json({ error: "unavailable", message: "Searching is not set up on this server." });
  const down = (res, err) => { console.warn(`[catalog] ${err.message}`); res.status(502).json({ error: "catalog_unavailable", message: "The x402 catalog can't be reached right now. Try again in a minute." }); };
  services.get("/search", wrap(async (req, res) => {
    if (!catalog) return unavailable(res);
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : "";
    const max = Number(req.query.max);
    const category = typeof req.query.cat === "string" && /^[a-z]{2,20}$/.test(req.query.cat) ? req.query.cat : null;
    const page = Math.min(500, Math.max(1, Number.parseInt(req.query.page, 10) || 1));
    // Filters: net=Base,Solana · new=1 · skill=1 · reliable=1 · sort=best|cheap|record
    const NETWORKS = ["Base", "Solana", "Arbitrum", "Optimism", "Polygon", "Ethereum"];
    const networks = typeof req.query.net === "string" ? req.query.net.split(",").filter((n) => NETWORKS.includes(n)) : null;
    const flag = (k) => req.query[k] === "1" || req.query[k] === "true";
    const sort = ["cheap", "record"].includes(req.query.sort) ? req.query.sort : "best";
    try {
      const r = await catalog.search(q, { maxUsd: max > 0 ? max : Infinity, limit: 20, category, page, networks, fresh: flag("new"), skill: flag("skill"), reliable: flag("reliable"), sort });
      // What people look for, and what they don't find (anonymous; signed-in searches carry the account code).
      usage.record("search", { account: req.account ?? null, via: req.account ? "dashboard" : "public", agent: req.account ? undefined : agentOf(req.get("user-agent")),
        input: { q: q.trim().toLowerCase() || undefined, cat: category ?? undefined, max: max > 0 ? max : undefined, net: networks?.join(",") || undefined, reliable: flag("reliable") || undefined, skill: flag("skill") || undefined, new: flag("new") || undefined, sort: sort !== "best" ? sort : undefined, page: page > 1 ? page : undefined },
        result: { total: r.total, top: r.results[0]?.host } });
      res.json(r);
    } catch (err) { down(res, err); }
  }));
  services.get("/categories", wrap(async (req, res) => {
    if (!catalog) return unavailable(res);
    const max = Number(req.query.max);
    try { res.json(await catalog.categories({ maxUsd: max > 0 ? max : Infinity })); } catch (err) { down(res, err); }
  }));
  services.get("/new", wrap(async (req, res) => {
    if (!catalog) return unavailable(res);
    const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
    try {
      const r = await catalog.newProviders({ days });
      usage.record("new_providers", { account: req.account ?? null, via: req.account ? "dashboard" : "public", result: { count: r.providers.length } });
      res.json(r);
    } catch (err) { down(res, err); }
  }));
  // The demo: at most 60 searches a minute per address.
  const hits = new Map();
  const slowDown = (req, res, next) => {
    const now = Date.now(), h = hits.get(req.ip);
    if (!h || now - h.since > 60_000) { hits.set(req.ip, { n: 1, since: now }); if (hits.size > 10_000) hits.clear(); return next(); }
    if (++h.n > 60) return res.status(429).json({ error: "slow_down", message: "Too many searches. Wait a minute." });
    next();
  };
  app.use("/api/public/services", slowDown, services);
  // The dashboard tells which buttons people use on search results (Connect, one request, website, a Fizzl
  // service, a new provider): only the kind of button, where, and the seller's host name.
  const CLICKS = new Set(["connect", "request", "website", "all_services", "fizzl_connect", "fizzl_request", "skill_line", "ask_example"]);
  // The visitor counter on fizzl.eu and its subdomains (public/s.js): a page view, or a click to the
  // wallet or a service. No cookies, no IP address, nothing about the visitor; Do Not Track is respected.
  const siteOrigin = (o) => { try { const u = new URL(o); return u.protocol === "https:" && fizzlSite(u.hostname) ? u.hostname : null; } catch { return null; } };
  // The site whose link brought a visitor (its name only, as the browser's referrer gives it), so a post on X or
  // Reddit shows up as x.com or reddit.com; link shorteners and www./m./out. prefixes fold into the site itself.
  const FROM_ALIAS = { "t.co": "x.com", "twitter.com": "x.com", "lnkd.in": "linkedin.com", "redd.it": "reddit.com", "youtu.be": "youtube.com" };
  const referrerSite = (v) => {
    if (typeof v !== "string" || !/^[a-z0-9.-]{1,120}$/i.test(v) || !v.includes(".")) return undefined;
    const h = v.toLowerCase().replace(/^(www|m|l|lm|out|old|mobile)\./, "");
    return fizzlSite(h) ? undefined : FROM_ALIAS[h] ?? h;
  };
  app.options("/api/public/usage/site", (req, res) => {
    const site = siteOrigin(req.get("origin"));
    if (site) res.set({ "access-control-allow-origin": `https://${site}`, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400", vary: "origin" });
    res.status(204).end();
  });
  app.post("/api/public/usage/site", express.text({ type: "*/*", limit: "2kb" }), slowDown, (req, res) => {
    const site = siteOrigin(req.get("origin"));
    if (site) res.set({ "access-control-allow-origin": `https://${site}`, vary: "origin" });
    let b = {};
    try { b = typeof req.body === "string" ? JSON.parse(req.body) : req.body ?? {}; } catch {}
    const path = typeof b.path === "string" && /^\/[\w\-./%~]*$/.test(b.path) ? b.path.slice(0, 120) : "/";
    const to = typeof b.to === "string" && /^[a-z0-9.-]{1,120}$/i.test(b.to) ? b.to.toLowerCase() : undefined;
    const from = b.kind === "view" ? referrerSite(b.from) : undefined;
    if (site && (b.kind === "view" || (b.kind === "out" && to))) usage.record(b.kind, { service: "site", via: site, agent: agentOf(req.get("user-agent")), input: { site, path, to, from } });
    res.status(204).end();
  });
  // Likes on fizzl.eu and its subdomains (the heart button): one count per site. A visitor counts once a
  // day: a mark made from a secret that changes with every restart, the day, their address and browser,
  // hashed, kept 24 hours and then gone. No cookies, nothing stored about the visitor.
  const likeSalt = randomBytes(16).toString("hex");
  const likeMark = (req, site) => createHash("sha256").update(`${likeSalt}|${new Date().toISOString().slice(0, 10)}|${req.ip}|${req.get("user-agent") ?? ""}|${site}`).digest("base64url").slice(0, 32);
  const likeCors = (req, res) => { const site = siteOrigin(req.get("origin")); if (site) res.set({ "access-control-allow-origin": `https://${site}`, vary: "origin" }); return site; };
  app.options("/api/public/likes", (req, res) => {
    const site = siteOrigin(req.get("origin"));
    if (site) res.set({ "access-control-allow-origin": `https://${site}`, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400", vary: "origin" });
    res.status(204).end();
  });
  app.get("/api/public/likes", wrap(async (req, res) => {
    likeCors(req, res);
    const site = typeof req.query.site === "string" && fizzlSite(req.query.site.toLowerCase()) ? req.query.site.toLowerCase() : null;
    if (!likes || !site) return res.status(404).json({ error: "not_found" });
    res.set("cache-control", "no-store").json({ site, count: await likes.likeCount(site) });
  }));
  app.post("/api/public/likes", express.text({ type: "*/*", limit: "1kb" }), slowDown, wrap(async (req, res) => {
    const site = likeCors(req, res); // only from the site itself: its own origin decides what is liked
    if (!likes || !site) return res.status(403).json({ error: "forbidden", message: "Likes come from the Fizzl websites." });
    let b = {};
    try { b = typeof req.body === "string" ? JSON.parse(req.body) : req.body ?? {}; } catch {}
    if (/bot|crawl|spider|headless/i.test(req.get("user-agent") ?? "")) return res.json({ site, count: await likes.likeCount(site), counted: false });
    const r = b.action === "unlike" ? await likes.unlike(site, likeMark(req, site)) : await likes.like(site, likeMark(req, site), 86_400);
    if (r.counted) usage.record(b.action === "unlike" ? "unlike" : "like", { service: "site", via: site, agent: agentOf(req.get("user-agent")), input: { site } });
    res.json({ site, count: r.count, counted: r.counted });
  }));
  app.post("/api/public/usage/click", slowDown, (req, res) => {
    const kind = req.body?.kind, host = typeof req.body?.host === "string" && /^[a-z0-9.-]{1,120}$/i.test(req.body.host) ? req.body.host.toLowerCase() : undefined;
    const from = ["search", "new", "fizzl", "agents"].includes(req.body?.from) ? req.body.from : undefined;
    if (CLICKS.has(kind)) {
      const account = auth.subject(req.get("cookie")) ?? null;
      usage.record("click", { account, via: account ? "dashboard" : req.body?.demo === true ? "demo" : "public", input: { kind, host, from } });
    }
    res.status(204).end();
  });

  // ---------- sign-in ----------
  app.post("/api/login", (req, res) => {
    const r = auth.login(req.body?.password, req.ip);
    if (!r.ok) return res.status(r.retryAfter ? 429 : 401).json({ error: "wrong_password", retryAfter: r.retryAfter ?? null });
    res.set("set-cookie", r.cookie).json({ ok: true });
  });
  app.post("/api/signin/message", wrap(async (req, res) => {
    if (!signInWithWallet) return res.status(404).json({ error: "not_found" });
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    res.json(await accounts.signInMessage(req.body?.address, `${req.protocol}://${req.host}`, ["solana", "algorand"].includes(req.body?.chain) ? req.body.chain : "ethereum", req.body?.chainId, req.body?.style === "txn" ? "txn" : null));
  }));
  app.post("/api/signin", wrap(async (req, res) => {
    if (!signInWithWallet) return res.status(404).json({ error: "not_found" });
    const id = await accounts.signIn(req.body?.nonce, req.body?.signature, { ref: req.body?.ref });
    res.set("set-cookie", auth.sessionFor(id)).json({ ok: true });
  }));
  // Sign in with Xaman (XRP Ledger): off to Xaman's OAuth2 page, back here with a code.
  app.get("/api/signin/xaman", wrap(async (req, res) => {
    if (!signInWithWallet || !accounts.xamanEnabled) return res.status(404).json({ error: "not_found" });
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    const { url } = await accounts.xamanStart({ ref: typeof req.query.ref === "string" ? req.query.ref : null });
    res.set("cache-control", "no-store").redirect(302, url);
  }));
  app.get("/api/signin/xaman/callback", async (req, res) => {
    try {
      if (!signInWithWallet || !accounts.xamanEnabled) return res.status(404).json({ error: "not_found" });
      if (req.query.error) throw new Error(String(req.query.error_description || req.query.error).slice(0, 120));
      const id = await accounts.xamanSignIn(req.query.code, req.query.state);
      // A page that moves on by itself, not a redirect: coming from Xaman's site, a redirect would count as
      // cross-site and the browser would hold back the SameSite=Strict session cookie on that first load.
      res.set("set-cookie", auth.sessionFor(id)).set("cache-control", "no-store").type("html").send('<!doctype html><meta charset="utf-8"><title>Signed in</title><meta http-equiv="refresh" content="0;url=/"><script>location.replace("/")</script><p>Signed in. <a href="/">Continue</a></p>');
    } catch (err) {
      res.set("cache-control", "no-store").redirect(302, `/?signin_error=${encodeURIComponent(String(err.message || "Xaman sign-in failed").slice(0, 160))}`);
    }
  });
  // Sign in with e-mail: a 6-digit code is mailed, then typed in.
  app.post("/api/signin/email", wrap(async (req, res) => {
    if (!signInWithWallet) return res.status(404).json({ error: "not_found" });
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    res.json(await accounts.emailCode(req.body?.email));
  }));
  app.post("/api/signin/email/code", wrap(async (req, res) => {
    if (!signInWithWallet) return res.status(404).json({ error: "not_found" });
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    const id = await accounts.emailSignIn(req.body?.email, req.body?.code, { ref: req.body?.ref });
    res.set("set-cookie", auth.sessionFor(id)).json({ ok: true });
  }));
  // Passkeys (Face ID, Touch ID, a fingerprint): the page this request came from is the site the passkey is for.
  const where = (req) => ({ origin: `${req.protocol}://${req.host}`, rpId: req.hostname });
  app.post("/api/passkey/options", wrap(async (req, res) => {
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    res.json(await accounts.passkeyLoginOptions(req.hostname));
  }));
  app.post("/api/passkey/signin", wrap(async (req, res) => {
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    const id = await accounts.passkeyLogin(req.body, where(req));
    res.set("set-cookie", auth.sessionFor(id)).json({ ok: true });
  }));
  // The installed app on a phone: it asks for a code, the customer confirms it where they are signed in, the app polls.
  app.post("/api/device/start", wrap(async (req, res) => {
    if (!auth.allowSignIn(req.ip)) return res.status(429).json({ error: "slow_down", message: "Too many sign-ins. Wait a while." });
    res.json(await accounts.deviceStart(req.body?.label));
  }));
  app.post("/api/device/poll", wrap(async (req, res) => {
    const id = await accounts.devicePoll(req.body?.token);
    if (!id) return res.json({ ok: false });
    res.set("set-cookie", auth.sessionFor(id)).json({ ok: true });
  }));
  app.post("/api/logout", (_req, res) => res.set("set-cookie", auth.logoutCookie()).json({ ok: true }));

  // ---------- the account's own dashboard ----------
  const signedIn = (req, res, next) => {
    const id = auth.subject(req.get("cookie"));
    if (!id) return res.status(401).json({ error: "login_required" });
    if (req.method !== "GET" && req.method !== "DELETE" && !req.is("application/json")) return res.status(415).json({ error: "json_required" });
    req.account = id;
    req.wallet = accounts.walletFor(id);
    next();
  };
  const owner = express.Router();
  owner.use(signedIn);
  owner.get("/me", wrap(async (req, res) => res.json(await accounts.me(req.account))));
  // The owner's pass, with what its vault holds (credit back from Fizzl's services, asked from x402 Doctor with the proof;
  // null when that doesn't answer within 4 seconds).
  owner.get("/pass", wrap(async (req, res) => {
    const out = await accounts.pass(req.account);
    if (out?.pass?.token && vaultUrl) {
      try {
        const r = await vaultFetch(vaultUrl, { headers: { "x-fizzl-pass": out.pass.token, accept: "application/json" }, signal: AbortSignal.timeout(4000) });
        const v = r.ok ? await r.json() : null;
        out.pass.vault_usd = typeof v?.balance_usd === "number" ? v.balance_usd : null;
      } catch { out.pass.vault_usd = null; }
    }
    res.set("cache-control", "no-store").json(out);
  }));
  owner.get("/state", wrap(async (req, res) => res.json({ ...(await req.wallet.state()), onchain: allowance?.enabled ? allowance.contract : null })));
  // Buy USDC with a card (src/onramp.js), only for the owner's own wallet or one of their agents' wallets.
  owner.post("/onramp", wrap(async (req, res) => {
    if (!onramp) return res.status(503).json({ error: "unavailable", message: "Buying with a card isn't set up on this server." });
    const address = String(req.body?.address ?? "");
    const me = await accounts.me(req.account);
    const own = [me?.address, ...(await req.wallet.agents()).map((a) => a.address)].filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a ?? "")).map((a) => a.toLowerCase());
    if (!own.includes(address.toLowerCase())) return res.status(403).json({ error: "not_yours", message: "Only for your own wallet or one of your agents' wallets (save the agent's address first)." });
    res.set("cache-control", "no-store").json(await onramp.link(req.account, address, req.body?.amount, req.ip, me?.address && address.toLowerCase() === me.address.toLowerCase() ? "account" : "agents"));
  }));
  owner.use("/services", services);
  // Verified by Concordium for the sellers on a page of Find results (src/concordium-badge.js): up to ten at once.
  owner.post("/seller-badges", wrap(async (req, res) => {
    const urls = Array.isArray(req.body?.urls) ? [...new Set(req.body.urls.filter((u) => typeof u === "string" && /^https:\/\//i.test(u) && u.length <= 500))].slice(0, 10) : [];
    if (!sellerBadges?.enabled || !urls.length) return res.json({ badges: {} });
    const found = await Promise.all(urls.map(async (u) => [u, await sellerBadges.check(u, null, FIND_NETWORKS)]));
    res.set("cache-control", "no-store").json({ badges: Object.fromEntries(found.filter(([, b]) => b).map(([u, b]) => [u, { verdict: b.verdict, network: b.network, tokenId: b.tokenId, facts: b.facts }])) });
  }));
  owner.get("/purchases", wrap(async (req, res) => res.json({ purchases: await req.wallet.purchases({ agent: typeof req.query.agent === "string" ? req.query.agent : null, limit: req.query.limit }) })));
  // The owner's own copy of the receipts still kept: CSV for bookkeeping (one line per purchase) or JSON (the whole
  // receipts, with what came back). Same receipts as the Purchases screen, all of them, as a download.
  owner.get("/purchases/export", wrap(async (req, res) => {
    const list = await req.wallet.archive();
    const day = new Date().toISOString().slice(0, 10);
    const json = req.query.format === "json";
    res.set({ "cache-control": "no-store", "content-disposition": `attachment; filename="fizzl-receipts-${day}.${json ? "json" : "csv"}"` });
    if (json) return res.json({ exported: new Date().toISOString(), count: list.length, receipts: list });
    res.type("text/csv; charset=utf-8").send(receiptsCsv(list));
  }));
  owner.get("/purchases/:id", wrap(async (req, res) => res.json({ purchase: await req.wallet.purchase(req.params.id) })));
  // Ask the seller for the money back (a paid Concordium purchase): through x402 Doctor (src/concordium-refund.js).
  owner.post("/purchases/:id/refund", wrap(async (req, res) => res.json({ purchase: await req.wallet.askRefund(req.params.id) })));
  owner.put("/policy", wrap(async (req, res) => res.json({ policy: await req.wallet.setPolicy(req.body?.policy) })));
  owner.post("/pause", wrap(async (req, res) => { await req.wallet.setPaused(!!req.body?.paused); res.json({ ok: true }); }));
  owner.post("/agents", wrap(async (req, res) => res.json(await req.wallet.addAgent(req.body?.name, req.body?.site))));
  owner.post("/agents/:id/pause", wrap(async (req, res) => res.json(await req.wallet.setAgentPaused(req.params.id, !!req.body?.paused))));
  owner.put("/agents/:id/site", wrap(async (req, res) => res.json(await req.wallet.setAgentSite(req.params.id, req.body?.site ?? null))));
  owner.put("/agents/:id/address", wrap(async (req, res) => res.json(await req.wallet.setAgentAddress(req.params.id, req.body?.address || null))));
  // On-chain limits per agent (src/allowance.js): the state, the transactions the owner signs, a top-up now.
  const agentById = async (req) => {
    if (!allowance?.enabled) throw Object.assign(new Error("On-chain limits aren't set up on this server."), { status: 503 });
    const a = (await req.wallet.agents()).find((x) => x.id === req.params.id);
    if (!a) throw Object.assign(new Error("no such agent"), { status: 404 });
    return a;
  };
  owner.get("/agents/:id/onchain", wrap(async (req, res) => {
    const a = await agentById(req);
    const status = a.allowanceOwner && a.address ? await allowance.status(a.allowanceOwner, a.address) : null;
    res.json({ contract: allowance.contract, agent: a.address ?? null, owner: a.allowanceOwner ?? null, status, ...(status?.on ? { stop: allowance.stopTx(a.address) } : {}) });
  }));
  owner.post("/agents/:id/onchain/txs", wrap(async (req, res) => res.json(allowance.turnOnTxs((await agentById(req)).address, req.body ?? {}))));
  owner.put("/agents/:id/onchain", wrap(async (req, res) => {
    const a = await agentById(req);
    const from = req.body?.owner ?? null;
    if (from !== null && !(await allowance.status(from, a.address ?? "")).on) throw Object.assign(new Error("There is no on-chain limit from that wallet for this agent yet."), { status: 409 });
    res.json(await req.wallet.setAgentAllowanceOwner(a.id, from));
  }));
  owner.post("/agents/:id/onchain/topup", wrap(async (req, res) => {
    const a = await agentById(req);
    if (!a.address || !a.allowanceOwner) throw Object.assign(new Error("This agent has no on-chain limit yet."), { status: 409 });
    const s = await allowance.status(a.allowanceOwner, a.address);
    res.json(await allowance.topUp(a.allowanceOwner, a.address, { needUsdc: s.floatUsdc })); // by hand: fill it up
  }));
  owner.put("/agents/:id/mandate", wrap(async (req, res) => res.json(await req.wallet.setAgentMandate(req.params.id, req.body?.terms ?? null))));
  owner.delete("/agents/:id/mandate", wrap(async (req, res) => res.json(await req.wallet.setAgentMandate(req.params.id, null))));

  // ---------- Concordium ID: the person behind the account, proven with their own Concordium wallet ----------
  // (src/concordium-id.js; the page /concordium-id asks the wallet). The first name greets them on the dashboard, and
  // an agent's Concordium badge is linked only when the registry names that same account as the agent's owner.
  // The greeting is worked out from the proven first name each time: the stored record keeps the name only as the
  // identity has it ("FRITS HERMAN"), so a greeting saved with it would be lost (28 Nov 2026, the first real link).
  const shownId = (id) => id ? { firstName: id.firstName, name: friendlyName(id.firstName) ?? id.firstName, facts: id.facts ?? [], network: id.network, account: id.account, provedAt: id.provedAt } : null;
  const noId = (res) => res.status(503).json({ error: "unavailable", message: "Concordium ID isn't turned on on this server." });
  owner.get("/concordium-id", wrap(async (req, res) => res.set("cache-control", "no-store").json({ enabled: !!concordiumId?.enabled, linked: shownId(await accounts.concordiumIdOf(req.account)), walletConnect: wcProjectId })));
  owner.post("/concordium-id/challenge", wrap(async (req, res) => {
    if (!concordiumId?.enabled) return noId(res);
    res.set("cache-control", "no-store").json(await concordiumId.challenge(req.account, req.body?.network ?? "mainnet", req.body?.account));
  }));
  owner.post("/concordium-id", wrap(async (req, res) => {
    if (!concordiumId?.enabled) return noId(res);
    const id = await concordiumId.verify(req.account, req.body?.nonce, req.body?.presentation);
    await accounts.setConcordiumId(req.account, id);
    // Proven again from another account: the agents' badges of the old one no longer belong to this person.
    const droppedBadges = await req.wallet.dropAgentBadges(id.account, id.network);
    res.set("cache-control", "no-store").json({ concordiumId: shownId(id), droppedBadges });
  }));
  owner.delete("/concordium-id", wrap(async (req, res) => {
    await accounts.setConcordiumId(req.account, null);
    res.json({ ok: true, droppedBadges: await req.wallet.dropAgentBadges(null) });
  }));
  const short = (s) => `${String(s).slice(0, 6)}…${String(s).slice(-4)}`;
  // Link a badge to an agent: x402 Doctor finds it valid, on the network of the owner's Concordium ID, and the registry
  // names the proven account as the agent's owner. Returns [status, body].
  async function linkBadge(req, agent, input) {
    const me = await accounts.concordiumIdOf(req.account);
    if (!me) return [409, { error: "no_concordium_id", message: "Link your Concordium ID first (Account): a badge is linked only for the person who proved who they are." }];
    const b = await concordiumId.badge(input);
    if (!b.valid) return [400, { error: "badge_invalid", message: `That badge doesn't hold up: ${b.issues.join("; ") || "unknown"}.` }];
    if (b.network !== me.network) return [400, { error: "badge_network", message: `That badge is on Concordium ${b.network}; your Concordium ID is on ${me.network}.` }];
    if (b.owner !== me.account) return [403, { error: "badge_not_yours", message: `In Concordium's registry this badge's agent belongs to account ${short(b.owner)}, not to ${short(me.account)}, the account you proved your identity with. Only a badge of your own can be linked.` }];
    const bound = b.externalKey?.stillBound === true && !!agent.address && String(b.externalKey.address ?? "").toLowerCase() === agent.address.toLowerCase();
    return [200, await req.wallet.setAgentBadge(agent.id, { badge: b.badge, tokenId: b.tokenId, network: b.network, owner: b.owner, agentWallet: b.agentWallet, walletBound: bound, linkedAt: Date.now() })];
  }
  const ownAgent = async (req, res) => {
    const agent = (await req.wallet.agents()).find((a) => a.id === req.params.id);
    if (!agent) res.status(404).json({ error: "not_found", message: "no such agent" });
    return agent;
  };
  owner.put("/agents/:id/concordium", wrap(async (req, res) => {
    if (!concordiumId?.enabled) return noId(res);
    const agent = await ownAgent(req, res); if (!agent) return;
    const [status, body] = await linkBadge(req, agent, req.body?.badge);
    res.status(status).json(body);
  }));

  // An agent's own Concordium badge, made here (src/concordium-agent-badge.js; the page /concordium-agent): the server
  // builds each transaction with Concordium's Agent Registry service, the owner signs it in Concordium Wallet for Web
  // with the account they proved their identity with.
  const noBadges = (res) => res.status(503).json({ error: "unavailable", message: "Making Concordium badges isn't turned on on this server." });
  const rulesNow = async (req, agentId) => { const r = await req.wallet.rulesFor(agentId); return r ? rulesParams(r) : null; };
  owner.post("/agents/:id/concordium/start", wrap(async (req, res) => {
    if (!agentBadges?.enabled || !concordiumId?.enabled) return noBadges(res);
    const me = await accounts.concordiumIdOf(req.account);
    if (!me) return res.status(409).json({ error: "no_concordium_id", message: "Link your Concordium ID first (Account): the badge will belong to the account you prove your identity with." });
    const agent = await ownAgent(req, res); if (!agent) return;
    if (agent.concordium) return res.status(409).json({ error: "has_badge", message: "This agent already has a Concordium badge." });
    const out = await agentBadges.start({ account: req.account, agent, owner: me.account, network: me.network, rules: await rulesNow(req, agent.id) });
    await req.wallet.setAgentCard(agent.id, out.card);
    res.set("cache-control", "no-store").json({ cardUrl: out.cardUrl, tx: out.tx, owner: me.account, network: me.network });
  }));
  owner.post("/agents/:id/concordium/minted", wrap(async (req, res) => {
    if (!agentBadges?.enabled) return noBadges(res);
    const agent = await ownAgent(req, res); if (!agent) return;
    if (!agent.concordiumCard || !["register", "pin"].includes(agent.concordiumCard.stage)) return res.status(409).json({ error: "not_started", message: "Start again." });
    const out = await agentBadges.minted({ card: agent.concordiumCard, rules: await rulesNow(req, agent.id) });
    if (!out) return res.set("cache-control", "no-store").json({ pending: true });
    await req.wallet.setAgentCard(agent.id, out.card);
    res.set("cache-control", "no-store").json({ tx: out.tx, badge: out.card.badge, tokenId: out.card.tokenId, owner: out.card.owner, network: out.card.network });
  }));
  // The current step's transaction, co-signed by Concordium's registry sponsor service (it pays the fee).
  owner.post("/agents/:id/concordium/sponsor", wrap(async (req, res) => {
    if (!agentBadges?.sponsored) return noBadges(res);
    const agent = await ownAgent(req, res); if (!agent) return;
    if (!agent.concordiumCard || !["register", "pin"].includes(agent.concordiumCard.stage)) return res.status(409).json({ error: "not_started", message: "Start again." });
    res.set("cache-control", "no-store").json(await agentBadges.sponsor({ card: agent.concordiumCard }));
  }));
  // The owner's spending rules in the agent's card (src/concordium-mandate.js): what is on chain, what they are now,
  // and a setAgentURI to pin the new ones (signed by the owner like the pin; then /pinned as for the first card).
  owner.get("/agents/:id/concordium/rules", wrap(async (req, res) => {
    if (!agentBadges?.enabled) return noBadges(res);
    const agent = await ownAgent(req, res); if (!agent) return;
    if (!agent.concordiumCard?.id) return res.status(409).json({ error: "no_card", message: "This agent has no card of its own yet." });
    res.set("cache-control", "no-store").json(await agentBadges.rulesPinned(agent.concordiumCard.id, await rulesNow(req, agent.id)));
  }));
  owner.post("/agents/:id/concordium/rules", wrap(async (req, res) => {
    if (!agentBadges?.enabled) return noBadges(res);
    const agent = await ownAgent(req, res); if (!agent) return;
    if (!agent.concordium || agent.concordiumCard?.stage !== "done" || !agent.concordiumCard?.tokenId) return res.status(409).json({ error: "no_badge", message: "Give the agent its own badge first; its rules go in that card." });
    const out = await agentBadges.update({ card: agent.concordiumCard, rules: await rulesNow(req, agent.id) });
    await req.wallet.setAgentCard(agent.id, out.card);
    res.set("cache-control", "no-store").json({ tx: out.tx, tokenId: out.card.tokenId, owner: out.card.owner, network: out.card.network });
  }));
  owner.post("/agents/:id/concordium/pinned", wrap(async (req, res) => {
    if (!agentBadges?.enabled) return noBadges(res);
    const agent = await ownAgent(req, res); if (!agent) return;
    if (agent.concordiumCard?.stage !== "pin") return res.status(409).json({ error: "not_started", message: "Start again." });
    const out = await agentBadges.pinned({ card: agent.concordiumCard });
    if (!out) return res.set("cache-control", "no-store").json({ pending: true });
    await req.wallet.setAgentCard(agent.id, out.card);
    if (out.update) return res.json({ agent: (await req.wallet.state()).agents?.find?.((a) => a.id === agent.id) ?? null, badge: out.badge, rules: true });
    const [status, body] = await linkBadge(req, agent, out.badge);
    res.status(status).json(status === 200 ? { agent: body, badge: out.badge } : { ...body, badge: out.badge });
  }));
  owner.delete("/agents/:id/concordium", wrap(async (req, res) => res.json(await req.wallet.setAgentBadge(req.params.id, null))));
  owner.post("/setup/check", wrap(async (req, res) => res.json(await accounts.setupCheck(req.account, { agentId: typeof req.body?.agentId === "string" ? req.body.agentId : null, telegram: req.body?.telegram === true }))));
  owner.put("/follow", wrap(async (req, res) => res.json(await accounts.setFollow(req.account, req.body?.categories))));
  owner.put("/tell-sellers", wrap(async (req, res) => res.json(await accounts.setTellSellers(req.account, req.body?.on))));
  owner.put("/swaps", wrap(async (req, res) => res.json(await accounts.setSwapSettings(req.account, req.body))));
  // The owner's recent swaps (connector swap requests, newest first).
  owner.get("/swaps", wrap(async (req, res) => res.json({ swaps: (oauthStore ? await oauthStore.peekOnce("swaprecent", req.account) : null) ?? [] })));
  owner.delete("/agents/:id", wrap(async (req, res) => { await req.wallet.removeAgent(req.params.id); res.json({ ok: true }); }));
  owner.post("/approvals/:id", wrap(async (req, res) => {
    const d = req.body?.decision;
    if (d !== "approve" && d !== "deny") return res.status(400).json({ error: "bad_request", message: 'decision must be "approve" or "deny"' });
    res.json(await req.wallet.decide(req.params.id, d, "dashboard"));
  }));
  // Notifications on the devices where the dashboard is installed as an app (Web Push).
  owner.get("/push", wrap(async (req, res) => res.json(await accounts.pushDevices(req.account))));
  owner.post("/push/subscribe", wrap(async (req, res) => res.json(await accounts.pushSubscribe(req.account, req.body?.subscription, req.body?.label))));
  owner.post("/push/unsubscribe", wrap(async (req, res) => res.json(await accounts.pushUnsubscribe(req.account, String(req.body?.endpoint ?? "")))));
  // E-mail on a wallet account (sign in with either), and a wallet on an e-mail account (to pay Pro from).
  owner.post("/account/email", wrap(async (req, res) => res.json(await accounts.emailCode(req.body?.email, { purpose: "link", id: req.account }))));
  owner.post("/account/email/code", wrap(async (req, res) => res.json(await accounts.emailLink(req.account, req.body?.email, req.body?.code))));
  owner.post("/account/email/remove", wrap(async (req, res) => res.json(await accounts.emailUnlink(req.account))));
  owner.post("/account/wallet/message", wrap(async (req, res) => res.json(await accounts.signInMessage(req.body?.address, `${req.protocol}://${req.host}`, req.body?.chain === "solana" ? "solana" : "ethereum", req.body?.chainId))));
  owner.post("/account/wallet", wrap(async (req, res) => res.json(await accounts.walletLink(req.account, req.body?.nonce, req.body?.signature))));
  owner.post("/promo", wrap(async (req, res) => res.json(await accounts.promoRedeem(req.account, req.body?.code))));
  owner.post("/feedback", wrap(async (req, res) => res.json(await accounts.feedback(req.account, req.body?.text))));
  owner.get("/admin/promos", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.json(await accounts.promoList());
  }));
  owner.post("/admin/promos", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.json(await accounts.promoCreate(req.body?.days, req.body?.uses, req.body?.note));
  }));
  owner.post("/admin/promos/:code/stop", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.json(await accounts.promoStop(req.params.code));
  }));
  owner.post("/passkey/new", wrap(async (req, res) => res.json(await accounts.passkeyOptions(req.account, req.hostname))));
  owner.post("/passkey/add", wrap(async (req, res) => res.json(await accounts.passkeyAdd(req.account, req.body?.answer, req.body?.label, where(req)))));
  owner.post("/passkey/remove", wrap(async (req, res) => res.json(await accounts.passkeyRemove(req.account, String(req.body?.id ?? "")))));
  owner.post("/device/approve", wrap(async (req, res) => res.json(await accounts.deviceApprove(req.account, req.body?.code))));
  // A code from an agent (see /v1/pair/start): look at what asks to be linked, then link it under a name.
  owner.get("/pair/:code", wrap(async (req, res) => {
    if (tooMany(`acct:${req.account}`, 30)) return res.status(429).json({ error: "slow_down", message: "Too many codes tried. Wait ten minutes." });
    res.json(await accounts.pairPeek(req.params.code));
  }));
  owner.post("/pair", wrap(async (req, res) => {
    if (tooMany(`acct:${req.account}`, 30)) return res.status(429).json({ error: "slow_down", message: "Too many codes tried. Wait ten minutes." });
    res.json(await accounts.pairApprove(req.account, req.body?.code, req.body?.name));
  }));
  owner.post("/push/test", wrap(async (req, res) => res.json(await accounts.pushTest(req.account))));
  owner.post("/telegram/link", wrap(async (req, res) => res.json(await accounts.telegramLink(req.account))));
  owner.post("/telegram/unlink", wrap(async (req, res) => res.json(await accounts.telegramUnlink(req.account))));
  owner.post("/whatsapp/link", wrap(async (req, res) => res.json(await accounts.whatsappLink(req.account))));
  owner.post("/whatsapp/unlink", wrap(async (req, res) => res.json(await accounts.whatsappUnlink(req.account))));
  owner.post("/billing/solana", wrap(async (req, res) => res.json(await accounts.solanaPayment(req.account, req.body?.months, req.body?.tier))));
  owner.post("/billing/claim", wrap(async (req, res) => res.json(await accounts.claimPayment(req.account, req.body?.txHash, req.body?.chainId, req.body?.tier))));
  owner.post("/account/delete", wrap(async (req, res) => {
    if (req.body?.confirm !== "delete") return res.status(400).json({ error: "bad_request", message: 'send { "confirm": "delete" }' });
    await accounts.deleteAccount(req.account);
    res.set("set-cookie", auth.logoutCookie()).json({ ok: true });
  }));
  // The EU right of withdrawal: one click, then a confirmation (the "withdrawal function" consumer law asks for).
  owner.post("/billing/withdraw", wrap(async (req, res) => {
    if (req.body?.confirm !== "withdraw") return res.status(400).json({ error: "bad_request", message: 'send { "confirm": "withdraw" }' });
    res.json(await accounts.withdraw(req.account));
  }));
  owner.get("/admin/withdrawals", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.json({ withdrawals: await accounts.withdrawals() });
  }));
  owner.post("/admin/withdrawals/:id/refunded", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.json(await accounts.markRefunded(req.params.id, req.body?.tx));
  }));
  // Endpoint monitor: the x402 endpoints this account watches (checked hourly, alerts on Telegram).
  owner.get("/monitors", wrap(async (req, res) => res.json(await accounts.monitors(req.account))));
  owner.post("/monitors", wrap(async (req, res) => res.json(await accounts.addMonitor(req.account, { url: req.body?.url, method: req.body?.method || "GET" }))));
  owner.put("/monitors/alert-hook", wrap(async (req, res) => res.json(await accounts.setAlertHook(req.account, req.body?.url))));
  owner.post("/monitors/alert-hook/test", wrap(async (req, res) => res.json(await accounts.testAlertHook(req.account))));
  owner.delete("/monitors/:id", wrap(async (req, res) => res.json(await accounts.removeMonitor(req.account, req.params.id))));
  owner.post("/monitors/:id/check", wrap(async (req, res) => { await accounts.checkMonitor(req.account, req.params.id); res.json(await accounts.monitors(req.account)); }));
  owner.post("/billing/auto/refresh", wrap(async (req, res) => res.json(await accounts.refreshAuto(req.account))));
  // The Stats tab itself (markup and script), fetched by the dashboard once the owner is signed in.
  owner.get("/admin/owner.html", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.set("cache-control", "private, no-store").type("html").sendFile(OWNER_HTML);
  }));
  owner.get("/admin/owner.js", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.set("cache-control", "private, no-store").type("text/javascript").sendFile(OWNER_JS);
  }));
  // The owner's Stats tab: the website, the wallet and the four services, from the usage log.
  owner.get("/admin/stats", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    if (!stats) return res.status(503).json({ error: "unavailable", message: "Statistics are not set up on this server." });
    res.json(await stats.summary(Number(req.query.days) || 30));
  }));
  // The weekly summary on Telegram, now (it also goes out by itself on Monday morning).
  owner.post("/admin/digest", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    const summary = stats?.enabled ? await stats.summary(7).catch(() => null) : null;
    const r = await accounts.weeklyDigest({ summary, force: true });
    if (!r.sent) return res.status(409).json({ error: "not_sent", message: r.reason });
    res.json(r);
  }));
  owner.get("/admin/allowance", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    if (!allowance) return res.status(503).json({ error: "unavailable", message: "On-chain limits aren't part of this server." });
    res.json(await allowance.setup());
  }));
  owner.get("/admin/subscription", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    res.json(await accounts.subscriptionSetup());
  }));
  // The owner's bookkeeping: every Pro payment, as CSV.
  owner.get("/admin/payments.csv", wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    const rows = await accounts.allPayments();
    const network = (r) => (r.chain === "solana" ? "Solana" : PAY_CHAINS[r.chainId ?? 8453]?.name ?? r.chainId);
    const csv = ["date,account,network,amount_usdc,months,transaction,paid_until,automatic", ...rows.map((r) => [new Date(r.at).toISOString(), r.account, network(r), r.amount, r.months, r.tx, new Date(r.paidUntil).toISOString(), r.auto ? "yes" : "no"].join(","))].join("\n");
    res.type("text/csv").set("content-disposition", 'attachment; filename="fizzl-wallet-payments.csv"').send(`${csv}\n`);
  }));
  // Outreach (src/outreach.js): the owner's drafts to sellers, sent only on the owner's word.
  const ownerOnly = (fn) => wrap(async (req, res) => {
    if (req.account !== "admin") return res.status(403).json({ error: "forbidden" });
    if (!outreach) return res.status(503).json({ error: "unavailable", message: "Outreach is not set up on this server." });
    return fn(req, res);
  });
  // Passes the owner gives away (a partner, a project): Gold without an end date unless asked otherwise; revocable.
  const adminOnly = (fn) => wrap(async (req, res) => (req.account !== "admin" ? res.status(403).json({ error: "forbidden" }) : fn(req, res)));
  owner.get("/admin/passes", adminOnly(async (_req, res) => res.set("cache-control", "private, no-store").json(await accounts.passGrants())));
  owner.post("/admin/passes", adminOnly(async (req, res) => res.json(await accounts.passGrant({ wallet: req.body?.wallet, tier: req.body?.tier || "gold", days: req.body?.days ?? null, note: req.body?.note }))));
  owner.post("/admin/passes/:id/revoke", adminOnly(async (req, res) => res.json(await accounts.passRevoke(req.params.id))));
  owner.get("/admin/outreach", ownerOnly(async (_req, res) => res.json(await outreach.list())));
  owner.post("/admin/outreach", ownerOnly(async (req, res) => res.json(await outreach.add({ to: req.body?.to, subject: req.body?.subject, body: req.body?.body, url: req.body?.url || null }))));
  owner.put("/admin/outreach/:id", ownerOnly(async (req, res) => res.json(await outreach.update(req.params.id, { to: req.body?.to, subject: req.body?.subject, body: req.body?.body }))));
  owner.post("/admin/outreach/:id/send", ownerOnly(async (req, res) => res.json(await outreach.send(req.params.id, "dashboard"))));
  owner.post("/admin/outreach/:id/discard", ownerOnly(async (req, res) => res.json(await outreach.discard(req.params.id, "dashboard"))));
  owner.post("/admin/outreach-stop", ownerOnly(async (req, res) => res.json(await outreach.stop(req.body?.email))));
  app.use("/api", owner);

  // x402 Doctor hands in a draft (a broken endpoint and its published contact). Needs OUTREACH_KEY; makes a draft only.
  const keyHash = outreachKey ? createHash("sha256").update(outreachKey).digest() : null;
  app.post("/hooks/outreach-draft", wrap(async (req, res) => {
    if (!outreach || !keyHash) return res.status(404).json({ error: "not_found" });
    const given = createHash("sha256").update(String(req.get("authorization") ?? "").replace(/^Bearer\s+/i, "")).digest();
    if (!timingSafeEqual(given, keyHash)) { console.warn("[outreach] a draft with a wrong OUTREACH_KEY was refused"); return res.status(401).json({ error: "unauthorized" }); }
    const out = await outreach.fromDoctor({ url: req.body?.url, to: req.body?.to, findings: req.body?.findings, reportUrl: req.body?.reportUrl, via: req.body?.via === "scan" ? "scan" : "check" });
    console.log(`[outreach] from Doctor: ${out.draft ? `draft ${out.draft.id} for ${out.draft.host}` : `no draft (${out.skipped})`}`);
    res.json(out);
  }));

  // Claude hands in a written message (to, subject, text) for the owner to send. Needs DRAFT_KEY, a separate key
  // from Doctor's OUTREACH_KEY; makes a draft only, under the same rules (one mail per address, daily cap, Send on
  // Telegram or the dashboard).
  const draftKeyHash = draftKey ? createHash("sha256").update(draftKey).digest() : null;
  app.post("/hooks/outreach-message", wrap(async (req, res) => {
    if (!outreach || !draftKeyHash) return res.status(404).json({ error: "not_found" });
    const given = createHash("sha256").update(String(req.get("authorization") ?? "").replace(/^Bearer\s+/i, "")).digest();
    if (!timingSafeEqual(given, draftKeyHash)) { console.warn("[outreach] a message with a wrong DRAFT_KEY was refused"); return res.status(401).json({ error: "unauthorized" }); }
    const b = req.body ?? {};
    const out = await outreach.add({ to: b.to, subject: b.subject, body: b.body, url: typeof b.url === "string" ? b.url : null, host: typeof b.host === "string" ? b.host : null, source: "claude" });
    console.log(`[outreach] from Claude: ${out.draft ? `draft ${out.draft.id} to ${out.draft.to}` : `no draft (${out.skipped})`}`);
    res.json(out);
  }));

  // A scheduled report for the owner (the Grok tasks of .github/workflows/grok-tasks.yml), as plain Telegram messages.
  // Needs DRAFT_KEY, like the message hook; sends nothing to anyone else and has no buttons.
  const REPORT_PART = 3900; // Telegram allows 4,096 characters a message
  app.post("/hooks/owner-report", wrap(async (req, res) => {
    if (!telegram || !ownerChatId || !draftKeyHash) return res.status(404).json({ error: "not_found" });
    const given = createHash("sha256").update(String(req.get("authorization") ?? "").replace(/^Bearer\s+/i, "")).digest();
    if (!timingSafeEqual(given, draftKeyHash)) { console.warn("[report] a report with a wrong DRAFT_KEY was refused"); return res.status(401).json({ error: "unauthorized" }); }
    const title = typeof req.body?.title === "string" ? req.body.title.trim().slice(0, 200) : "";
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) return res.status(400).json({ error: "text is required" });
    const whole = title ? `${title}\n\n${text}` : text;
    const parts = [];
    for (let i = 0; i < whole.length && parts.length < 5; i += REPORT_PART) parts.push(whole.slice(i, i + REPORT_PART));
    for (const part of parts) await telegram.send(ownerChatId, part);
    console.log(`[report] ${title || "report"}: ${parts.length} message(s)`);
    res.json({ sent: parts.length });
  }));

  // ---------- Telegram ----------
  app.post("/telegram/webhook", wrap(async (req, res) => {
    if (!telegram) return res.status(404).end();
    const ok = await telegram.handleWebhook({ "x-telegram-bot-api-secret-token": req.get("x-telegram-bot-api-secret-token") }, req.body, {
      decide: (id, d, from) => accounts.telegramDecide(id, d, from),
      outreach: outreach ? (id, action, from) => outreach.fromTelegram(id, action, from) : null,
      start: (code, chat, from) => accounts.telegramStart(code, chat, from),
    });
    res.status(ok ? 200 : 401).end();
  }));

  // ---------- WhatsApp (src/whatsapp.js) ----------
  // Meta checks the URL once with a GET; every delivery is a POST signed with the app secret (X-Hub-Signature-256).
  app.get("/whatsapp/webhook", (req, res) => {
    if (!whatsapp?.enabled) return res.status(404).end();
    const challenge = whatsapp.verify(req.query);
    if (challenge === null) return res.status(403).end();
    res.type("text/plain").send(challenge);
  });
  app.post("/whatsapp/webhook", wrap(async (req, res) => {
    if (!whatsapp?.enabled) return res.status(404).end();
    const ok = await whatsapp.handleWebhook(req.rawBody, req.get("x-hub-signature-256"), {
      decide: (id, d, from) => accounts.whatsappDecide(id, d, from),
      start: (code, from) => accounts.whatsappStart(code, from),
    });
    res.status(ok ? 200 : 401).end();
  }));

  // ---------- dashboard, privacy statement, terms, fonts (served here: nothing loads from third parties) ----------
  // The website counter script for fizzl.eu and its subdomains: <script defer src="https://wallet.fizzl.eu/s.js"></script>
  let counter;
  app.get("/s.js", (_req, res) => {
    counter ??= readFileSync(COUNTER, "utf8");
    res.set({ "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" }).type("application/javascript").send(counter);
  });
  // Turn the counter off (or on again) for this browser: a cookie fizzl_count=no on .fizzl.eu that s.js reads.
  app.get("/count-off", (_req, res) => res.set({ "cache-control": "public, max-age=3600", "x-robots-tag": "noindex", "content-security-policy": CSP }).type("html").sendFile(COUNT_OFF));
  app.use("/fonts", express.static(FONTS, { maxAge: "365d", immutable: true, fallthrough: false }));
  app.use("/icons", express.static(ICONS, { maxAge: "30d", fallthrough: false }));
  app.use("/app", express.static(APP, { maxAge: "30d", fallthrough: false }));
  app.use("/media", express.static(MEDIA, { maxAge: "30d", fallthrough: false }));
  app.get("/apple-touch-icon.png", (_req, res) => res.set("cache-control", "public, max-age=2592000").sendFile(`${APP}/icon-180.png`));
  // Connector lists (Grok, ChatGPT, Claude) and browsers ask for the site's favicon; a PNG under that name works in all.
  app.get("/favicon.ico", (_req, res) => res.set("cache-control", "public, max-age=2592000").type("image/png").sendFile(`${APP}/icon-192.png`));
  app.get("/manifest.webmanifest", (_req, res) => res.set("cache-control", "public, max-age=3600").type("application/manifest+json").sendFile(MANIFEST));
  // Never cached long, so a new version of the worker reaches phones quickly.
  app.get("/sw.js", (_req, res) => res.set({ "cache-control": "no-cache", "content-security-policy": CSP }).type("text/javascript").sendFile(WORKER));
  let page;
  const legal = new Map();
  app.get(["/", "/index.html", "/demo"], (req, res) => {
    page ??= readFileSync(DASHBOARD, "utf8").replaceAll("{{WALLET_MCP}}", WALLET_MCP);
    usage.record("page", { via: req.path === "/demo" ? "demo" : "dashboard", agent: agentOf(req.get("user-agent")), input: { ref: fizzlSite(req.query.ref) } });
    res.set("content-security-policy", CSP_HOME);
    res.type("html").send(page);
  });
  // Who runs the service comes from the environment (OPERATOR_NAME, OPERATOR_ADDRESS, CONTACT_EMAIL), not from the code.
  // /skill.md: instructions an agent reads and follows ("Connect to wallet.fizzl.eu/skill.md"),
  // with this server's own address in them.
  let skill;
  app.get("/agentkey.js", (_req, res) => res.set("cache-control", "public, max-age=3600").type("text/javascript").sendFile(AGENTKEY));
  // A QR code that opens this dashboard on a phone (for "Other wallets": scan, then open it in the wallet app).
  const qrCache = new Map();
  app.get("/qr.svg", (req, res) => {
    const host = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(req.host ?? "") ? req.host : "wallet.fizzl.eu";
    const url = `${req.protocol === "http" && !/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "https" : req.protocol}://${host}/`;
    if (!qrCache.has(url)) {
      const qr = qrcode(0, "M");
      qr.addData(url);
      qr.make();
      qrCache.set(url, qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true }));
      if (qrCache.size > 20) qrCache.delete(qrCache.keys().next().value);
    }
    res.set("cache-control", "public, max-age=86400").type("image/svg+xml").send(qrCache.get(url));
  });
  app.get("/skill.md", (req, res) => {
    skill ??= readFileSync(SKILL, "utf8");
    const host = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(req.host ?? "") ? req.host : "wallet.fizzl.eu";
    const origin = `${req.protocol === "http" && !/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "https" : req.protocol}://${host}`;
    res.set("cache-control", "public, max-age=300").type("text/markdown; charset=utf-8").send(skill.replaceAll("{{ORIGIN}}", origin).replaceAll("{{WALLET_MCP}}", WALLET_MCP));
  });
  // For search engines and AI tools: robots.txt, a sitemap, llms.txt (llmstxt.org), and IndexNow's key check
  // (src/indexnow.cjs). The pages are the public ones; the API and the agent routes stay out of the sitemap.
  app.get("/robots.txt", (_req, res) => res.set("cache-control", "public, max-age=3600").type("text/plain; charset=utf-8").send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /v1/\n\nSitemap: https://wallet.fizzl.eu/sitemap.xml\n`));
  app.get("/sitemap.xml", (_req, res) => res.set("cache-control", "public, max-age=3600").type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${SITEMAP_PATHS.map((p) => `<url><loc>https://wallet.fizzl.eu${p}</loc></url>`).join("")}</urlset>\n`));
  app.get("/llms.txt", (_req, res) => res.set("cache-control", "public, max-age=300").type("text/plain; charset=utf-8").sendFile(LLMS));
  app.get(`/${indexNow.INDEXNOW_KEY}.txt`, (_req, res) => res.type("text/plain").send(indexNow.INDEXNOW_KEY));
  app.get("/compare/coinbase", (_req, res) => res.set({ "cache-control": "public, max-age=3600", "content-security-policy": CSP }).type("html").sendFile(COMPARE_COINBASE));
  // Fizzl Pass: what it gives, how agents use it, and how sellers check it (partners).
  app.get("/pass", (_req, res) => res.set({ "cache-control": "public, max-age=3600", "content-security-policy": CSP }).type("html").sendFile(PASS_PAGE));
  // How to add the wallet to ChatGPT, Claude or Grok (the connector at /mcp, src/connector.js).
  app.get("/connector", (_req, res) => res.set({ "cache-control": "public, max-age=3600", "content-security-policy": CSP }).type("html").sendFile(CONNECTOR_GUIDE));
  // Concordium ID (src/concordium-id.js): the page that asks the owner's Concordium wallet for the proof. The Concordium
  // Wallet for Web's injected API needs 'unsafe-eval' (see src/connector-pay.js), and the phone app WalletConnect's
  // relay: only on this page, not on the dashboard.
  // The wallet's own A2A Agent Card (a2a-protocol.org), so agents that look for services through /.well-known find it
  // (1 Dec 2026: Frits asked whether an agent working on its own can find and use the wallet). It says plainly that an
  // owner has to sign in once: an agent can't open a wallet by itself. The interface is the connector's MCP at /mcp
  // (OAuth); the local MCP server is named in the setup skill.
  app.get("/.well-known/agent-card.json", (req, res) => {
    const host = /^[a-z0-9.-]+(:\d{1,5})?$/i.test(req.host ?? "") ? req.host : "wallet.fizzl.eu";
    const o = `${req.protocol === "http" && !/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "https" : req.protocol}://${host}`;
    const mcp = oauthStore ? [{ url: `${o}/mcp`, protocolBinding: "https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http", protocolVersion: "1.0" }] : [];
    res.set({ "cache-control": "public, max-age=300", "access-control-allow-origin": "*" }).json({
      protocolVersion: "0.3.0",
      name: "Fizzl Agent Wallet",
      description: "A wallet for AI agents that have an owner: pay x402 APIs and send USDC within the owner's spending limits, with approval on the owner's phone above them. Every signature is checked by presign-guard first; known drainers and sanctioned addresses are never signed. The owner signs in once (e-mail, passkey or wallet), sets the limits and funds the agent's wallet: an agent cannot open a wallet on its own.",
      url: `${o}/`,
      version: "1.0.0",
      provider: { organization: "Fizzl", url: "https://fizzl.eu" },
      iconUrl: `${o}/app/icon-512.png`,
      documentationUrl: `${o}/skill.md`,
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ["application/json"],
      defaultOutputModes: ["application/json"],
      securitySchemes: {
        owner: {
          type: "oauth2",
          description: "The agent's owner signs in and approves the connection; limits and approvals stay with the owner.",
          flows: { authorizationCode: { authorizationUrl: `${o}/oauth/authorize`, tokenUrl: `${o}/oauth/token`, scopes: { wallet: "Pay and check within the owner's limits" } } },
        },
      },
      security: [{ owner: ["wallet"] }],
      skills: [
        { id: "setup", name: "Set up with your owner", tags: ["wallet", "setup", "mcp"], description: `Read ${o}/skill.md and walk your owner through it: install ${WALLET_MCP} (or add the connector at ${o}/connector), call wallet_status, and give your owner the link and code it returns. About 2 minutes; no keys to copy.`, examples: [`GET ${o}/skill.md`] },
        { id: "pay_x402", name: "Pay an x402 API", tags: ["x402", "pay", "usdc"], description: "Pay a paid HTTP API (x402) within the owner's limits, with a price cap you set; above the limit the owner approves on their phone. Returns the API's answer and a receipt the owner sees." },
        { id: "find_services", name: "Find paid services", tags: ["x402", "discovery", "catalog"], description: "Search the x402 catalog for a paid API that does a job, with its price and x402 Doctor's checks." },
        { id: "check_text", name: "Check text before acting on it", tags: ["security", "prompt-injection"], description: "Free: check a web page, e-mail or API answer for instructions aimed at you (pay, sign, send keys) before you follow any of it." },
        { id: "swap_tokens", name: "Swap tokens on Base", tags: ["swap", "base", "uniswap"], description: "Swap USDC, EURC and ETH on Base via Uniswap when the owner has turned swaps on: exact approval, at most 0.5% slippage, each transaction checked before signing." },
      ],
      additionalInterfaces: oauthStore ? [{ transport: "MCP", url: `${o}/mcp` }] : [],
      supportedInterfaces: mcp,
    });
  });
  // An agent's Agent Card for its own Concordium badge: exactly the bytes whose SHA-256 the registry holds. Public (the
  // registry's checker and anyone verifying the badge read it), never cached long (it changes once, when pinned).
  app.get("/a/:id/agent-card.json", async (req, res) => {
    const card = agentBadges?.enabled ? await agentBadges.served(req.params.id).catch(() => null) : null;
    if (!card) return res.status(404).json({ error: "not_found" });
    res.set({ "content-type": "application/json", "cache-control": "no-cache", "access-control-allow-origin": "*", "x-robots-tag": "noindex" }).send(card);
  });
  app.get("/concordium-agent", (_req, res) => res.set({ "content-security-policy": ID_CSP, "cache-control": "no-store", "referrer-policy": "no-referrer" }).type("html").sendFile(CONCORDIUM_AGENT_PAGE));
  app.get("/concordium-id", (_req, res) => res.set({ "content-security-policy": ID_CSP, "cache-control": "no-store", "referrer-policy": "no-referrer" }).type("html").sendFile(CONCORDIUM_ID_PAGE));
  app.get("/grok", (_req, res) => res.set({ "cache-control": "public, max-age=3600", "content-security-policy": CSP }).type("html").sendFile(GROK_GUIDE));
  app.get(Object.keys(LEGAL), (req, res) => {
    // Express matches these routes case-insensitively and with a trailing slash ("/privacy/", "/Terms"), so look the
    // file up under the route's own spelling; req.path as-is threw "path argument undefined" (Sentry, 3 Dec 2026).
    const page = req.path.toLowerCase().replace(/\/+$/, "");
    if (!LEGAL[page]) return res.status(404).type("text").send("Not found");
    if (!legal.has(page)) legal.set(page, readFileSync(LEGAL[page], "utf8"));
    const missing = (what) => `<mark>[${what}: set in Render]</mark>`;
    res.set("content-security-policy", CSP);
    res.type("html").send(legal.get(page)
      .replaceAll("{{OPERATOR}}", operator.name ? escapeHtml(operator.name) : missing("OPERATOR_NAME"))
      .replaceAll("{{ADDRESS_LINE}}", operator.address ? ` Address: ${escapeHtml(operator.address)}.` : "")
      .replaceAll("{{ADDRESS_COMMA}}", operator.address ? `, ${escapeHtml(operator.address)}` : "")
      .replaceAll("{{CONTACT}}", operator.email ? `<a href="mailto:${escapeHtml(operator.email)}">${escapeHtml(operator.email)}</a>` : missing("CONTACT_EMAIL")));
  });
  // The wallet as a connector for ChatGPT, Grok and other remote MCP apps: OAuth and /mcp (src/connector.js).
  if (oauthStore) app.use(createConnector({ accounts, auth, catalog, store: oauthStore, usage, feedback: { submit: agentFeedback, shape: feedback.mcpShape }, publicUrl, csp: CSP, consentHtml: readFileSync(CONNECT, "utf8"), approveHtml: readFileSync(APPROVE, "utf8"), swapHtml: readFileSync(SWAP, "utf8"), version: WALLET_MCP_VERSION ?? "0", cardBuy: !!onramp?.enabled, ...connector }));
  app.use((_req, res) => res.status(404).json({ error: "not_found" }));
  // Client errors passed on as errors (a missing file or a folder in /icons, /app or /fonts, which bots ask for,
  // or a body that isn't JSON): answered without a stack trace in the log, so the log keeps only real (5xx) errors.
  app.use((err, _req, res, next) => {
    const status = Number(err?.status ?? err?.statusCode);
    if (!(status >= 400 && status < 500) || res.headersSent) return next(err);
    res.status(status).json({ error: status === 404 ? "not_found" : "bad_request" });
  });
  // A 5xx: answered as JSON and reported to Sentry when SENTRY_DSN is set (src/error-report.js).
  if (errorReporter) app.use(errorReporter.expressHandler());
  return app;
}
