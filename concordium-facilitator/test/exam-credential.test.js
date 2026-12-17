// Fizzl exam credentials (src/exam-credential.js, exam-credential/routes.js) with real cryptography: the operator's
// EVM signature, the WebAssembly issuer (mandate/) signing the credential, the agent proving it with Concordium's SDK
// and the seller's check verifying it. Only the chain and exam.fizzl.eu are stand-ins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { VerifiablePresentation, verifyPresentation } from '@concordium/web-sdk';
import { initSync, newKey, signCredential } from '../mandate/mandate_issuer.js';
import { REGISTRY_MODULE, REGISTRY_CONTRACT } from '../src/mandate.js';
import {
  EXAM_FILE, createExamCredentialCheck, createExamCredentialStore, createExamCredentials, evmSigner, examChallenge,
  parseRegistry, presentExamCredential, requestMessage, credentialSchema,
} from '../src/exam-credential.js';
import { createExamCredentialRoutes, registriesFromEnv } from '../exam-credential/routes.js';

initSync({ module: readFileSync(new URL('../mandate/mandate_issuer_bg.wasm', import.meta.url)) });
const global = JSON.parse(readFileSync(new URL('./fixtures/global-testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const REG = { index: 14001, subindex: 0 };
const EXAM = '0123456789abcdef01234567';
const T0 = Date.parse('2026-12-17T10:00:00Z');

// An EVM operator wallet, signing as personal_sign does.
const opKey = Buffer.alloc(32, 0x22);
const opAddress = `0x${Buffer.from(keccak_256(secp256k1.getPublicKey(opKey, false).subarray(1))).subarray(-20).toString('hex')}`;
function personalSign(message, key = opKey) {
  const text = Buffer.from(message, 'utf8');
  const hash = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${text.length}`), text]));
  const sig = secp256k1.sign(hash, key);
  return `0x${Buffer.concat([Buffer.from(sig.toCompactRawBytes()), Buffer.from([27 + sig.recovery])]).toString('hex')}`;
}

const result = (over = {}) => ({ id: EXAM, agent: { name: 'Test agent' }, operator: opAddress, score: 92, admitted: true, current: true, valid_until: '2027-01-16T10:00:00.000Z', ...over });

function setup({ res = result(), status = 'active' } = {}) {
  const issuer = JSON.parse(newKey());
  const sent = [];
  const chain = { status, validUntil: '2027-01-16T10:00:00.000Z' };
  const exams = createExamCredentials({
    registries: { testnet: REG },
    store: createExamCredentialStore({ now: () => T0 }),
    results: async (id) => (id === EXAM ? res : null),
    credentialOf: async (n, reg, holderId) => ({ ...chain, issuerKey: issuer.public, holderId }),
    globalOf: async () => global,
    notify: async (m) => { sent.push(m); },
    reviewUrl: (n, id, review) => `https://ccd-facilitator.fizzl.eu/exam-credential?net=${n}#r=${id}&k=${review}`,
    now: () => T0,
  });
  return { exams, issuer, sent, chain };
}
// Frits's page, in short: the issuer signs the commitments for the request's values.
const sign = (issuer, holderId, values = { exam: EXAM, score: 92 }) => JSON.parse(signCredential(JSON.stringify({ global, holderId, issuer: REG, issuerKey: issuer.secret, values })));
// The chain, standing in for the seller's check: the registry instance, the credential's status and the issuer key.
const sellerCheck = (issuer, { status = 'active', registry = REG, module = REGISTRY_MODULE } = {}) => createExamCredentialCheck({
  network: NET,
  registry,
  instance: async () => ({ module, name: `init_${REGISTRY_CONTRACT}` }),
  verify: async (vp) => (status !== 'active' ? { status } : { status, verified: verifyPresentation(VerifiablePresentation.fromString(JSON.stringify(vp)), global, [{ type: 'web3', issuerPk: issuer.public }]) }),
});

test('EIP-191 personal_sign: recovers the address viem signs with (vector)', () => {
  const msg = requestMessage({ net: 'testnet', exam: EXAM, holderId: 'ab'.repeat(32) });
  const sig = '0xbdd86cb84ebcd2d1da8c8ba3ab35fb530834f346fad7e5630d1a776e1c4d8aeb35189f10c185ea4548934d848ed35523bfe75c338477f33b76803c21001a9eb01c';
  assert.equal(evmSigner(msg, sig), '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A'.toLowerCase());
  assert.notEqual(evmSigner(`${msg}.`, sig), '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a');
  assert.equal(evmSigner(msg, '0x1234'), null);
});

test('request, issue, pick up, present, check: the whole way with real crypto', async () => {
  const { exams, issuer, sent } = setup();
  const holder = JSON.parse(newKey());
  const signature = personalSign(requestMessage({ net: 'testnet', exam: EXAM, holderId: holder.public }));
  const asked = await exams.request({ net: 'testnet', exam: EXAM, holderId: holder.public, signature });
  assert.equal(asked.status, 'pending');
  assert.deepEqual(asked.registry, REG);
  assert.match(asked.pickup, /^[A-Za-z0-9_-]{32}$/);
  // Frits's message: who, the score, the result and a review link whose token is only in the fragment.
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Test agent haalde het examen met 92/);
  assert.match(sent[0].text, new RegExp(`exam-credential\\?net=testnet#r=${asked.request}&k=[A-Za-z0-9_-]{32}`));
  assert.deepEqual(exams.pickup(asked.request, asked.pickup), { status: 'pending' });
  assert.throws(() => exams.pickup(asked.request, 'x'.repeat(32)), { status: 404 });

  const signed = sign(issuer, holder.public);
  const out = await exams.issued({ id: asked.request, tx: 'cd'.repeat(32), values: { exam: EXAM, score: 92 }, randomness: signed.randomness, signature: signed.signature });
  assert.equal(out.status, 'issued');
  assert.equal(out.randomness, undefined, 'the public view carries no secrets');
  const { credential } = exams.pickup(asked.request, asked.pickup);
  assert.equal(credential.type, EXAM_FILE);
  assert.equal(credential.network, NET);
  assert.equal(credential.holderId, holder.public);

  const ref = 'seller-nonce-0001';
  const file = await presentExamCredential({ credential, holderSecret: holder.secret, ref, minScore: 90, global });
  assert.equal(file.presentation.presentationContext, examChallenge({ network: NET, ref }));
  assert.doesNotMatch(JSON.stringify(file.presentation), /"92"|:92[,}]/, 'the score itself is not revealed');
  const ok = await sellerCheck(issuer)(file, { ref, minScore: 90 });
  assert.deepEqual(ok, { status: 'verified', exam: EXAM, scoreAtLeast: 90, holder: holder.public, registry: REG });
  // Another reference, a higher bar, revoked, another registry, a look-alike module: refused.
  assert.equal((await sellerCheck(issuer)(file, { ref: 'seller-nonce-0002', minScore: 90 })).status, 'invalid');
  assert.equal((await sellerCheck(issuer)(file, { ref, minScore: 95 })).status, 'low_score');
  assert.equal((await sellerCheck(issuer, { status: 'revoked' })(file, { ref })).status, 'revoked');
  assert.match((await sellerCheck(issuer, { registry: { index: 999, subindex: 0 } })(file, { ref })).reason, /not from Fizzl's exam registries/);
  assert.match((await sellerCheck(issuer, { module: 'ab'.repeat(32) })(file, { ref })).reason, /standard credential registry/);
  // A credential signed by another issuer key does not verify.
  const other = JSON.parse(newKey());
  assert.equal((await sellerCheck(other)(file, { ref })).status, 'invalid');
  // The agent can't claim a higher score than it has.
  await assert.rejects(presentExamCredential({ credential, holderSecret: holder.secret, ref, minScore: 93, global }), /below 93/);
});

