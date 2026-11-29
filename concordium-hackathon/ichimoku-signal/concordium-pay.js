// The signal alert paid on Concordium mainnet: x402's exact scheme there (specs/schemes/exact/scheme_exact_concordium.md),
// in USDR (StablR USD, a protocol-level token with 6 decimals; any account can pay and be paid), settled by our
// Concordium x402 facilitator (Fizzl13/x402-examples, concordium-facilitator), which pays the fee as sponsor and checks
// who is paid before it signs. The buyer needs USDR and no CCD. The same option and facilitator as x402 Doctor's.
//
// Two ways to pay it:
// - an agent with a Concordium x402 client: the exact scheme (it signs, the facilitator sponsors and submits);
// - a person in a browser, at GET /alert/concordium (the page below): sponsor first. The page asks the facilitator
//   to prepare the transfer (POST /concordium/prepare here, passed on to the facilitator's /prepare, which answers
//   no cross-origin request), the Concordium Wallet for Web or the Concordium app on a phone
//   (WalletConnect) signs and sends it, and the page pays GET /alert with { submittedTransaction: { hash, ticket } },
//   which the facilitator checks on chain. Then the page shows the same alert page as the other wallets get.
//
// Environment (all off unless set):
//   CONCORDIUM_PAY_TO           the mainnet account paid (Frits's: 45R4…, the owner of x402 Doctor's agent #5120)
//   CONCORDIUM_FACILITATOR_URL  the mainnet facilitator (its /supported names the sponsor in extra.feePayer and the
//                               sponsor-first endpoint in extra.prepare)
//   CONCORDIUM_ASSET            the token id paid (default USDR)
//   WALLETCONNECT_PROJECT_ID    a Reown project id with this site in its allowed domains: adds the "Concordium app on
//                               a phone" button to the page (without it only the browser wallet)
// Only routes of $0.05 and up are offered on Concordium: the sponsor pays a fee of about a cent per payment.
const fs = require("fs");
const path = require("path");
const { HTTPFacilitatorClient } = require("@x402/core/server");

const CONCORDIUM_MAINNET = "ccd:9dd9ca4d19e9393877d2c44b70f89acb";
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const MIN_USD = 0.05;

// "$0.05" → "50000" (6 decimals), exactly.
function atomic6(price) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(String(price).trim());
  if (!m) throw new Error(`unsupported price ${price}`);
  return (BigInt(m[1]) * 1000000n + BigInt((m[2] || "").padEnd(6, "0"))).toString();
}
const usd = (price) => Number(String(price).replace(/^\$/, ""));

function concordiumPayTo(env = process.env) {
  const payTo = (env.CONCORDIUM_PAY_TO || "").trim();
  return ACCOUNT_RE.test(payTo) && (env.CONCORDIUM_FACILITATOR_URL || "").trim() ? payTo : null;
}

// CONCORDIUM_TOKEN=off: no token option on Concordium, CCD only (concordium-ccd.js puts the CCD option in its place, with
// CONCORDIUM_CCD=on). For when the token's issuer is in trouble: StablR's USDR lost its dollar peg after the May 2026
// exploit and minting and redemption stayed suspended (28 Nov 2026); no other stablecoin on Concordium mainnet had supply
// yet (EURQ only on testnet). The option is still built, marked, so the CCD option can take its dollar price.
const TOKEN_OFF = Symbol.for("fizzl.concordium-token-off");
const tokenOff = (env = process.env) => String(env.CONCORDIUM_TOKEN || "").trim().toLowerCase() === "off";
const withoutOffTokens = (accepts) => (Array.isArray(accepts) ? accepts.filter((a) => !(a && a[TOKEN_OFF])) : accepts);

// The Concordium option for a route at `price`, or none (not configured, or a route under $0.05).
function concordiumAccept(price, env = process.env) {
  const payTo = concordiumPayTo(env);
  if (!payTo || !(usd(price) >= MIN_USD)) return [];
  const asset = (env.CONCORDIUM_ASSET || "USDR").trim();
  const option = { scheme: "exact", price: { amount: atomic6(price), asset, extra: { decimals: 6 } }, network: CONCORDIUM_MAINNET, payTo, maxTimeoutSeconds: 120 };
  if (tokenOff(env)) option[TOKEN_OFF] = true;
  return [option];
}

// The facilitator, for Concordium mainnet only (the caller wraps it in onlyNetworks).
function concordiumFacilitatorClient(env = process.env) {
  return concordiumPayTo(env) ? new HTTPFacilitatorClient({ url: env.CONCORDIUM_FACILITATOR_URL.trim().replace(/\/+$/, "") }) : null;
}

// The resource-server side of the scheme: the price is always an asset amount (above); the sponsor and the sponsor-first
// endpoint come from the facilitator's /supported (kinds[].extra.feePayer, kinds[].extra.prepare).
class ExactConcordiumScheme {
  constructor() {
    this.scheme = "exact";
    this.defaultAssetTransferMethod = "default";
    this.paymentFlows = { default: { supported: ["authorization", "upfront"], default: "authorization" } };
  }
  getAssetDecimals() { return 6; }
  async parsePrice(price, network) {
    if (price && typeof price === "object" && "amount" in price && price.asset) return { amount: String(price.amount), asset: price.asset, extra: price.extra || {} };
    throw new Error(`Concordium options need an asset amount (${network})`);
  }
  enhancePaymentRequirements(requirements, supportedKind) {
    const feePayer = supportedKind && supportedKind.extra && supportedKind.extra.feePayer;
    const prepare = supportedKind && supportedKind.extra && supportedKind.extra.prepare;
    return Promise.resolve({
      ...requirements,
      extra: {
        ...(requirements.extra || {}),
        ...(typeof feePayer === "string" && ACCOUNT_RE.test(feePayer) ? { feePayer } : {}),
        ...(typeof prepare === "string" && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[\w./-]*$/.test(prepare) && prepare.length < 200 ? { prepare } : {}),
      },
    });
  }
}

