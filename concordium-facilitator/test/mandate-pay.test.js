// An agent paying on its own with its owner's mandate (src/mandate.js through src/app.js): /prepare with the agent's
// own ticket and its mandate presentation, the agent's wallet sends, the seller is paid; the facilitator checks the
// mandate at /prepare and again at /settle (a revocation in between counts), counts the account's payments today, and
// lets a mandate stand in for a buyer proof. Real cryptography for the credential; the chain is stood in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AccountAddress, Transaction, VerifiablePresentation, buildBasicAccountSigner, verifyPresentation } from '@concordium/web-sdk';
import { parseTokenUpdatePayload } from '@concordium/web-sdk/plt';
import { createApp } from '../src/app.js';
import { transferOf } from '../src/scheme.js';
import { memoText } from '../src/sponsor-first.js';
import { MANDATE_EXTENSION, REGISTRY_CONTRACT, REGISTRY_MODULE, createDayTotal, createMandateCheck, presentMandate } from '../src/mandate.js';
import { initSync, newKey, signCredential } from '../mandate/mandate_issuer.js';

initSync({ module: readFileSync(new URL('../mandate/mandate_issuer_bg.wasm', import.meta.url)) });
const global = JSON.parse(readFileSync(new URL('./fixtures/global-testnet.json', import.meta.url), 'utf8'));
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const quiet = { info() {}, error() {} };
function account() {
  const { privateKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  return { address: AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32))), signer: buildBasicAccountSigner(priv) };
}
const agent = account(), seller = account(), sponsor = account(), owner = account();
const REG = { index: 9001, subindex: 0 };
const req = (extra = {}) => ({ scheme: 'exact', network: MAINNET, amount: '50000', asset: 'USDR', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, decimals: 6, ...extra } });

// The owner's mandate for the agent: 0.2 USDR a payment, 0.3 USDR a day.
const issuer = JSON.parse(newKey());
const holder = JSON.parse(newKey());
const values = { maxPerPayment: 200000, maxPerDay: 300000, asset: 'USDR', payer: agent.address.slice(0, 31) };
const signed = JSON.parse(signCredential(JSON.stringify({ global, holderId: holder.public, issuer: REG, issuerKey: issuer.secret, values })));
const mandate = { network: MAINNET, registry: REG, owner: owner.address, payer: agent.address, holder, values, randomness: signed.randomness, signature: signed.signature, ownerProof: { account: owner.address } };

// The chain, standing in: the agent's sends, the credential's status, the registry, the owner's proof.
function world({ spentToday = 0n } = {}) {
  const landed = new Map();
  const status = { value: 'active' };
  const check = createMandateCheck({
    network: MAINNET, node: null,
    registry: async () => ({ module: REGISTRY_MODULE, name: `init_${REGISTRY_CONTRACT}`, owner: owner.address }),
    verify: async (vp) => (status.value !== 'active' ? { status: status.value } : { status: 'active', verified: verifyPresentation(VerifiablePresentation.fromString(JSON.stringify(vp)), global, [{ type: 'web3', issuerPk: issuer.public }]) }),
    ownerProof: async (p, account, facts) => (p?.account === account && facts.includes('adult') ? { status: 'verified', facts: ['adult', 'eu-residence'] } : { status: 'invalid', reason: 'not the owner' }),
  });
  const spent = { value: spentToday };
  const node = {
    accountInfo: async (a) => (a === agent.address ? {} : null),
    nextNonce: async () => 7n,
    balance: async () => 10n ** 9n,
    token: async (id) => (id === 'USDR' ? { decimals: 6, paused: false } : null),
    checkTransfer: async () => null,
    async walletSends(json) {
      const tx = await Transaction.sign(Transaction.signableFromJSON(json), agent.signer);
      const memo = memoText(parseTokenUpdatePayload(tx.payload).operations[0].transfer.memo);
      const hash = randomBytes(32).toString('hex');
      landed.set(hash, { finalized: true, success: true, sender: agent.address, sponsor: sponsor.address, time: NOW, transfers: [{ ...transferOf(tx), memo }] });
      return hash;
    },
    outcome: async (hash) => landed.get(hash) ?? null,
  };
  const dayTotal = async (payer, asset) => { assert.equal(payer, agent.address); assert.equal(asset, 'USDR'); return spent.value; };
  return { node, status, spent, mandate: check, dayTotal };
}
async function serve(w, opts = {}) {
  const server = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, now: () => NOW, publicUrl: 'https://ccd.example', node: w.node, mandate: w.mandate, dayTotal: w.dayTotal, sellers: [seller.address], ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body) => { const res = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: res.status, ...(await res.json()) }; };
  return { call, close: () => new Promise((r) => server.close(r)) };
}
const x402 = (r, payload, extensions) => ({ x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload, ...(extensions ? { extensions } : {}) }, paymentRequirements: r });
const ticketNew = () => randomBytes(24).toString('base64url');
// The agent's presentation for one payment: today's total as it counts it, plus this payment.
const present = (ticket, { spent = 0n, amount = '50000' } = {}) => presentMandate({ mandate, payTo: seller.address, amount, ref: ticket, dayTotal: String(spent + BigInt(amount)), global });

