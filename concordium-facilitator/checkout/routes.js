// Fizzl Checkout's routes (checkout/checkout.js says what it is). On this facilitator's own network only:
//   GET  /checkout                     the seller's app (a PWA): make a pay link and its QR code, see what was paid
//   POST /checkout/new {title, payTo, price, currency, facts}   a signed pay link: { id, url }
//   GET  /checkout/payments?id=        payments this facilitator sponsored to the link's account (read from the chain)
//   GET  /checkout/request?id=&account=  what the buyer's wallet proves: { challenge, statements, facts }
//   GET  /checkout/fizzl-pay           Fizzl Pay tried with CCD: pay an x402 API on Base from the Concordium app
//   GET  /c/<id>                       the pay link: the pay page for a person (a browser asking for HTML), else
//                                      x402 (402 with the payment requirements; 200 once paid, for agents and the page)
// The pay page pays with the sponsor-first flow (POST /prepare, the wallet sends the transaction the sponsor signed)
// and then asks /c/<id> again with the payment, like any x402 client. Nothing is stored.
import fs from 'node:fs';
import { buyerChallengeFor, buyerProofPage, buyerRequirementsInfo, paymentError, BUYER_PROOF_EXTENSION, BUYER_REQUIREMENTS_EXTENSION, VERIFIER_RETRY_AFTER_SECONDS } from '../src/proof.js';
import { TRY_AGAIN } from '../src/scheme.js';
import { authorizationOf } from '../src/approval.js';
import { sponsoredPayment, WALLET_PROXY } from '../src/history.js';
import { createRouteLimits, tooMany } from '../src/limits.js';
import { dress } from '../src/site.js';
import { CheckoutError, FACT_WORDS, amountsFor, createRate, normalise, readCheckout, requirementsFor, signCheckout, statementsFor, tokenText, TOKEN_ID_RE } from './checkout.js';

const file = (name) => fs.readFileSync(new URL(name, import.meta.url));
const PAGE = dress(file('./page.html').toString('utf8'));
// Fizzl Pay's "Try it" page (30 Nov 2026): a person pays a Fizzl Pay quote in CCD from the Concordium app.
const FIZZL_PAY_PAGE = dress(file('./fizzl-pay.html').toString('utf8'));
const FIZZL_PAY_EXAMPLES = [['BTC signal', 'BTC-USDT'], ['ETH signal', 'ETH-USDT'], ['SOL signal', 'SOL-USDT'], ['XRP signal', 'XRP-USDT']]
  .map(([label, pair]) => ({ label, url: `https://ichimoku-signal.fizzl.eu/signal/${pair}` }));
const ASSETS = {
  '/checkout/sw.js': ['text/javascript; charset=utf-8', file('./sw.js')],
  '/checkout/manifest.webmanifest': ['application/manifest+json', file('./manifest.webmanifest')],
  '/checkout/icon.svg': ['image/svg+xml', file('./icon.svg')],
  '/checkout/icon-192.png': ['image/png', file('./icon-192.png')],
  '/checkout/icon-512.png': ['image/png', file('./icon-512.png')],
  // The Concordium SDK for the browser and the WalletConnect client (with a QR encoder), as the mandate page uses them.
  '/checkout/concordium.js': ['text/javascript; charset=utf-8', file('../mandate/concordium.js')],
  '/checkout/concordium-wc.js': ['text/javascript; charset=utf-8', file('../mandate/concordium-wc.js')],
};
const NAME = { 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'mainnet', 'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'testnet' };
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const HTML_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'", 'referrer-policy': 'no-referrer' };

const send = (res, status, body, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }); res.end(JSON.stringify(body)); };
const readJson = (req, max = 16_000) => new Promise((resolve, reject) => {
  let n = 0; const parts = [];
  req.on('data', (c) => { n += c.length; if (n > max) { reject(new CheckoutError('too large', 413)); req.destroy(); } else parts.push(c); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { reject(new CheckoutError('not JSON')); } });
  req.on('error', reject);
});
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ccdText = (micro) => (Number(micro) / 1e6).toLocaleString('en', { maximumFractionDigits: 6 });
const eurText = (cents) => `€${(cents / 100).toFixed(2)}`;

