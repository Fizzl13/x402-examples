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
// Nothing here pays: every request is a free one (a card, an OpenAPI file, a 402).

const BASE = 'eip155:8453';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const UNUSABLE = /NON-USABLE|PLACEHOLDER|REPLACE[-_ ]?ME|^0{64}$/i;

const unusable = (v) => (typeof v === 'string' ? UNUSABLE.test(v) : v && typeof v === 'object' ? Object.values(v).some(unusable) : false);

function httpsUrls(v, out = new Set()) {
  if (typeof v === 'string') { for (const m of v.matchAll(/https:\/\/[^\s"'<>)\]]+/g)) out.add(m[0].replace(/[.,;]+$/, '')); }
  else if (v && typeof v === 'object') for (const x of Object.values(v)) httpsUrls(x, out);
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
  timeoutMs = 8000,
  log = () => {},
} = {}) {
  const own = new Set(ownPayTo.map((a) => a.toLowerCase()));
  const get = (url, init = {}) => fetchImpl(url, { ...init, headers: { accept: 'application/json', 'user-agent': 'fizzl-procure/1 (buys x402 services in CCD)', ...(init.headers || {}) }, signal: AbortSignal.timeout(timeoutMs) });
  const json = async (url) => { try { const r = await get(url); return r.ok ? await r.json() : null; } catch { return null; } };
  const seen = { agents: 0, cards: 0, services: 0, operations: 0, x402: 0, offers: 0 };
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
  await Promise.all([...cardUris].map(async ([uri, { agent }]) => {
    const card = await json(uri);
    if (!card) return;
    seen.cards++;
    for (const u of httpsUrls(card)) {
      let url;
      try { url = new URL(u); } catch { continue; }
      if (excludeHost.test(url.hostname)) continue;
      const s = services.get(url.origin) || { agent, openapi: new Set([`${url.origin}/openapi.json`]) };
      if (/openapi[^/]*\.json$/i.test(url.pathname)) s.openapi.add(url.href);
      services.set(url.origin, s);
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
  const operations = roundRobin(perService.map((ops) => ops.slice(0, maxPerService)));
  seen.operations = perService.reduce((n, ops) => n + ops.length, 0);

  // 3. Which of them ask for an x402 payment in USDC on Base, to a payee that isn't ours.
  const paid = [];
  await Promise.all(operations.slice(0, maxOperations).map(async (op) => {
    let res;
    try { res = await get(op.url, { method: op.method, ...(op.body ? { body: op.body, headers: { 'content-type': 'application/json' } } : {}) }); } catch { return; }
    if (res.status !== 402) return;
    const pr = await offerOf(res);
    const a = pr?.accepts?.find((x) => x.scheme === 'exact' && x.network === BASE && String(x.asset).toLowerCase() === BASE_USDC);
    if (!a || own.has(String(a.payTo).toLowerCase())) return;
    seen.x402++;
    const input = pr.extensions?.bazaar?.info?.input;
    const body = op.method === 'POST' && input?.body && typeof input.body === 'object' && !unusable(input.body) ? JSON.stringify(input.body) : op.body;
    paid.push({ ...op, body, usd: Number(a.amount) / 1e6, sellerPayTo: a.payTo, resource: pr.resource?.url || op.url });
  }));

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

// [[a1, a2], [b1]] -> [a1, b1, a2]: one from each list in turn, so no single seller fills the run.
function roundRobin(lists) {
  const out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}
