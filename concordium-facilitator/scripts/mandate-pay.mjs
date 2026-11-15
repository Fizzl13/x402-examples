// An agent paying on its own with its owner's mandate, on the live Concordium testnet (src/mandate.js, src/app.js):
// the facilitator runs in this process (with the testnet sponsor's key), the mandate is checked against the real
// chain (the owner's registry, the credential's status, the zero-knowledge proofs), and the payment really lands.
// Then the same agent tries again once more than the mandate allows. Testnet only; keys come from secrets.
//
//   MANDATE_FILE  the agent's mandate file (JSON, the credential its owner issued with mandate/mandate_issuer.js; it holds the
//                 agent's Web3 ID key): its `payer` is the account the agent pays from
//   AGENT_KEY     that account's signing key (hex)
//   SPONSOR_ADDRESS, SPONSOR_KEY  the testnet facilitator's sponsor
//   PAY_TO        the seller paid (default the demo seller 3HFb…); AMOUNT in microCCD (default 1000)
//   node scripts/mandate-pay.mjs
import crypto from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { createNode } from '../src/node.js';
import { createBuyerProofCheck } from '../src/proof.js';
import { MANDATE_EXTENSION, createDayTotal, createExamLookup, createMandateCheck, presentMandate } from '../src/mandate.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const env = (k) => { const v = process.env[k]?.trim(); if (!v) { console.error(`FAIL set ${k}`); process.exit(1); } return v; };
const raw = env('MANDATE_FILE');
const mandate = JSON.parse(existsSync(raw) ? readFileSync(raw, 'utf8') : raw);
if (mandate.network !== TESTNET) { console.error('FAIL the mandate is not for testnet'); process.exit(1); }
const payer = mandate.payer;
const agentSigner = buildBasicAccountSigner(env('AGENT_KEY'));
const sponsor = env('SPONSOR_ADDRESS');
const payTo = process.env.PAY_TO?.trim() || '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const amount = process.env.AMOUNT?.trim() || '1000';
const ok = (m) => console.log(`ok   ${m}`);
const fail = (m) => { console.log(`FAIL ${m}`); process.exitCode = 1; };

const node = createNode({ host: process.env.CONCORDIUM_NODE || undefined });
const dayTotal = createDayTotal({ network: TESTNET });
const app = createApp({
  network: TESTNET, sponsor, sponsorSigner: buildBasicAccountSigner(env('SPONSOR_KEY')), node, sellers: [payTo], log: { info() {}, error: console.error },
  mandate: createMandateCheck({ network: TESTNET, node, ownerProof: createBuyerProofCheck({ network: TESTNET, node }), exam: createExamLookup() }),
  dayTotal,
});
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.address().port}`;
const post = async (path, body) => { const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
const global = await node.grpc.getCryptographicParameters();
const requirements = (amt) => ({ scheme: 'exact', network: TESTNET, amount: amt, asset: 'CCD', payTo, maxTimeoutSeconds: 120, extra: { feePayer: sponsor, mandate: true } });

// One payment as the agent makes it: its own ticket, its count of today, its proof, /prepare, sign, send, settle.
async function payOnce(amt) {
  const r = requirements(amt);
  const ticket = crypto.randomBytes(24).toString('base64url');
  const spent = await dayTotal(payer, 'CCD');
  let file;
  try { file = await presentMandate({ mandate, payTo, amount: amt, ref: ticket, dayTotal: String(spent + BigInt(amt)), global }); } catch (err) {
    return { refusedByAgent: err.message };
  }
  const p = await post('/prepare', { paymentRequirements: r, sender: payer, ticket, extensions: { [MANDATE_EXTENSION]: file } });
  if (p.status !== 200) return { prepare: p };
  const signed = await Transaction.sign(Transaction.signableFromJSON(p.transaction), agentSigner);
  const hash = await node.send(Transaction.finalize(signed));
  const fin = await node.waitFinal(hash);
  if (!fin.success) return { hash, chain: fin };
  const settled = await post('/settle', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload: { submittedTransaction: { hash, ticket } }, extensions: { [MANDATE_EXTENSION]: file } }, paymentRequirements: r });
  return { hash, settled, mandateAtPrepare: p.extensions?.[MANDATE_EXTENSION] };
}

console.log(`agent ${payer.slice(0, 8)}… pays ${payTo.slice(0, 8)}… ${amount} microCCD with its mandate (registry <${mandate.registry.index},${mandate.registry.subindex}>, holder ${mandate.holder.public.slice(0, 10)}…)`);
const a = await payOnce(amount);
if (a.settled?.success) {
  const m = a.settled.extensions?.[MANDATE_EXTENSION] ?? {};
  ok(`paid on its own: ${a.hash} (https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=${a.hash}); mandate ${m.status}, owner ${String(m.owner).slice(0, 8)}… (${(m.facts || []).join(', ')}), today ${m.day_total} microCCD in all`);
} else if (a.refusedByAgent) fail(`the agent could not prove its mandate: ${a.refusedByAgent}`);
else if (a.prepare) fail(`/prepare refused: ${a.prepare.status} ${a.prepare.error} ${a.prepare.message ?? ''}`);
else fail(`not settled: ${JSON.stringify(a.settled ?? a.chain).slice(0, 300)}`);

// More than the mandate allows per payment: the agent refuses before anything is signed or sent.
const over = String(BigInt(mandate.values.maxPerPayment) + 1n);
const b = await payOnce(over);
b.refusedByAgent ? ok(`${over} microCCD (over the mandate): the agent refused itself: ${b.refusedByAgent}`) : fail(`${over} microCCD was not refused by the agent: ${JSON.stringify(b).slice(0, 200)}`);
app.close();
process.exit(process.exitCode ?? 0);
