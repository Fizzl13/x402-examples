// An owner's approval of one payment as an Agent OS DecisionReceipt v1 (src/approval.js through src/app.js).
// Digests against Agent OS Open Protocol v1.0's own conformance vectors (test/fixtures/agent-os-conformance-vectors-v1.json,
// from github.com/ronnikc/agent-os-protocol v3.0.0 spec/v1/vectors, Apache-2.0); signatures made here with a real
// Concordium account key, both as Agent OS's wallet signs (the bytes) and as a Concordium wallet's signMessage does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AccountAddress, Transaction, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { parseTokenUpdatePayload } from '@concordium/web-sdk/plt';
import { createApp } from '../src/app.js';
import { transferOf } from '../src/scheme.js';
import { memoText } from '../src/sponsor-first.js';
import { APPROVAL_CATEGORY, APPROVAL_EXTENSION, APPROVAL_TITLE, approvalTerms, canonicalJson, createApprovalCheck, payloadDigest, receiptBytes, termsDigest } from '../src/approval.js';

const VECTORS = JSON.parse(readFileSync(new URL('./fixtures/agent-os-conformance-vectors-v1.json', import.meta.url), 'utf8')).vectors;
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const NOW = Date.UTC(2026, 11, 9, 17, 0, 0);
const quiet = { info() {}, error() {} };

function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const info = { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: pub } } } } } } } };
  return { address, signer: buildBasicAccountSigner(priv), info };
}
const agent = account(), seller = account(), sponsor = account(), owner = account(), stranger = account();

test('Agent OS conformance vectors: canonical JSON, terms digest and receipt payload digest', () => {
  let n = 0;
  for (const v of VECTORS) {
    if (v.kind === 'canonical-json') { assert.equal(canonicalJson(v.input.value) === v.input.expectedCanonicalJson, v.expectValid, v.id); n++; }
    if (v.kind === 'terms-digest') { assert.equal(termsDigest(v.input.request) === v.input.expectedTermsDigest, v.expectValid, v.id); n++; }
    if (v.kind === 'decision-receipt' && v.input.receipt) { assert.equal(payloadDigest(v.input.receipt.payload), v.input.receipt.payload_digest, v.id); n++; }
  }
  assert.equal(n, 8, 'two canonical JSON, two terms digest and four receipt vectors');
});

// The owner's receipt for one payment, signed by their Concordium account.
async function approve({ payer = agent.address, payTo = seller.address, asset = 'USDR', amount = '50000', ticket, decision = 'approved', at = NOW - 60_000, by = owner, style = 'bytes', mandateRef } = {}) {
  const terms_digest = termsDigest({ title: APPROVAL_TITLE, category: APPROVAL_CATEGORY, mandate_ref: mandateRef, terms: approvalTerms({ network: MAINNET, payer, payTo, asset, amount, ref: ticket }) });
  const payload = { version: 1, request_id: `req-${ticket.slice(0, 8)}`, lobby_id: 'lobby-test', decision, agent_id: payer, ...(mandateRef ? { mandate_ref: mandateRef } : {}), terms_digest, decided_by: `did:ccd:mainnet:acc:${by.address}`, decided_at: new Date(at).toISOString() };
  const bytes = receiptBytes(payload);
  const sig = style === 'bytes' ? await by.signer.sign(bytes) : await signMessage(AccountAddress.fromBase58(by.address), bytes, by.signer);
  return { receipt: { payload, payload_digest: payloadDigest(payload), signer: { scheme: 'concordium-account', id: by.address }, signature: JSON.stringify(sig) }, ownerProof: { account: by.address } };
}
const ownerProof = async (p, acc, facts) => (p?.account === acc && facts.includes('adult') ? { status: 'verified', facts: ['adult', 'eu-residence'] } : { status: 'invalid', reason: 'not the owner' });
const infos = new Map([owner, stranger].map((a) => [a.address, a.info]));
const check = createApprovalCheck({ network: MAINNET, node: { accountInfo: async (a) => infos.get(a) ?? null }, ownerProof, now: () => NOW });
const ticketNew = () => randomBytes(24).toString('base64url');
const pay = (ticket, o = {}) => ({ payer: agent.address, payTo: seller.address, asset: 'USDR', amount: '50000', ref: ticket, ...o });

test('an approval covers exactly the payment it names, signed either way, by an adult owner', async () => {
  for (const style of ['bytes', 'message']) {
    const t = ticketNew();
    const out = await check(await approve({ ticket: t, style }), pay(t));
    assert.equal(out.status, 'verified', `${style}: ${out.reason}`);
    assert.deepEqual([out.owner, out.facts, out.via], [owner.address, ['adult', 'eu-residence'], 'approval']);
  }
  const t = ticketNew();
  const withRef = await check(await approve({ ticket: t, mandateRef: 'budget-q4' }), pay(t));
  assert.equal(withRef.status, 'verified', withRef.reason);
});

