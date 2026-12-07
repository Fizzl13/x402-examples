// The procurement agent, run once (src/procure.js): it buys each target in CCD within its owner's mandate, then tries
// one purchase over the mandate and refuses itself. Keys come from secrets; it runs only when Frits starts it.
//
//   MANDATE_FILE  the agent's mandate file (JSON; it holds the agent's Web3 ID key): its `payer` is the paying account
//   AGENT_KEY     that account's signing key (hex)
//   TARGETS       what to buy, one per line: "[METHOD ]URL[ JSON-BODY]" (default on mainnet: Fizzl Pay buying
//                 Ichimoku's BTC signal, an endpoint that takes only USDC on Base)
//   DISCOVER=registry  without TARGETS: the agent finds its seller itself (src/discover.js): the x402 services other
//                 agents in Concordium's Agent Registry publish, Fizzl's own left out, each priced in CCD by Fizzl Pay
//                 (which runs x402 Doctor's preflight first); it buys one of those within MAX_CCD (default 30, the
//                 per-payment limit in the agent's card), a different one by the hour (PICK overrides). OWN_PAY_TO:
//                 Fizzl's own payees, comma-separated, never bought from. CATALOG=trust-index (mainnet): also look in
//                 x402 Doctor's Trust Index of Base endpoints (src/discover.js catalog). SKIP_FILE: a JSON file of
//                 sellers that took a payment and brought nothing back, not asked for SKIP_DAYS (default 7) from the
//                 last failure, updated after the run (SKIP_HOSTS adds hosts by hand). On testnet (no mandate, SIGNER=kit): sellers
//                 paid in testnet CCD itself, in the x402 exact scheme with their own facilitator sponsoring the fee
//                 (the agent signs with the kit, the seller's facilitator submits); no Fizzl Pay, no facilitator here.
//   BUDGET_CCD    the most this run spends (default 50)
//   FACILITATORS  the facilitators the agent pays through, comma-separated (default: Fizzl's mainnet facilitator)
//   PROCURE_OUT   where the JSON result goes (default procure-result.json)
//   SIGNER=kit    sign and submit with Concordium's own ccd-agent-kit instead of AGENT_KEY (src/kit-signer.js): the
//                 kit's ccd-signer-mcp and ccd-chain-client-mcp on the PATH, its storage unlocked, the payer's key
//                 imported; PAY_GUARD the path of concordium_pay_guard.py, asked before every signature (its config
//                 from CONCORDIUM_PAY_GUARD_CONFIG). After the purchases one payment over the owner's pinned limit is
//                 put to the guard on purpose: it must refuse it (it is never signed).
// Testnet rehearsal (a testnet mandate): set SPONSOR_ADDRESS and SPONSOR_KEY (the testnet facilitator's sponsor); the
// facilitator and an x402 seller then run in this process, and the agent buys from that seller (PAY_TO, default 3HFb…).
import http from 'node:http';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { createNode } from '../src/node.js';
import { createBuyerProofCheck } from '../src/proof.js';
import { createDayTotal, createExamLookup, createMandateCheck, presentMandate } from '../src/mandate.js';
import { createProcurer } from '../src/procure.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const env = (k) => { const v = process.env[k]?.trim(); if (!v) { console.error(`FAIL set ${k}`); process.exit(1); } return v; };
// SIGNER=kit may run without a mandate (MANDATE_FILE empty, PAYER and NETWORK set): the owner's limits are then the
// rules pinned in the agent's card, which the pay guard holds every signature to (OVER_CCD: the amount put to the
// guard on purpose, default 100 CCD).
const raw = process.env.MANDATE_FILE?.trim();
const mandate = raw ? JSON.parse(existsSync(raw) ? readFileSync(raw, 'utf8') : raw) : null;
if (!mandate && process.env.SIGNER?.trim() !== 'kit') { console.error('FAIL set MANDATE_FILE'); process.exit(1); }
const PAYER = mandate ? mandate.payer : env('PAYER');
const NETWORK = mandate ? mandate.network : ({ mainnet: MAINNET, testnet: TESTNET }[env('NETWORK')] || env('NETWORK'));
if (NETWORK !== TESTNET && NETWORK !== MAINNET) { console.error(`FAIL unknown network ${NETWORK}`); process.exit(1); }
if (mandate && (mandate.values?.asset || 'CCD') !== 'CCD') { console.error(`FAIL this agent pays in CCD; the mandate is for ${mandate.values?.asset}`); process.exit(1); }
const KIT = process.env.SIGNER?.trim() === 'kit';
const scan = NETWORK === MAINNET ? 'https://ccdexplorer.io/mainnet/transaction/' : 'https://ccdexplorer.io/testnet/transaction/';
const node = createNode({ host: process.env.CONCORDIUM_NODE || (NETWORK === MAINNET ? 'grpc.mainnet.concordium.software' : undefined) });
const dayTotal = createDayTotal({ network: NETWORK });
const global = await node.grpc.getCryptographicParameters();
const budget = BigInt(Math.round(Number(process.env.BUDGET_CCD?.trim() || '50') * 1e6));

