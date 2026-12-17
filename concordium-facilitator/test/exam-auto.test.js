// Automatic exam credentials (src/exam-auto.js) and the emergency brake, with real cryptography: the issuer key
// derived from the account key, the WebAssembly issuer's signature, the CIS-4 revocation bytes. Only the node stands in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as sdk from '@concordium/web-sdk';
import { createAutoIssuer, issuerKeyOf, prepareRevokeOther, revocationDataOther, autoConfigFromEnv } from '../src/exam-auto.js';
import { createExamCredentials, createExamCredentialStore, issuerSignatureValid, parseRegistry, requestMessage } from '../src/exam-credential.js';
import { acceptedFromEnv, registriesFromEnv } from '../exam-credential/routes.js';

const global = JSON.parse(readFileSync(new URL('./fixtures/global-testnet.json', import.meta.url), 'utf8'));
const schemaBuf = Buffer.from(readFileSync(new URL('./fixtures/credential-registry-schema.b64', import.meta.url), 'utf8').trim(), 'base64');
const ACCOUNT = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB';
const KEY = '5a'.repeat(32);
const REG = { index: 14002, subindex: 0 };
const T0 = Date.parse('2026-12-17T10:00:00Z');
const HOLDER = 'c093d839cbf1395d27961fe923b18073d363143df34375702d769c8451e6e7c6';

function fakeNode({ fail = false } = {}) {
  let nonce = 7n;
  const sent = [];
  return {
    sent,
    nextNonce: async () => nonce,
    send: async (tx) => { sent.push(tx); nonce += 1n; return crypto.randomBytes(32).toString('hex'); },
    waitFinal: async () => (fail ? { success: false, reason: 'RejectedReceive' } : { success: true }),
  };
}

test('the issuer key is derived from the account key, and is a working ed25519 pair', async () => {
  const a = await issuerKeyOf(KEY), b = await issuerKeyOf(KEY);
  assert.deepEqual(a, b);
  assert.match(a.public, /^[0-9a-f]{64}$/);
  assert.notEqual((await issuerKeyOf('5b'.repeat(32))).public, a.public);
  const priv = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(a.secret, 'hex')]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(a.public, 'hex')]), format: 'der', type: 'spki' });
  assert.ok(crypto.verify(null, Buffer.from('x'), pub, crypto.sign(null, Buffer.from('x'), priv)));
});

test('the automatic issuer signs a credential the registry key verifies, and sends one transaction at a time', async () => {
  const node = fakeNode();
  const auto = await createAutoIssuer({ net: 'testnet', account: ACCOUNT, accountKey: KEY, registry: REG, node, schemaOf: async () => ({ buffer: schemaBuf }), globalOf: async () => global, now: () => T0, log: {} });
  const item = { id: 'a1', exam: '0123456789abcdef01234567', score: 96, holderId: HOLDER, validUntil: '2027-01-16T10:00:00.000Z', schemaUrl: 'https://checkout.fizzl.eu/exam-credential/schema.json' };
  const [one, two] = await Promise.all([auto.issue(item), auto.issue({ ...item, id: 'a2' })]);
  assert.equal(node.sent.length, 2);
  assert.ok(await issuerSignatureValid({ global, signature: one.signature, values: one.values, randomness: one.randomness, holderId: HOLDER, issuerKey: auto.issuerKey, registry: REG }));
  assert.notEqual(one.signature, two.signature);
  assert.equal(one.validUntil, '2027-01-16T10:00:00.000Z');
  await auto.revoke(item);
  assert.equal(node.sent.length, 3);
  // A bad env is refused at start-up, a rejected transaction is an error.
  await assert.rejects(createAutoIssuer({ net: 'testnet', account: 'nope', accountKey: KEY, node }), /EXAM_AUTO_ACCOUNT_TESTNET/);
  await assert.rejects(createAutoIssuer({ net: 'testnet', account: ACCOUNT, accountKey: 'short', node }), /EXAM_AUTO_ACCOUNT_KEY_TESTNET/);
  const bad = await createAutoIssuer({ net: 'testnet', account: ACCOUNT, accountKey: KEY, registry: REG, node: fakeNode({ fail: true }), schemaOf: async () => ({ buffer: schemaBuf }), globalOf: async () => global, log: {} });
  await assert.rejects(bad.issue(item), /rejected on chain: RejectedReceive/);
});

