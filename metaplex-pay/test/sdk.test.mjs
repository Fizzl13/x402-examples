// The payment instruction matches Metaplex's own SDK (mpl-core 1.10.0 execute), byte for byte, as owner and as
// executive (delegation record first among the inner accounts, as Metaplex's agent tools expect).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createUmi } from '@metaplex-foundation/umi-bundle-defaults';
import { createNoopSigner, generateSigner, publicKey } from '@metaplex-foundation/umi';
import * as core from '@metaplex-foundation/mpl-core';
import * as tb from '@metaplex-foundation/mpl-toolbox';
import * as pay from '../index.js';

const umi = createUmi('https://api.devnet.solana.com').use(core.mplCore()).use(tb.mplToolbox());
const roleOf = (k) => (k.isSigner ? (k.isWritable ? 3 : 2) : (k.isWritable ? 1 : 0));
const norm = (ix) => ({ program: String(ix.programId ?? ix.programAddress), keys: (ix.keys ?? ix.accounts).map((k) => [String(k.pubkey ?? k.address), k.role ?? roleOf(k)]), data: Buffer.from(ix.data).toString('hex') });
const owner = generateSigner(umi), asset = generateSigner(umi), payTo = generateSigner(umi).publicKey, executive = generateSigner(umi);
const USDC = pay.USDC[pay.SOLANA_MAINNET];
const fakeAsset = { publicKey: asset.publicKey, owner: owner.publicKey, header: {}, updateAuthority: { type: 'Address', address: owner.publicKey } };

test('agent wallet and token accounts match the SDK', async () => {
  const [umiSigner] = core.findAssetSignerPda(umi, { asset: asset.publicKey });
  assert.equal(await pay.agentWallet(asset.publicKey), String(umiSigner));
  const [umiAta] = tb.findAssociatedTokenPda(umi, { mint: publicKey(USDC), owner: umiSigner });
  assert.equal(await pay.tokenAccount(umiSigner, USDC), String(umiAta));
});

async function umiExecute(authority, record) {
  const wallet = await pay.agentWallet(asset.publicKey);
  const [ix] = tb.transferTokensChecked(umi, {
    source: publicKey(await pay.tokenAccount(wallet, USDC)), mint: publicKey(USDC), destination: publicKey(await pay.tokenAccount(payTo, USDC)),
    authority: createNoopSigner(publicKey(wallet)), amount: 10_000n, decimals: 6,
  }).getInstructions();
  const inner = record ? { ...ix, keys: [{ pubkey: publicKey(record), isSigner: false, isWritable: false }, ...ix.keys] } : ix;
  const s = createNoopSigner(authority);
  return core.execute(umi, { asset: fakeAsset, instructions: [inner], payer: s, authority: s }).getInstructions()[0];
}

const option = { scheme: 'exact', network: pay.SOLANA_MAINNET, asset: USDC, amount: '10000', payTo: String(payTo), extra: { feePayer: 'ATWJ82T8nRdQwZnaysB68N5EpaSvLRsQP4h6eWmaJBH9' } };
const bh = { blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N', lastValidBlockHeight: 100 };

test('owner payment: ExecuteV1 matches mpl-core', async () => {
  const built = await pay.buildPayment({ option, asset: asset.publicKey, authority: owner.publicKey, decimals: 6, ...bh });
  const wallet = await pay.agentWallet(asset.publicKey);
  const ours = pay.executeV1Ix({ asset: asset.publicKey, wallet, authority: owner.publicKey,
    inner: pay.transferCheckedIx({ source: await pay.tokenAccount(wallet, USDC), mint: USDC, destination: await pay.tokenAccount(payTo, USDC), authority: wallet, amount: 10_000n, decimals: 6 }) });
  assert.deepEqual(norm(ours), norm(await umiExecute(owner.publicKey)));
  assert.equal(built.amount, 10_000n);
  assert.equal(built.record, null);
});

test('executive payment: delegation record PDA and ExecuteV1 match', async () => {
  const { findExecutiveProfileV1Pda, findExecutionDelegateRecordV1Pda, mplAgentTools } = await import('@metaplex-foundation/mpl-agent-registry');
  const record = await pay.delegateRecord(executive.publicKey, asset.publicKey);
  {
    const u = umi.use(mplAgentTools());
    const profile = findExecutiveProfileV1Pda(u, { authority: executive.publicKey });
    const [r] = findExecutionDelegateRecordV1Pda(u, { executiveProfile: publicKey(profile), agentAsset: asset.publicKey });
    assert.equal(record, String(r));
  }
  const built = await pay.buildPayment({ option, asset: asset.publicKey, authority: executive.publicKey, executive: true, decimals: 6, ...bh });
  assert.equal(built.record, record);
  const wallet = await pay.agentWallet(asset.publicKey);
  const ours = pay.executeV1Ix({ asset: asset.publicKey, wallet, authority: executive.publicKey, record,
    inner: pay.transferCheckedIx({ source: await pay.tokenAccount(wallet, USDC), mint: USDC, destination: await pay.tokenAccount(payTo, USDC), authority: wallet, amount: 10_000n, decimals: 6 }) });
  assert.deepEqual(norm(ours), norm(await umiExecute(executive.publicKey, record)));
});
