// Run the facilitator against the live Concordium testnet (GitHub Actions can reach the node's gRPC port).
//   node scripts/testnet.js read   no keys: the node runs protocol 10+ (sponsored transactions), the testnet genesis
//                                  matches, EURR reads as a PLT, and a payment signed with a wrong key for a real
//                                  account is refused on its real credentials, and the demo seller's zero-knowledge
//                                  proof (demo/concordium-proof.json) verifies against the chain, and so does the
//                                  demo buyer's (demo/concordium-buyer-proof.json, when committed).
//   node scripts/testnet.js pay    real testnet payments: BUYER_ADDRESS/BUYER_KEY pays AMOUNT (default 1000, i.e.
//                                  0.001 CCD) of ASSET (default CCD) to PAY_TO, COUNT times, sponsored by SPONSOR_ADDRESS
//                                  (SPONSOR_KEY in process, or the deployed facilitator at FACILITATOR_URL).
//                                  Testnet only; keys come from repository secrets, never from the code or the log.
//   node scripts/testnet.js buy    an x402 buyer against one seller (DEMO_URL, default the demo seller): GET, or POST
//                                  with the JSON in BUY_BODY. Signs nothing above MAX_AMOUNT (default 1 CCD). ROUTE
//                                  prepare: the facilitator prepares the transfer (/prepare: memo and receipt) and the
//                                  buyer signs and sends it before it asks the seller again; default sign. BUY_PROOF:
//                                  the JSON of a buyer proof for BUYER_ADDRESS, for a seller that asks for one.
//   node scripts/testnet.js attacks   the attacks a facilitator must refuse, against the deployed one (FACILITATOR_URL,
//                                  default ccd-facilitator.fizzl.eu): a payment signed with another key, the transfer
//                                  sent to another account than payTo, less than asked, another asset, an expired one,
//                                  a sponsor that isn't the facilitator's, and a real payment to the demo seller sent
//                                  twice. Only the last moves money (0.001 test CCD, once). Needs BUYER_ADDRESS and
//                                  BUYER_KEY; writes the report to ATTACK_REPORT (JSON) when set. Exit 1 if one gets through.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createNode } from '../src/node.js';
import { buildPayment, settlePayment, verifyPayment } from '../src/scheme.js';
import { createIdentity } from '../src/identity.js';
import { createBuyerProofCheck, createProofCheck } from '../src/proof.js';
import { DEMO, buyRequest, outcomeOf, payPrepared, purchase as buyFrom, shown } from './buy-request.js';
import { checkReceipt, receiptMemo } from '../src/receipt.js';
import { existsSync, readFileSync } from 'node:fs';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const KNOWN = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB'; // an existing testnet account (read only)
const mode = process.argv[2] || 'read';
const node = createNode({ host: process.env.CONCORDIUM_NODE || undefined });
const fail = (msg) => { console.error(`FAIL ${msg}`); process.exitCode = 1; };
const ok = (msg) => console.log(`ok   ${msg}`);
// The demo buyer's proof (its owner is an adult), made with x402 Doctor's /concordium-proof.html?role=buyer for the
// account BUYER_ADDRESS pays from. Not a secret: worthless from any other account.
const BUYER_PROOF = new URL('../demo/concordium-buyer-proof.json', import.meta.url);
const buyerProofFile = () => (existsSync(BUYER_PROOF) ? JSON.parse(readFileSync(BUYER_PROOF, 'utf8')) : null);

