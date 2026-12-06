// The procurement agent pays in a PLT token before CCD through a facilitator that prepares the payment (src/procure.js
// payPrepared; Frits, 6 Dec 2026: "Geef de voorkeur aan PLT tokens om mee te betalen zoals EURQ anders ccd", for
// mainnet too). A seller offers EURQ and CCD, both through our facilitator (src/app.js, real signatures): the agent pays
// EURQ when its account holds it and the token is within its limit; otherwise, or when the owner's pinned rules refuse
// the token at signing (the pay guard), it pays CCD. It signs only the facilitator's transaction that matches the offer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { parseTokenUpdatePayload } from '@concordium/web-sdk/plt';
import { createApp } from '../src/app.js';
import { transferOf } from '../src/scheme.js';
import { memoText } from '../src/sponsor-first.js';
import { createProcurer } from '../src/procure.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const quiet = { info() {}, error() {} };
function account() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  return { address: AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32))), signer: buildBasicAccountSigner(priv) };
}
const agent = account(), seller = account(), sponsor = account();
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)); });
test.after(() => servers.forEach((s) => s.close()));

class GuardRefusal extends Error { constructor(d, m) { super(m); this.name = 'GuardRefusal'; this.decision = d; } }

async function world({ eurq = '2000000' } = {}) {
  const landed = new Map();
  const node = {
    accountInfo: async (a) => (a === agent.address ? {} : null), nextNonce: async () => 7n, balance: async () => 10n ** 12n,
    token: async (id) => (id === 'EURQ' ? { decimals: 6, paused: false } : null), checkTransfer: async () => null,
    outcome: async (hash) => landed.get(hash) ?? null,
  };
  const fac = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, node, sellers: [seller.address], publicUrl: 'https://ccd.example' });
  const facBase = await listen(fac);
  const ccd = { scheme: 'exact', network: MAINNET, amount: '20000000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { decimals: 6, feePayer: sponsor.address, prepare: `${facBase}/prepare` } };
  const token = { ...ccd, amount: eurq, asset: 'EURQ' };
  const pr = { x402Version: 2, resource: { url: 'https://seller.example/report' }, accepts: [ccd, token] };
  const shop = http.createServer(async (req, res) => {
    const sig = req.headers['payment-signature'];
    if (!sig) { res.writeHead(402, { 'payment-required': Buffer.from(JSON.stringify(pr)).toString('base64'), 'content-type': 'application/json' }); return res.end(JSON.stringify(pr)); }
    const paymentPayload = JSON.parse(Buffer.from(sig, 'base64').toString());
    const reqs = pr.accepts.find((a) => a.asset === paymentPayload.accepted?.asset);
    const st = await (await fetch(`${facBase}/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: reqs }) })).json();
    if (!st.success) { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: `${st.errorReason} ${st.detail || ''}` })); }
    res.writeHead(200, { 'content-type': 'application/json', 'payment-response': Buffer.from(JSON.stringify(st)).toString('base64') });
    res.end(JSON.stringify({ report: 'ok', paid: { asset: reqs.asset } }));
  });
  const url = `${await listen(shop)}/report`;
  const sent = [];
  // The agent's wallet (the kit in a run): sign as the agent, "submit", land it finalized.
  const send = async (json, { refuseTokens = false } = {}) => {
    const tx = Transaction.signableFromJSON(json);
    if (refuseTokens && transferOf(tx)?.asset !== 'CCD') throw new GuardRefusal('deny', "EURQ is a token the owner's rules don't allow");
    const signedTx = await Transaction.sign(tx, agent.signer);
    const t = transferOf(signedTx);
    const memo = t.asset === 'CCD' ? memoText(Buffer.from(signedTx.payload.memo.data).toString('hex')) : memoText(parseTokenUpdatePayload(signedTx.payload).operations[0].transfer.memo);
    const hash = randomBytes(32).toString('hex');
    landed.set(hash, { finalized: true, success: true, sender: agent.address, sponsor: sponsor.address, time: Date.now(), transfers: [{ ...t, memo }] });
    sent.push(t);
    return hash;
  };
  return { url, send, sent, facBase };
}

const buyer = (w, over = {}) => createProcurer({ payer: agent.address, network: MAINNET, send: w.send, budget: 30_000_000n, retries: 1, pauseMs: 0, tokens: { EURQ: 5 },
  tokenBalance: async (a, id) => (a === agent.address && id === 'EURQ' ? { value: 10_000_000n, decimals: 6 } : null), ...over });

test('prepared offers: EURQ first when the account holds it; the facilitator builds it, the agent checks it, the seller settles', async () => {
  const w = await world();
  const a = buyer(w);
  const r = await a.buy({ url: w.url });
  assert.equal(r.status, 'delivered', JSON.stringify(r));
  assert.deepEqual([r.asset, r.amount_token, r.amount_ccd], ['EURQ', '2', undefined]);
  assert.deepEqual(w.sent.map((t) => [t.asset, t.amount]), [['EURQ', 2_000_000n]]);
  assert.equal(r.answer.paid.asset, 'EURQ');
  assert.deepEqual([a.spent, a.spentTokens], [0n, { EURQ: 2_000_000n }], 'the CCD budget untouched');
});

test('prepared offers: CCD when the account holds no EURQ, the price is above the token limit, or the guard refuses the token', async () => {
  const w = await world();
  const none = await buyer(w, { tokenBalance: async () => null }).buy({ url: w.url });
  assert.deepEqual([none.status, none.asset, none.amount_ccd], ['delivered', 'CCD', '20']);
  assert.deepEqual(none.passed_over, ['EURQ: the account holds none']);

  const dear = await world({ eurq: '9000000' });
  const over = await buyer(dear).buy({ url: dear.url });
  assert.equal(over.asset, 'CCD');
  assert.match(over.passed_over[0], /EURQ: 9, above the 5 EURQ a payment/);

  const g = await world();
  const guarded = await buyer(g, { send: (json) => g.send(json, { refuseTokens: true }) }).buy({ url: g.url });
  assert.equal(guarded.status, 'delivered', JSON.stringify(guarded));
  assert.equal(guarded.asset, 'CCD');
  assert.match(guarded.passed_over[0], /EURQ: the pay guard said deny/);
  assert.deepEqual(g.sent.map((t) => t.asset), ['CCD'], 'nothing was sent in EURQ');

  // No token list (as before): CCD, nothing else asked.
  const p = await world();
  const plain = await createProcurer({ payer: agent.address, network: MAINNET, send: p.send, retries: 1, pauseMs: 0 }).buy({ url: p.url });
  assert.deepEqual([plain.asset, plain.passed_over], ['CCD', undefined]);
});

test('prepared offers: a facilitator that builds another token transfer than the offer is refused, then CCD', async () => {
  const w = await world();
  const lying = async (url, init) => {
    const res = await fetch(url, init);
    if (!String(url).endsWith('/prepare')) return res;
    const p = await res.json();
    const req = JSON.parse(init.body);
    if (req.paymentRequirements.asset !== 'EURQ') return new Response(JSON.stringify(p), { status: res.status, headers: { 'content-type': 'application/json' } });
    // Ask the same facilitator for a bigger EURQ payment and hand that back instead.
    const bigger = await (await fetch(url, { ...init, body: JSON.stringify({ ...req, paymentRequirements: { ...req.paymentRequirements, amount: '4000000' } }) })).json();
    return new Response(JSON.stringify({ ...p, transaction: bigger.transaction }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const r = await buyer(w, { fetchImpl: lying }).buy({ url: w.url });
  assert.equal(r.asset, 'CCD', JSON.stringify(r));
  assert.match(r.passed_over[0], /EURQ: refused-by-agent: .*it moves 4 EURQ, not 2/);
  assert.deepEqual(w.sent.map((t) => t.asset), ['CCD']);
});