test('automatic: a request is issued without Frits, he gets a message with a revoke link, at most N a day', async () => {
  const sent = [], issued = [], revoked = [];
  const { secp256k1 } = await import('@noble/curves/secp256k1');
  const { keccak_256 } = await import('@noble/hashes/sha3');
  const key = Buffer.alloc(32, 9);
  const addr = `0x${Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).subarray(1))).subarray(-20).toString('hex')}`;
  const sign = (message) => { const text = Buffer.from(message); const h = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${text.length}`), text])); const s = secp256k1.sign(h, key); return `0x${Buffer.concat([Buffer.from(s.toCompactRawBytes()), Buffer.from([27 + s.recovery])]).toString('hex')}`; };
  const exams2 = createExamCredentials({
    registries: {}, autos: { testnet: { account: ACCOUNT, issuerKey: 'ab'.repeat(32), registry: REG, issue: async (item) => { issued.push(item); return { tx: 'cd'.repeat(32), values: { exam: item.exam, score: item.score }, randomness: { exam: '11'.repeat(32), score: '22'.repeat(32) }, signature: '33'.repeat(64), validUntil: item.validUntil }; }, revoke: async (item) => { revoked.push(item.id); return 'ef'.repeat(32); } } },
    autoPerDay: 2, store: createExamCredentialStore({ now: () => T0 }),
    results: async (id) => ({ id, agent: { name: 'Auto agent' }, operator: addr, score: 95, admitted: true, current: true, valid_until: '2027-01-16T10:00:00.000Z' }),
    notify: async (m) => { sent.push(m); }, reviewUrl: (net, id, review) => `https://checkout.fizzl.eu/exam-credential?net=${net}#r=${id}&k=${review}`, now: () => T0, log: {},
  });
  const go = (exam) => { const holderId = crypto.randomBytes(32).toString('hex'); return exams2.request({ net: 'testnet', exam, holderId, signature: sign(requestMessage({ net: 'testnet', exam, holderId })) }); };
  const a = await go('aa'.repeat(12));
  assert.equal(a.status, 'issuing');
  assert.deepEqual(a.registry, REG);
  await new Promise((r) => setImmediate(r));
  assert.equal(exams2.pickup(a.request, a.pickup).status, 'issued');
  assert.equal(issued[0].schemaUrl, 'https://checkout.fizzl.eu/exam-credential/schema.json');
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /automatisch uitgegeven/);
  assert.match(sent[0].text, /Intrekken: https:\/\/checkout\.fizzl\.eu\/exam-credential\?net=testnet#r=[0-9a-f]{16}&k=/);
  await go('bb'.repeat(12));
  await assert.rejects(go('cc'.repeat(12)), { status: 429 });
  // Revoke from the link: the issuer account revokes; another token can't.
  const review = /&k=([A-Za-z0-9_-]+)/.exec(sent[0].text)[1];
  await assert.rejects(exams2.revoke({ id: a.request, review: 'z'.repeat(32) }), { status: 403 });
  assert.equal((await exams2.revoke({ id: a.request, review })).status, 'revoked');
  assert.deepEqual(revoked, [a.request]);
  assert.equal(exams2.pickup(a.request, a.pickup).status, 'revoked');
});