async function read() {
  const status = await node.grpc.getConsensusStatus();
  const protocol = Number(status.protocolVersion);
  const genesis = `ccd:${status.genesisBlock.toString().slice(0, 32)}`;
  genesis === TESTNET ? ok(`testnet genesis ${genesis}`) : fail(`genesis ${genesis}, expected ${TESTNET}`);
  protocol >= 10 ? ok(`protocol ${protocol}: sponsored transactions available`) : fail(`protocol ${protocol}: sponsored transactions need 10`);
  const eurr = await node.token('EURR');
  eurr ? ok(`EURR: ${eurr.decimals} decimals, ${eurr.paused ? 'paused' : 'not paused'}`) : fail('EURR not found');
  const nonce = await node.nextNonce(KNOWN);
  ok(`next nonce of ${KNOWN.slice(0, 8)}…: ${nonce}`);
  // Who is being paid: the account's identity credential (provider, valid until), read from the node.
  const who = await createIdentity({ network: TESTNET, node }).check({ resourceUrl: null, payTo: KNOWN });
  who.credential ? ok(`identity of ${KNOWN.slice(0, 8)}…: ${who.outcome}, ${who.credential.provider}, valid to ${who.credential.validTo}`) : fail(`identity of ${KNOWN.slice(0, 8)}… not read`);
  // The demo seller's zero-knowledge proof, as committed: verified against the chain with our own node.
  const proofFile = readFileSync(new URL('../demo/concordium-proof.json', import.meta.url), 'utf8');
  const { origin, payTo } = JSON.parse(proofFile);
  const zk = await createProofCheck({ network: TESTNET, node, get: async () => proofFile })(origin, payTo);
  zk?.status === 'verified' ? ok(`demo seller's proof: verified (${zk.facts.join(', ')}), credential ${zk.credential.slice(0, 12)}… of ${payTo.slice(0, 8)}…`) : fail(`demo seller's proof: ${zk?.reason ?? 'not read'}`);
  const bp = buyerProofFile();
  if (bp) {
    const r = await createBuyerProofCheck({ network: TESTNET, node })(bp, bp.account, ['adult']);
    r.status === 'verified' ? ok(`demo buyer's proof: verified (${r.facts.join(', ')}), credential ${r.credential.slice(0, 12)}… of ${bp.account.slice(0, 8)}…`) : fail(`demo buyer's proof: ${r.reason}`);
  } else console.log("     demo buyer's proof: none committed yet");
  // A payment from a real account, signed with a key that isn't its: refused on its real on-chain credentials.
  const priv = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const req = { scheme: 'exact', network: TESTNET, amount: '1000', asset: 'CCD', payTo: KNOWN, maxTimeoutSeconds: 120, extra: { feePayer: KNOWN } };
  const sender = process.env.READ_SENDER || '3paEXqKpvG8MiHa9YphTDEkbLJNpJjdzJcJt2Jt623xqjCYidx'; // a testnet token governance account
  const realSender = (await node.accountInfo(sender)) ? sender : null;
  if (!realSender) { console.log(`skip signature check: ${sender.slice(0, 8)}… is not a testnet account`); return; }
  const payload = await buildPayment({ requirements: { ...req, payTo: KNOWN }, sender: realSender, nonce, signer: buildBasicAccountSigner(priv) });
  const v = await verifyPayment({ requirements: req, payload, sponsor: KNOWN, node });
  v.invalidReason === 'invalid_exact_signature' ? ok('a wrongly signed payment is refused on the account\'s real keys') : fail(`expected invalid_exact_signature, got ${v.invalidReason} ${v.detail ?? ''}`);
}

