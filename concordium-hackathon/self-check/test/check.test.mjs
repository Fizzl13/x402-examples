// Offline: the node's answers are made up here in the shape @concordium/web-sdk 12 gives them, so the rules can be
// tested without a network. The real run is the GitHub workflow (concordium-self-check.yml) against public nodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flatten, checksFor, runChecks, report, memoText, cborText } from '../check.mjs';
import { CLAIMS, SELLER, BUYER, FIZZL_PAY } from '../claims.mjs';

const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const acc = (address) => ({ address, decodedAddress: new Uint8Array(32) });
const micro = (n) => ({ microCcdAmount: BigInt(n) });
const FP = 'ab'.repeat(32);
// The old memo: a tag-24 byte string holding a CBOR text string; the new one (6 Dec 2026): a plain text string.
const tag24 = (text) => { const t = Buffer.concat([Buffer.from([0x78, text.length]), Buffer.from(text)]); return Buffer.concat([Buffer.from([0xd8, 0x18, 0x58, t.length]), t]).toString('hex'); };
const plain = (text) => Buffer.concat([Buffer.from([0x78, Buffer.byteLength(text)]), Buffer.from(text)]).toString('hex');

function transfer({ from = BUYER, to = SELLER, amount = 1000000, memo = tag24(`x402r:${FP}`), sponsor = SPONSOR } = {}) {
  return {
    status: 'finalized',
    outcome: {
      blockHash: 'b1',
      summary: {
        type: 'accountTransaction', transactionType: memo ? 'transferWithMemo' : 'transfer', sender: acc(from), cost: 0n,
        ...(sponsor ? { sponsor: { sponsor: acc(sponsor), cost: micro(6830000) } } : {}),
        transfer: { tag: 'Transferred', amount: micro(amount), to: acc(to) },
        ...(memo ? { memo: { tag: 'TransferMemo', memo } } : {}),
      },
    },
  };
}
const call = (entry, index, from = SELLER) => ({
  status: 'finalized',
  outcome: { blockHash: 'b2', summary: { type: 'accountTransaction', transactionType: 'update', sender: acc(from), cost: 1000n, events: [{ tag: 'Updated', address: { index: BigInt(index), subindex: 0n }, receiveName: entry }] } },
});
const block = (iso) => ({ blockSlotTime: new Date(iso), blockHeight: 100n });

test('memo: the old tag-24 form and the plain text form both read as text', () => {
  assert.equal(memoText(tag24(`x402r:${FP}`)), `x402r:${FP}`);
  const line = `Fizzl Pay · x402 payment · fee paid by Fizzl · receipt x402r:${FP}`;
  assert.equal(memoText(plain(line)), line);
  assert.equal(cborText(Uint8Array.from([0x01])), null);
  assert.equal(memoText(''), null);
});

test('flatten: a sponsored transfer with a memo, in the proof page\'s shape', () => {
  const t = flatten(transfer(), block('2026-11-20T10:00:00Z'));
  assert.deepEqual({ ...t, entries: undefined }, {
    ok: true, finalized: true, time: '2026-11-20T10:00:00.000Z', height: 100, from: BUYER, sponsor: SPONSOR, cost: '6830000',
    type: 'SIMPLE_TRANSFER_WITH_MEMO', amount: '1000000', to: SELLER, memo: `x402r:${FP}`, contract: null, entries: undefined, init: null,
  });
  const x = { type: 'SIMPLE_TRANSFER_WITH_MEMO', to: SELLER, sponsored: true, memo: 'x402r:', from: BUYER };
  assert.ok(checksFor('mainnet', t, x).every(([, ok]) => ok));
});

test('a payment its sender paid the fee for fails "sponsored"; a missing transaction fails "chain"', () => {
  const t = flatten(transfer({ sponsor: null }), block('2026-11-20T10:00:00Z'));
  const c = checksFor('mainnet', t, { sponsored: true });
  assert.deepEqual(c.map(([k, ok]) => [k, ok]), [['chain', true], ['sponsored', false]]);
  assert.deepEqual(checksFor('mainnet', null, { sponsored: true }).map(([k, ok]) => [k, ok]), [['chain', false]]);
});

test('a failed transaction or one not yet finalized does not pass', () => {
  const failed = transfer(); failed.outcome.summary.transactionType = 'failed';
  assert.equal(flatten(failed, block('2026-11-20T10:00:00Z')).ok, false);
  const pending = transfer(); pending.status = 'committed';
  assert.equal(flatten(pending, block('2026-11-20T10:00:00Z')).finalized, false);
});

