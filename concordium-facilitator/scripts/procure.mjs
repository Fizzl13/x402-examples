// The procurement agent, run once (src/procure.js): it buys each target in CCD within its owner's mandate, then tries
// one purchase over the mandate and refuses itself. Keys come from secrets; it runs only when Frits starts it.
//
//   MANDATE_FILE  the agent's mandate file (JSON; it holds the agent's Web3 ID key): its `payer` is the paying account
//   AGENT_KEY     that account's signing key (hex)
//   TARGETS       what to buy, one per line: "[METHOD ]URL" (default on mainnet: Fizzl Pay buying Ichimoku's BTC
//                 signal, an endpoint that takes only USDC on Base)
//   BUDGET_CCD    the most this run spends (default 50)
//   FACILITATORS  the facilitators the agent pays through, comma-separated (default: Fizzl's mainnet facilitator)
//   PROCURE_OUT   where the JSON result goes (default procure-result.json)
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
const raw = env('MANDATE_FILE');
const mandate = JSON.parse(existsSync(raw) ? readFileSync(raw, 'utf8') : raw);
const NETWORK = mandate.network;
if (NETWORK !== TESTNET && NETWORK !== MAINNET) { console.error(`FAIL unknown network ${NETWORK}`); process.exit(1); }
if ((mandate.values?.asset || 'CCD') !== 'CCD') { console.error(`FAIL this agent pays in CCD; the mandate is for ${mandate.values?.asset}`); process.exit(1); }
const agentSigner = buildBasicAccountSigner(env('AGENT_KEY'));
const scan = NETWORK === MAINNET ? 'https://ccdexplorer.io/mainnet/transaction/' : 'https://ccdexplorer.io/testnet/transaction/';
const node = createNode({ host: process.env.CONCORDIUM_NODE || (NETWORK === MAINNET ? 'grpc.mainnet.concordium.software' : undefined) });
const dayTotal = createDayTotal({ network: NETWORK });
const global = await node.grpc.getCryptographicParameters();
const budget = BigInt(Math.round(Number(process.env.BUDGET_CCD?.trim() || '50') * 1e6));

// The agent's wallet: sign with its own key, send, wait until final.
async function send(json) {
  const signed = await Transaction.sign(Transaction.signableFromJSON(json), agentSigner);
  const hash = await node.send(Transaction.finalize(signed));
  const fin = await node.waitFinal(hash);
  if (!fin.success) throw new Error(`the transaction ${hash} failed on chain: ${JSON.stringify(fin).slice(0, 200)}`);
  return hash;
}

let targets = (process.env.TARGETS || '').split('\n').map((l) => l.trim()).filter(Boolean);
let facilitators = (process.env.FACILITATORS || 'https://checkout.fizzl.eu,https://concordium-preview-mainnet-production.up.railway.app').split(',').map((s) => s.trim()).filter(Boolean);
const closers = [];
if (NETWORK === TESTNET) {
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
if (!targets.length) targets = ['POST https://buy.fizzl.eu/v1/pay?url=https://ichimoku-signal.fizzl.eu/signal/BTC-USDT'];

const agent = createProcurer({ mandate, global, dayTotal, send, facilitators, budget });
console.log(`agent ${mandate.payer.slice(0, 8)}… buys ${targets.length} target(s) in CCD on ${NETWORK === MAINNET ? 'mainnet' : 'testnet'}, budget ${Number(budget) / 1e6} CCD, mandate ${Number(mandate.values.maxPerPayment) / 1e6} CCD a payment and ${Number(mandate.values.maxPerDay) / 1e6} CCD a day`);
const results = [];
for (const line of targets) {
  const m = /^(GET|POST|PUT)\s+(\S+)$/i.exec(line);
  const [method, url] = m ? [m[1].toUpperCase(), m[2]] : ['GET', line];
  let r;
  const post = method !== 'GET';
  try { r = await agent.buy({ url, method, headers: { accept: 'application/json', ...(post ? { 'content-type': 'application/json' } : {}) }, body: post ? '{}' : null }); } catch (err) { r = { url, status: 'error', reason: String(err?.message || err) }; }
  results.push(r);
  const what = r.tx ? ` ${r.amount_ccd} CCD, tx ${scan}${r.tx}` : r.amount_ccd ? ` ${r.amount_ccd} CCD` : '';
  console.log(`${r.status === 'delivered' ? 'ok  ' : '--  '} ${r.status}${what} :: ${url}${r.reason ? ` (${r.reason})` : ''}${r.mandate ? ` [mandate ${r.mandate.status}]` : ''}`);
}
// One over the mandate, on purpose: the agent refuses itself before anything is signed.
const over = String(BigInt(mandate.values.maxPerPayment) + 1n);
try {
  await presentMandate({ mandate, payTo: mandate.payer, amount: over, ref: 'over-the-mandate-on-purpose', dayTotal: over, global });
  console.log(`FAIL ${Number(over) / 1e6} CCD was not refused`); process.exitCode = 1;
} catch (err) { results.push({ status: 'refused-by-agent', amount: over, reason: err.message, on_purpose: true }); console.log(`ok   ${Number(over) / 1e6} CCD (over the mandate, on purpose): refused by the agent itself: ${err.message}`); }
console.log(`spent this run: ${Number(agent.spent) / 1e6} CCD`);
writeFileSync(process.env.PROCURE_OUT || 'procure-result.json', JSON.stringify({ network: NETWORK, agent: mandate.payer, at: new Date().toISOString(), spent_ccd: Number(agent.spent) / 1e6, results }, null, 2));
for (const c of closers) c();
// Red on anything that did not buy what it was sent for: an error, no delivery, or a refusal (the deliberate over-the-mandate one aside).
if (results.some((r) => ['error', 'not-delivered', 'refused-by-facilitator'].includes(r.status) || (r.status === 'refused-by-agent' && !r.on_purpose))) process.exitCode = 1;
process.exit(process.exitCode ?? 0);