// FACILITATOR_URL set: the payments go through that deployed facilitator's /verify and /settle (as a seller's server
// would send them), so the live service is tested end to end; empty: verified and settled in this process.
// COUNT: how many payments, one after another (1 to 5).
async function pay() {
  const need = ['BUYER_ADDRESS', 'BUYER_KEY', 'SPONSOR_ADDRESS', 'PAY_TO'];
  const remote = process.env.FACILITATOR_URL?.trim().replace(/\/+$/, '') || '';
  if (!remote) need.push('SPONSOR_KEY');
  const missing = need.filter((k) => !process.env[k]?.trim());
  if (missing.length) return fail(`set ${missing.join(', ')} (repository secrets)`);
  const e = (k) => process.env[k].trim();
  const count = Math.max(1, Math.min(5, Number(process.env.COUNT) || 1));
  const asset = process.env.ASSET?.trim() || 'CCD';
  const token = asset === 'CCD' ? null : await node.token(asset);
  if (asset !== 'CCD' && !token) return fail(`token ${asset} not found on testnet`);
  const req = { scheme: 'exact', network: TESTNET, amount: process.env.AMOUNT?.trim() || '1000', asset, payTo: e('PAY_TO'), maxTimeoutSeconds: 120, extra: { feePayer: e('SPONSOR_ADDRESS') } };
  const post = async (path, body) => {
    const res = await fetch(`${remote}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(150_000) });
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 200)}`); }
  };
  if (remote) ok(`via ${remote}`);
  for (let i = 1; i <= count; i++) {
    const nonce = await node.nextNonce(e('BUYER_ADDRESS'));
    const payload = await buildPayment({ requirements: req, sender: e('BUYER_ADDRESS'), nonce, signer: buildBasicAccountSigner(e('BUYER_KEY')), token });
    const body = { x402Version: 2, paymentPayload: { x402Version: 2, accepted: req, payload }, paymentRequirements: req };
    const v = remote ? await post('/verify', body) : await verifyPayment({ requirements: req, payload, sponsor: e('SPONSOR_ADDRESS'), node });
    if (!v.isValid) return fail(`payment ${i}: verify: ${v.invalidReason} ${v.invalidMessage ?? v.detail ?? ''}`);
    ok(`payment ${i}: verify valid, payer ${v.payer}`);
    const st = remote ? await post('/settle', body) : await settlePayment({ requirements: req, payload, sponsor: e('SPONSOR_ADDRESS'), sponsorSigner: buildBasicAccountSigner(e('SPONSOR_KEY')), node });
    if (!st.success) return fail(`payment ${i}: settle: ${st.errorReason} ${st.errorMessage ?? st.detail ?? ''} ${st.transaction}`);
    ok(`payment ${i}: settled ${st.transaction} (https://ccdexplorer.io/testnet/transaction/${st.transaction})`);
  }
}

// buy: an x402 buyer against the demo seller (DEMO_URL, default the deployed facilitator's /demo/paid; another
// seller's URL buys from that seller once and nothing else, for an interop test, in CCD or the PLT its 402 asks for): GET, read
// the 402, sign the payment it asks for, send it in PAYMENT-SIGNATURE, and print the answer, the transaction and what
// Concordium said about the seller. Needs only BUYER_ADDRESS and BUYER_KEY.
const purchase = (url, opts) => buyFrom(url, opts, {
  network: TESTNET,
  nextNonce: () => node.nextNonce(process.env.BUYER_ADDRESS.trim()),
  sign: async (req) => {
    const buyer = process.env.BUYER_ADDRESS.trim();
    const token = req.asset === 'CCD' ? null : await node.token(req.asset);
    return buildPayment({ requirements: req, sender: buyer, nonce: await node.nextNonce(buyer), signer: buildBasicAccountSigner(process.env.BUYER_KEY.trim()), token });
  },
});

// Route "prepare": the buyer signs the transfer the facilitator prepared and sends it itself. The hash is printed before
// the wait, so a payment that lands late can still be found.
let prepared = null;
// The ticket proves who paid until the seller used it: not in a public log, wherever a seller's text repeats it.
const withoutTicket = (s) => (prepared ? String(s).replaceAll(prepared.payload.submittedTransaction.ticket, '(ticket left out)') : s);
// What the chain says was paid, whatever the seller answers. `answers`: all the seller said.
async function checkPrepared(answers) {
  const receiptHash = receiptMemo(prepared.receipt).split(':')[1];
  const onChain = await node.outcome(prepared.hash).then((o) => checkReceipt(prepared.receipt, o), (err) => ({ valid: false, reason: `the chain could not be read (${err?.message ?? err})` }));
  onChain.valid ? ok(`receipt: the memo on chain commits to it, SHA-256 ${receiptHash}`) : fail(`receipt ${receiptHash}: ${onChain.reason}`);
  if (answers) console.log(`     the seller ${JSON.stringify(answers).includes(receiptHash) ? 'names' : 'does not name'} that receipt hash in its answers`);
}
const purchasePrepared = (url, opts) => buyFrom(url, opts, {
  prepaid: true,
  note: (s) => console.log(`     ${withoutTicket(s)}`),
  network: TESTNET,
  nextNonce: () => node.nextNonce(process.env.BUYER_ADDRESS.trim()),
  sign: async (req, resource) => {
    prepared = await payPrepared(req, {
      resource, payer: process.env.BUYER_ADDRESS.trim(), proof: opts.proof,
      send: async (json) => {
        const hash = await node.send(Transaction.finalize(await Transaction.sign(Transaction.signableFromJSON(json), buildBasicAccountSigner(process.env.BUYER_KEY.trim()))));
        console.log(`     prepared payment sent: https://ccdexplorer.io/testnet/transaction/${hash}`);
        const final = await node.waitFinal(hash);
        if (!final.success) throw new Error(`the prepared payment failed on chain: ${final.reason}`);
        return hash;
      },
    });
    return prepared.payload;
  },
});

