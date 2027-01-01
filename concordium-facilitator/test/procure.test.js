// The procurement agent (src/procure.js) against a real facilitator (src/app.js) and an x402 seller: it asks the
// price, takes the CCD offer whose facilitator sponsors the fee, proves its mandate (real credential cryptography),
// pays from its own account and gets the answer. It refuses itself, before anything is signed, an offer over the
// mandate, over the run's budget, or through a facilitator it doesn't know; the facilitator refuses a revoked mandate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AccountAddress, Transaction, VerifiablePresentation, buildBasicAccountSigner, verifyPresentation } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { transferOf } from '../src/scheme.js';
import { memoText } from '../src/sponsor-first.js';
import { MANDATE_EXTENSION, REGISTRY_CONTRACT, REGISTRY_MODULE, createMandateCheck } from '../src/mandate.js';
import { createProcurer } from '../src/procure.js';
import { initSync, newKey, signCredential } from '../mandate/mandate_issuer.js';

initSync({ module: readFileSync(new URL('../mandate/mandate_issuer_bg.wasm', import.meta.url)) });
const global = JSON.parse(readFileSync(new URL('./fixtures/global-testnet.json', import.meta.url), 'utf8'));
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const NOW = Date.now();
const quiet = { info() {}, error() {} };
function account() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  return { address: AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32))), signer: buildBasicAccountSigner(priv) };
}
const agent = account(), seller = account(), sponsor = account(), owner = account();
const REG = { index: 9001, subindex: 0 };
// The owner's mandate: 25 CCD a payment, 50 CCD a day, from the agent's account.
const issuer = JSON.parse(newKey());
const holder = JSON.parse(newKey());
const values = { maxPerPayment: 25_000_000, maxPerDay: 50_000_000, asset: 'CCD', payer: agent.address.slice(0, 31) };
const signed = JSON.parse(signCredential(JSON.stringify({ global, holderId: holder.public, issuer: REG, issuerKey: issuer.secret, values })));
const mandate = { network: MAINNET, registry: REG, owner: owner.address, payer: agent.address, holder, values, randomness: signed.randomness, signature: signed.signature, ownerProof: { account: owner.address } };

function world() {
  const landed = new Map();
  const status = { value: 'active' };
  const spent = { value: 0n };
  const amounts = new Map();
  const check = createMandateCheck({
    network: MAINNET, node: null,
    registry: async () => ({ module: REGISTRY_MODULE, name: `init_${REGISTRY_CONTRACT}`, owner: owner.address }),
    verify: async (vp) => (status.value !== 'active' ? { status: status.value } : { status: 'active', verified: verifyPresentation(VerifiablePresentation.fromString(JSON.stringify(vp)), global, [{ type: 'web3', issuerPk: issuer.public }]) }),
    ownerProof: async (p, acc, facts) => (p?.account === acc && facts.includes('adult') ? { status: 'verified', facts: ['adult'] } : { status: 'invalid', reason: 'not the owner' }),
  });
  const node = {
    accountInfo: async (a) => (a === agent.address ? {} : null),
    nextNonce: async () => 7n,
    balance: async () => 10n ** 12n,
    token: async () => null,
    checkTransfer: async () => null,
    outcome: async (hash) => landed.get(hash) ?? null,
  };
  // The agent's wallet: sign the sponsored transaction with the agent's key, "send" it.
  const send = async (json) => {
    const tx = await Transaction.sign(Transaction.signableFromJSON(json), agent.signer);
    const t = transferOf(tx);
    const memo = memoText(Buffer.from(tx.payload.memo.data).toString('hex'));
    const hash = randomBytes(32).toString('hex');
    landed.set(hash, { finalized: true, success: true, sender: agent.address, sponsor: sponsor.address, time: Date.now(), transfers: [{ ...t, memo }] });
    spent.value += t.amount;
    amounts.set(hash, t.amount);
    return hash;
  };
  // What the account paid today, without the payment being settled (as createDayTotal's exclude).
  const dayTotal = async (payer, asset, { exclude = null } = {}) => spent.value - (exclude ? amounts.get(exclude) ?? 0n : 0n);
  return { node, status, spent, check, send, dayTotal };
}

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`)));
async function stand(w, { price = '20000000', settleResource = null } = {}) {
  const fac = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, node: w.node, mandate: w.check, dayTotal: w.dayTotal, sellers: [seller.address], publicUrl: 'https://ccd.example' });
  const facBase = await listen(fac);
  const offer = { scheme: 'exact', network: MAINNET, amount: price, asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { decimals: 6, feePayer: sponsor.address, prepare: `${facBase}/prepare` } };
  const other = { scheme: 'exact', network: 'eip155:8453', amount: '10000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x1111111111111111111111111111111111111111', maxTimeoutSeconds: 120, extra: {} };
  const seen = [];
  // An x402 seller: a 402 with both offers; with a payment, it has the facilitator settle it, then answers.
  const shop = http.createServer(async (req, res) => {
    const sig = req.headers['payment-signature'];
    if (!sig) {
      res.writeHead(402, { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify({ x402Version: 2, accepts: [other, offer], resource: { url: req.url } })).toString('base64') });
      return res.end('{}');
    }
    const paymentPayload = JSON.parse(Buffer.from(sig, 'base64').toString('utf8'));
    seen.push(paymentPayload);
    const r = await fetch(`${facBase}/settle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: settleResource ? { ...offer, resource: settleResource } : offer }) });
    const st = await r.json();
    if (!st.success) { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: st.errorReason })); }
    res.writeHead(200, { 'content-type': 'application/json', 'payment-response': Buffer.from(JSON.stringify(st)).toString('base64') });
    res.end(JSON.stringify({ signal: 'BTC-USDT bullish', paid: { tx: st.transaction } }));
  });
  const shopBase = await listen(shop);
  const close = () => Promise.all([new Promise((r) => fac.close(r)), new Promise((r) => shop.close(r))]);
  return { facBase, shopBase, seen, close };
}
const procurer = (w, s, over = {}) => createProcurer({ mandate, global, dayTotal: w.dayTotal, send: w.send, facilitators: [s.facBase], budget: 100_000_000, pauseMs: 10, ...over });