test('an approval is refused for other terms, another decision, too late, a bad signature or no owner proof', async () => {
  const t = ticketNew();
  const file = await approve({ ticket: t });
  assert.equal((await check(file, pay(t, { amount: '50001' }))).status, 'mismatch');
  assert.equal((await check(file, pay(t, { payTo: stranger.address }))).status, 'mismatch');
  assert.equal((await check(file, pay(ticketNew()))).status, 'mismatch', 'another ticket');
  assert.equal((await check(file, pay(t, { payer: stranger.address }))).status, 'mismatch', 'another paying account');
  assert.equal((await check(await approve({ ticket: t, decision: 'rejected' }), pay(t))).status, 'not_approved');
  assert.equal((await check(await approve({ ticket: t, at: NOW - 16 * 60_000 }), pay(t))).status, 'stale');
  assert.equal((await check(await approve({ ticket: t, at: NOW + 10 * 60_000 }), pay(t))).status, 'invalid', 'from the future');
  // Signed by someone else than the account it names.
  const forged = await approve({ ticket: t, by: stranger });
  forged.receipt.signer.id = owner.address; forged.ownerProof.account = owner.address;
  const f = await check(forged, pay(t));
  assert.deepEqual([f.status, /does not verify/.test(f.reason)], ['invalid', true], f.reason);
  // The payload changed after signing (the digest along with it).
  const changed = await approve({ ticket: t });
  changed.receipt.payload.request_id = 'req-other'; changed.receipt.payload_digest = payloadDigest(changed.receipt.payload);
  assert.equal((await check(changed, pay(t))).status, 'invalid');
  const stale = await approve({ ticket: t }); stale.receipt.payload_digest = '0'.repeat(64);
  assert.match((await check(stale, pay(t))).reason, /payload_digest/);
  const noProof = await approve({ ticket: t }); noProof.ownerProof = null;
  assert.match((await check(noProof, pay(t))).reason, /adult/);
  const ed = await approve({ ticket: t }); ed.receipt.signer.scheme = 'ed25519';
  assert.match((await check(ed, pay(t))).reason, /Concordium account/);
});

// Through the facilitator: /prepare, the agent's wallet sends, /settle.
function world() {
  const landed = new Map();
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
  return { node };
}
async function serve(w, opts = {}) {
  const server = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, now: () => NOW, publicUrl: 'https://ccd.example', node: w.node, approval: check, sellers: [seller.address], ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body) => { const res = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: res.status, ...(await res.json()) }; };
  return { call, close: () => new Promise((r) => server.close(r)) };
}
const req = (extra = {}) => ({ scheme: 'exact', network: MAINNET, amount: '50000', asset: 'USDR', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, decimals: 6, ...extra } });
const x402 = (r, payload, extensions) => ({ x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload, ...(extensions ? { extensions } : {}) }, paymentRequirements: r });

test('an agent pays with its owner approval: a seller asking a mandate (and an adult buyer) is paid; the approval pays once', async () => {
  const w = world();
  const s = await serve(w);
  try {
    assert.ok((await s.call('/supported')).extensions.includes(APPROVAL_EXTENSION));
    const r = req({ mandate: true, buyerProof: ['adult'] });
    const ticket = ticketNew();
    const file = await approve({ ticket });
    const p = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket, extensions: { [APPROVAL_EXTENSION]: file } });
    assert.equal(p.status, 200, JSON.stringify(p));
    assert.deepEqual([p.extensions[APPROVAL_EXTENSION].status, p.extensions[APPROVAL_EXTENSION].owner], ['verified', owner.address]);
    assert.equal(p.extensions['concordium-buyer-proof'].via, 'approval');
    const hash = await w.node.walletSends(p.transaction);
    const st = await s.call('/settle', x402(r, { submittedTransaction: { hash, ticket } }, { [APPROVAL_EXTENSION]: file }));
    assert.deepEqual([st.success, st.transaction, st.payer], [true, hash, agent.address], JSON.stringify(st));
    assert.equal(st.extensions[APPROVAL_EXTENSION].status, 'verified');
    // The same approval again, even on a new ticket name, is refused before anything is signed.
    const again = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket: ticketNew(), extensions: { [APPROVAL_EXTENSION]: file } });
    assert.equal(again.status, 400);
    assert.equal(again.transaction, undefined);
  } finally { await s.close(); }
});

