// Agent mandates (src/mandate.js) with real cryptography: the owner's WebAssembly issuer (mandate/) signs the
// credential, the agent proves it with Concordium's SDK, the check verifies it. Only the chain is a stand-in: the
// registry's issuer key and the credential's status (the kill switch), the registry instance, the owner's proof.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyPresentation } from '@concordium/web-sdk';
import { initSync, newKey, signCredential } from '../mandate/mandate_issuer.js';
import {
  REGISTRY_MODULE, REGISTRY_CONTRACT, createMandateCheck, initParameter, mandateChallenge, presentMandate,
  registerParameter, revokeParameter, credentialSchema,
  issuerWithNode,
} from '../src/mandate.js';

initSync({ module: readFileSync(new URL('../mandate/mandate_issuer_bg.wasm', import.meta.url)) });
const global = JSON.parse(readFileSync(new URL('./fixtures/global-testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB';
const PAYER = '3paEXqKpvG8MiHa9YphTDEkbLJNpJjdzJcJt2Jt623xqjCYidx';
const PAY_TO = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const REG = { index: 13050, subindex: 0 };

// The owner's page, in short: an issuer key, a credential for the agent's key, signed by the WebAssembly issuer.
function issue({ values = {}, exam } = {}) {
  const issuer = JSON.parse(newKey());
  const holder = JSON.parse(newKey());
  const v = { maxPerPayment: 20_000_000, maxPerDay: 50_000_000, asset: 'CCD', payer: PAYER.slice(0, 31), ...(exam ? { exam } : {}), ...values };
  const signed = JSON.parse(signCredential(JSON.stringify({ global, holderId: holder.public, issuer: REG, issuerKey: issuer.secret, values: v })));
  const mandate = { network: NET, registry: REG, owner: OWNER, payer: PAYER, holder, values: v, randomness: signed.randomness, signature: signed.signature, ownerProof: { type: 'stand-in', account: OWNER } };
  return { mandate, issuer };
}

// The chain, standing in: the registry's issuer key and each credential's status.
function chain(issuerPk, status = { }) {
  return {
    verify: async (vp) => {
      const holder = vp.verifiableCredential[0].credentialSubject.id.split(':pkc:')[1];
      const s = status[holder] ?? 'active';
      if (s !== 'active') return { status: s };
      const { VerifiablePresentation } = await import('@concordium/web-sdk');
      return { status: s, verified: verifyPresentation(VerifiablePresentation.fromString(JSON.stringify(vp)), global, [{ type: 'web3', issuerPk }]) };
    },
    registry: async (index, subindex) => ({ module: REGISTRY_MODULE, name: `init_${REGISTRY_CONTRACT}`, owner: OWNER, index, subindex }),
    ownerProof: async (proof, account, facts) => (proof?.account === account && facts.includes('adult') ? { status: 'verified', facts: ['adult', 'eu-residence'] } : { status: 'invalid', reason: 'not this account' }),
  };
}
const pay = { payer: PAYER, payTo: PAY_TO, asset: 'CCD', amount: '16000000', ref: 'aa'.repeat(32) };

test('a mandate covers a payment: the seller learns owner, adult, within limits, not the limits', async () => {
  const { mandate, issuer } = issue();
  const file = await presentMandate({ mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, dayTotal: '16000000', global });
  assert.equal(file.type, 'concordium-agent-mandate');
  assert.equal(file.presentation.presentationContext, mandateChallenge({ network: NET, ...pay }));
  // Only the asset and the paying account are revealed; the limits appear nowhere as values.
  const revealedValues = file.presentation.verifiableCredential[0].credentialSubject.proof.proofValue.filter((p) => 'attribute' in p).map((p) => p.attribute);
  assert.deepEqual(revealedValues, ['CCD', PAYER.slice(0, 31)]);
  assert.doesNotMatch(JSON.stringify(file.presentation), /[":](20000000|50000000)[",}]/);
  const c = chain(issuer.public);
  const out = await createMandateCheck({ network: NET, node: null, ...c })(file, pay);
  assert.equal(out.status, 'verified', out.reason);
  assert.equal(out.owner, OWNER);
  assert.deepEqual(out.registry, { index: 13050, subindex: 0 });
  assert.deepEqual(out.facts, ['adult', 'eu-residence']);
  assert.equal(out.holder, mandate.holder.public);
});

test('kill switch: once the owner revokes the credential, the same presentation is refused', async () => {
  const { mandate, issuer } = issue();
  const file = await presentMandate({ mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, global });
  const out = await createMandateCheck({ network: NET, node: null, ...chain(issuer.public, { [mandate.holder.public]: 'revoked' }) })(file, pay);
  assert.deepEqual(out, { status: 'revoked', reason: 'the owner revoked this mandate' });
  const late = await createMandateCheck({ network: NET, node: null, ...chain(issuer.public, { [mandate.holder.public]: 'expired' }) })(file, pay);
  assert.equal(late.status, 'expired');
});

test('the agent cannot prove more than its mandate allows', async () => {
  const { mandate } = issue();
  await assert.rejects(presentMandate({ mandate, payTo: PAY_TO, amount: '20000001', ref: pay.ref, global }));
  await assert.rejects(presentMandate({ mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, dayTotal: '50000001', global }));
  await assert.rejects(presentMandate({ mandate: { ...mandate, payer: PAY_TO }, payTo: PAY_TO, amount: '1', ref: pay.ref, global }), /another paying account/);
});

test('refused: another payment, a higher day total than proven, another asset or payer, a forged issuer, no adult owner', async () => {
  const { mandate, issuer } = issue();
  const file = await presentMandate({ mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, dayTotal: '16000000', global });
  const check = createMandateCheck({ network: NET, node: null, ...chain(issuer.public) });
  assert.match((await check(file, { ...pay, ref: 'bb'.repeat(32) })).reason, /not presented for this payment/);
  assert.match((await check(file, { ...pay, payTo: OWNER })).reason, /not presented for this payment/);
  assert.match((await check(file, { ...pay, dayTotal: '30000000' })).reason, /today's payments/);
  // A presentation made with another issuer's key (someone signing their own "mandate" for this registry).
  const other = issue();
  assert.match((await createMandateCheck({ network: NET, node: null, ...chain(other.issuer.public) })(file, pay)).reason, /does not verify/);
  // Not Concordium's standard registry.
  const fake = { ...chain(issuer.public), registry: async () => ({ module: '00'.repeat(32), name: `init_${REGISTRY_CONTRACT}`, owner: OWNER }) };
  assert.match((await createMandateCheck({ network: NET, node: null, ...fake })(file, pay)).reason, /standard credential registry/);
  // The registry was made by an account the owner's proof is not for.
  const stranger = { ...chain(issuer.public), registry: async () => ({ module: REGISTRY_MODULE, name: `init_${REGISTRY_CONTRACT}`, owner: PAY_TO }) };
  // A registry someone else made: only valid when the contract says the owner is its issuer (one the sponsor made for them).
  assert.match((await createMandateCheck({ network: NET, node: null, ...stranger, isIssuer: async () => false })(file, pay)).reason, /not for this registry's issuer/);
  assert.match((await createMandateCheck({ network: NET, node: null, ...stranger, isIssuer: async () => { throw new Error('down'); } })(file, pay)).reason, /issuer could not be read/);
  const made = await createMandateCheck({ network: NET, node: null, ...stranger, isIssuer: async (_i, _s, account) => account === OWNER })(file, pay);
  assert.equal(made.status, 'verified', made.reason);
  assert.equal(made.owner, OWNER);
  assert.match((await check({ ...file, network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' }, pay)).reason, /another network/);
  assert.match((await check({ ...file, type: 'x' }, pay)).reason, /not an agent mandate/);
  // Asset: a mandate in EURR does not pay CCD.
  const eurr = issue({ values: { asset: 'EURR' } });
  const f2 = await presentMandate({ mandate: eurr.mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, global });
  assert.match((await createMandateCheck({ network: NET, node: null, ...chain(eurr.issuer.public) })(f2, pay)).reason, /not presented for this payment/);
  assert.equal((await createMandateCheck({ network: NET, node: null, ...chain(eurr.issuer.public) })(f2, { ...pay, asset: 'EURR' })).status, 'verified');
});

test('the exam result in the mandate is revealed and looked up', async () => {
  const { mandate, issuer } = issue({ exam: '0123456789abcdef01234567' });
  const file = await presentMandate({ mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, global });
  const seen = [];
  const exam = async (id) => { seen.push(id); return { id, valid: true, admitted: true, score: 94 }; };
  const out = await createMandateCheck({ network: NET, node: null, ...chain(issuer.public), exam })(file, pay);
  assert.equal(out.status, 'verified', out.reason);
  assert.deepEqual(seen, ['0123456789abcdef01234567']);
  assert.deepEqual(out.exam, { id: '0123456789abcdef01234567', valid: true, admitted: true, score: 94 });
});

test('the owner transactions: parameters in the registry schema shape, and the credential schema', () => {
  const init = initParameter({ owner: OWNER, issuerKey: 'ab'.repeat(32), schemaUrl: 'https://x/schema.json', metadataUrl: 'https://x/issuer.json' });
  assert.deepEqual(init.issuer_account, { Some: [OWNER] });
  assert.deepEqual(init.credential_type, { credential_type: 'AgentMandate' });
  const reg = registerParameter({ holderId: 'cd'.repeat(32), validFrom: Date.UTC(2026, 10, 15), validUntil: Date.UTC(2027, 0, 7), metadataUrl: 'https://x/m.json' });
  assert.equal(reg.credential_info.holder_revocable, true);
  assert.deepEqual(reg.credential_info.valid_until, { Some: ['2027-01-07T00:00:00.000Z'] });
  assert.deepEqual(revokeParameter({ holderId: 'cd'.repeat(32) }).reason, { Some: [{ reason: 'Revoked by the owner' }] });
  const s = credentialSchema('https://x/schema.json');
  assert.deepEqual(Object.keys(s.properties.credentialSubject.properties.attributes.properties), ['maxPerPayment', 'maxPerDay', 'asset', 'payer', 'exam']);
});

// The registry's schema built from Concordium's source (examples/credential-registry, cargo-concordium 5.0.0), as a
// stand-in for the deployed module's: the page's JSON parameters serialize with it, and register/revoke give the same
// bytes as the SDK's own CIS-4 serializers (the standard's encoding).
test('the JSON parameters serialize with the registry schema; register and revoke match the CIS-4 standard', async () => {
  const sdk = await import('@concordium/web-sdk');
  // The CIS-4 serializers are not exported from the package root.
  const cis4 = await import(new URL('../node_modules/@concordium/web-sdk/lib/esm/cis4/util.js', import.meta.url));
  const schema = Buffer.from(readFileSync(new URL('./fixtures/credential-registry-schema.b64', import.meta.url), 'utf8').trim(), 'base64');
  const name = sdk.ContractName.fromString('credential_registry');
  const init = sdk.serializeInitContractParameters(name, initParameter({ owner: OWNER, issuerKey: 'ab'.repeat(32), schemaUrl: 'https://x/schema.json', metadataUrl: 'https://x/issuer.json' }), schema);
  assert.ok(sdk.Parameter.toBuffer(init).length > 64);
  const holderId = 'cd'.repeat(32);
  const validFrom = Date.UTC(2026, 10, 15), validUntil = Date.UTC(2027, 0, 7);
  const reg = sdk.serializeUpdateContractParameters(name, sdk.EntrypointName.fromString('registerCredential'), registerParameter({ holderId, validFrom, validUntil, metadataUrl: 'https://x/m.json' }), schema);
  const std = cis4.serializeCIS4RegisterCredentialParam({ credInfo: { holderPubKey: holderId, holderRevocable: true, validFrom: sdk.Timestamp.fromMillis(validFrom), validUntil: sdk.Timestamp.fromMillis(validUntil), metadataUrl: { url: 'https://x/m.json' } }, additionalData: '' });
  assert.equal(Buffer.from(sdk.Parameter.toBuffer(reg)).toString('hex'), Buffer.from(std).toString('hex'));
  const rev = sdk.serializeUpdateContractParameters(name, sdk.EntrypointName.fromString('revokeCredentialIssuer'), revokeParameter({ holderId }), schema);
  const stdRev = cis4.serializeCIS4RevokeCredentialIssuerParam({ credHolderPubKey: holderId, reason: 'Revoked by the owner', additionalData: '' });
  assert.equal(Buffer.from(sdk.Parameter.toBuffer(rev)).toString('hex'), Buffer.from(stdRev).toString('hex'));
});

test('a node that does not answer says nothing about the mandate: unavailable, not invalid', async () => {
  const { mandate, issuer } = issue();
  const file = await presentMandate({ mandate, payTo: PAY_TO, amount: '16000000', ref: pay.ref, global });
  const down = async () => { throw Object.assign(new Error('No connection established'), { code: 'UNAVAILABLE' }); };
  const other = async () => { throw new Error('no such contract'); };
  const look = async (over) => (await createMandateCheck({ network: NET, node: null, ...chain(issuer.public), ...over })(file, pay)).status;
  const stranger = async () => ({ module: REGISTRY_MODULE, name: `init_${REGISTRY_CONTRACT}`, owner: PAY_TO });
  assert.deepEqual([await look({ registry: down }), await look({ registry: other })], ['unavailable', 'invalid']);
  assert.deepEqual([await look({ verify: down }), await look({ verify: other })], ['unavailable', 'invalid']);
  assert.deepEqual([await look({ registry: stranger, isIssuer: down }), await look({ registry: stranger, isIssuer: other })], ['unavailable', 'invalid']);
  assert.equal(await look({ ownerProof: async () => ({ status: 'unavailable', reason: 'the node did not answer' }) }), 'unavailable');
});

test('a contract module that could not be read once is read again', async () => {
  let asked = 0;
  const node = { grpc: { getModuleSource: async () => { asked++; throw Object.assign(new Error('down'), { code: 'UNAVAILABLE' }); } } };
  for (let i = 0; i < 2; i++) await assert.rejects(issuerWithNode(node, 1, 0, OWNER), /down/);
  assert.equal(asked, 2);
});