test('the agent pays on its own: prepare with its ticket and mandate, send, settled; the seller learns the owner, not the limits', async () => {
  const w = world({ spentToday: 100000n });
  const s = await serve(w);
  try {
    assert.ok((await s.call('/supported')).extensions.includes(MANDATE_EXTENSION));
    const r = req({ mandate: true });
    const ticket = ticketNew();
    const file = await present(ticket, { spent: 100000n });
    const p = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket, extensions: { [MANDATE_EXTENSION]: file } });
    assert.equal(p.status, 200, JSON.stringify(p));
    assert.equal(p.ticket, ticket, "the facilitator uses the agent's ticket");
    assert.equal(p.extensions[MANDATE_EXTENSION].status, 'verified');
    assert.equal(p.extensions[MANDATE_EXTENSION].day_total, '150000');
    const hash = await w.node.walletSends(p.transaction);
    const payload = { submittedTransaction: { hash, ticket } };
    const st = await s.call('/settle', x402(r, payload, { [MANDATE_EXTENSION]: file }));
    assert.deepEqual([st.success, st.transaction, st.payer], [true, hash, agent.address], JSON.stringify(st));
    const m = st.extensions[MANDATE_EXTENSION];
    assert.deepEqual([m.status, m.owner, m.facts, m.registry], ['verified', owner.address, ['adult', 'eu-residence'], REG]);
    assert.ok(!JSON.stringify(st).includes('300000') && !JSON.stringify(st).includes('200000'), 'the limits are not in the answer');
    // The ticket pays once.
    const again = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket, extensions: { [MANDATE_EXTENSION]: file } });
    assert.equal(again.status, 400);
    assert.match(again.message, /ticket was used before/);
  } finally { await s.close(); }
});

test('kill switch: revoked between /prepare and /settle, the seller is not paid', async () => {
  const w = world();
  const s = await serve(w);
  try {
    const r = req({ mandate: true });
    const ticket = ticketNew();
    const file = await present(ticket);
    const p = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket, extensions: { [MANDATE_EXTENSION]: file } });
    assert.equal(p.status, 200, JSON.stringify(p));
    const hash = await w.node.walletSends(p.transaction);
    w.status.value = 'revoked';
    const st = await s.call('/settle', x402(r, { submittedTransaction: { hash, ticket } }, { [MANDATE_EXTENSION]: file }));
    assert.deepEqual([st.success, st.errorReason, st.reasonCode], [false, 'mandate_revoked', 'MANDATE_REVOKED'], JSON.stringify(st));
    // And a new payment is refused before anything is signed.
    const t2 = ticketNew();
    const p2 = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket: t2, extensions: { [MANDATE_EXTENSION]: await present(t2) } });
    assert.deepEqual([p2.status, p2.error, p2.reasonCode], [403, 'mandate_revoked', 'MANDATE_REVOKED']);
    // /verify says the same (Agent OS Open Protocol v1.0 refusal code next to ours).
    const v = await s.call('/verify', x402(r, { submittedTransaction: { hash, ticket } }, { [MANDATE_EXTENSION]: file }));
    assert.deepEqual([v.isValid, v.invalidReason, v.reasonCode], [false, 'mandate_revoked', 'MANDATE_REVOKED'], JSON.stringify(v));
    assert.equal(p2.transaction, undefined, 'nothing signed');
  } finally { await s.close(); }
});