test('refusals carry the Agent OS codes; the approval is checked again at /settle', async () => {
  const w = world();
  const s = await serve(w);
  try {
    const r = req({ mandate: true });
    const t1 = ticketNew();
    const wrongAmount = await s.call('/prepare', { paymentRequirements: { ...r, amount: '90000' }, sender: agent.address, ticket: t1, extensions: { [APPROVAL_EXTENSION]: await approve({ ticket: t1 }) } });
    assert.deepEqual([wrongAmount.status, wrongAmount.error, wrongAmount.reasonCode], [403, 'approval_terms_mismatch', 'TERMS_DIGEST_MISMATCH']);
    const t2 = ticketNew();
    const rejected = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket: t2, extensions: { [APPROVAL_EXTENSION]: await approve({ ticket: t2, decision: 'rejected' }) } });
    assert.deepEqual([rejected.error, rejected.reasonCode], ['approval_rejected', 'APPROVAL_REQUIRED']);
    const t3 = ticketNew();
    const forged = await approve({ ticket: t3, by: stranger }); forged.receipt.signer.id = owner.address;
    const bad = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket: t3, extensions: { [APPROVAL_EXTENSION]: forged } });
    assert.deepEqual([bad.error, bad.reasonCode], ['approval_invalid', 'INVALID_DECISION_RECEIPT']);
    const none = await s.call('/prepare', { paymentRequirements: r, sender: agent.address });
    assert.deepEqual([none.error, none.reasonCode], ['mandate_required', 'APPROVAL_REQUIRED']);
    assert.match(none.message, /agent-os-decision-receipt/);
    // A settlement for a payment the approval does not name (another prepared ticket) is refused.
    const t4 = ticketNew();
    const ok = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket: t4, extensions: { [APPROVAL_EXTENSION]: await approve({ ticket: t4 }) } });
    assert.equal(ok.status, 200, JSON.stringify(ok));
    const hash = await w.node.walletSends(ok.transaction);
    const t5 = ticketNew();
    const st = await s.call('/settle', x402(r, { submittedTransaction: { hash, ticket: t4 } }, { [APPROVAL_EXTENSION]: await approve({ ticket: t5 }) }));
    assert.deepEqual([st.success, st.errorReason, st.reasonCode], [false, 'approval_terms_mismatch', 'TERMS_DIGEST_MISMATCH'], JSON.stringify(st));
  } finally { await s.close(); }
});

test('without an approval check the facilitator says so', async () => {
  const s = await serve(world(), { approval: null });
  try {
    assert.ok(!(await s.call('/supported')).extensions.includes(APPROVAL_EXTENSION));
    const t = ticketNew();
    const p = await s.call('/prepare', { paymentRequirements: req({ mandate: true }), sender: agent.address, ticket: t, extensions: { [APPROVAL_EXTENSION]: await approve({ ticket: t }) } });
    assert.deepEqual([p.status, p.error], [403, 'approval_unsupported']);
  } finally { await s.close(); }
});

test('a node that does not answer says nothing about the approval: unavailable, and the payment it approved works afterwards', async () => {
  let down = false;
  const node = { accountInfo: async (a) => { if (down) throw Object.assign(new Error('down'), { unavailable: true }); return infos.get(a) ?? null; } };
  const look = createApprovalCheck({ network: MAINNET, node, ownerProof, now: () => NOW });
  const w = world();
  const s = await serve(w, { approval: look });
  try {
    const r = req({ mandate: true });
    const ticket = ticketNew();
    const file = await approve({ ticket });
    const p = await s.call('/prepare', { paymentRequirements: r, sender: agent.address, ticket, extensions: { [APPROVAL_EXTENSION]: file } });
    assert.equal(p.status, 200, JSON.stringify(p));
    const payment = x402(r, { submittedTransaction: { hash: await w.node.walletSends(p.transaction), ticket } }, { [APPROVAL_EXTENSION]: file });
    down = true;
    const st = await s.call('/settle', payment);
    assert.deepEqual([st.success, st.errorReason, st.reasonCode], [false, 'node_unavailable', undefined], 'not approval_invalid: the money is on chain');
    down = false;
    assert.equal((await s.call('/settle', payment)).success, true);
  } finally { await s.close(); }
  const silentProof = createApprovalCheck({ network: MAINNET, node, ownerProof: async () => ({ status: 'unavailable', reason: 'the node did not answer' }), now: () => NOW });
  const t = ticketNew();
  assert.equal((await silentProof(await approve({ ticket: t }), pay(t))).status, 'unavailable');
});
