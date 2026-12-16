import test from 'node:test';
import assert from 'node:assert/strict';
import * as pay from '../index.js';
import { FEE_PAYER, USDC, setup, verifyPayment } from './helpers.mjs';

test('amounts', () => {
  assert.equal(pay.toAtomic('0.05', 6), 50_000n);
  assert.equal(pay.toAtomic('1', 6), 1_000_000n);
  assert.throws(() => pay.toAtomic('0.0000001', 6));
  assert.throws(() => pay.toAtomic('-1', 6));
  assert.equal(pay.fromAtomic(50_000n, 6), '0.05');
  assert.equal(pay.fromAtomic(1_000_000n, 6), '1');
});

test('pickOption: Solana USDC with a fee payer, cheapest first, v1 names', () => {
  const o = (x) => ({ scheme: 'exact', network: pay.SOLANA_MAINNET, asset: USDC, amount: '100', payTo: 'P', extra: { feePayer: 'F' }, ...x });
  assert.equal(pay.pickOption({ accepts: [o({ amount: '300' }), o({ amount: '200' })] }).amount, '200');
  assert.equal(pay.pickOption({ accepts: [o({ extra: {} })] }), null, 'no fee payer');
  assert.equal(pay.pickOption({ accepts: [o({ scheme: 'upto' })] }), null);
  assert.equal(pay.pickOption({ accepts: [o({ asset: 'OtherMint1111111111111111111111111111111111' })] }), null, 'only USDC by default');
  assert.equal(pay.pickOption({ accepts: [o({ network: pay.SOLANA_DEVNET })] }), null, 'mainnet only by default');
  assert.ok(pay.pickOption({ accepts: [o({ network: 'solana' })] }), 'v1 name');
  assert.ok(pay.pickOption({ accepts: [o({ network: pay.SOLANA_DEVNET, asset: pay.USDC[pay.SOLANA_DEVNET] })] }, { networks: [pay.SOLANA_DEVNET] }));
  assert.equal(pay.pickOption(null), null);
});

test('limits: per payment, per day, sellers, hosts, next day', () => {
  let t = Date.parse('2026-12-14T10:00:00Z');
  const l = pay.createLimits({ maxPerPayment: '0.05', maxPerDay: '0.08', sellers: ['S1'], hosts: ['api.example.com'], now: () => t });
  assert.equal(l.check({ amount: 60_000n, payTo: 'S1' }).code, 'over_payment_limit');
  assert.equal(l.check({ amount: 50_000n, payTo: 'S2' }).code, 'seller_not_allowed');
  assert.equal(l.check({ amount: 50_000n, payTo: 'S1', url: 'https://evil.example/x' }).code, 'host_not_allowed');
  assert.ok(l.check({ amount: 50_000n, payTo: 'S1', url: 'https://api.example.com/x' }).ok);
  l.record(50_000n);
  assert.equal(l.check({ amount: 40_000n, payTo: 'S1' }).code, 'over_day_limit');
  assert.ok(l.check({ amount: 30_000n, payTo: 'S1' }).ok);
  t += 86_400_000;
  assert.equal(l.spentToday(), 0n);
  assert.ok(l.check({ amount: 50_000n, payTo: 'S1' }).ok);
});

test('wrapFetch pays a v2 402 from the agent wallet: owner signs, facilitator pays the fee', async () => {
  const s = await setup();
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl });
  const r = await pay.wrapFetch(s.fetchImpl, payer)('https://seller.example/data');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { data: 'the answer' });
  assert.equal(r.payment.amount, 10_000n);
  assert.equal(r.payment.payTo, s.payTo);
  assert.equal(r.payment.wallet, s.wallet);
  assert.equal(r.payment.settlement.transaction, '5sig');
  const [p] = s.calls.paid;
  assert.equal(p.x402Version, 2);
  assert.deepEqual(p.accepted, s.option);
  assert.deepEqual(p.resource, { url: 'https://seller.example/data' });
  const v = await verifyPayment(p, s.signer);
  assert.ok(v.ok, 'owner signature verifies');
  assert.ok(v.feePayerFirst && v.feePayerEmpty, 'facilitator is the fee payer and signs last');
  assert.deepEqual(v.signers.sort(), [FEE_PAYER, s.signer.address].sort(), 'exactly two signers');
  assert.equal(payer.limits.spentToday(), 10_000n);
});