test('automatic: a failed issuance is reported, and the agent may ask again', async () => {
  const { secp256k1 } = await import('@noble/curves/secp256k1');
  const { keccak_256 } = await import('@noble/hashes/sha3');
  const key = Buffer.alloc(32, 10);
  const addr = `0x${Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).subarray(1))).subarray(-20).toString('hex')}`;
  const sign = (message) => { const text = Buffer.from(message); const h = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${text.length}`), text])); const s = secp256k1.sign(h, key); return `0x${Buffer.concat([Buffer.from(s.toCompactRawBytes()), Buffer.from([27 + s.recovery])]).toString('hex')}`; };
  const sent = [];
  let fail = true;
  const exams = createExamCredentials({
    autos: { testnet: { account: ACCOUNT, issuerKey: 'ab'.repeat(32), registry: REG, issue: async (item) => { if (fail) throw Object.assign(new Error('registerCredential was rejected on chain: OutOfEnergy'), { tx: 'aa'.repeat(32) }); return { tx: 'cd'.repeat(32), values: { exam: item.exam, score: item.score }, randomness: { exam: '11'.repeat(32), score: '22'.repeat(32) }, signature: '33'.repeat(64), validUntil: item.validUntil }; }, revoke: async () => 'x' } },
    store: createExamCredentialStore({ now: () => T0 }),
    results: async (id) => ({ id, agent: { name: 'A' }, operator: addr, score: 91, admitted: true, current: true, valid_until: '2027-01-16T10:00:00.000Z' }),
    notify: async (m) => { sent.push(m); }, now: () => T0, log: {},
  });
  const exam = 'dd'.repeat(12);
  const holderId = crypto.randomBytes(32).toString('hex');
  const body = { net: 'testnet', exam, holderId, signature: sign(requestMessage({ net: 'testnet', exam, holderId })) };
  const a = await exams.request(body);
  await new Promise((r) => setImmediate(r));
  const p = exams.pickup(a.request, a.pickup);
  assert.equal(p.status, 'failed');
  assert.match(p.reason, /OutOfEnergy/);
  assert.match(sent[0].title, /mislukt/);
  fail = false;
  const b = await exams.request(body);
  await new Promise((r) => setImmediate(r));
  assert.equal(exams.pickup(b.request, b.pickup).status, 'issued');
});

test('emergency brake: the revocation bytes are the ones the registry schema serializes, signed by the revocation key', async () => {
  const kp = crypto.generateKeyPairSync('ed25519');
  const rkPub = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const p = await prepareRevokeOther({ registry: REG, holderId: HOLDER, revocationKey: rkPub, keysOf: async () => [{ key: rkPub, nonce: 2n }], now: () => T0 });
  assert.ok(p.digest.startsWith(Buffer.from('WEB3ID:REVOKE').toString('hex')));
  const sig = crypto.sign(null, Buffer.from(p.digest, 'hex'), kp.privateKey).toString('hex');
  const param = { ...p.param, signature: sig };
  const bytes = Buffer.from(sdk.serializeUpdateContractParameters(sdk.ContractName.fromString('credential_registry'), sdk.EntrypointName.fromString('revokeCredentialOther'), param, schemaBuf).buffer);
  assert.ok(bytes.equals(Buffer.concat([Buffer.from(sig, 'hex'), Buffer.from(p.digest, 'hex').subarray('WEB3ID:REVOKE'.length)])));
  assert.equal(p.param.data.signing_data.nonce, 2);
  assert.equal(p.param.data.signing_data.timestamp, new Date(T0 + 600_000).toISOString());
  assert.deepEqual(revocationDataOther({ holderId: HOLDER, registry: REG, nonce: 0, expiresAt: T0, revocationKey: rkPub, reason: '' }).subarray(-1), Buffer.from([0]));
  // A key the registry doesn't list is refused.
  await assert.rejects(prepareRevokeOther({ registry: REG, holderId: HOLDER, revocationKey: 'ee'.repeat(32), keysOf: async () => [{ key: rkPub, nonce: 0n }] }), { status: 403 });
  // The automatic registry's init parameter (as the page makes it) serializes with the revocation key in it.
  const init = { issuer_metadata: { url: 'https://x/s.json', hash: { None: [] } }, credential_type: { credential_type: 'FizzlExamCredential' }, schema: { schema_ref: { url: 'https://x/s.json', hash: { None: [] } } }, issuer_account: { Some: [ACCOUNT] }, issuer_key: 'ab'.repeat(32), revocation_keys: [rkPub] };
  assert.ok(Buffer.from(sdk.serializeInitContractParameters(sdk.ContractName.fromString('credential_registry'), init, schemaBuf).buffer).includes(Buffer.from(rkPub, 'hex')));
});

test('env: automatic issuers and the registries a seller check accepts', () => {
  assert.deepEqual(autoConfigFromEnv({ EXAM_AUTO_ACCOUNT_TESTNET: ACCOUNT, EXAM_AUTO_ACCOUNT_KEY_TESTNET: KEY, EXAM_AUTO_REGISTRY_TESTNET: '14002,0' }, parseRegistry), { testnet: { account: ACCOUNT, accountKey: KEY, registry: REG } });
  assert.deepEqual(autoConfigFromEnv({ EXAM_AUTO_ACCOUNT_TESTNET: ACCOUNT }, parseRegistry), {});
  assert.deepEqual(acceptedFromEnv({ EXAM_REGISTRY_TESTNET: '13387,0; 14002,0' }), { testnet: [{ index: 13387, subindex: 0 }, REG] });
  assert.deepEqual(registriesFromEnv({ EXAM_REGISTRY_TESTNET: '13387,0;14002,0' }), { testnet: { index: 13387, subindex: 0 } });
});