test("today's payments count: the facilitator's own count must be covered by the agent's proof", async () => {
  const w = world({ spentToday: 280000n });
  const s = await serve(w);
  try {
    const r = req({ mandate: true });
    // The agent can't prove 0.33 USDR today against a 0.3 limit at all.
    await assert.rejects(present(ticketNew(), { spent: 280000n }), /daily limit/);
    // An agent that counts too little: its proof covers 0.15, the facilitator counts 0.33.
    const ticket = ticketNew();
    const p = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket, extensions: { [MANDATE_EXTENSION]: await present(ticket, { spent: 100000n }) } });
    assert.deepEqual([p.status, p.error, p.reasonCode], [403, 'mandate_over_cap', 'SPEND_CAP_EXCEEDED']);
    assert.match(p.message, /today's payments/);
    // The count can't be read: refused, not waved through.
    const broken = await serve({ ...w, dayTotal: async () => { throw new Error('wallet proxy 503'); } });
    try {
      const t = ticketNew();
      const b = await broken.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket: t, extensions: { [MANDATE_EXTENSION]: await present(t) } });
      assert.deepEqual([b.status, b.error, b.reasonCode], [403, 'mandate_unchecked', undefined], 'no Agent OS code where the meaning differs');
    } finally { await broken.close(); }
  } finally { await s.close(); }
});

test('a mandate stands in for the buyer proof (adult owner); asked but missing, on the wrong ticket, or without /prepare: refused', async () => {
  const w = world();
  const s = await serve(w, { buyerProof: async () => ({ status: 'missing', reason: 'no proof sent' }) });
  try {
    const adult = req({ buyerProof: ['adult'] });
    const ticket = ticketNew();
    const file = await present(ticket);
    const p = await s.call('/prepare', { paymentRequirements: adult, sender: agent.address, ticket, extensions: { [MANDATE_EXTENSION]: file } });
    assert.equal(p.status, 200, JSON.stringify(p));
    assert.equal(p.extensions['concordium-buyer-proof'].via, 'mandate');
    const hash = await w.node.walletSends(p.transaction);
    const st = await s.call('/settle', x402(adult, { submittedTransaction: { hash, ticket } }, { [MANDATE_EXTENSION]: file }));
    assert.equal(st.success, true, JSON.stringify(st));
    assert.deepEqual(st.extensions['concordium-buyer-proof'].facts, ['adult', 'eu-residence']);
    // A seller that asks a mandate, and none comes.
    const none = await s.call('/prepare', { paymentRequirements: req({ mandate: true }), sender: agent.address });
    assert.deepEqual([none.status, none.error, none.reasonCode], [403, 'mandate_required', 'APPROVAL_REQUIRED']);
    // A presentation for another ticket than the one /prepare is asked with.
    const t1 = ticketNew(), t2 = ticketNew();
    const wrong = await s.call('/prepare', { paymentRequirements: req({ mandate: true }), sender: agent.address, ticket: t2, extensions: { [MANDATE_EXTENSION]: await present(t1) } });
    assert.match(wrong.message, /not presented for this payment/);
    assert.deepEqual([wrong.error, wrong.reasonCode], ['mandate_invalid', undefined]);
    // No ticket of its own.
    const noTicket = await s.call('/prepare', { paymentRequirements: req({ mandate: true }), sender: agent.address, extensions: { [MANDATE_EXTENSION]: file } });
    assert.equal(noTicket.status, 400);
    // A buyer-signed payload (not sponsor first) with a mandate.
    const direct = await s.call('/settle', x402(req({ mandate: true }), { transaction: {} }, { [MANDATE_EXTENSION]: file }));
    assert.match(direct.errorMessage, /goes through \/prepare/);
  } finally { await s.close(); }
});

test("today's payments from the wallet proxy: outgoing, successful, today, in this asset; the payment itself left out", async () => {
  const at = (h) => Math.floor((NOW - h * 3600_000) / 1000);
  const txs = [
    { transactionHash: 'a', blockTime: at(1), details: { type: 'transfer', outcome: 'success', transferSource: agent.address, transferAmount: '1500000' } },
    { transactionHash: 'b', blockTime: at(2), details: { type: 'transferWithMemo', outcome: 'success', transferSource: agent.address, transferAmount: '250000' } },
    { transactionHash: 'c', blockTime: at(3), details: { type: 'transfer', outcome: 'reject', transferSource: agent.address, transferAmount: '9000000' } },
    { transactionHash: 'd', blockTime: at(4), details: { type: 'transfer', outcome: 'success', transferSource: seller.address, transferAmount: '7000000' } },
    { transactionHash: 'e', blockTime: at(30), details: { type: 'transfer', outcome: 'success', transferSource: agent.address, transferAmount: '8000000' } },
    { transactionHash: 'f', blockTime: at(1), origin: { address: agent.address }, details: { type: 'tokenUpdate', outcome: 'success', events: [`Transferred 0.05 USDR from ${agent.address} to ${seller.address}`] } },
    { transactionHash: 'g', blockTime: at(1), origin: { address: agent.address }, details: { type: 'tokenUpdate', outcome: 'success', events: [`Transferred 0.125 USDR from ${agent.address} to ${seller.address}`] } },
  ];
  const fetchImpl = async (url) => { assert.match(url, new RegExp(`/v0/accTransactions/${agent.address}`)); return { ok: true, json: async () => ({ transactions: txs }) }; };
  const day = createDayTotal({ network: MAINNET, fetchImpl, now: () => NOW });
  assert.equal(await day(agent.address, 'CCD'), 1750000n);
  assert.equal(await day(agent.address, 'USDR', { decimals: 6 }), 175000n);
  assert.equal(await day(agent.address, 'USDR', { decimals: 6, exclude: 'g' }), 50000n);
});