test('the refund claim: same fingerprint, back to the payer, full amount, after the payment', async () => {
  const pay = flatten(transfer({ from: BUYER, to: SELLER, amount: 2000000 }), block('2026-11-20T10:00:00Z'));
  const ref = flatten(transfer({ from: SELLER, to: BUYER, amount: 2000000, memo: plain(`Refund from Fizzl · the paid call brought nothing back · x402refund:${FP}`), sponsor: null }), block('2026-11-20T10:05:00Z'));
  const claim = CLAIMS.find((c) => c.id === 'refund');
  const byHash = { [claim.txs[0].h]: pay, [claim.txs[1].h]: ref };
  const [r] = await runChecks({ readTx: async (net, h) => byHash[h], only: ['refund'] });
  // A readable refund line (since 6 Dec 2026) is paired by the fingerprint inside it.
  assert.ok(r.pass, JSON.stringify(r.cross));
  const old = flatten(transfer({ from: SELLER, to: BUYER, amount: 2000000, memo: tag24(`x402refund:${FP}`), sponsor: null }), block('2026-11-20T10:05:00Z'));
  const [r2] = await runChecks({ readTx: async (net, h) => (h === claim.txs[1].h ? old : pay), only: ['refund'] });
  assert.ok(r2.pass, 'the refund on the proof page is in the old form, and holds');
  const other = flatten(transfer({ from: SELLER, to: BUYER, amount: 2000000, memo: tag24(`x402refund:${'cd'.repeat(32)}`), sponsor: null }), block('2026-11-20T10:05:00Z'));
  const [r3] = await runChecks({ readTx: async (net, h) => (h === claim.txs[1].h ? other : pay), only: ['refund'] });
  assert.equal(r3.cross[0][0], false, 'another fingerprint does not pair');
});

test('the mandate claim: contract calls read from the node, order and the agent\'s own account checked', async () => {
  const claim = CLAIMS.find((c) => c.id === 'mandate');
  const AGENT_ACC = '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G';
  const init = { status: 'finalized', outcome: { blockHash: 'b0', summary: { type: 'accountTransaction', transactionType: 'initContract', sender: acc(SPONSOR), cost: 1n, contractInitialized: { tag: 'ContractInitialized', address: { index: 10110n, subindex: 0n }, initName: 'init_credential_registry' } } } };
  const times = ['2026-11-27T12:40:00Z', '2026-11-27T12:44:00Z', '2026-11-27T12:48:00Z', '2026-11-27T12:54:00Z', '2026-11-27T12:58:00Z'];
  const flat = [
    flatten(init, block(times[0])),
    flatten(call('credential_registry.registerCredential', 10110), block(times[1])),
    flatten(transfer({ from: AGENT_ACC, amount: 1000000 }), block(times[2])),
    flatten(transfer({ from: AGENT_ACC, amount: 1000000 }), block(times[3])),
    flatten(call('credential_registry.revokeCredentialIssuer', 10110), block(times[4])),
  ];
  const byHash = Object.fromEntries(claim.txs.map((t, i) => [t.h, flat[i]]));
  const [r] = await runChecks({ readTx: async (net, h) => byHash[h], only: ['mandate'] });
  assert.ok(r.pass, JSON.stringify(r.rows.flatMap((x) => x.checks.filter(([, ok]) => !ok))));
  assert.match(r.cross[2][1], /4 minutes after the last payment/);
  // The same, with the revocation on another contract: that row fails.
  byHash[claim.txs[4].h] = flatten(call('credential_registry.revokeCredentialIssuer', 10109), block(times[4]));
  const [bad] = await runChecks({ readTx: async (net, h) => byHash[h], only: ['mandate'] });
  assert.equal(bad.pass, false);
});

test('a node error on one transaction fails that claim only, and the report counts it', async () => {
  const results = await runChecks({
    readTx: async (net, h) => { if (h.startsWith('a5b1')) throw new Error('UNAVAILABLE'); return null; },
    only: ['refund', 'stellar'],
  });
  const r = report(results);
  assert.equal(r.ok, 0);
  assert.match(r.text, /UNAVAILABLE/);
  assert.match(r.text, /not found on this node/);
});

test('every claim on the proof page is here, with 64-hex hashes', () => {
  assert.deepEqual(CLAIMS.map((c) => c.id), ['pay', 'refund', 'mandate', 'procure', 'registry', 'agent', 'stellar', 'badge', 'kitbuy', 'kitmain', 'kitfind', 'kit', 'testnet']);
  for (const c of CLAIMS) for (const t of c.txs) assert.match(t.h, /^[0-9a-f]{64}$/);
  assert.ok(FIZZL_PAY);
});
