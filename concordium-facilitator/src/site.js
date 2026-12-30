// What the facilitator's own pages share (fizzl brand v3): the style and fonts (site/), Fizzl's bar on top, this
// service's bar with its menu, and the footer. Everything is served from here: a page loads nothing from third parties.
//
//   page({ title, description, here, site, body, … })   a whole page (overview, numbers, transactions, the badge trial)
//   dress(html, { here, site, net })                    the same bars and style around a page kept as a file
//                                                       (mandate/, exam-credential/): fills <!--site-head-->,
//                                                       <!--site-top--> and <!--site-foot-->
//   siteFile(path)                                      GET /site/<file>, or null
//
// `site` says what this service has: { net: 'testnet' | 'mainnet', stats, transactions, judge, mandate, checkout }. The
// menu shows only pages that are on (src/app.js makes it, withMandatePage and withCheckout add theirs).
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const DIR = new URL('../site/', import.meta.url);
const TYPES = { css: 'text/css; charset=utf-8', woff2: 'font/woff2', webp: 'image/webp', png: 'image/png', txt: 'text/plain; charset=utf-8' };
const FILES = new Map();
for (const dir of ['', 'fonts/']) {
  for (const f of fs.readdirSync(new URL(dir, DIR), { withFileTypes: true })) {
    const type = TYPES[f.name.split('.').pop()];
    if (!f.isFile() || !type) continue;
    const body = fs.readFileSync(new URL(dir + f.name, DIR));
    FILES.set(`/site/${dir}${f.name}`, { type, body, hash: createHash('sha256').update(body).digest('hex').slice(0, 10) });
  }
}