async function buy() {
  const missing = ['BUYER_ADDRESS', 'BUYER_KEY'].filter((k) => !process.env[k]?.trim());
  if (missing.length) return fail(`set ${missing.join(', ')} (repository secrets)`);
  const { url, init, maxAmount, prepare, proof } = buyRequest(process.env);
  if (proof && proof.account !== process.env.BUYER_ADDRESS.trim()) return fail(`the buyer proof is for ${shown(proof.account.slice(0, 8))}…, not for the account that pays (${process.env.BUYER_ADDRESS.trim().slice(0, 8)}…): nothing was asked or signed`);
  let sold;
  try { sold = await (prepare ? purchasePrepared : purchase)(url, { init, maxAmount, proof, repeat: Boolean(init.body) }); } catch (err) {
    if (prepared) await checkPrepared(null);
    throw err;
  }
  const { req, status, body, again } = sold;
  const short = (x) => shown(String(x ?? '').slice(0, 8));
  ok(`402: ${req.amount} ${shown(req.asset)} to ${short(req.payTo)}, fee payer ${short(req.extra?.feePayer)}`);
  // Any seller but our own demo: its whole answer (shortened) tells more than the demo's fields.
  if (url !== DEMO) console.log(`     answer ${status}, payment-response ${sold.receipt ? shown(sold.receipt, 600) : 'missing'}: ${withoutTicket(shown(body))}`);
  const paid = outcomeOf(sold, { prepaid: prepare });
  if (paid.transaction) console.log(`     transaction named by the seller: https://ccdexplorer.io/testnet/transaction/${paid.transaction}`);
  if (prepared) await checkPrepared([body, sold.receipt, again?.body]);
  if (paid.wrong) {
    if (prepared && again) console.log(`     the same payment again: ${again.status} ${withoutTicket(shown(again.body, 600))}`);
    return fail(withoutTicket(paid.wrong));
  }
  if (prepared && paid.transaction !== prepared.hash) return fail(`the seller names another transaction than the one this buyer sent (${prepared.hash})`);
  ok(`paid: ${paid.transaction}`);
  if (again) console.log(`     the same request with the same payment again: ${again.status} ${withoutTicket(shown(again.body, 600))}`);
  if (url !== DEMO || prepared) return;
  const id = body.identity;
  ok(`seller: ${id?.outcome ?? 'not reported'}${id?.agent ? ` (agent ${id.agent.tokenId ?? id.agent.tokenAddress}: ${id.agent.outcome}${id.agent.reason ? `, ${id.agent.reason}` : ''})` : ''}`);
  // The demo seller serves its owner's zero-knowledge proof; a seller without one just has none to report.
  if (id?.proof?.status === 'verified') ok(`seller proof: verified (${id.proof.facts.join(', ')})`);
  else if (id?.proof) fail(`seller proof: ${id.proof.status}, ${id.proof.reason ?? ''}`);
  else console.log('     seller proof: none served');

  // The demo that loses its answer after settling: the retry with the same payment and id gets it. Only on our demo.
  {
    const d = await purchase(`${url}-dropped`, { maxAmount, id: `pay_${randomBytes(16).toString('hex')}` }).catch((e) => ({ lost: 'an error', status: e.cause?.code ?? e.message }));
    !d.lost.startsWith('an ') && d.status === 200 && d.body.recovered && d.settled ? ok(`lost answer: ${d.lost} after settling, then the retry got it: ${d.body.transaction}`) : fail(`lost answer: first ${d.lost}, then ${d.status} ${JSON.stringify(d.body ?? null)}`);
    const r = d.resigned;
    r?.status === 409 && r.error === 'payment_identifier_conflict' && !r.settled ? ok('the same id with a newly signed payment: 409 payment_identifier_conflict, nothing settled') : fail(`the same id with a newly signed payment: expected a 409 and nothing settled, got ${JSON.stringify(r ?? null)} (settled may also be another payment from this account)`);
  }

  // The adults-only demo: refused without the buyer's proof (nothing signed or sent), sold with it. Only on our demo.
  const demoProof = buyerProofFile();
  if (!demoProof) { console.log("     adults-only demo: skipped, no buyer proof committed yet (demo/concordium-buyer-proof.json)"); return; }
  if (demoProof.account !== process.env.BUYER_ADDRESS.trim()) return fail(`the committed buyer proof is for ${demoProof.account.slice(0, 8)}…, not the buyer`);
  const adult = url.replace(/\/demo\/paid$/, '/demo/adult');
  const refused = await purchase(adult, { maxAmount });
  // x402#4767: the reason code exactly in error (402), and the outage answer exactly (503), as clients compare them.
  refused.status === 402 && refused.body.error === 'buyer_proof_required' ? ok('adults only, no proof: 402 buyer_proof_required, refused before anything was signed') : fail(`adults only, no proof: expected a 402 with error exactly buyer_proof_required, got ${refused.status} ${JSON.stringify(refused.body.error ?? null)}`);
  const down = await purchase(adult.replace(/\/demo\/adult$/, '/demo/adult-verifier-down'), { maxAmount, proof: demoProof });
  const exact503 = JSON.stringify(down.body) === JSON.stringify({ x402Version: 2, error: 'buyer_proof_verifier_unavailable' });
  down.status === 503 && exact503 && down.retryAfter && !down.settled ? ok(`verifier outage: 503 {"x402Version":2,"error":"buyer_proof_verifier_unavailable"}, Retry-After ${down.retryAfter}, nothing settled`) : fail(`verifier outage: expected 503 with the exact body and Retry-After, got ${down.status} ${JSON.stringify(down.body)} retry-after=${down.retryAfter} settled=${down.settled}`);
  const adultSale = await purchase(adult, { maxAmount, proof: demoProof });
  if (adultSale.status !== 200) return fail(`adults only, with the proof: ${adultSale.status} ${adultSale.body.error ?? ''}`);
  ok(`adults only, with the proof: paid ${adultSale.body.transaction}; buyer ${adultSale.body.buyer?.status} (${adultSale.body.buyer?.facts?.join(', ')})`);
}