// The agent's wallet: sign with its own key, send, wait until final. Or (SIGNER=kit) Concordium's ccd-agent-kit,
// with the pay guard asked before each signature.
let send;
let kitParts = null;
if (KIT) {
  const { startMcp, createGuard, createKitSender } = await import('../src/kit-signer.js');
  const signer = startMcp(process.env.KIT_SIGNER_MCP || 'ccd-signer-mcp');
  const chain = startMcp(process.env.KIT_CHAIN_MCP || 'ccd-chain-client-mcp');
  const guard = createGuard({ script: env('PAY_GUARD') });
  const kit = createKitSender({ network: NETWORK === MAINNET ? 'mainnet' : 'testnet', sender: PAYER, signer, chain, guard, waitFinal: (h) => node.waitFinal(h) });
  send = kit.send;
  kitParts = { signer, chain, guard, signOnly: kit.signOnly };
} else {
  const agentSigner = buildBasicAccountSigner(env('AGENT_KEY'));
  send = async (json) => {
    const signed = await Transaction.sign(Transaction.signableFromJSON(json), agentSigner);
    const hash = await node.send(Transaction.finalize(signed));
    const fin = await node.waitFinal(hash);
    if (!fin.success) throw new Error(`the transaction ${hash} failed on chain: ${JSON.stringify(fin).slice(0, 200)}`);
    return hash;
  };
}