/** A file of site/ for GET /site/<file>: { type, body, cache }, or null. An address with the file's own hash never changes. */
export function siteFile(path, version = null) {
  const f = FILES.get(path);
  if (!f) return null;
  const cache = version === f.hash ? 'public, max-age=31536000, immutable' : path.startsWith('/site/fonts/') ? 'public, max-age=604800' : 'public, max-age=300';
  return { type: f.type, body: f.body, cache };
}
/** The address of a file of site/ with its hash, so a changed file gets a new address by itself. */
export const asset = (name) => {
  const f = FILES.get(`/site/${name}`);
  if (!f) throw new Error(`site/${name} does not exist`);
  return `/site/${name}?v=${f.hash}`;
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const NET = { testnet: 'Testnet', mainnet: 'Mainnet' };
export const chip = (net, text = NET[net]) => (NET[net] ? `<span class="chain chain-${net}">${esc(text)}</span>` : '');

// fizzl.eu's menu as a slim bar, the same links and order as on Fizzl's other sites.
const FIZZL = [['Home', 'https://fizzl.eu/'], ['Tools', 'https://fizzl.eu/#tools'], ['Wallet', 'https://wallet.fizzl.eu/'], ['Concordium', 'https://fizzl.eu/concordium/'], ['Safety exam', 'https://exam.fizzl.eu/'], ['AI', 'https://ai.fizzl.eu/'], ['Lab', 'https://lab.fizzl.eu/'], ['Trust City', 'https://x402-doctor.fizzl.eu/trust/city'], ['Research', 'https://fizzl.eu/research/'], ['Projects', 'https://projects.fizzl.eu/'], ['Brain', 'https://fizzl.eu/brain/'], ['CV', 'https://cv.fizzl.eu/'], ['Contact', 'https://fizzl.eu/#contact']];

const mandateUrl = (site) => `/mandate${site.net === 'mainnet' ? '?net=mainnet' : ''}`;
const menu = (site) => [
  ['overview', 'Overview', '/facilitator'],
  site.stats && ['stats', 'Numbers', '/stats'],
  site.transactions && ['transactions', 'Transactions', '/transactions'],
  site.judge && ['judge', 'Try it', '/judge'],
  site.mandate && ['mandate', 'Agent mandate', mandateUrl(site)],
].filter(Boolean);

export const head = ({ title, description = '', noindex = false }) => `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${noindex ? '<meta name="robots" content="noindex">\n' : ''}<title>${esc(title)}</title>
${description ? `<meta name="description" content="${esc(description)}">\n` : ''}${noindex ? '' : share({ title, description })}${links()}`;
// What a chat or X shows when somebody shares the page; the pictures are fizzl.eu's.
const share = ({ title, description }) => `<meta property="og:type" content="website">
<meta property="og:site_name" content="fizzl">
<meta property="og:title" content="${esc(title)}">
${description ? `<meta property="og:description" content="${esc(description)}">\n` : ''}<meta property="og:image" content="https://fizzl.eu/media/og-concordium.jpg?v=1">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Trusted payments for AI agents on Concordium: check the seller, pay without CCD for the fee, prove it on chain.">
<meta name="twitter:card" content="summary_large_image">
`;
const links = () => `<meta name="theme-color" content="#020708">
<link rel="icon" href="${asset('icon.png')}" type="image/png">
<link rel="stylesheet" href="${asset('fonts.css')}">
<link rel="stylesheet" href="${asset('site.css')}">`;

export const top = ({ here = null, site = {}, net = site.net }) => `<a class="skip" href="#main">Skip to the page</a>
<nav class="fizzl-bar" aria-label="Fizzl">${FIZZL.map(([t, u]) => `<a href="${u}"${t === 'Concordium' ? ' class="active"' : ''}>${t}</a>`).join('')}</nav>
<header class="top"><div class="wrap">
  <a class="brand" href="/facilitator"><b>FIZZL<span>.FACILITATOR</span></b> ${chip(net)}</a>
  <nav class="nav" aria-label="Facilitator">${menu(site).map(([k, t, u]) => `<a href="${u}"${k === here ? ' aria-current="page"' : ''}>${t}</a>`).join('')}</nav>
  ${site.checkout ? '<a class="cta" href="/checkout">Open Checkout</a>' : ''}
</div></header>`;

export const foot = ({ site = {}, net = site.net }) => `<footer><div class="wrap">
  <div class="foot">
    <div><b>Facilitator</b>${menu(site).map(([, t, u]) => `<a href="${u}">${t}</a>`).join('')}</div>
    <div><b>For programs</b><a href="/supported">/supported</a>${site.stats ? '<a href="/stats.json">/stats.json</a>' : ''}${site.transactions ? '<a href="/transactions.json">/transactions.json</a>' : ''}<a href="/health">/health</a></div>
    <div><b>Concordium</b>${site.checkout ? '<a href="/checkout">Fizzl Checkout</a>' : ''}<a href="https://fizzl.eu/concordium/">Fizzl on Concordium</a><a href="https://fizzl.eu/concordium/proof/">Proof on chain</a></div>
    <div><b>Fizzl</b><a href="https://fizzl.eu/#tools">All tools</a><a href="https://fizzl.eu/gateway/">Get paid by AI agents</a><a href="https://fizzl.eu/terms/">Terms</a><a href="https://fizzl.eu/privacy/">Privacy</a></div>
  </div>
  <p class="end">Fizzl facilitator for Concordium${net === 'testnet' ? ' · testnet only: no real funds move' : ''} · made by <a href="https://fizzl.eu">Fizzl</a> · © ${new Date().getUTCFullYear()}</p>
</div></footer>`;

/** A 3D picture that belongs to the page's opening; decoration, so without a text of its own. */
export const art = (name, size = 800) => `<img class="art" src="${asset(name)}" alt="" width="${size}" height="${size}" decoding="async" fetchpriority="high">`;

export function page({ title, description, noindex = false, here = null, site = {}, net = site.net, body, script = '', task = false }) {
  return `<!doctype html>
<html lang="en">
<head>
${head({ title, description, noindex })}
</head>
<body${task ? ' class="task"' : ''}>
${top({ here, site, net })}
<main class="wrap" id="main">
${body}
</main>
${foot({ site, net })}
${script}</body>
</html>`;
}

/** The style, bars and footer around a page kept as a file; its pictures are written there as {{site:name}}. */
export const dress = (html, { here = null, site = {}, net = site.net } = {}) => html
  .replace('<!--site-head-->', links)
  .replace('<!--site-top-->', () => top({ here, site, net }))
  .replace('<!--site-foot-->', () => foot({ site, net }))
  .replace(/\{\{site:([\w./-]+)\}\}/g, (_, name) => asset(name));
