// Interop: a payment built by the official x402 client for Concordium (@x402/concordium, ExactConcordiumScheme, the
// client Agent OS's concordium-commerce uses) passes this facilitator's /verify and /settle unchanged, for CCD and a PLT.
// Offline: throwaway keys, a stand-in node and a stand-in gRPC client for the SDK (no network, no money). It fails when
// a new SDK version changes the payload format, so a version bump in package.json is tested before it ships.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, SequenceNumber, buildBasicAccountSigner } from '@concordium/web-sdk';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';
import { verifyPayment, settlePayment, transferOf } from '../src/scheme.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const info = { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } } } };
  return { address, signer: buildBasicAccountSigner(priv), info };
}

const buyer = account(), seller = account(), sponsor = account();
function node() {
  const sent = [];
  return {
    sent,
    accountInfo: async (a) => [buyer, seller, sponsor].find((x) => x.address === a)?.info ?? null,
    nextNonce: async () => 7n,
    balance: async () => 10_000_000n,
    token: async (id) => (id === 'EURR' ? { decimals: 6 } : null),
    send: async (tx) => { sent.push(tx); return `hash${sent.length}`; },
    waitFinal: async () => ({ success: true }),
  };
}

// The official client, with its gRPC client replaced by a stand-in (nonce 7, EURR with 6 decimals).
function officialClient() {
  const c = new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(buyer.address), signer: buyer.signer });
  c.createGrpcClient = () => ({ getNextAccountNonce: async () => ({ nonce: SequenceNumber.create(7n) }), getTokenInfo: async () => ({ state: { decimals: 6 } }) });
  return c;
}

const req = (over = {}) => ({ scheme: 'exact', network: TESTNET, amount: '10000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address }, ...over });

for (const [name, r, want] of [
  ['CCD', req(), { asset: 'CCD', amount: 10000n, to: seller.address, decimals: 6 }],
  ['PLT (EURR)', req({ asset: 'EURR', amount: '2500000', extra: { feePayer: sponsor.address, decimals: 6 } }), { asset: 'EURR', amount: 2500000n, to: seller.address, decimals: 6 }],
]) {
  test(`official @x402/concordium client: a ${name} payment verifies and settles here`, async () => {
    const p = await officialClient().createPaymentPayload(2, r);
    assert.equal(p.x402Version, 2);
    const wire = JSON.parse(JSON.stringify(p)); // as it travels in the payment header
    assert.ok(wire.payload.signedTransaction, 'the SDK sends payload.signedTransaction');
    const n = node();
    const now = Date.now(); // the SDK sets the expiry from the real clock
    const v = await verifyPayment({ requirements: r, payload: wire.payload, sponsor: sponsor.address, node: n, now });
    assert.equal(v.isValid, true, `${v.invalidReason} ${v.detail}`);
    assert.equal(v.payer, buyer.address);
    assert.deepEqual(transferOf(v.tx), want);
    const s = await settlePayment({ requirements: r, payload: wire.payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, now });
    assert.deepEqual([s.success, s.transaction, s.payer, s.network], [true, 'hash1', buyer.address, TESTNET]);
    assert.equal(n.sent.length, 1);
    assert.match(String(n.sent[0].signatures.sponsor?.[0]?.[0] ?? ''), /^[0-9a-f]{128}$/, 'the sponsor signed');
    assert.match(String(n.sent[0].signatures.sender?.[0]?.[0] ?? ''), /^[0-9a-f]{128}$/, "the buyer's signature is kept");
  });
}

test('official client: a payment for another sponsor is refused here', async () => {
  const other = account();
  const r = req({ extra: { feePayer: other.address } });
  const p = await officialClient().createPaymentPayload(2, r);
  const v = await verifyPayment({ requirements: r, payload: JSON.parse(JSON.stringify(p)).payload, sponsor: sponsor.address, node: node(), now: Date.now() });
  assert.equal(v.isValid, false);
});