let targets = (process.env.TARGETS || '').split('\n').map((l) => l.trim()).filter(Boolean);
let facilitators = (process.env.FACILITATORS || 'https://checkout.fizzl.eu,https://concordium-preview-mainnet-production.up.railway.app').split(',').map((s) => s.trim()).filter(Boolean);
const closers = kitParts ? [kitParts.signer.close, kitParts.chain.close] : [];
const DISCOVER = process.env.DISCOVER?.trim() === 'registry' && !targets.length;
if (NETWORK === TESTNET && !DISCOVER) {
  // The rehearsal: our testnet facilitator and an x402 seller, in this process, on the real testnet.
  const sponsor = env('SPONSOR_ADDRESS');
  const payTo = process.env.PAY_TO?.trim() || '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
  const fac = createApp({ network: NETWORK, sponsor, sponsorSigner: buildBasicAccountSigner(env('SPONSOR_KEY')), node, sellers: [payTo], log: { info() {}, error: console.error },
    mandate: createMandateCheck({ network: NETWORK, node, ownerProof: createBuyerProofCheck({ network: NETWORK, node }), exam: createExamLookup() }), dayTotal });
  await new Promise((r) => fac.listen(0, '127.0.0.1', r));
  const facBase = `http://127.0.0.1:${fac.address().port}`;
  const offer = { scheme: 'exact', network: NETWORK, amount: process.env.AMOUNT?.trim() || '1000', asset: 'CCD', payTo, maxTimeoutSeconds: 120, extra: { decimals: 6, feePayer: sponsor, prepare: `${facBase}/prepare` } };
  const shop = http.createServer(async (req, res) => {
    const sig = req.headers['payment-signature'];
    if (!sig) { res.writeHead(402, { 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [offer] })).toString('base64') }); return res.end('{}'); }
    const st = await (await fetch(`${facBase}/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x402Version: 2, paymentPayload: JSON.parse(Buffer.from(sig, 'base64').toString()), paymentRequirements: offer }) })).json();
    if (!st.success) { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: st.errorReason, message: st.errorMessage })); }
    res.writeHead(200, { 'content-type': 'application/json', 'payment-response': Buffer.from(JSON.stringify(st)).toString('base64') });
    res.end(JSON.stringify({ bought: 'a testnet rehearsal answer', paid: { tx: st.transaction } }));
  });
  await new Promise((r) => shop.listen(0, '127.0.0.1', r));
  if (!targets.length) targets = [`GET http://127.0.0.1:${shop.address().port}/rehearsal`];
  facilitators = [facBase];
  closers.push(() => fac.close(), () => shop.close());
}
// PREFER_TOKENS (testnet and mainnet; Frits, 6 Dec 2026, mainnet: "Kan die nu niet al aanstaan?"; first: "Geef de voorkeur aan PLT tokens om mee te betalen zoals EURQ
// anders ccd"): "EURQ:1,EUDemo:1,…", the PLT tokens the agent pays in before CCD, in that order, each with its most a
// payment. A token is used only when the seller takes it and the account holds enough (the wallet proxy's balance);
// the pay guard holds it to the owner's pinned rules like CCD.
const { tokenPrefs } = await import('../src/discover.js');
const tokens = tokenPrefs(process.env.PREFER_TOKENS, Number(process.env.MAX_CCD?.trim() || (NETWORK === MAINNET ? '30' : '1')));
const WALLET_PROXY = NETWORK === MAINNET ? 'https://wallet-proxy.mainnet.concordium.software' : 'https://wallet-proxy.testnet.concordium.com';
async function tokenBalance(account, id) {
  const r = await fetch(`${WALLET_PROXY}/v2/accBalance/${account}`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) return null;
  const t = ((await r.json())?.finalizedBalance?.accountTokens || []).find((x) => x?.token?.tokenId === id);
  const b = t?.tokenAccountState?.balance;
  return b && /^\d+$/.test(String(b.value)) ? { value: BigInt(b.value), decimals: Number(b.decimals) } : null;
}
// SKIP_FILE (Frits, 7 Dec 2026: "niet-leverende verkopers overslaan"): the sellers that took a payment before and brought
// nothing back, kept between runs (the workflow caches the file); SKIP_HOSTS adds hosts by hand ("a.com,b.org").
// Each is skipped for SKIP_DAYS (default 7; Frits: "Vaste wachttijd klinkt goed") from its last failure, then retried.
const { readSkip, activeHosts, withUndelivered } = await import('../src/skip-hosts.js');
const SKIP_FILE = process.env.SKIP_FILE?.trim() || '';
const SKIP_DAYS = Number(process.env.SKIP_DAYS?.trim() || '7');
const skipList = readSkip(SKIP_FILE, process.env.SKIP_HOSTS);
const skipNow = activeHosts(skipList, SKIP_DAYS);
const retrying = skipList.filter((h) => !skipNow.includes(h.host)).map((h) => h.host);
if (skipList.length) console.log(`skip list: ${skipNow.length ? skipNow.join(', ') : 'none'} skipped (took a payment, brought nothing back, within ${SKIP_DAYS} days)${retrying.length ? `; ${retrying.join(', ')} past the wait, may be tried again` : ''}`);
let discovery = null;
if (DISCOVER) {
  const { discoverOffers } = await import('../src/discover.js');
  const maxCcd = Number(process.env.MAX_CCD?.trim() || (NETWORK === MAINNET ? '30' : '1'));
  const ours = ['0x6B0F4651eD42893ab58139938175E4a69f175F25', '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3', '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J', '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG', PAYER];
  const ownPayTo = [...ours, ...(process.env.OWN_PAY_TO || '').split(',')].map((x) => x.trim()).filter(Boolean);
  const direct = NETWORK === TESTNET ? TESTNET : null;
  if (direct && (mandate || !KIT)) { console.error('FAIL testnet discovery pays in the x402 exact scheme: SIGNER=kit, no mandate'); process.exit(1); }
  // CATALOG=trust-index (mainnet): also x402 Doctor's Trust Index of Base endpoints, a different handful each run.
  const hour = Math.floor(Date.now() / 3_600_000);
  const TI = 'https://raw.githubusercontent.com/Fizzl13/x402-doctor/trust-data/views/networks/eip155_3a8453';
  const catalog = !direct && process.env.CATALOG?.trim() === 'trust-index' ? { catalogUrls: [`${TI}.part0.json`, `${TI}.part1.json`], catalogSeed: hour } : {};
  const found = await discoverOffers({ network: NETWORK === MAINNET ? 'mainnet' : 'testnet', direct, maxCcd, ownPayTo, ...(direct ? { maxOperations: 150, tokens } : {}), ...catalog, skipHosts: skipNow, log: (m) => console.log(`     ${m}`) });
  const pick = found.offers.length ? Number(process.env.PICK?.trim() || Math.floor(Date.now() / 3_600_000)) % found.offers.length : -1;
  const chosen = found.offers[pick] || null;
  const brief = (o) => o && { agent: o.agent, ...(o.source ? { source: o.source } : {}), method: o.method, url: o.url, ...(o.usd != null ? { usd: o.usd } : {}), ccd: o.ccd, ...(o.options ? { pays_in: o.options.map((x) => `${x.price} ${x.asset}`) } : {}), ...(o.sponsor ? { sponsor: o.sponsor } : {}) };
  discovery = { network: direct ? `testnet (paid directly, ${Object.keys(tokens).length ? `${Object.keys(tokens).join(', ')} before CCD` : 'in CCD'})` : 'mainnet (paid in CCD through Fizzl Pay)', seen: found.seen, offers: found.offers.map(brief), refused: found.refused, chosen: brief(chosen), ...(chosen?.body ? { body: JSON.parse(chosen.body) } : {}) };
  const price = chosen ? (chosen.options ? chosen.options.map((x) => `${x.price} ${x.asset}`).join(' or ') : `${chosen.usd != null ? `$${chosen.usd}, ` : ''}${chosen.ccd} CCD`) : '';
  if (found.seen.catalog) console.log(`trust index: ${found.seen.catalog.endpoints} Base endpoints, ${found.seen.catalog.steady} payable with a go on each of 30 days within $0.10, ${found.seen.catalog.hosts} hosts, ${found.seen.catalog.asked} asked this run`);
  console.log(`registry: ${found.seen.agents} agents, ${found.seen.cards} cards, ${found.seen.x402} x402 services of others, ${found.seen.offers} payable ${direct && Object.keys(tokens).length ? `in ${Object.keys(tokens).join(', ')} or CCD within the limits` : `in CCD within ${maxCcd} CCD`}${chosen ? `; buying ${chosen.agent != null ? `agent #${chosen.agent}'s` : 'from the Trust Index:'} ${chosen.method} ${chosen.url} (${price})` : '; nothing to buy'}`);
  if (chosen) targets = [direct ? `${chosen.method} ${chosen.url} ${chosen.body ?? ''}`.trim() : `POST ${chosen.via} ${chosen.body ?? ''}`.trim()];
}
if (!targets.length && !discovery) targets = ['POST https://buy.fizzl.eu/v1/pay?url=https://ichimoku-signal.fizzl.eu/signal/BTC-USDT'];

// Other sellers' x402 exact scheme (no mandate): the kit signs as the sender, the seller's facilitator submits.
const exactParts = !mandate && kitParts ? { signOnly: kitParts.signOnly, nonceOf: (a) => node.nextNonce(a) } : {};
const agent = createProcurer({ mandate, payer: PAYER, network: NETWORK, global, dayTotal, send, facilitators, budget, ...exactParts, ...(Object.keys(tokens).length ? { tokens, tokenBalance } : {}) });
console.log(`agent ${PAYER.slice(0, 8)}… buys ${targets.length} target(s) ${Object.keys(tokens).length ? `in ${Object.keys(tokens).join(', ')} when it can, else CCD` : 'in CCD'} on ${NETWORK === MAINNET ? 'mainnet' : 'testnet'}, budget ${Number(budget) / 1e6} CCD, ${mandate ? `mandate ${Number(mandate.values.maxPerPayment) / 1e6} CCD a payment and ${Number(mandate.values.maxPerDay) / 1e6} CCD a day` : 'limits: the rules pinned in its card (pay guard)'}${KIT ? ', signing with ccd-agent-kit' : ''}`);
const results = [];
for (const line of targets) {
  const m = /^(?:(GET|POST|PUT)\s+)?(\S+)(?:\s+(.+))?$/i.exec(line);
  const [method, url, given] = [(m[1] || 'GET').toUpperCase(), m[2], m[3]];
  let r;
  const post = method !== 'GET';
  try {
    if (given !== undefined) JSON.parse(given);
    r = await agent.buy({ url, method, headers: { accept: 'application/json', ...(post ? { 'content-type': 'application/json' } : {}) }, body: post ? (given ?? '{}') : null });
  } catch (err) {
    r = err?.name === 'GuardRefusal' ? { url, status: 'refused-by-guard', decision: err.decision, reason: err.message } : { url, status: 'error', reason: String(err?.message || err) };
  }
  results.push(r);
  const paidIn = r.amount_token ? `${r.amount_token} ${r.asset}` : r.amount_ccd ? `${r.amount_ccd} CCD` : '';
  const what = r.tx ? ` ${paidIn}, tx ${scan}${r.tx}` : paidIn ? ` ${paidIn}` : '';
  console.log(`${r.status === 'delivered' ? 'ok  ' : '--  '} ${r.status}${what} :: ${url}${r.reason ? ` (${r.reason})` : ''}${r.mandate ? ` [mandate ${r.mandate.status}]` : ''}`);
  if (r.passed_over?.length) console.log(`     not paid in a PLT token: ${r.passed_over.join('; ')}`);
}
// One over the mandate, on purpose: the agent refuses itself before anything is signed.
const over = mandate ? String(BigInt(mandate.values.maxPerPayment) + 1n) : String(BigInt(Math.round(Number(process.env.OVER_CCD?.trim() || '100') * 1e6)));
if (mandate) try {
  await presentMandate({ mandate, payTo: mandate.payer, amount: over, ref: 'over-the-mandate-on-purpose', dayTotal: over, global });
  console.log(`FAIL ${Number(over) / 1e6} CCD was not refused`); process.exitCode = 1;
} catch (err) { results.push({ status: 'refused-by-agent', amount: over, reason: err.message, on_purpose: true }); console.log(`ok   ${Number(over) / 1e6} CCD (over the mandate, on purpose): refused by the agent itself: ${err.message}`); }
if (kitParts) {
  // And one over the owner's pinned limit, put to the pay guard on purpose (as the kit's sign_transaction would be):
  // it must refuse it. Nothing is signed: the transaction is only built, with a throwaway sponsor key.
  const { kitHexOf } = await import('../src/kit-signer.js');
  const { AccountAddress, CcdAmount, SequenceNumber, TransactionExpiry } = await import('@concordium/web-sdk');
  const { randomBytes } = await import('node:crypto');
  const payTo = results.find((r) => r.payTo)?.payTo || PAYER;
  const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(BigInt(over)), toAddress: AccountAddress.fromBase58(payTo) })
    .addMetadata({ sender: AccountAddress.fromBase58(PAYER), nonce: SequenceNumber.create(1n), expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(Date.now() / 1000) + 60)) })
    .addSponsor(AccountAddress.fromBase58('4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ')).build();
  const sponsored = await Transaction.sponsor(tx, buildBasicAccountSigner(randomBytes(32).toString('hex')));
  const { transactionHex } = kitHexOf(Transaction.toJSON(sponsored));
  const v = await kitParts.guard({ hook_event_name: 'PreToolUse', tool_name: 'mcp__ccd-signer__sign_transaction', tool_input: { transactionHex, role: 'sender' } });
  if (v && v.decision !== 'allow') { results.push({ status: 'refused-by-guard', amount: over, decision: v.decision, reason: v.reason, on_purpose: true }); console.log(`ok   ${Number(over) / 1e6} CCD (over the pinned limit, on purpose): the pay guard said ${v.decision}: ${v.reason}`); }
  else { console.log(`FAIL ${Number(over) / 1e6} CCD over the pinned limit was not refused by the pay guard`); process.exitCode = 1; }
}
const spentTokens = Object.entries(agent.spentTokens || {}).map(([id, v]) => ({ id, atomic: String(v) }));
console.log(`spent this run: ${Number(agent.spent) / 1e6} CCD${spentTokens.length ? ` and ${spentTokens.map((t) => `${t.atomic} atomic ${t.id}`).join(', ')}` : ''}`);
writeFileSync(process.env.PROCURE_OUT || 'procure-result.json', JSON.stringify({ network: NETWORK, agent: PAYER, mandate: Boolean(mandate), signer: KIT ? 'ccd-agent-kit' : 'key', at: new Date().toISOString(), spent_ccd: Number(agent.spent) / 1e6, ...(spentTokens.length ? { spent_tokens: spentTokens } : {}), ...(discovery ? { discovery } : {}), results }, null, 2));
if (SKIP_FILE) {
  const next = withUndelivered(skipList, results);
  writeFileSync(SKIP_FILE, JSON.stringify({ hosts: next }, null, 2));
  const failed = next.filter((h, i) => h.at !== skipList[i]?.at || i >= skipList.length).map((h) => h.host);
  if (failed.length) console.log(`skip list: ${failed.join(', ')} took the payment and brought nothing back: skipped for ${SKIP_DAYS} days`);
}
for (const c of closers) c();
// Red on anything that did not buy what it was sent for: an error, no delivery, or a refusal (the deliberate over-the-mandate one aside).
if (results.some((r) => ['error', 'not-delivered', 'refused-by-facilitator'].includes(r.status) || (['refused-by-agent', 'refused-by-guard'].includes(r.status) && !r.on_purpose))) process.exitCode = 1;
process.exit(process.exitCode ?? 0);