// The browser page and the two client bundles it loads (built for x402-examples' Agent Wallet: the Concordium SDK with
// a phone-transaction helper, and the WalletConnect sign client with a QR maker).
const PUBLIC = path.join(__dirname, "public", "concordium");
const read = (f) => fs.readFileSync(path.join(PUBLIC, f));
let files = null;
const load = () => (files ||= { page: read("pay.html").toString("utf8"), sdk: read("concordium.js"), wc: read("concordium-wc.js") });

// GET /alert/concordium?pair=…&interval=…&on=… (validated before, like GET /alert), /concordium/sdk.js,
// /concordium/wc.js and POST /concordium/prepare. The page's text is plain; the query values only reach it
// JSON-encoded inside <script>. `fetchImpl` is for tests. `ccd` (concordium-ccd.js): with CCD on, the page pays CCD when
// the account holds too little of the token.
function concordiumPage({ env = process.env, price = "$0.05", fetchImpl = fetch, ccd = null } = {}) {
  const amount = String(price).replace(/^\$/, ""); // shown as "0.05 USDR"
  const token = () => (env.CONCORDIUM_ASSET || "USDR").trim();
  const withCcd = () => Boolean(ccd && ccd.enabled);
  const ccdOnly = () => tokenOff(env) && withCcd(); // CONCORDIUM_TOKEN=off: the page offers CCD alone
  const on = () => Boolean(concordiumPayTo(env));
  const wcId = /^[0-9a-f]{32}$/.test(String(env.WALLETCONNECT_PROJECT_ID || "").trim()) ? env.WALLETCONNECT_PROJECT_ID.trim() : "";
  const js = (v) => JSON.stringify(v).replace(/</g, "\\u003c");
  return {
    enabled: on,
    page(req, res) {
      if (!on() || (tokenOff(env) && !withCcd())) return res.status(404).json({ error: "paying on Concordium is not switched on here" });
      const w = res.locals.watch || {};
      const query = new URLSearchParams({ pair: req.query.pair, interval: String(req.query.interval || "1h"), on: String(req.query.on || "any") }).toString();
      const html = load().page
        .split("__CONFIG__").join(js({ alert: `/alert?${query}`, walletConnect: wcId, price: amount }))
        .split("__PRICE_LABEL__").join(ccdOnly() ? `$${amount} in CCD` : withCcd() ? `$${amount} in ${token()} or CCD` : `${amount} ${token()}`)
        .split("__PAY_IN__").join(ccdOnly() ? "CCD" : withCcd() ? `${token()} or CCD` : token() === "USDR" ? "USDR (StablR's US dollar)" : token())
        .split("__NEED__").join(ccdOnly() ? "CCD" : withCcd() ? `${token()} or CCD` : token())
        .split("__PAIR__").join(String(w.pair || req.query.pair).replace(/[^A-Za-z0-9._-]/g, ""))
        .split("__INTERVAL__").join(String(w.interval || req.query.interval || "1h").replace(/[^0-9a-z]/g, ""))
        .split("__PRICE__").join(amount);
      res.set({ "cache-control": "no-store", "x-robots-tag": "noindex" }).type("html").send(html);
    },
    sdk(_req, res) { res.set("cache-control", "public, max-age=3600").type("text/javascript").send(load().sdk); },
    wc(_req, res) { res.set("cache-control", "public, max-age=3600").type("text/javascript").send(load().wc); },
    // The facilitator's /prepare, for the page: only for this alert's own payment (this network, payee, asset and
    // price), so nobody can have our facilitator sponsor another transfer through this route.
    async prepare(req, res) {
      const b = req.body || {};
      const r = b.paymentRequirements || {};
      const [mine] = concordiumAccept(price, env);
      if (!mine) return res.status(404).json({ error: "paying on Concordium is not switched on here" });
      // The token option, or the CCD option at the chain's rate right now.
      if (tokenOff(env) && String(r.asset).toUpperCase() !== "CCD") return res.status(400).json({ error: "invalid_payment_requirements", message: "only CCD is taken on Concordium here" });
      const want = String(r.asset).toUpperCase() === "CCD" && withCcd() ? await ccd.priceFor(usd(price)) : mine.price;
      if (!want || r.network !== mine.network || r.payTo !== mine.payTo || String(r.amount) !== want.amount || r.asset !== want.asset || r.scheme !== "exact") return res.status(400).json({ error: "invalid_payment_requirements", message: "only the signal alert's own payment can be prepared here" });
      if (!ACCOUNT_RE.test(String(b.sender || ""))) return res.status(400).json({ error: "invalid_payload", message: "sender must be a Concordium account address" });
      try {
        const out = await fetchImpl(`${env.CONCORDIUM_FACILITATOR_URL.trim().replace(/\/+$/, "")}/prepare`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ paymentRequirements: r, sender: b.sender, ...(typeof b.resource === "string" ? { resource: b.resource.slice(0, 300) } : {}) }),
          signal: AbortSignal.timeout(15000),
        });
        const text = await out.text();
        res.status(out.status).type("application/json").set("cache-control", "no-store").send(text);
      } catch (err) {
        res.status(502).json({ error: "facilitator_unavailable", message: "the payment could not be prepared right now; nothing was paid" });
      }
    },
  };
}

module.exports = { CONCORDIUM_MAINNET, MIN_USD, atomic6, concordiumPayTo, concordiumAccept, concordiumFacilitatorClient, ExactConcordiumScheme, concordiumPage, TOKEN_OFF, tokenOff, withoutOffTokens };