test('a v1 402 (JSON body) gets an X-PAYMENT header', async () => {
  const s = await setup({ x402Version: 1 });
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl });
  const r = await pay.wrapFetch(s.fetchImpl, payer)('https://seller.example/data');
  assert.equal(r.status, 200);
  assert.equal(s.calls.paid[0].x402Version, 1);
  assert.equal(s.calls.paid[0].network, 'solana');
  assert.ok((await verifyPayment(s.calls.paid[0], s.signer)).ok);
});

test('executive: signs with the delegation record in the payment', async () => {
  const s = await setup();
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, executive: true, fetchImpl: s.fetchImpl });
  await pay.wrapFetch(s.fetchImpl, payer)('https://seller.example/data');
  const v = await verifyPayment(s.calls.paid[0], s.signer);
  assert.ok(v.ok);
  const record = await pay.delegateRecord(s.signer.address, s.asset);
  assert.ok(v.tx.messageBytes.length > 0);
  const built = await pay.buildPayment({ option: s.option, asset: s.asset, authority: s.signer.address, executive: true, decimals: 6, blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 1 });
  assert.equal(built.record, record);
});

async function refused(opts, payerOpts = {}, code) {
  const s = await setup(opts);
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl, ...payerOpts });
  await assert.rejects(pay.wrapFetch(s.fetchImpl, payer)('https://seller.example/data'), (e) => e instanceof pay.PaymentRefused && e.code === code);
  assert.equal(s.calls.paid.length, 0, 'nothing was sent to the seller');
  return s;
}

test('refusals: nothing is signed', async () => {
  const s = await refused({ price: '200000' }, {}, 'over_payment_limit');
  assert.equal(s.calls.rpc.length, 0, 'the limit is checked before any RPC call');
  await refused({ balance: 5_000n }, {}, 'insufficient_funds');
  await refused({ balance: null }, {}, 'no_wallet_account');
  await refused({ mintProgram: pay.TOKEN_2022 }, {}, 'token_program');
  await refused({ sellerAccount: false }, {}, 'no_seller_account');
  await refused({ feePayer: null }, {}, 'no_payable_option');
  await refused({}, { beforePay: async () => 'seller looks risky' }, 'before_pay_refused');
  await refused({}, { networks: [pay.SOLANA_DEVNET] }, 'no_payable_option');
});

test('a 402 whose fee payer is our own key is refused', async () => {
  const s = await setup();
  const r = { ...s.required, accepts: [{ ...s.option, extra: { feePayer: s.signer.address } }] };
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl });
  await assert.rejects(payer.pay(r, 'https://seller.example/data'), (e) => e.code === 'fee_payer_is_us');
  const r2 = { ...s.required, accepts: [{ ...s.option, extra: { feePayer: s.wallet } }] };
  await assert.rejects(payer.pay(r2, 'https://seller.example/data'), (e) => e.code === 'fee_payer_is_us');
});

test('two payments at once cannot both pass the day limit', async () => {
  const s = await setup({ price: '60000' });
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl, limits: pay.createLimits({ maxPerPayment: '0.10', maxPerDay: '0.10' }) });
  const results = await Promise.allSettled([payer.pay(s.required, 'https://seller.example/data'), payer.pay(s.required, 'https://seller.example/data')]);
  assert.deepEqual(results.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((x) => x.status === 'rejected').reason.code, 'over_day_limit');
});

test('non-402 responses pass through untouched', async () => {
  const s = await setup();
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl });
  const r = await pay.wrapFetch(async () => new Response('ok', { status: 200 }), payer)('https://free.example/');
  assert.equal(await r.text(), 'ok');
});

test('signerFromSecret: keypair file contents and base58', async () => {
  const bytes = new Uint8Array(64); crypto.getRandomValues(bytes.subarray(0, 32));
  // derive the public half the way solana-keygen does
  const { createKeyPairFromPrivateKeyBytes, getAddressFromPublicKey, getBase58Decoder } = await import('@solana/kit');
  const kp = await createKeyPairFromPrivateKeyBytes(bytes.subarray(0, 32), true);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  bytes.set(pub, 32);
  const a = await pay.signerFromSecret(JSON.stringify([...bytes]));
  assert.equal(a.address, await getAddressFromPublicKey(kp.publicKey));
  const b = await pay.signerFromSecret(getBase58Decoder().decode(bytes));
  assert.equal(b.address, a.address);
  await assert.rejects(pay.signerFromSecret('[1,2,3]'));
});