test('a request needs a current pass and the operator\'s own signature', async () => {
  const holder = JSON.parse(newKey()).public;
  const msg = requestMessage({ net: 'testnet', exam: EXAM, holderId: holder });
  const { exams } = setup();
  await assert.rejects(exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(msg, Buffer.alloc(32, 0x33)) }), { status: 403 });
  await assert.rejects(exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(requestMessage({ net: 'testnet', exam: EXAM, holderId: 'cd'.repeat(32) })) }), { status: 403 });
  await assert.rejects(exams.request({ net: 'mainnet', exam: EXAM, holderId: holder, signature: personalSign(msg) }), { status: 503 });
  await assert.rejects(exams.request({ net: 'testnet', exam: 'ff'.repeat(12), holderId: holder, signature: personalSign(msg) }), { status: 404 });
  await assert.rejects(setup({ res: result({ current: false }) }).exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(msg) }), { status: 409 });
  await assert.rejects(setup({ res: result({ admitted: false }) }).exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(msg) }), { status: 409 });
  // One open request per exam result.
  await exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(msg) });
  const again = JSON.parse(newKey()).public;
  await assert.rejects(exams.request({ net: 'testnet', exam: EXAM, holderId: again, signature: personalSign(requestMessage({ net: 'testnet', exam: EXAM, holderId: again })) }), { status: 409 });
});

test('issued is checked against the chain and the issuer key; decline needs the review token', async () => {
  const { exams, issuer, chain } = setup();
  const holder = JSON.parse(newKey()).public;
  const asked = await exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(requestMessage({ net: 'testnet', exam: EXAM, holderId: holder })) });
  const signed = sign(issuer, holder);
  const body = { id: asked.request, values: { exam: EXAM, score: 92 }, randomness: signed.randomness, signature: signed.signature };
  await assert.rejects(exams.issued({ ...body, values: { exam: EXAM, score: 99 } }), { status: 400 });
  const forged = sign(JSON.parse(newKey()), holder);
  await assert.rejects(exams.issued({ ...body, randomness: forged.randomness, signature: forged.signature }), /issuer key/);
  chain.status = 'not yet active';
  await assert.rejects(exams.issued(body), { status: 409 });
  chain.status = 'active';
  assert.throws(() => exams.decline({ id: asked.request, review: 'y'.repeat(32) }), { status: 403 });
  assert.equal((await exams.issued(body)).status, 'issued');
  assert.throws(() => exams.decline({ id: asked.request, review: 'y'.repeat(32) }), { status: 403 });
});

