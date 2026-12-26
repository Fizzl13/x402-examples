// The exact scheme on Concordium (src/scheme.js) against a stand-in node: a buyer's signed, sponsorable CCD or PLT
// transfer passes /verify, is sponsored and submitted on /settle, and every way to cheat is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, CcdAmount, DataBlob, SequenceNumber, Transaction, TransactionExpiry, buildAccountSigner, buildBasicAccountSigner } from '@concordium/web-sdk';
import { Cbor, CborAccountAddress, TokenAmount, TokenId } from '@concordium/web-sdk/plt';
import { MAX_ENERGY, buildPayment, verifyPayment, settlePayment, signaturesNeeded, transferOf } from '../src/scheme.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW = Date.UTC(2026, 10, 6, 12, 0, 0);

function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const info = { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } } } };
  return { address, signer: buildBasicAccountSigner(priv), info };
}

const buyer = account(), seller = account(), sponsor = account(), stranger = account();
function node({ nonce = 7n, ccd = 10_000_000n, eurr = 5_000_000n, token = { decimals: 6 }, outcome = { success: true } } = {}) {
  const sent = [];
  return {
    sent,
    accountInfo: async (a) => [buyer, seller, sponsor].find((x) => x.address === a)?.info ?? null,
    nextNonce: async () => nonce,
    balance: async (_, asset) => (asset === 'CCD' ? ccd : eurr),
    token: async (id) => (id === 'EURR' ? token : null),
    send: async (tx) => { sent.push(tx); return `hash${sent.length}`; },
    waitFinal: async () => outcome,
  };
}
const req = (over = {}) => ({ scheme: 'exact', network: TESTNET, amount: '10000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address }, ...over });
const pay = (r, over = {}) => buildPayment({ requirements: r, sender: buyer.address, nonce: 7n, signer: buyer.signer, now: NOW, ...over });

test('a CCD payment verifies, is sponsored, submitted once, and settles', async () => {
  const r = req();
  const payload = await pay(r);
  const n = node();
  const v = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: n, now: NOW });
  assert.equal(v.isValid, true, `${v.invalidReason} ${v.detail}`);
  assert.equal(v.payer, buyer.address);
  assert.deepEqual(transferOf(v.tx), { asset: 'CCD', amount: 10000n, to: seller.address, decimals: 6 });
  const s = await settlePayment({ requirements: r, payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, now: NOW });
  assert.deepEqual([s.success, s.transaction, s.payer, s.network], [true, 'hash1', buyer.address, TESTNET]);
  assert.equal(n.sent.length, 1);
  const sponsored = n.sent[0]; // the finalized transaction, with both signatures
  assert.equal(sponsored.version, 1);
  assert.match(String(sponsored.signatures.sponsor?.[0]?.[0] ?? ''), /^[0-9a-f]{128}$/, 'the sponsor signed');
  assert.match(String(sponsored.signatures.sender?.[0]?.[0] ?? ''), /^[0-9a-f]{128}$/, 'the buyer\'s signature is kept');
});

test('a PLT (EURR) payment verifies with the token decimals', async () => {
  const r = req({ asset: 'EURR', amount: '2500000', extra: { feePayer: sponsor.address, decimals: 6 } });
  const payload = await pay(r);
  const v = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: node(), now: NOW });
  assert.equal(v.isValid, true, `${v.invalidReason} ${v.detail}`);
  assert.deepEqual(transferOf(v.tx), { asset: 'EURR', amount: 2500000n, to: seller.address, decimals: 6 });
  const poor = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: node({ eurr: 1n }), now: NOW });
  assert.equal(poor.invalidReason, 'insufficient_funds');
  const paused = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: node({ token: { decimals: 6, paused: true } }), now: NOW });
  assert.match(paused.detail, /paused/);
  const listed = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: { ...node(), checkTransfer: async () => 'the receiver is not on the allow list' }, now: NOW });
  assert.match(listed.detail, /allow or deny/);
});

test('refused: another amount, another seller, another asset, another sponsor', async () => {
  const r = req();
  const payload = await pay(r);
  const v = (requirements, p = payload, sp = sponsor.address) => verifyPayment({ requirements, payload: p, sponsor: sp, node: node(), now: NOW });
  assert.equal((await v(req({ amount: '20000' }))).invalidReason, 'invalid_exact_amount_mismatch');
  assert.equal((await v(req({ payTo: stranger.address }))).invalidReason, 'invalid_exact_recipient_mismatch');
  assert.equal((await v(req({ asset: 'EURR', extra: { feePayer: sponsor.address, decimals: 6 } }))).invalidReason, 'invalid_exact_asset_mismatch');
  const other = await pay(req({ extra: { feePayer: stranger.address } }));
  assert.match((await v(r, other)).detail, /sponsor is not this facilitator/);
  assert.equal((await v(req({ extra: { feePayer: stranger.address } }))).invalidReason, 'invalid_payment_requirements', 'requirements naming another fee payer');
  assert.equal((await v(req({ extra: { sponsor: stranger.address } }))).invalidReason, 'invalid_payment_requirements', 'or another sponsor (the first drafts\' name)');
});

