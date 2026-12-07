// The procurement agent finds its own sellers (3 Dec 2026, Frits: "op zoek naar betalingen ... en niet onze
// producten"): in Concordium's Agent Registry, not from a list we give it.
//
//   discoverOffers({ indexer, network, fetchImpl, excludeHost, ownPayTo, payVia, maxCcd, ... }) -> { offers, seen }
//
// 1. Every active agent in the registry (the registry's indexer), and the card each one names (its agent URI).
// 2. The services a card names, and each service's published OpenAPI (the card's own openapi link, or /openapi.json):
//    the operations an agent can call without guessing what to send: a GET without required parameters, or a POST
//    with a published example body or none required (an example that says it is unusable is skipped: "NON-USABLE",
//    "PLACEHOLDER", an all-zero hash). At most maxPerService per service, taken in turn from each, maxOperations in all.
// 3. Each operation asked once without paying: an x402 402 with an offer in USDC on Base, from a payee that isn't ours.
//    When the 402 publishes its own input example (the x402 bazaar extension), that is the body the agent sends.
// 4. The cheapest of those (maxQuotes, again in turn per seller) priced in CCD by Fizzl Pay: its 402. Fizzl Pay first
//    runs x402 Doctor's preflight on the seller and quotes only a "go"; its refusals are kept with the reason. An offer
//    is kept when the CCD price is within maxCcd (the owner's per-payment limit).
// Fizzl's own services are never bought: hosts that excludeHost matches, and offers paid to ownPayTo.
// Nor a host in skipHosts: one that took the agent's payment and brought nothing back in the last days (procure.mjs
// keeps them in SKIP_FILE from its own results; Fizzl Pay refunded those payments).
//
// direct (a Concordium network, e.g. testnet "ccd:4221…"; 3 Dec 2026, Frits: "Kijk anders op testnet voor
// betalingen"): offers paid in CCD on that network itself instead, in the x402 exact scheme with the fee sponsored by
// the seller's facilitator (extra.feePayer, not limited to its allow list); no Fizzl Pay. The URLs a card names are
// asked too (a seller without OpenAPI), and when the card names an MCP endpoint whose tool takes an x402 `payment`,
// that tool's input schema gives the body (filled in: a question and an answer about agent registries; a seller that
// refuses it before the 402 is left out).
// PLT tokens first (6 Dec 2026, Frits: "Geef de voorkeur aan PLT tokens om mee te betalen zoals EURQ anders ccd"):
// `tokens` ({ EURQ: 1, EUDemo: 1, … }, in order of preference, each with its most a payment in whole tokens) are the
// PLT tokens the agent may pay in. An offer keeps every way it can be paid within its limit as `options`, those
// tokens first in that order, CCD last; the agent picks the first its account holds enough of when it buys.
// A URL with a part left to fill in ("/check/{mint}", a template a card names as is) is never asked: a seller would take
// the payment and answer that it doesn't know "{mint}" (why-agent on testnet, 6 Dec 2026).
// Nothing here pays: every request is a free one (a card, an OpenAPI file, a 402).
//
// catalog (3 Dec 2026, Frits: "Ook buiten de registry zoeken"): besides the registry, x402 Doctor's Trust Index of
// x402 endpoints on Base (catalogUrls: its daily views, one JSON array per part). Only endpoints Doctor found payable
// with a "go" on every one of the last 30 days, at most catalogMaxUsd, not ours; catalogPick of them per run, a
// different handful each run (catalogSeed), asked unpaid (GET) for their 402 like the registry's operations; the
// example query parameters a 402 publishes (bazaar input.queryParams) go into the URL bought.

const BASE = 'eip155:8453';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const UNUSABLE = /NON-USABLE|PLACEHOLDER|REPLACE[-_ ]?ME|^0{64}$/i;

const unusable = (v) => (typeof v === 'string' ? UNUSABLE.test(v) : v && typeof v === 'object' ? Object.values(v).some(unusable) : false);

function httpsUrls(v, out = new Set()) {
  if (typeof v === 'string') { for (const m of v.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) out.add(m[0].replace(/[.,;]+$/, '')); }
  else if (v && typeof v === 'object') for (const x of Object.values(v)) httpsUrls(x, out);
  return out;
}

const decodedUrl = (u) => { try { return decodeURI(u); } catch { return u; } };