test('decline with the token from the message; then the exam may ask again', async () => {
  const { exams, sent } = setup();
  const holder = JSON.parse(newKey()).public;
  const sig = personalSign(requestMessage({ net: 'testnet', exam: EXAM, holderId: holder }));
  const asked = await exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: sig });
  const review = /&k=([A-Za-z0-9_-]+)/.exec(sent[0].text)[1];
  assert.equal(exams.decline({ id: asked.request, review, reason: 'test' }).status, 'declined');
  assert.equal(exams.pickup(asked.request, asked.pickup).status, 'declined');
  assert.equal((await exams.request({ net: 'testnet', exam: EXAM, holderId: holder, signature: sig })).status, 'pending');
});

test('the store keeps requests in its file across a restart', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'exam-cred-')), 'store.json');
  const a = createExamCredentialStore({ file, now: () => T0 });
  a.put({ id: '0011223344556677', status: 'pending', created: new Date(T0).toISOString(), validUntil: '2027-01-16T10:00:00.000Z' });
  assert.equal(createExamCredentialStore({ file, now: () => T0 }).get('0011223344556677').status, 'pending');
  // A pending request is dropped after 14 days.
  assert.equal(createExamCredentialStore({ file, now: () => T0 + 15 * 864e5 }).get('0011223344556677'), null);
});

test('routes: message, request, pickup, config, schema; registries from env', async () => {
  assert.deepEqual(registriesFromEnv({ EXAM_REGISTRY_TESTNET: '14001, 0', EXAM_REGISTRY_MAINNET: 'x' }), { testnet: REG });
  assert.deepEqual(parseRegistry('12'), { index: 12, subindex: 0 });
  assert.equal(credentialSchema('u').properties.credentialSubject.properties.attributes.required.join(), 'exam,score');
  const issuer = JSON.parse(newKey());
  const handle = createExamCredentialRoutes({
    nodes: {}, registries: { testnet: REG }, walletConnect: 'ab'.repeat(16),
    results: async () => result(), credentialOf: async () => ({ status: 'active', issuerKey: issuer.public }), globalOf: async () => global,
    issuerKeyOf: async () => issuer.public, ccdVerify: async () => false, checkOf: () => async () => ({ status: 'invalid', reason: 'stand-in' }),
  });
  const srv = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x').pathname));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/exam-credential`;
  try {
    const page = await fetch(base);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, new RegExp(`const WC_ID = "${'ab'.repeat(16)}"`));
    assert.equal(page.headers.get('x-robots-tag'), 'noindex');
    const holder = JSON.parse(newKey()).public;
    const { message } = await (await fetch(`${base}/message?net=testnet&exam=${EXAM}&holderId=${holder}`)).json();
    assert.equal(message, requestMessage({ net: 'testnet', exam: EXAM, holderId: holder }));
    const asked = await fetch(`${base}/request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ net: 'testnet', exam: EXAM, holderId: holder, signature: personalSign(message) }) });
    assert.equal(asked.status, 200);
    const a = await asked.json();
    assert.deepEqual(await (await fetch(`${base}/pickup/${a.request}?token=${a.pickup}`)).json(), { status: 'pending' });
    assert.equal((await fetch(`${base}/pickup/${a.request}?token=nope`)).status, 404);
    const one = await (await fetch(`${base}/request/${a.request}`)).json();
    assert.equal(one.status, 'pending');
    assert.equal(one.pickupHash, undefined);
    assert.equal(one.reviewHash, undefined);
    assert.equal((await (await fetch(`${base}/pending?net=testnet`)).json()).requests.length, 1);
    assert.deepEqual(await (await fetch(`${base}/config?net=testnet`)).json(), { network: NET, net: 'testnet', registry: REG, issuerKey: issuer.public, open: true, auto: null, accepted: [REG] });
    assert.equal((await (await fetch(`${base}/config?net=mainnet`)).json()).open, false);
    assert.equal((await fetch(`${base}/schema.json`)).status, 200);
    assert.equal((await fetch(`${base}/check`, { method: 'POST', body: JSON.stringify({ net: 'testnet', ref: 'short' }) })).status, 400);
    assert.equal((await (await fetch(`${base}/check`, { method: 'POST', body: JSON.stringify({ net: 'testnet', ref: 'seller-nonce-0001', presentation: {} }) })).json()).status, 'invalid');
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  } finally {
    srv.close();
  }
});