test('refused: a forged signature, a used or future nonce, an expired or too-long transaction', async () => {
  const r = req();
  const forged = await pay(r, { signer: stranger.signer });
  assert.equal((await verifyPayment({ requirements: r, payload: forged, sponsor: sponsor.address, node: node(), now: NOW })).invalidReason, 'invalid_exact_signature');
  const payload = await pay(r);
  assert.match((await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: node({ nonce: 8n }), now: NOW })).detail, /nonce/);
  assert.equal((await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: node(), now: NOW + 600_000 })).invalidReason, 'invalid_exact_expired');
  const long = await pay(req({ maxTimeoutSeconds: 600 }));
  assert.match((await verifyPayment({ requirements: r, payload: long, sponsor: sponsor.address, node: node(), now: NOW })).detail, /expiry is too far/);
});

test('refused: a sponsor-paid transaction with extra energy, a tampered payload, or no sponsor at all', async () => {
  const r = req();
  const payload = await pay(r);
  const heavy = structuredClone(payload.signedTransaction);
  heavy.header.executionEnergyAmount = Number(heavy.header.executionEnergyAmount) + 100000;
  const h = await verifyPayment({ requirements: r, payload: { signedTransaction: heavy }, sponsor: sponsor.address, node: node(), now: NOW });
  assert.match(h.detail, /energy/);
  const filled = structuredClone(payload.signedTransaction);
  filled.signatures.sponsor = { 0: { 0: 'ab'.repeat(64) } };
  assert.match((await verifyPayment({ requirements: r, payload: { signedTransaction: filled }, sponsor: sponsor.address, node: node(), now: NOW })).detail, /leave it empty/, 'said before anything is delivered, not at /settle');
  const plain = Transaction.transfer({ amount: { microCcdAmount: 10000n }, toAddress: AccountAddress.fromBase58(seller.address) });
  assert.ok(plain);
  const s = await verifyPayment({ requirements: r, payload: { transaction: 'not json' }, sponsor: sponsor.address, node: node(), now: NOW });
  assert.equal(s.invalidReason, 'invalid_payload');
  assert.equal((await verifyPayment({ requirements: r, payload: {}, sponsor: sponsor.address, node: node(), now: NOW })).invalidReason, 'invalid_payload');
});

test('the spec\'s forms: extra.feePayer and payload.signedTransaction; the first drafts\' forms still verify', async () => {
  const r = req();
  const payload = await pay(r);
  assert.equal(typeof payload.signedTransaction, 'object');
  assert.equal(payload.signedTransaction.version, 1);
  assert.equal(typeof payload.signedTransaction.header.nonce, 'number', 'bigints as numbers, as @x402/concordium sends them');
  assert.deepEqual(payload.signedTransaction.signatures.sponsor ?? {}, {}, 'the sponsor slot is empty');
  // The first drafts: extra.sponsor and payload.transaction (the JSON string).
  const legacyReq = req({ extra: { sponsor: sponsor.address } });
  const legacy = { transaction: Transaction.toJSONString(Transaction.signableFromJSON(payload.signedTransaction)) };
  const v = await verifyPayment({ requirements: legacyReq, payload: legacy, sponsor: sponsor.address, node: node(), now: NOW });
  assert.equal(v.isValid, true, `${v.invalidReason} ${v.detail}`);
  // Through JSON (as it travels in the header), the object form still verifies.
  const wire = JSON.parse(JSON.stringify(payload));
  assert.equal((await verifyPayment({ requirements: r, payload: wire, sponsor: sponsor.address, node: node(), now: NOW })).isValid, true);
});

test('settle: a failed transaction on chain is reported, not settled', async () => {
  const r = req();
  const payload = await pay(r);
  const s = await settlePayment({ requirements: r, payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: node({ outcome: { success: false, reason: 'AmountTooLarge' } }), now: NOW });
  assert.deepEqual([s.success, s.errorReason, s.detail, s.transaction], [false, 'transaction_failed', 'AmountTooLarge', 'hash1']);
});

