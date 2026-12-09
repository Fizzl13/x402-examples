// An agent paying from its own account with its owner's approval of exactly that payment (src/approval.js), through a
// live facilitator that checks approvals (its /supported lists agent-os-decision-receipt) and sponsors the fee.
// The owner made the approval on GET /mandate/approve (it holds the terms, the ticket and the signed receipt) and
// handed it to the agent; it holds for 15 minutes. Keys come from secrets.
//
//   APPROVAL         the JSON the approval page hands over: { network, payer, payTo, amount, asset, ticket, receipt }
//   AGENT_KEY        the signing key (hex) of the paying account (`payer`)
//   OWNER_PROOF      the owner's one-time adult proof (JSON), or MANDATE_FILE: a mandate file of the same owner, whose
//                    ownerProof is used
//   FACILITATOR_URL  the facilitator (default https://ccd-facilitator.fizzl.eu on testnet, https://checkout.fizzl.eu on mainnet)
//   node scripts/approval-pay.mjs
import { readFileSync, existsSync } from 'node:fs';
import { Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createNode } from '../src/node.js';
import { APPROVAL_EXTENSION } from '../src/approval.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const env = (k) => { const v = process.env[k]?.trim(); if (!v) { console.error(`FAIL set ${k}`); process.exit(1); } return v; };
const json = (v) => JSON.parse(existsSync(v) ? readFileSync(v, 'utf8') : v);
const approval = json(env('APPROVAL'));
const { network, payer, payTo, amount, asset, ticket, receipt } = approval;
if (network !== TESTNET && network !== MAINNET) { console.error(`FAIL unknown network ${network}`); process.exit(1); }
const ownerProof = process.env.OWNER_PROOF?.trim() ? json(process.env.OWNER_PROOF.trim()) : json(env('MANDATE_FILE')).ownerProof;
if (ownerProof?.account && ownerProof.account !== receipt?.signer?.id) { console.error(`FAIL the owner proof is for ${ownerProof.account.slice(0, 8)}…, the approval is signed by ${String(receipt?.signer?.id).slice(0, 8)}…`); process.exit(1); }
const base = (process.env.FACILITATOR_URL?.trim() || (network === MAINNET ? 'https://checkout.fizzl.eu' : 'https://ccd-facilitator.fizzl.eu')).replace(/\/+$/, '');
const scan = network === MAINNET ? 'https://ccdscan.io' : 'https://testnet.ccdscan.io';
const agentSigner = buildBasicAccountSigner(env('AGENT_KEY'));
const node = createNode({ host: process.env.CONCORDIUM_NODE || (network === MAINNET ? 'grpc.mainnet.concordium.software' : undefined) });
const post = async (path, body) => { const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
const fail = (m) => { console.log(`FAIL ${m}`); process.exit(1); };

const sup = await (await fetch(`${base}/supported`)).json();
const kind = (sup.kinds || []).find((k) => k.network === network);
if (!kind) fail(`${base} does not settle ${network}`);
if (!(sup.extensions || []).includes(APPROVAL_EXTENSION)) fail(`${base} does not check owner approvals`);
const left = Date.parse(receipt?.payload?.decided_at) + 15 * 60_000 - Date.now();
console.log(`agent ${payer.slice(0, 8)}… pays ${payTo.slice(0, 8)}… ${amount} ${asset} with ${String(receipt?.signer?.id).slice(0, 8)}…'s approval (ticket ${ticket.slice(0, 8)}…, ${Math.max(0, Math.round(left / 1000))} s left) through ${base}`);
// A seller that sells only to agents with their owner's say-so: extra.mandate (a mandate or an approval).
const requirements = { scheme: 'exact', network, amount: String(amount), asset, payTo, maxTimeoutSeconds: 120, extra: { feePayer: kind.extra.feePayer, mandate: true } };
const extensions = { [APPROVAL_EXTENSION]: { receipt, ownerProof } };
const p = await post('/prepare', { paymentRequirements: requirements, sender: payer, ticket, extensions });
if (p.status !== 200) fail(`/prepare refused: ${p.status} ${p.error ?? ''} ${p.reasonCode ? `[${p.reasonCode}] ` : ''}${p.message ?? ''}`);
console.log(`ok   /prepare: approval ${p.extensions?.[APPROVAL_EXTENSION]?.status}, owner ${String(p.extensions?.[APPROVAL_EXTENSION]?.owner).slice(0, 8)}… (${(p.extensions?.[APPROVAL_EXTENSION]?.facts || []).join(', ')})`);
const signed = await Transaction.sign(Transaction.signableFromJSON(p.transaction), agentSigner);
const hash = await node.send(Transaction.finalize(signed));
const fin = await node.waitFinal(hash);
if (!fin.success) fail(`the transaction failed on chain: ${hash}`);
const st = await post('/settle', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload: { submittedTransaction: { hash, ticket } }, extensions }, paymentRequirements: requirements });
if (!st.success) fail(`not settled: ${st.errorReason ?? ''} ${st.errorMessage ?? ''} (${hash})`);
console.log(`ok   paid with the owner's approval: ${hash} (${scan}/?dcount=1&dentity=transaction&dhash=${hash})`);
// The same approval again: refused before anything is signed.
const again = await post('/prepare', { paymentRequirements: requirements, sender: payer, ticket, extensions });
again.status !== 200 ? console.log(`ok   the same approval again is refused: ${again.status} ${again.message ?? again.error}`) : fail('the same approval was accepted twice');
process.exit(0);
