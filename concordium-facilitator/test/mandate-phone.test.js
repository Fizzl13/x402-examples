// The phone kill switch (mandate/routes.js, POST /mandate/revoke-sponsored): the facilitator's sponsor signs a
// revokeCredentialIssuer for the registry's owner only, with the same parameter bytes as the CIS-4 standard, and the
// Concordium app gets a sponsored transaction it can sign (the forPhone shape).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { buildBasicAccountSigner, Transaction, AccountTransactionV1, Payload, AccountAddress } from '@concordium/web-sdk';
import { createMandateRoutes } from '../mandate/routes.js';
import { REGISTRY_MODULE } from '../src/mandate.js';

const OWNER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const OTHER = '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ';
const SPONSOR = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';
const KEY = '11'.repeat(32);
const schema = readFileSync(new URL('./fixtures/credential-registry-schema.b64', import.meta.url), 'utf8').trim();

async function serve(opts = {}) {
  const node = { nextNonce: async () => 7n, grpc: {} };
  const handle = createMandateRoutes({
    nodes: { mainnet: () => node, testnet: () => node },
    sponsors: { mainnet: { address: SPONSOR, signer: buildBasicAccountSigner(KEY) } },
    walletConnect: 'ab'.repeat(16),
    registryOf: async (_n, index) => (index === 13047 ? { module: REGISTRY_MODULE, name: 'init_credential_registry', owner: OWNER } : { module: 'ff'.repeat(32), name: 'init_other', owner: OWNER }),
    ...opts,
  });
  const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x').pathname));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (body) => { const r = await fetch(`${base}/mandate/revoke-sponsored`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  return { base, post, close: () => server.close() };
}

test('the phone kill switch: sponsored revoke for the registry owner only', async (t) => {
  const s = await serve({});
  t.after(() => s.close());
  const holderId = 'cd'.repeat(32);
  const page = await (await fetch(`${s.base}/mandate?net=mainnet`)).text();
  assert.match(page, /const WC_ID = "abababababababababababababababab"/);
  assert.match(page, /const PHONE_NETS = "mainnet"/);
  // Refusals before any chain read.
  assert.equal((await s.post({ net: 'testnet', registry: { index: 13047, subindex: 0 }, holderId, sender: OWNER })).status, 400, 'no sponsor on testnet');
  assert.equal((await s.post({ net: 'mainnet', registry: { index: 13047, subindex: 0 }, holderId: 'xyz', sender: OWNER })).status, 400);
  assert.equal((await s.post({ net: 'mainnet', registry: { index: 1, subindex: 0 }, holderId, sender: OWNER })).status, 400, 'not a credential_registry');
  assert.equal((await s.post({ net: 'mainnet', registry: { index: 13047, subindex: 0 }, holderId, sender: OTHER })).status, 403, 'not the owner');
  assert.equal((await s.post({ net: 'mainnet', registry: { index: 13047, subindex: 0 }, holderId, sender: SPONSOR })).status, 400, 'the sponsor itself');
});

test('the sponsored revoke carries the CIS-4 revoke bytes and converts for the app', async (t) => {
  const sdk = await import('@concordium/web-sdk');
  const cis4 = await import(new URL('../node_modules/@concordium/web-sdk/lib/esm/cis4/util.js', import.meta.url));
  // A node whose module source yields the fixture schema.
  const node = { nextNonce: async () => 7n, grpc: { getModuleSource: async () => 'src', getCryptographicParameters: async () => ({}) } };
  const handle = createMandateRoutes({
    nodes: { mainnet: () => node, testnet: () => node },
    sponsors: { mainnet: { address: SPONSOR, signer: buildBasicAccountSigner(KEY) } },
    registryOf: async () => ({ module: REGISTRY_MODULE, name: 'init_credential_registry', owner: OWNER }),
    schemaOf: async () => ({ buffer: Buffer.from(schema, 'base64'), version: undefined }),
  });
  const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x').pathname));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const holderId = 'cd'.repeat(32);
  const r = await fetch(`http://127.0.0.1:${server.address().port}/mandate/revoke-sponsored`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ net: 'mainnet', registry: { index: 13047, subindex: 0 }, holderId, sender: OWNER }) });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  const tx = Transaction.signableFromJSON(body.transaction);
  assert.equal(AccountAddress.toBase58(tx.header.sender), OWNER);
  assert.equal(AccountAddress.toBase58(tx.header.sponsor.account), SPONSOR);
  assert.equal(tx.header.nonce.value, 7n);
  assert.ok(tx.signatures.sponsor, 'signed by the sponsor');
  assert.equal(tx.payload.receiveName.value, 'credential_registry.revokeCredentialIssuer');
  const std = cis4.serializeCIS4RevokeCredentialIssuerParam({ credHolderPubKey: holderId, reason: 'Revoked by the owner', additionalData: '' });
  assert.equal(Buffer.from(sdk.Parameter.toBuffer(tx.payload.message)).toString('hex'), Buffer.from(std).toString('hex'));
  // What the page sends to the app (forPhone): header and payload serialize.
  const pre = Transaction.preFinalized(tx);
  assert.ok(AccountTransactionV1.serializeHeader(pre.header).length > 0);
  assert.ok(Payload.serialize(pre.payload).length > 0);
});