// "EURQ:1,EUDemo:1,VCHF" -> { EURQ: 1, EUDemo: 1, VCHF: fallback }: the PLT tokens an agent may pay in, in order of
// preference, each with its most a payment (whole tokens).
export function tokenPrefs(text, fallback = 1) {
  const out = {};
  for (const part of String(text || '').split(',')) {
    const [id, max] = part.split(':').map((x) => x.trim());
    if (!id || !/^[A-Za-z0-9._-]{1,128}$/.test(id) || id.toUpperCase() === 'CCD') continue;
    const n = max === undefined || max === '' ? fallback : Number(max);
    if (Number.isFinite(n) && n > 0) out[id] = n;
  }
  return out;
}

// The x402 v2 offer of a 402: the PAYMENT-REQUIRED header (base64 JSON), or the body.
async function offerOf(res) {
  const h = res.headers.get('payment-required');
  let pr = null;
  try { pr = h ? JSON.parse(Buffer.from(h, 'base64').toString()) : await res.json(); } catch { return null; }
  return pr && Array.isArray(pr.accepts) ? pr : null;
}

export async function discoverOffers({
  indexer = 'https://agent-registry-indexer.concordium.com',
  network = 'mainnet',
  fetchImpl = fetch,
  excludeHost = /(^|\.)fizzl\.eu$/i,
  ownPayTo = [],
  payVia = 'https://buy.fizzl.eu/v1/pay',
  maxCcd = Infinity,
  maxCards = 200,
  maxOperations = 40,
  maxPerService = 8,
  maxQuotes = 10,
  direct = null,
  tokens = {},
  catalogUrls = [],
  catalogPick = 12,
  catalogSeed = 0,
  catalogMaxUsd = 0.1,
  skipHosts = [],
  timeoutMs = 8000,
  log = () => {},
} = {}) {
  const own = new Set(ownPayTo.map((a) => a.toLowerCase()));
  // Hosts that took this agent's payment lately and brought nothing back (Fizzl Pay refunded it): not asked.
  const skip = new Set(skipHosts.map((h) => String(h).trim().toLowerCase()).filter(Boolean));
  const skipped = (u) => { try { return skip.has(new URL(u).hostname.toLowerCase()); } catch { return false; } };
  const get = (url, init = {}) => fetchImpl(url, { ...init, headers: { accept: 'application/json', 'user-agent': 'fizzl-procure/1 (buys x402 services in CCD)', ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
  const json = async (url) => { try { const r = await get(url); return r.ok ? await r.json() : null; } catch { return null; } };
  // What the seller's own OpenAPI (at its origin) says a call to this URL needs; one fetch per origin. A reason when the
  // path is documented but not for this method, or with a required body or parameter the URL (with the 402's example
  // query parameters) doesn't carry; null when nothing is documented or nothing is missing.
  const specs = new Map();
  async function inputNeeded(url, method, exampleQuery) {
    const u = new URL(url);
    if (!specs.has(u.origin)) specs.set(u.origin, json(`${u.origin}/openapi.json`));
    const doc = await specs.get(u.origin);
    const ops = doc?.paths?.[u.pathname];
    if (!ops || typeof ops !== 'object') return null;
    const op = ops[method.toLowerCase()];
    if (!op) return `its OpenAPI has no ${method} for ${u.pathname}`;
    if (op.requestBody?.required) return `its OpenAPI requires a request body`;
    const have = new Set([...u.searchParams.keys(), ...Object.keys(exampleQuery && typeof exampleQuery === 'object' ? exampleQuery : {})]);
    const missing = [...(ops.parameters || []), ...(op.parameters || [])].find((p) => p?.required && p.in !== 'header' && !(p.in === 'query' && have.has(p.name)));
    return missing ? `its OpenAPI requires the ${missing.in} parameter ${missing.name}` : null;
  }
  const seen = { agents: 0, cards: 0, services: 0, operations: 0, x402: 0, offers: 0 };
  // The body a seller's MCP tool describes for its paid call (a tool with an x402 `payment` argument), filled in.
  const mcpCache = new Map();
  async function mcpBody(card, origin) {
    const mcp = [...httpsUrls(card)].find((u) => { try { const x = new URL(u); return x.origin === origin && /\/mcp$/.test(x.pathname); } catch { return false; } });
    if (!mcp) return null;
    if (!mcpCache.has(mcp)) mcpCache.set(mcp, (async () => {
      try {
        const r = await get(mcp, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
        const text = await r.text();
        const msg = JSON.parse(text.trim().startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] || '{}'));
        const tool = (msg.result?.tools || []).find((t) => t.inputSchema?.properties?.payment);
        return tool ? fillSchema(tool.inputSchema) : null;
      } catch { return null; }
    })());
    return mcpCache.get(mcp);
  }
  const refused = [];

  // 1. The registry: active agents with an https card.
  const agents = [];
  for (let offset = 0; ; offset += 500) {
    const page = await json(`${indexer}/agents?network=${network}&limit=500&offset=${offset}`);
    if (!page?.agents?.length) break;
    agents.push(...page.agents);
    if (offset + 500 >= page.total) break;
  }
  seen.agents = agents.length;
  const cardUris = new Map();
  for (const a of agents) {
    if (a.status !== 'Active' || !/^https:\/\//.test(a.agent_uri || '')) continue;
    const host = new URL(a.agent_uri).hostname;
    if (excludeHost.test(host) || cardUris.has(a.agent_uri)) continue;
    // Fleets register thousands of agents on one host: one card per host is enough to find its services.
    if ([...cardUris.values()].some((x) => x.host === host)) continue;
    cardUris.set(a.agent_uri, { host, agent: a.token_id });
    if (cardUris.size >= maxCards) break;
  }

  // 2. The cards, the services they name, and those services' OpenAPI operations.
  const services = new Map(); // origin -> { agent, openapi: Set }
  const cardOps = []; // direct: the URLs cards name, asked as they are
  await Promise.all([...cardUris].map(async ([uri, { agent }]) => {
    const card = await json(uri);
    if (!card) return;
    seen.cards++;
    for (const u of httpsUrls(card)) {
      let url;
      try { url = new URL(u); } catch { continue; }
      if (excludeHost.test(url.hostname) || skipped(url.href)) continue;
      const s = services.get(url.origin) || { agent, openapi: new Set([`${url.origin}/openapi.json`]) };
      if (/openapi[^/]*\.json$/i.test(url.pathname)) s.openapi.add(url.href);
      services.set(url.origin, s);
      if (direct && !/\.(json|md|txt|png|jpe?g|svg|html?|css|js)$/i.test(url.pathname) && url.pathname !== '/') {
        const body = /\/mcp$/.test(url.pathname) ? null : await mcpBody(card, url.origin);
        if (!/\/mcp$/.test(url.pathname)) cardOps.push({ agent, method: 'GET', url: url.href, body: null }, ...(body ? [{ agent, method: 'POST', url: url.href, body }] : []));
      }
    }
  }));
  const perService = [];
  await Promise.all([...services].map(async ([origin, s]) => {
    const operations = [];
    perService.push(operations);
    for (const spec of s.openapi) {
      const doc = await json(spec);
      if (!doc?.paths) continue;
      seen.services++;
      for (const [path, ops] of Object.entries(doc.paths)) {
        if (path.includes('{')) continue;
        const url = `${origin}${path}`;
        const g = ops.get;
        if (g && !(g.parameters || []).some((p) => p.required)) operations.push({ agent: s.agent, method: 'GET', url, body: null });
        const p = ops.post?.requestBody?.content?.['application/json'];
        const example = p?.example ?? Object.values(p?.examples || {})[0]?.value;
        if (example !== undefined ? !unusable(example) : p && !ops.post.requestBody.required) operations.push({ agent: s.agent, method: 'POST', url, body: JSON.stringify(example ?? {}) });
      }
      break;
    }
  }));
  // The URLs cards name, per origin like the OpenAPI operations (POSTs with a body first: they are the paid call).
  const byOrigin = new Map();
  for (const op of cardOps) {
    const k = new URL(op.url).origin;
    const list = byOrigin.get(k) || [];
    if (!list.some((o) => o.url === op.url && o.method === op.method)) list.push(op);
    byOrigin.set(k, list);
  }
  for (const list of byOrigin.values()) perService.push(list.sort((a, b) => (b.body ? 1 : 0) - (a.body ? 1 : 0)));
  // The Trust Index: a seeded handful of steady, cheap Base endpoints, each from another host.
  if (catalogUrls.length && !direct) {
    const rows = [];
    for (const u of catalogUrls) { const part = await json(u); if (Array.isArray(part)) rows.push(...part); }
    const steady = rows.filter((r) => r && r.payable && r.verdict === 'go' && /^g{30}$/.test(String(r.history || '')) && Number(r.price_usd) > 0 && Number(r.price_usd) <= catalogMaxUsd
      && /^https:\/\//.test(r.url || '') && !excludeHost.test(new URL(r.url).hostname) && !skipped(r.url));
    const hosts = new Map();
    for (const r of steady) if (!hosts.has(r.host)) hosts.set(r.host, r);
    const pool = [...hosts.values()].sort((a, b) => a.url.localeCompare(b.url));
    let x = (Number(catalogSeed) >>> 0) || 1;
    const rand = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
    seen.catalog = { endpoints: rows.length, steady: steady.length, hosts: pool.length, asked: Math.min(catalogPick, pool.length) };
    for (const r of pool.slice(0, catalogPick)) perService.push([{ agent: null, source: 'trust-index', method: 'GET', url: r.url, body: null, description: String(r.description || '').slice(0, 200) }]);
  }
  const operations = roundRobin(perService.map((ops) => ops.slice(0, maxPerService)));
  seen.operations = perService.reduce((n, ops) => n + ops.length, 0);

  // 3. Which of them ask for an x402 payment in USDC on Base, to a payee that isn't ours.
  const paid = [];
  await Promise.all(operations.slice(0, maxOperations).map(async (op) => {
    if (/[{}]/.test(decodedUrl(op.url))) { log(`${op.url}: skipped, the URL has a part left to fill in`); return; }
    if (skipped(op.url)) { log(`${op.url}: skipped, this host took a payment lately and brought nothing back`); return; }
    let res;
    try { res = await get(op.url, { method: op.method, ...(op.body ? { body: op.body, headers: { 'content-type': 'application/json' } } : {}) }); } catch { return; }
    if (res.status !== 402) return;
    const pr = await offerOf(res);
    if (direct) {
      // Every way this seller can be paid on the network with its own sponsor: the PLT tokens in order, then CCD.
      const fits = (x) => x?.scheme === 'exact' && x.network === direct && x.extra?.feePayer && !x.extra?.sponsorScope && !x.extra?.prepare;
      const ways = [
        ...Object.keys(tokens).map((id) => pr?.accepts?.find((x) => fits(x) && x.asset === id && Number.isInteger(x.extra?.decimals))).filter(Boolean),
        ...[pr?.accepts?.find((x) => fits(x) && String(x.asset).toUpperCase() === 'CCD')].filter(Boolean),
      ];
      if (!ways.length || ways.some((x) => own.has(String(x.payTo).toLowerCase()))) return;
      seen.x402++;
      const options = [];
      for (const x of ways) {
        const isCcd = String(x.asset).toUpperCase() === 'CCD';
        const decimals = isCcd ? 6 : x.extra.decimals;
        const price = Number(x.amount) / 10 ** decimals;
        const max = isCcd ? maxCcd : Number(tokens[x.asset]);
        if (!(price <= max)) { log(`${op.url}: ${price} ${isCcd ? 'CCD' : x.asset}, above the ${max} ${isCcd ? 'CCD' : x.asset} a payment`); continue; }
        options.push({ asset: isCcd ? 'CCD' : x.asset, amount: String(x.amount), decimals, price, payTo: x.payTo, sponsor: x.extra.feePayer });
      }
      if (!options.length) return;
      const ccd = options.find((o) => o.asset === 'CCD');
      paid.push({ ...op, options, ...(ccd ? { ccd: ccd.price } : {}), sellerPayTo: options[0].payTo, sponsor: options[0].sponsor, resource: pr.resource?.url || op.url });
      return;
    }
    const a = pr?.accepts?.find((x) => x.scheme === 'exact' && (x.network === BASE || x.network === 'base') && String(x.asset).toLowerCase() === BASE_USDC);
    if (!a || own.has(String(a.payTo).toLowerCase())) return;
    seen.x402++;
    const input = pr.extensions?.bazaar?.info?.input;
    // A Trust Index row is only a URL that answered 402 to a bare GET. A seller that asks for input before it serves
    // would take the payment and answer 400 (x402-trust.com/v1/similar, 4 Dec 2026: POST with a required body), so the
    // row is skipped when its 402 or the seller's own OpenAPI says the call needs what a bare GET doesn't send.
    if (op.source === 'trust-index') {
      const why = String(input?.method || '').toUpperCase() === 'POST' ? 'its 402 says POST' : await inputNeeded(op.url, op.method, input?.queryParams);
      if (why) { log(`${op.url}: skipped, ${why}`); return; }
    }
    const body = op.method === 'POST' && input?.body && typeof input.body === 'object' && !unusable(input.body) ? JSON.stringify(input.body) : op.body;
    // A GET whose 402 publishes example query parameters (bazaar input.queryParams) is bought with them.
    let url = op.url;
    const qp = op.method === 'GET' && input?.queryParams && typeof input.queryParams === 'object' && !Array.isArray(input.queryParams) ? input.queryParams : null;
    if (qp && !unusable(qp)) {
      const u = new URL(op.url);
      for (const [k, v] of Object.entries(qp)) if (!u.searchParams.has(k) && ['string', 'number', 'boolean'].includes(typeof v)) u.searchParams.set(k, String(v));
      url = u.href;
    }
    paid.push({ ...op, url, body, usd: Number(a.amount ?? a.maxAmountRequired) / 1e6, sellerPayTo: a.payTo, resource: pr.resource?.url || op.url });
  }));

  // direct: priced on the network already (CCD or a PLT token); one offer per URL (the POST with a body when the GET only quotes).
  if (direct) {
    const offers = paid.filter((op, _, all) => op.method === 'POST' || !all.some((o) => o.url === op.url && o.method === 'POST'))
      .sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
    seen.offers = offers.length;
    return { offers, refused, seen };
  }

  // 4. Their price in CCD through Fizzl Pay, within the owner's per-payment limit.
  const offers = [];
  const bySeller = new Map();
  for (const op of paid.sort((a, b) => a.usd - b.usd || a.url.localeCompare(b.url))) bySeller.set(new URL(op.url).origin, [...(bySeller.get(new URL(op.url).origin) || []), op]);
  for (const op of roundRobin([...bySeller.values()]).slice(0, maxQuotes)) {
    const via = `${payVia}?url=${encodeURIComponent(op.url)}&method=${op.method}`;
    let res;
    try { res = await get(via, { method: 'POST', ...(op.body ? { body: op.body, headers: { 'content-type': 'application/json' } } : {}) }); } catch (err) { log(`no CCD price for ${op.url}: ${err.message}`); continue; }
    if (res.status === 429) { log('Fizzl Pay: too many quotes this hour, stopping'); break; }
    if (res.status !== 402) {
      let why = '';
      try { why = (await res.json()).error || ''; } catch {}
      refused.push({ agent: op.agent, method: op.method, url: op.url, usd: op.usd, status: res.status, reason: String(why).slice(0, 300) });
      log(`no CCD price for ${op.url}: Fizzl Pay answered ${res.status} ${why}`);
      continue;
    }
    const pr = await offerOf(res);
    const ccd = pr?.accepts?.find((x) => String(x.network).startsWith('ccd:') && x.asset === 'CCD');
    if (!ccd) continue;
    const priceCcd = Number(ccd.amount) / 1e6;
    if (priceCcd > maxCcd) { log(`${op.url}: ${priceCcd} CCD, above the ${maxCcd} CCD a payment`); continue; }
    offers.push({ ...op, via, ccd: priceCcd });
  }
  offers.sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
  seen.offers = offers.length;
  return { offers, refused, seen };
}

// A body from a JSON schema, for a seller that describes its input but publishes no example: required strings get a
// question or an answer about agent registries (long enough for an answer field), enums their first value, numbers
// their minimum or 1, booleans false. The x402 `payment` argument is left out (it goes in the header).
const QUESTION = 'What does a public on-chain agent registry add when AI agents pay each other for services?';
const ANSWER = 'A public agent registry gives every agent an identity on chain that a buyer can check before it pays: who owns the agent, whether it is still active, and which spending rules its owner pinned. Payments then go to accountable parties instead of anonymous endpoints, and each one can be traced afterwards.';
export function fillSchema(schema) {
  const out = {};
  const props = schema?.properties || {};
  for (const name of schema?.required || Object.keys(props)) {
    const p = props[name];
    if (!p || name === 'payment') continue;
    if (Array.isArray(p.enum) && p.enum.length) out[name] = p.enum[0];
    else if (p.type === 'string') out[name] = /question|prompt|query|title|topic/i.test(name) ? QUESTION : ANSWER;
    else if (p.type === 'number' || p.type === 'integer') out[name] = p.minimum ?? 1;
    else if (p.type === 'boolean') out[name] = false;
  }
  for (const [name, p] of Object.entries(props)) if (!(name in out) && name !== 'payment' && Array.isArray(p.enum) && p.enum.length) out[name] = p.enum[0];
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

// [[a1, a2], [b1]] -> [a1, b1, a2]: one from each list in turn, so no single seller fills the run.
function roundRobin(lists) {
  const out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}