test('/demo/adult sells to an agent with its owner\'s mandate, and answers whose mandate it was', async () => {
  const w = world();
  // The demo seller's check: this buyer has no proof of its own to show.
  const server = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, now: () => NOW, publicUrl: 'https://ccd.example', node: w.node, mandate: w.mandate, dayTotal: w.dayTotal, buyerProof: async () => ({ status: 'missing' }), demo: { payTo: seller.address, card: Buffer.from('{}'), asset: 'USDR', amount: '50000' } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const required = JSON.parse(Buffer.from((await fetch(`${base}/demo/adult`)).headers.get('payment-required'), 'base64').toString('utf8'));
    const r = required.accepts[0];
    const ticket = ticketNew();
    const extensions = { [MANDATE_EXTENSION]: await present(ticket) };
    const p = await (await fetch(`${base}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentRequirements: r, sender: agent.address, ticket, resource: required.resource.url, extensions }) })).json();
    assert.ok(p.transaction, JSON.stringify(p));
    const hash = await w.node.walletSends(p.transaction);
    const pay = (ext) => fetch(`${base}/demo/adult`, { headers: { 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: r, payload: { submittedTransaction: { hash, ticket, resource: required.resource.url } }, ...(ext ? { extensions: ext } : {}) })).toString('base64') } });
    assert.equal((await pay(null)).status, 402, 'without the mandate or a proof: refused');
    // x402 clients copy the 402's extensions into the payment: { info } alone is no mandate, and not a broken one either.
    const copied = await pay({ [MANDATE_EXTENSION]: required.extensions[MANDATE_EXTENSION] });
    assert.deepEqual(Object.keys(required.extensions[MANDATE_EXTENSION]), ['info']);
    assert.match(JSON.stringify(await copied.json()), /buyer_proof_required/);
    const sold = await pay(extensions);
    const body = await sold.json();
    assert.equal(sold.status, 200, JSON.stringify(body));
    assert.deepEqual([body.paid, body.transaction, body.mandate.status, body.mandate.owner], [true, hash, 'verified', owner.address]);
  } finally { await new Promise((r) => server.close(r)); }
});

test('the chain cannot be read: /prepare 503, and a payment already sent is not called a bad mandate', async () => {
  const w = world();
  let down = true;
  const s = await serve(w, { mandate: async (...a) => (down ? { status: 'unavailable', reason: 'the registry could not be read' } : w.mandate(...a)) });
  try {
    const r = req({ mandate: true });
    const ticket = ticketNew();
    const file = await present(ticket);
    const ready = { paymentRequirements: r, sender: agent.address, ticket, extensions: { [MANDATE_EXTENSION]: file } };
    const no = await s.call('/prepare', ready);
    assert.deepEqual([no.status, no.error, no.transaction], [503, 'node_unavailable', undefined]);
    down = false;
    const p = await s.call('/prepare', ready);
    assert.equal(p.status, 200, 'the ticket was not used up');
    const payload = { submittedTransaction: { hash: await w.node.walletSends(p.transaction), ticket } };
    down = true;
    const st = await s.call('/settle', x402(r, payload, { [MANDATE_EXTENSION]: file }));
    assert.deepEqual([st.success, st.errorReason, st.reasonCode], [false, 'node_unavailable', undefined]);
    assert.match(st.errorMessage, /don't pay a second time/);
    down = false;
    assert.equal((await s.call('/settle', x402(r, payload, { [MANDATE_EXTENSION]: file }))).success, true);
  } finally { await s.close(); }
});