// settle: the app's settleOne (src/app.js); node: this network's node; secret: CHECKOUT_SECRET; walletConnect: a Reown
// project id for the Concordium app; rate: createRate() (euro prices); proxy: the wallet proxy for the seller's list.
export function createCheckoutRoutes({ settle, network, sponsor, node, secret, publicUrl = null, walletConnect = '', fizzlPayUrl = 'https://buy.fizzl.eu/v1/pay', rememberDays = null, rate = null, proxy = WALLET_PROXY[network], fetchImpl = globalThis.fetch, limits = createRouteLimits(), now = () => Date.now() }) {
  if (!secret || String(secret).length < 16) throw new Error('CHECKOUT_SECRET: at least 16 characters');
  const net = NAME[network];
  const prices = rate ?? createRate({ proxy, fetchImpl, now });
  const base = (req) => (publicUrl ? publicUrl.replace(/\/+$/, '') : `${req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https'}://${String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '')}`);
  const wc = /^[0-9a-f]{32}$/.test(String(walletConnect)) ? walletConnect : '';
  // In one pass, with a replacer function: a "$&" or a "__TITLE__" in a seller's title stays text.
  const page = (mode, data) => {
    const json = JSON.stringify({ mode, net, network, walletConnect: wc, ...data }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    const title = esc(data.title ? `${data.title} · Fizzl Checkout` : 'Fizzl Checkout');
    return PAGE.replace(/__CHECKOUT__|__TITLE__/g, (m) => (m === '__TITLE__' ? title : json));
  };
  let paid = { at: 0, list: [] };
  // The payments each link took through this facilitator since it started (GET /checkout/status), for the till: it
  // shows "Paid" for exactly the sale on screen. In memory only; the chain (GET /checkout/payments) is the record.
  const paidLinks = new Map(); // id -> [{ time, tx, amount_ccd, from }]
  function notePaid(id, entry) {
    const list = paidLinks.get(id) ?? [];
    paidLinks.delete(id);
    if (paidLinks.size >= 2000) paidLinks.delete(paidLinks.keys().next().value);
    paidLinks.set(id, [...list, entry].slice(-20));
  }
  // Whether an account exists, asked of the node at most once in 5 minutes per account (a flood of new links for the
  // same account asks the node once). A node that can't be asked is a 503, not "no such account", and isn't cached.
  const accounts = new Map(); // account -> { at, exists }
  async function accountExists(a) {
    const hit = accounts.get(a);
    if (hit && now() - hit.at < 5 * 60_000) return hit.exists;
    let exists;
    try {
      exists = node.accountExists ? await node.accountExists(a) : Boolean(await node.accountInfo(a));
    } catch (err) {
      console.error('[checkout]', err?.message || err);
      throw new CheckoutError(`the Concordium ${net} node can't be reached just now; try again in a minute`, 503);
    }
    if (accounts.size >= 5000) accounts.delete(accounts.keys().next().value);
    accounts.set(a, { at: now(), exists });
    return exists;
  }

  // The payments this facilitator's sponsor paid for, read from the chain (latest 100), cached for 30 s.
  async function sponsored() {
    if (now() - paid.at < 30_000) return paid.list;
    const r = await fetchImpl(`${proxy}/v0/accTransactions/${encodeURIComponent(sponsor)}?limit=100&order=descending`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new CheckoutError(`the wallet proxy answered ${r.status}`, 502);
    const list = ((await r.json()).transactions || []).map((t) => sponsoredPayment(t, sponsor)).filter(Boolean);
    paid = { at: now(), list };
    return list;
  }

  // A protocol-level token's decimals on this network, from the node (cached for 10 minutes); null when there is no
  // such token. A node that can't be asked is a 503.
  const tokenInfo = new Map(); // id -> { at, decimals }
  async function tokenDecimals(id) {
    const hit = tokenInfo.get(id);
    if (hit && now() - hit.at < 10 * 60_000) return hit.decimals;
    if (!node.token) throw new CheckoutError('tokens are not available on this checkout', 400);
    let t;
    try { t = await node.token(id); } catch (err) {
      console.error('[checkout]', err?.message || err);
      throw new CheckoutError(`the Concordium ${net} node can't be reached just now; try again in a minute`, 503);
    }
    const decimals = Number.isInteger(t?.decimals) ? t.decimals : null;
    if (tokenInfo.size >= 200) tokenInfo.delete(tokenInfo.keys().next().value);
    tokenInfo.set(id, { at: now(), decimals });
    return decimals;
  }

  // What a checkout is, for its pages: the words, the price now and the x402 requirements.
  async function describe(req, id) {
    const c = readCheckout(secret, network, id);
    const amounts = await amountsFor(c, prices);
    const url = `${base(req)}/c/${id}`;
    const requirements = amounts.length ? requirementsFor(c, { network, sponsor, prepareUrl: `${base(req)}/prepare`, amount: amounts[0] }) : null;
    const decimals = c.token ? await tokenDecimals(c.token) : null;
    const price = c.token ? tokenText(c.units, decimals, c.token) : c.ccd ? `${ccdText(c.ccd)} CCD` : `${eurText(c.eur)}${amounts.length ? ` (${ccdText(amounts[0])} CCD now)` : ''}`;
    return { c, id, url, amounts, requirements, price, decimals };
  }

  async function payLink(req, res, id) {
    const d = await describe(req, id);
    const header = req.headers['payment-signature'] || req.headers['x-payment'];
    const accept = String(req.headers.accept || '');
    if (!header && req.method === 'GET' && /text\/html/.test(accept) && !/application\/json/.test(accept.split(',')[0])) {
      res.writeHead(200, HTML_HEADERS);
      return res.end(page('buyer', { id, url: d.url, title: d.c.title, price: d.c.token ? d.price : d.c.ccd ? `${ccdText(d.c.ccd)} CCD` : eurText(d.c.eur), priceNote: d.c.token || d.c.ccd ? '' : d.amounts.length ? `${ccdText(d.amounts[0])} CCD at today's rate` : '', ccd: d.amounts[0] ?? null, payTo: d.c.to, ...(d.c.token ? { token: d.c.token } : {}), facts: d.c.facts.map((f) => ({ fact: f, words: FACT_WORDS[f] })), requirements: d.requirements, rememberDays }));
    }
    if (!d.requirements) return send(res, 503, { error: 'no_rate', message: 'the CCD/euro rate could not be read from the chain just now; try again in a minute' }, { 'access-control-allow-origin': '*' });
    const resource = { url: d.url, description: `${d.c.title} (Fizzl Checkout, ${d.price}${d.c.facts.length ? `; buyer proves: ${d.c.facts.map((f) => FACT_WORDS[f]).join(', ')}` : ''})`, mimeType: 'application/json' };
    const extensions = d.c.facts.length ? {
      [BUYER_REQUIREMENTS_EXTENSION]: { info: buyerRequirementsInfo({ facts: d.c.facts, network, make: buyerProofPage(network) }) },
      [BUYER_PROOF_EXTENSION]: { info: { facts: d.c.facts, challenge: 'sha256("concordium-x402-buyer-proof:v1|<network>|<the account you pay from>")', make: buyerProofPage(network) } },
    } : undefined;
    const required = (error, requirements = d.requirements) => {
      const body = { x402Version: 2, error, resource, accepts: [requirements], ...(extensions ? { extensions } : {}) };
      res.writeHead(402, { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(body)).toString('base64'), 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'payment-required, payment-response' });
      return res.end(JSON.stringify(body));
    };
    if (!header) return required('payment required');
    let p;
    try { p = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return required('the payment header is not base64 JSON'); }
    // A euro price: the amount the buyer was quoted, if it is one this checkout takes now (the rate may have moved).
    const amount = d.amounts.includes(String(p?.accepted?.amount)) ? String(p.accepted.amount) : d.amounts[0];
    const requirements = requirementsFor(d.c, { network, sponsor, prepareUrl: `${base(req)}/prepare`, amount });
    const s = await settle(requirements, p?.payload, d.url, p?.extensions?.[BUYER_PROOF_EXTENSION] ?? null, null, authorizationOf(p?.extensions));
    // Something could not be read: not a 402, which would ask the buyer for another payment. The same one can be sent again.
    if (!s.success && TRY_AGAIN.has(s.errorReason)) return send(res, 503, { x402Version: 2, error: s.errorReason, message: s.errorMessage }, { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS), 'access-control-allow-origin': '*', 'access-control-expose-headers': 'retry-after' });
    if (!s.success) return required(paymentError(s), requirements);
    const paidText = d.c.token ? tokenText(amount, d.decimals, d.c.token) : `${ccdText(amount)} CCD`;
    notePaid(id, { time: new Date(now()).toISOString(), tx: s.transaction, ...(d.c.token ? { amount: paidText, token: d.c.token } : { amount_ccd: ccdText(amount) }), from: s.payer ?? null });
    res.writeHead(200, { 'content-type': 'application/json', 'payment-response': Buffer.from(JSON.stringify(s)).toString('base64'), 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'payment-response' });
    return res.end(JSON.stringify({
      paid: true, title: d.c.title, ...(d.c.token ? { amount: paidText, token: d.c.token } : { amount_ccd: ccdText(amount) }), payTo: d.c.to, transaction: s.transaction, payer: s.payer, network,
      ...(d.c.facts.length ? { buyer: { proved: s.extensions?.[BUYER_PROOF_EXTENSION]?.facts ?? null, via: s.extensions?.[BUYER_PROOF_EXTENSION]?.via ?? 'proof' } } : {}),
      explorer: `https://ccdexplorer.io/${net}/transaction/${s.transaction}`,
    }));
  }

  return async function handle(req, res, path) {
    const wait = limits ? limits(req, path) : null;
    if (wait) return tooMany(res, wait, req);
    try {
      if (req.method === 'OPTIONS' && path.startsWith('/c/')) {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'payment-signature, x-payment, content-type, accept', 'access-control-allow-methods': 'GET, OPTIONS' });
        return res.end();
      }
      if (path.startsWith('/c/')) return await payLink(req, res, decodeURIComponent(path.slice(3)));
      if (req.method === 'GET' && (path === '/checkout' || path === '/checkout/')) {
        res.writeHead(200, HTML_HEADERS);
        return res.end(page('seller', {}));
      }
      // Fizzl Pay with CCD, tried by a person: the page asks Fizzl Pay (buy.fizzl.eu, which lets this origin call it)
      // for the 402, pays its CCD option through this facilitator's /prepare and shows the API's answer. Mainnet only:
      // Fizzl Pay takes mainnet CCD.
      if (req.method === 'GET' && path === '/checkout/fizzl-pay' && net === 'mainnet' && fizzlPayUrl) {
        res.writeHead(200, HTML_HEADERS);
        return res.end(FIZZL_PAY_PAGE.replace('__FIZZLPAY__', () => JSON.stringify({ net, walletConnect: wc, sponsor, payUrl: fizzlPayUrl, examples: FIZZL_PAY_EXAMPLES }).replace(/</g, '\\u003c')));
      }
      // The till: the seller types an amount, the buyer scans the QR, the screen says "Paid".
      if (req.method === 'GET' && (path === '/checkout/till' || path === '/checkout/kassa')) {
        res.writeHead(200, HTML_HEADERS);
        // Today's chain rate (microCCD per euro), so the till shows the other currency under the amount.
        const [perEuro = null] = await prices.rates().catch(() => []);
        return res.end(page('till', { perEuro }));
      }
      if (req.method === 'GET' && ASSETS[path]) {
        const [type, body] = ASSETS[path];
        res.writeHead(200, { 'content-type': type, 'cache-control': path.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600' });
        return res.end(body);
      }
      if (req.method === 'POST' && path === '/checkout/new') {
        const body = await readJson(req);
        const cur = String(body?.currency ?? 'EUR');
        const isToken = !/^(EUR|CCD)$/i.test(cur) && TOKEN_ID_RE.test(cur);
        const decimals = isToken ? await tokenDecimals(cur) : null;
        if (isToken && decimals === null) throw new CheckoutError(`currency: no token ${cur} on Concordium ${net}`);
        const c = normalise(body, { decimals });
        if (!(await accountExists(c.to))) throw new CheckoutError(`payTo: no such account on Concordium ${net}`);
        const id = signCheckout(secret, network, c);
        return send(res, 200, { id, url: `${base(req)}/c/${id}`, network, title: c.title, ...(c.token ? { token: c.token, units: c.units, decimals, price: tokenText(c.units, decimals, c.token) } : c.ccd ? { ccd: c.ccd } : { eur: c.eur }), facts: c.facts });
      }
      const u = new URL(req.url, 'http://x');
      if (req.method === 'GET' && path === '/checkout/request') {
        const c = readCheckout(secret, network, u.searchParams.get('id'));
        const account = String(u.searchParams.get('account') ?? '');
        if (!ACCOUNT_RE.test(account)) throw new CheckoutError('account: the Concordium account you pay from');
        if (!c.facts.length) return send(res, 200, { facts: [], statements: null, challenge: null });
        return send(res, 200, { network: net, account, facts: c.facts, challenge: buyerChallengeFor(net, account), statements: await statementsFor(c.facts) });
      }
      if (req.method === 'GET' && path === '/checkout/status') {
        const id = String(u.searchParams.get('id') ?? '');
        const c = readCheckout(secret, network, id);
        const list = paidLinks.get(id) ?? [];
        return send(res, 200, { id, payTo: c.to, network: net, paid: list.length > 0, payments: list.map((p) => ({ ...p, explorer: `https://ccdexplorer.io/${net}/transaction/${p.tx}` })) });
      }
      if (req.method === 'GET' && path === '/checkout/payments') {
        const c = readCheckout(secret, network, u.searchParams.get('id'));
        const list = (await sponsored()).filter((p) => p.ok && p.to === c.to).slice(0, 50);
        return send(res, 200, { payTo: c.to, network: net, payments: list.map((p) => ({ time: p.time, amount_ccd: p.amount, from: p.from, tx: p.tx, explorer: `https://ccdexplorer.io/${net}/transaction/${p.tx}` })), note: 'payments to this account that this facilitator sponsored, latest first (from its last 100 sponsored transactions)' });
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      if (err instanceof CheckoutError) return send(res, err.status, { error: err.status === 404 ? 'not_found' : err.status === 503 ? 'node_unavailable' : 'invalid_request', message: err.message }, { 'access-control-allow-origin': '*', ...(err.status === 503 ? { 'retry-after': '60', 'access-control-expose-headers': 'retry-after' } : {}) });
      console.error('[checkout]', err?.message || err);
      return send(res, 500, { error: 'checkout error' });
    }
  };
}

// Mounts the checkout on the facilitator's server (src/app.js createApp), before its own routes.
export function withCheckout(app, options) {
  if (app.fizzlSite) app.fizzlSite.checkout = true; // the button in the pages' bar (src/site.js)
  const checkout = createCheckoutRoutes({ settle: app.settleOne, ...options });
  const [handler] = app.listeners('request');
  app.removeAllListeners('request');
  app.on('request', (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/checkout' || path.startsWith('/checkout/') || path.startsWith('/c/')) return checkout(req, res, path);
    // On its own address (checkout.fizzl.eu) the root is the app, not the facilitator's page.
    if (path === '/' && (req.method === 'GET' || req.method === 'HEAD') && /^checkout\./i.test(String(req.headers.host ?? ''))) {
      res.writeHead(302, { location: '/checkout', 'cache-control': 'no-store' });
      return res.end();
    }
    return handler(req, res);
  });
  return app;
}