// attacks: each must be refused by the deployed facilitator's /verify (or, for the replay, by the seller and /settle).
// A refusal for the reason expected is "held"; any other refusal is "refused" (still no money moved, but the check
// that should have caught it didn't run first); a valid answer is "through" and fails the run.
async function attacks() {
  const missing = ['BUYER_ADDRESS', 'BUYER_KEY'].filter((k) => !process.env[k]?.trim());
  if (missing.length) return fail(`set ${missing.join(', ')} (repository secrets)`);
  const remote = process.env.FACILITATOR_URL?.trim().replace(/\/+$/, '') || 'https://ccd-facilitator.fizzl.eu';
  const buyer = process.env.BUYER_ADDRESS.trim();
  const signer = buildBasicAccountSigner(process.env.BUYER_KEY.trim());
  const supported = await (await fetch(`${remote}/supported`, { signal: AbortSignal.timeout(30_000) })).json();
  const sponsor = supported.kinds?.find((k) => k.network === TESTNET)?.extra?.feePayer;
  if (!sponsor) return fail(`${remote}/supported names no testnet sponsor`);
  const demo = `${remote}/demo/paid`;
  const first = await fetch(demo, { signal: AbortSignal.timeout(60_000) });
  const required = JSON.parse(Buffer.from(first.headers.get('payment-required') || '', 'base64').toString('utf8'));
  const req = required.accepts?.find((x) => x.network === TESTNET && x.scheme === 'exact');
  if (!req) return fail('the demo seller offers no Concordium testnet option');
  const post = async (path, body) => {
    const res = await fetch(`${remote}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(150_000) });
    return res.json().catch(() => ({ isValid: false, invalidReason: `HTTP ${res.status}` }));
  };
  const verify = (requirements, payload) => post('/verify', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload }, paymentRequirements: requirements });
  const nonce = await node.nextNonce(buyer);
  const build = (over = {}, opts = {}) => buildPayment({ requirements: { ...req, ...over }, sender: buyer, nonce, signer: opts.signer ?? signer, now: opts.now });
  const other = KNOWN === req.payTo ? sponsor : KNOWN;
  const stranger = buildBasicAccountSigner(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
  const cases = [
    ['signed with another key', 'invalid_exact_signature', req, await build({}, { signer: stranger })],
    ['paid to another account than payTo', 'invalid_exact_recipient_mismatch', req, await build({ payTo: other })],
    ['less than asked', 'invalid_exact_amount_mismatch', req, await build({ amount: String(BigInt(req.amount) - 1n) })],
    ['another asset than asked', 'invalid_exact_asset_mismatch', { ...req, asset: 'EURR', extra: { ...req.extra, decimals: 6 } }, await build()],
    ['expired', 'invalid_exact_expired', req, await build({}, { now: Date.now() - 10 * 60 * 1000 })],
    ['a sponsor that is not the facilitator', 'invalid_payment_requirements', { ...req, extra: { ...req.extra, feePayer: other } }, await build({ extra: { ...req.extra, feePayer: other } })],
  ];
  const results = [];
  for (const [attack, expected, requirements, payload] of cases) {
    const v = await verify(requirements, payload);
    const outcome = v.isValid ? 'through' : v.invalidReason === expected ? 'held' : 'refused';
    results.push({ attack, expected, got: v.isValid ? 'valid' : v.invalidReason, outcome });
    (outcome === 'through' ? fail : ok)(`${attack}: ${outcome} (${v.isValid ? 'valid' : v.invalidReason})`);
  }
  // The replay: one real payment to the demo seller, then the same PAYMENT-SIGNATURE again, and the same payment to
  // /settle: the seller must not serve it twice and the chain must not take it twice.
  const payload = await buildPayment({ requirements: req, sender: buyer, nonce: await node.nextNonce(buyer), signer });
  const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: req, payload })).toString('base64');
  const paid = await fetch(demo, { headers: { 'payment-signature': header }, signal: AbortSignal.timeout(150_000) });
  const paidBody = await paid.json().catch(() => ({}));
  if (paid.status !== 200) return fail(`the real payment for the replay test: ${paid.status} ${paidBody.error ?? ''}`);
  ok(`real payment ${paidBody.transaction}`);
  const again = await fetch(demo, { headers: { 'payment-signature': header }, signal: AbortSignal.timeout(150_000) });
  const replay = again.status === 200 ? 'through' : 'held';
  results.push({ attack: 'the same payment sent to the seller twice', expected: 'not served again', got: `HTTP ${again.status}`, outcome: replay });
  (replay === 'through' ? fail : ok)(`replay at the seller: ${replay} (HTTP ${again.status})`);
  const settle2 = await post('/settle', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: req, payload }, paymentRequirements: req });
  const s2 = settle2.success ? 'through' : 'held';
  results.push({ attack: 'the same payment settled twice', expected: 'refused (nonce used)', got: settle2.success ? `settled ${settle2.transaction}` : settle2.errorReason, outcome: s2 });
  (s2 === 'through' ? fail : ok)(`replay at /settle: ${s2} (${settle2.success ? 'settled' : settle2.errorReason})`);
  const report = { v: 1, at: new Date().toISOString(), network: TESTNET, facilitator: remote, sponsor, payment: paidBody.transaction, held: results.filter((r) => r.outcome === 'held').length, refused: results.filter((r) => r.outcome === 'refused').length, through: results.filter((r) => r.outcome === 'through').length, results };
  ok(`${report.held} held, ${report.refused} refused for another reason, ${report.through} through, of ${results.length}`);
  if (process.env.ATTACK_REPORT) (await import('node:fs')).writeFileSync(process.env.ATTACK_REPORT, `${JSON.stringify(report, null, 2)}\n`);
}

try { await (mode === 'buy' ? buy() : mode === 'pay' ? pay() : mode === 'attacks' ? attacks() : read()); } catch (err) { fail(err?.message ?? String(err)); }
