// The procurement agent pays other sellers' x402 exact scheme on Concordium (@x402/concordium, src/procure.js
// payExact): a sponsored offer without extra.prepare. The agent signs first (signOnly, the kit's signer in a run), the
// seller's own facilitator (here src/app.js with a stand-in node, real signature checks) adds the sponsor signature
// and submits. A seller that doesn't settle costs nothing; with a mandate the agent doesn't take such offers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { createProcurer } from '../src/procure.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const quiet = { info() {}, error() {} };
function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  return { address, signer: buildBasicAccountSigner(priv), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } } } } };
}
const buyer = account(), seller = account(), sponsor = account();
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)); });
test.after(() => servers.forEach((s) => s.close()));

async function world({ deliver = true, extra = {}, token = null } = {}) {
  const sent = [];
  const fac = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, sellers: [seller.address], node: {
    accountInfo: async (a) => (a === buyer.address ? buyer.info : null), nextNonce: async () => 5n, balance: async () => 10n ** 9n, token: async (id) => (token && id === token.id ? { decimals: token.decimals, paused: false } : null), tokenBalance: async () => 10n ** 12n,
    send: async (tx) => { sent.push(tx); return `hash${sent.length}`; }, waitFinal: async () => ({ success: true }),
  } });
  const facBase = await listen(fac);
  const offer = { scheme: 'exact', network: TESTNET, amount: '500000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 300, extra: { feePayer: sponsor.address, ...extra } };
  const tokenOffer = token && { scheme: 'exact', network: TESTNET, amount: token.amount, asset: token.id, payTo: seller.address, maxTimeoutSeconds: 300, extra: { feePayer: sponsor.address, decimals: token.decimals } };
  const pr = { x402Version: 2, resource: { url: 'https://seller.example/x402/review' }, accepts: [...(tokenOffer ? [tokenOffer] : []), offer] };
  const shop = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    if (JSON.parse(raw || '{}').question?.length < 10) { res.writeHead(400); return res.end('{"error":"send a question"}'); }
    const sig = req.headers['payment-signature'];
    if (!sig) { res.writeHead(402, { 'payment-required': Buffer.from(JSON.stringify(pr)).toString('base64'), 'content-type': 'application/json' }); return res.end(JSON.stringify(pr)); }
    if (!deliver) { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ...pr, error: 'Payment rejected: busy' })); }
    const paymentPayload = JSON.parse(Buffer.from(sig, 'base64').toString());
    const reqs = pr.accepts.find((a) => a.asset === paymentPayload.accepted?.asset) ?? offer;
    const st = await (await fetch(`${facBase}/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: reqs }) })).json();
    if (!st.success) { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: `Settlement failed: ${st.errorReason} ${st.detail || ''}` })); }
    res.writeHead(200, { 'content-type': 'application/json', 'payment-response': Buffer.from(JSON.stringify(st)).toString('base64') });
    res.end(JSON.stringify({ review: { score: 6 }, payment: st }));
  });
  return { sent, url: `${await listen(shop)}/x402/review` };
}
const signOnly = async (json) => { const s = await Transaction.sign(Transaction.signableFromJSON(json), buyer.signer); return JSON.parse(JSON.stringify(Transaction.toJSON(s), (k, v) => (typeof v === 'bigint' ? Number(v) : v))); };
const body = JSON.stringify({ question: 'What does an agent registry add?', answer: 'An on-chain identity buyers can check before they pay.' });

test('payExact: signs first, the seller\'s facilitator sponsors, checks the signature and submits; the answer comes back', async () => {
  const w = await world();
  const signed = [];
  const agent = createProcurer({ payer: buyer.address, network: TESTNET, budget: 2_000_000n, nonceOf: async () => 5n, signOnly: async (j) => { signed.push(j); return signOnly(j); } });
  const r = await agent.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 'delivered', JSON.stringify(r));
  assert.equal(r.amount_ccd, '0.5');
  assert.equal(r.tx, 'hash1');
  assert.equal(r.answer.review.score, 6);
  assert.equal(w.sent.length, 1, 'submitted once, by the seller\'s facilitator');
  const tx = Transaction.signableFromJSON(signed[0]);
  assert.equal(AccountAddress.toBase58(tx.header.sponsor.account), sponsor.address, 'the fee on the seller\'s sponsor');
  assert.equal(agent.spent, 500000n);
});

test('payExact: a seller that does not settle costs nothing; the budget, a self-sponsor and a mandate are refused first', async () => {
  const w = await world({ deliver: false });
  const agent = createProcurer({ payer: buyer.address, network: TESTNET, nonceOf: async () => 5n, signOnly });
  const r = await agent.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 'not-delivered');
  assert.match(r.reason, /busy/);
  assert.deepEqual([w.sent.length, agent.spent], [0, 0n]);

  const poor = createProcurer({ payer: buyer.address, network: TESTNET, budget: 100_000n, nonceOf: async () => 5n, signOnly: async () => { throw new Error('should not sign'); } });
  assert.equal((await poor.buy({ url: w.url, method: 'POST', body })).status, 'refused-by-agent');

  const allow = await world({ extra: { sponsorScope: 'allowlist_only' } });
  assert.equal((await agent.buy({ url: allow.url, method: 'POST', body })).status, 'no-offer', 'a sponsor that only sponsors its allow list is not taken');

  const withMandate = createProcurer({ mandate: { payer: buyer.address, network: TESTNET, values: { asset: 'CCD' } }, nonceOf: async () => 5n, signOnly: async () => { throw new Error('should not sign'); } });
  assert.equal((await withMandate.buy({ url: w.url, method: 'POST', body })).status, 'no-offer', 'a mandate needs a facilitator that checks it');
});

test('PLT first: a seller that takes EUDemo and CCD is paid in EUDemo when the account holds it; otherwise in CCD (Frits, 6 Dec 2026)', async () => {
  const { parseTokenUpdatePayload } = await import('@concordium/web-sdk/plt');
  const w = await world({ token: { id: 'EUDemo', decimals: 6, amount: '400000' } });
  const signed = [];
  const tokens = { EURQ: 1, EUDemo: 1 };
  const rich = createProcurer({ payer: buyer.address, network: TESTNET, budget: 2_000_000n, nonceOf: async () => 5n, tokens,
    tokenBalance: async (a, id) => (a === buyer.address && id === 'EUDemo' ? { value: 99_000_000n, decimals: 6 } : null),
    signOnly: async (j) => { signed.push(j); return signOnly(j); } });
  const r = await rich.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 'delivered', JSON.stringify(r));
  assert.deepEqual([r.asset, r.amount_token, r.amount_ccd], ['EUDemo', '0.4', undefined]);
  const tx = Transaction.signableFromJSON(signed[0]);
  const op = parseTokenUpdatePayload(tx.payload);
  assert.equal(op.tokenId.value, 'EUDemo');
  assert.equal(op.operations[0].transfer.amount.value, 400000n);
  assert.deepEqual([rich.spent, rich.spentTokens], [0n, { EUDemo: 400000n }], 'the CCD budget is not touched');

  // No EUDemo in the account (or not enough): CCD, and the reason the token was passed over is kept.
  const poor = createProcurer({ payer: buyer.address, network: TESTNET, budget: 2_000_000n, nonceOf: async () => 5n, tokens,
    tokenBalance: async () => ({ value: 1000n, decimals: 6 }), signOnly });
  const c = await poor.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(c.status, 'delivered', JSON.stringify(c));
  assert.deepEqual([c.asset, c.amount_ccd], ['CCD', '0.5']);
  assert.deepEqual(c.passed_over, ['EUDemo: the account holds 0.001']);
  assert.equal(poor.spent, 500000n);

  // Above the token's own limit: CCD.
  const strict = createProcurer({ payer: buyer.address, network: TESTNET, nonceOf: async () => 5n, tokens: { EUDemo: 0.1 },
    tokenBalance: async () => ({ value: 99_000_000n, decimals: 6 }), signOnly });
  const d = await strict.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(d.asset, 'CCD');
  assert.match(d.passed_over[0], /above the 0.1 EUDemo a payment/);

  // The owner's rules don't allow the token (the guard refuses it at signing): CCD, which the guard checks too.
  class GuardRefusal extends Error { constructor(d, m) { super(m); this.name = 'GuardRefusal'; this.decision = d; } }
  const guarded = createProcurer({ payer: buyer.address, network: TESTNET, nonceOf: async () => 5n, tokens,
    tokenBalance: async () => ({ value: 99_000_000n, decimals: 6 }),
    signOnly: async (j) => { if (JSON.stringify(j).includes('tokenUpdate')) throw new GuardRefusal('deny', "EUDEMO is a token the owner's rules don't allow"); return signOnly(j); } });
  const e = await guarded.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(e.status, 'delivered', JSON.stringify(e));
  assert.equal(e.asset, 'CCD');
  assert.match(e.passed_over.join(' '), /EUDemo: the pay guard said deny/);

  // Without a token list nothing changes: CCD.
  const plain = createProcurer({ payer: buyer.address, network: TESTNET, nonceOf: async () => 5n, signOnly });
  assert.equal((await plain.buy({ url: w.url, method: 'POST', body, headers: { 'content-type': 'application/json' } })).asset, 'CCD');
});