test('the agent buys on its own: CCD offer, mandate proven, paid from its account, answer and receipt kept', async () => {
  const w = world();
  const s = await stand(w);
  try {
    const out = await procurer(w, s).buy({ url: `${s.shopBase}/signal` });
    assert.equal(out.status, 'delivered', JSON.stringify(out).slice(0, 1500));
    assert.equal(out.amount_ccd, '20');
    assert.equal(out.mandate.status, 'verified', 'the facilitator checked the mandate at /prepare');
    assert.equal(out.settled.success, true);
    assert.equal(out.settled.mandate, 'verified', 'and again at /settle, through the seller');
    assert.equal(out.answer.signal, 'BTC-USDT bullish');
    assert.equal(out.receipt.tx, out.tx);
    assert.ok(s.seen[0].extensions[MANDATE_EXTENSION], 'the payment carries the mandate');
  } finally { await s.close(); }
});

test('refused by the agent before anything is signed: over the mandate, over the budget, an unknown facilitator', async () => {
  const w = world();
  const over = await stand(w, { price: '25000001' });
  try {
    const out = await procurer(w, over).buy({ url: `${over.shopBase}/signal` });
    assert.equal(out.status, 'refused-by-agent');
    assert.match(out.reason, /more than the mandate allows per payment/);
    assert.equal(w.spent.value, 0n, 'nothing sent');
  } finally { await over.close(); }
  const s = await stand(w);
  try {
    const p = procurer(w, s, { budget: 30_000_000 });
    assert.equal((await p.buy({ url: `${s.shopBase}/a` })).status, 'delivered');
    const second = await p.buy({ url: `${s.shopBase}/b` });
    assert.deepEqual([second.status, /budget/.test(second.reason)], ['refused-by-agent', true]);
    const stranger = await procurer(w, s, { facilitators: ['https://someone-else.example'] }).buy({ url: `${s.shopBase}/c` });
    assert.match(stranger.reason, /not one the agent pays through/);
    assert.equal(w.spent.value, 20_000_000n, 'only the first was paid');
  } finally { await s.close(); }
});

test('the daily limit holds across runs, and a revoked mandate is refused by the facilitator', async () => {
  const w = world();
  const s = await stand(w);
  try {
    const p = procurer(w, s);
    assert.equal((await p.buy({ url: `${s.shopBase}/a` })).status, 'delivered');
    assert.equal((await p.buy({ url: `${s.shopBase}/b` })).status, 'delivered');
    const third = await p.buy({ url: `${s.shopBase}/c` });
    assert.equal(third.status, 'refused-by-agent', '60 CCD today is over the 50 CCD a day');
    assert.match(third.reason, /daily limit/);
    w.spent.value = 0n;
    w.status.value = 'revoked';
    const revoked = await p.buy({ url: `${s.shopBase}/d` });
    assert.deepEqual([revoked.status, revoked.http], ['refused-by-facilitator', 403]);
    assert.match(revoked.reason, /mandate_revoked/);
  } finally { await s.close(); }
});