test('a payTo that is no account on this chain: nothing is signed or sent', async () => {
  for (const asset of ['CCD', 'EURR']) {
    const r = req({ asset, ...(asset === 'CCD' ? {} : { extra: { feePayer: sponsor.address, decimals: 6 } }) });
    const payload = await pay(r);
    const asked = [];
    const n = { ...node(), accountExists: async (a) => { asked.push(a); return false; } };
    const s = await settlePayment({ requirements: r, payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, now: NOW });
    assert.deepEqual([s.success, s.errorReason, s.transaction, n.sent.length], [false, 'invalid_payment_requirements', '', 0]);
    assert.match(s.detail, /no account on Concordium Testnet/);
    assert.deepEqual(asked, [seller.address]);
    // A node that can't be asked is no "it doesn't exist".
    const down = { ...node(), accountExists: async () => { throw new Error('could not be asked'); } };
    await assert.rejects(settlePayment({ requirements: r, payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: down, now: NOW }), /could not be asked/);
    assert.equal(down.sent.length, 0);
    const there = { ...node(), accountExists: async () => true };
    assert.equal((await settlePayment({ requirements: r, payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: there, now: NOW })).success, true);
  }
});

test('the sponsor pays for at most five signatures', async () => {
  const keys = Array.from({ length: 6 }, () => { const { privateKey, publicKey } = generateKeyPairSync('ed25519'); return { priv: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'), pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') }; });
  const settle = async (n) => {
    const mine = keys.slice(0, n);
    const info = { ...buyer.info, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: n, keys: Object.fromEntries(mine.map((k, i) => [i, { schemeId: 'Ed25519', verifyKey: k.pub }])) } } } } } };
    const signer = buildAccountSigner({ 0: Object.fromEntries(mine.map((k, i) => [i, k.priv])) });
    assert.equal(signaturesNeeded(info), n);
    const st = { ...node(), accountInfo: async () => info };
    const s = await settlePayment({ requirements: req(), payload: await pay(req(), { signer, signatures: n }), sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: st, now: NOW });
    return { ...s, sent: st.sent.length };
  };
  const five = await settle(5);
  assert.deepEqual([five.success, five.sent], [true, 1], five.detail);
  const six = await settle(6);
  assert.deepEqual([six.success, six.errorReason, six.sent], [false, 'invalid_payload', 0]);
  assert.match(six.detail, /6 signatures.*at most 5/);
  // A header that says one while more are attached counts what is attached.
  const lying = await pay(req());
  const c0 = lying.signedTransaction.signatures.sender[0];
  for (let i = 1; i < 6; i++) c0[i] = c0[0];
  const v = await verifyPayment({ requirements: req(), payload: lying, sponsor: sponsor.address, node: node(), now: NOW });
  assert.deepEqual([v.isValid, v.invalidReason], [false, 'invalid_payload']);
  assert.match(v.detail, /at most 5/);
});

test('the sponsor pays for a transfer and its memo, not for bytes stuffed around it', async () => {
  const settle = async (tx, r) => {
    const signable = tx.addMetadata({ sender: AccountAddress.fromBase58(buyer.address), nonce: SequenceNumber.create(7n), expiry: TransactionExpiry.fromEpochSeconds(BigInt(NOW / 1000 + 100)) }).addSponsor(AccountAddress.fromBase58(sponsor.address)).build();
    const signed = await Transaction.sign(signable, buyer.signer);
    const payload = JSON.parse(JSON.stringify({ signedTransaction: Transaction.toJSON(signed) }, (k, x) => (typeof x === 'bigint' ? Number(x) : x)));
    const n = node();
    const s = await settlePayment({ requirements: r, payload, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, now: NOW });
    return { ...s, sent: n.sent.length };
  };
  const eurr = req({ asset: 'EURR', extra: { feePayer: sponsor.address, decimals: 6 } });
  const token = (extra) => Transaction.tokenUpdate({ tokenId: TokenId.fromString('EURR'), operations: Cbor.encode([{ transfer: { amount: TokenAmount.create(10000n, 6), recipient: CborAccountAddress.fromAccountAddress(AccountAddress.fromBase58(seller.address)), ...extra } }]) });
  for (const extra of [{}, { memo: new Uint8Array(256) }]) {
    const s = await settle(token(extra), eurr);
    assert.deepEqual([s.success, s.sent], [true, 1], s.detail);
  }
  for (const extra of [{ memo: new Uint8Array(12_000) }, { note: new Uint8Array(12_000) }]) {
    const s = await settle(token(extra), eurr);
    assert.deepEqual([s.success, s.errorReason, s.sent], [false, 'invalid_payload', 0]);
    assert.match(s.detail, new RegExp(`energy.*at most ${MAX_ENERGY}`));
  }
  const ccd = (memo) => Transaction.transfer({ amount: CcdAmount.fromMicroCcd(10000n), toAddress: AccountAddress.fromBase58(seller.address) }, memo);
  const s = await settle(ccd(new DataBlob(new Uint8Array(256))), req());
  assert.deepEqual([s.success, s.sent], [true, 1], s.detail);
});