test('no CCD offer, or no payment asked: nothing to buy', async () => {
  const w = world();
  const free = http.createServer((q, r) => { r.writeHead(200); r.end('{}'); });
  const base = await listen(free);
  try {
    const p = createProcurer({ mandate, global, dayTotal: w.dayTotal, send: w.send });
    assert.deepEqual(await p.buy({ url: base }), { status: 'no-payment-asked', http: 200 });
  } finally { await new Promise((r) => free.close(r)); }
});

test("a facilitator that hands back another transaction (more CCD, or another payee): the agent doesn't sign it", async () => {
  const w = world();
  const s = await stand(w);
  try {
    for (const [find, put, why] of [['20000000', '24000000', /moves 24 CCD, not 20/], [seller.address, owner.address, /pays another account/]]) {
      const tamper = async (url, init) => {
        const res = await fetch(url, init);
        if (!String(url).endsWith('/prepare') || res.status !== 200) return res;
        const body = await res.json();
        const text = JSON.stringify(body.transaction);
        assert.ok(text.includes(find), `the transaction JSON names ${find}`);
        return Response.json({ ...body, transaction: JSON.parse(text.split(find).join(put)) });
      };
      const out = await procurer(w, s, { fetchImpl: tamper }).buy({ url: `${s.shopBase}/x` });
      assert.equal(out.status, 'refused-by-agent', JSON.stringify(out).slice(0, 300));
      assert.match(out.reason, why);
    }
    assert.equal(w.spent.value, 0n, 'nothing signed or sent');
  } finally { await s.close(); }
});

test('without a mandate (ccd-agent-kit with the pay guard holds the limits): pays and delivers, carries no mandate', async () => {
  const w = world();
  const s = await stand(w);
  try {
    const p = createProcurer({ mandate: null, payer: agent.address, network: MAINNET, global, dayTotal: w.dayTotal, send: w.send, facilitators: [s.facBase], budget: 100_000_000, pauseMs: 10 });
    const out = await p.buy({ url: `${s.shopBase}/signal` });
    assert.equal(out.status, 'delivered', JSON.stringify(out).slice(0, 1500));
    assert.equal(out.settled.success, true);
    assert.equal(out.answer.signal, 'BTC-USDT bullish');
    assert.equal(s.seen[0].extensions, undefined, 'no mandate in the payment');
    assert.equal(w.spent.value, 20_000_000n);
    const second = await createProcurer({ mandate: null, payer: agent.address, network: MAINNET, global, dayTotal: w.dayTotal, send: w.send, facilitators: [s.facBase], budget: 10_000_000, pauseMs: 10 }).buy({ url: `${s.shopBase}/b` });
    assert.deepEqual([second.status, /budget/.test(second.reason)], ['refused-by-agent', true], 'the run budget still holds');
  } finally { await s.close(); }
  assert.throws(() => createProcurer({ mandate: null, global, send: w.send }), /a payer and a network/);
});

test('the receipt names the resource the 402 gave, so a seller that settles with its own resource string still matches (Fizzl Pay, 3 Dec)', async () => {
  const w = world();
  // Like buy.fizzl.eu: the 402 names the full URL; when it settles it passes a resource of its own in the requirements.
  const s = await stand(w, { settleResource: 'https://buy.example/v1/pay?url=https%3A%2F%2Fseller.example%2Fsignal' });
  try {
    const p = createProcurer({ mandate: null, payer: agent.address, network: MAINNET, global, dayTotal: w.dayTotal, send: w.send, facilitators: [s.facBase], budget: 100_000_000, pauseMs: 10 });
    const out = await p.buy({ url: `${s.shopBase}/signal` });
    assert.equal(out.status, 'delivered', JSON.stringify(out).slice(0, 800));
    assert.equal(s.seen[0].resource.url, '/signal', 'the payment carries the 402\'s resource');
    assert.equal(s.seen[0].payload.submittedTransaction.resource, '/signal', 'and the receipt\'s resource');
  } finally { await s.close(); }
});

test('the chain cannot be read for a moment after the agent paid (503): the same payment is sent again, and delivered', async () => {
  const w = world();
  const s = await stand(w);
  let paid = 0, sends = 0;
  const fetchImpl = async (url, o = {}) => (o.headers?.['payment-signature'] && paid++ === 0
    ? new Response(JSON.stringify({ x402Version: 2, error: 'node_unavailable' }), { status: 503, headers: { 'retry-after': '30' } })
    : fetch(url, o));
  try {
    const out = await procurer(w, s, { fetchImpl, send: (tx) => { sends++; return w.send(tx); } }).buy({ url: `${s.shopBase}/signal` });
    assert.deepEqual([out.status, out.http, paid, sends], ['delivered', 200, 2, 1], JSON.stringify(out).slice(0, 800));
  } finally { await s.close(); }
});
