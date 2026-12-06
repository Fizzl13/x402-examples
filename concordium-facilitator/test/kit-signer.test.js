// The procurement agent's wallet as ccd-agent-kit (src/kit-signer.js): the facilitator's sponsored transaction in the
// kit's unsigned form, the pay guard asked before the kit signs, and nothing signed when the guard refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { preparePayment } from '../src/sponsor-first.js';
import { kitHexOf, createKitSender, createGuard, GuardRefusal } from '../src/kit-signer.js';

const here = dirname(fileURLToPath(import.meta.url));
const GUARD = join(here, '..', '..', 'concordium-pay-guard', 'concordium_pay_guard.py');
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const AGENT = '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G';
const SELLER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';

async function prepared(amount = '20000000') {
  const requirements = { scheme: 'exact', network: MAINNET, amount, asset: 'CCD', payTo: SELLER, maxTimeoutSeconds: 120, extra: { decimals: 6, feePayer: SPONSOR } };
  return preparePayment({ requirements, sender: AGENT, sponsor: SPONSOR, sponsorSigner: buildBasicAccountSigner(randomBytes(32).toString('hex')), nonce: 7 });
}

test('kitHexOf: the unsigned block item (both signature maps empty), the sponsor signature beside it', async () => {
  const p = await prepared();
  const { transactionHex, sponsorSignatures, requirements } = kitHexOf(p.transaction);
  assert.equal(transactionHex.slice(0, 6), '030000', 'version 1 block item, no sender and no sponsor signatures inside');
  assert.deepEqual(sponsorSignatures, { 0: { 0: p.transaction.signatures.sponsor[0][0] } });
  assert.deepEqual(requirements, { senderNumSignatures: '1', sponsorNumSignatures: '1' });
  // The same transaction once both signatures are in: the SDK's own serialization, byte for byte after the maps.
  const signable = Transaction.signableFromJSON(p.transaction);
  const full = Buffer.from(Transaction.serializeBlockItem(Transaction.finalize({ ...signable, signatures: { sender: { 0: { 0: '11'.repeat(64) } }, sponsor: signable.signatures.sponsor } }))).toString('hex');
  assert.ok(full.endsWith(transactionHex.slice(6)), 'header and payload unchanged');
  assert.throws(() => kitHexOf({ ...p.transaction, header: { ...p.transaction.header, sponsor: undefined } }));
});

test('kitHexOf: the pay guard reads it (sender, sponsor, 20 CCD to the seller)', { skip: !existsSync(GUARD) && 'no pay guard next to the facilitator' }, async () => {
  const p = await prepared();
  const { transactionHex } = kitHexOf(p.transaction);
  const out = execFileSync('python3', ['-I', '-c', `import importlib.util,json,sys
spec=importlib.util.spec_from_file_location('g', sys.argv[1]); g=importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
t=g.decode_tx(sys.argv[2]); print(json.dumps({'v':t['version'],'s':t['sender'],'sp':t['sponsor'],'spends':[[x['token'],str(x['amount']),x['to']] for x in t['spends']]}))`, GUARD, transactionHex]).toString();
  assert.deepEqual(JSON.parse(out), { v: 1, s: AGENT, sp: SPONSOR, spends: [['CCD', '20.000000', SELLER]] });
});

function fakeKit() {
  const calls = [];
  const mk = (name) => ({ call: async (tool, args) => {
    calls.push([name, tool, args]);
    if (tool === 'sync_account_credentials') return { ok: true };
    if (tool === 'sign_transaction') return { blockItemHex: `03ff${args.transactionHex.slice(6)}`, isFullySigned: true, signatures: { sender: { 0: { 0: 'aa' } }, sponsor: args.signatures.sponsor } };
    if (tool === 'complete_transaction') return { submitted: true, transactionHash: 'ab'.repeat(32), network: 'mainnet' };
    throw new Error(`unexpected ${tool}`);
  } });
  return { calls, signer: mk('signer'), chain: mk('chain') };
}

test('createKitSender: guard first, then the kit signs (sender, with the sponsor signature), submits, waits for final', async () => {
  const p = await prepared();
  const kit = fakeKit();
  const asked = [];
  const guard = async (input) => { asked.push([input.hook_event_name, input.tool_name]); return null; };
  const sender = createKitSender({ network: 'mainnet', sender: AGENT, signer: kit.signer, chain: kit.chain, guard, waitFinal: async () => ({ success: true }) });
  const hash = await sender.send(p.transaction);
  assert.equal(hash, 'ab'.repeat(32));
  assert.deepEqual(kit.calls.map(([n, t]) => `${n}:${t}`), ['chain:sync_account_credentials', 'signer:sign_transaction', 'chain:complete_transaction']);
  const signArgs = kit.calls[1][2];
  assert.equal(signArgs.role, 'sender');
  assert.deepEqual(signArgs.signatureRequirements, { senderNumSignatures: '1', sponsorNumSignatures: '1' });
  assert.equal(kit.calls[2][2].submit, true);
  assert.deepEqual(asked, [
    ['PreToolUse', 'mcp__ccd-signer__sign_transaction'], ['PostToolUse', 'mcp__ccd-signer__sign_transaction'],
    ['PreToolUse', 'mcp__ccd-chain-client__complete_transaction'], ['PostToolUse', 'mcp__ccd-chain-client__complete_transaction'],
  ]);
});

test('createKitSender: a guard that denies or asks stops it before the kit signs anything', async () => {
  for (const decision of ['deny', 'ask']) {
    const p = await prepared();
    const kit = fakeKit();
    const guard = async (input) => (input.hook_event_name === 'PreToolUse' ? { decision, reason: 'above the 0.01 CCD per payment the owner pinned' } : null);
    const sender = createKitSender({ network: 'mainnet', sender: AGENT, signer: kit.signer, chain: kit.chain, guard, waitFinal: async () => ({ success: true }) });
    await assert.rejects(sender.send(p.transaction), (err) => err instanceof GuardRefusal && err.decision === decision && /0\.01 CCD/.test(err.message));
    assert.ok(!kit.calls.some(([, t]) => t === 'sign_transaction' || t === 'complete_transaction'), `nothing signed or sent on ${decision}`);
  }
});

test('createKitSender: a payment that fails on chain is an error, not a purchase', async () => {
  const p = await prepared();
  const kit = fakeKit();
  const sender = createKitSender({ network: 'mainnet', sender: AGENT, signer: kit.signer, chain: kit.chain, guard: async () => null, waitFinal: async () => ({ success: false, reason: 'amountTooLarge' }) });
  await assert.rejects(sender.send(p.transaction), /failed on chain/);
});

test('createGuard: runs the real pay guard as a hook; without a badge it asks (a scheduled run then refuses)', { skip: !existsSync(GUARD) && 'no pay guard next to the facilitator' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  const cfg = join(dir, 'cfg.json');
  writeFileSync(cfg, JSON.stringify({ network: 'mainnet', ledger: join(dir, 'ledger.json') }));
  const guard = createGuard({ script: GUARD, env: { ...process.env, CONCORDIUM_PAY_GUARD_CONFIG: cfg, CONCORDIUM_PAY_GUARD_BADGE: '' } });
  const { transactionHex } = kitHexOf((await prepared()).transaction);
  const v = await guard({ hook_event_name: 'PreToolUse', tool_name: 'mcp__ccd-signer__sign_transaction', tool_input: { transactionHex, role: 'sender' } });
  assert.equal(v.decision, 'ask');
  assert.match(v.reason, /no badge is set/);
  assert.equal(await guard({ hook_event_name: 'PreToolUse', tool_name: 'mcp__ccd-signer__sign_transaction', tool_input: { transactionHex, role: 'sponsor' } }), null, 'a sponsor signature moves nothing');
});

test('createKitSender: waits while the signer is still locked, then signs (other errors are not retried)', async () => {
  const p = await prepared();
  const kit = fakeKit();
  let locked = 3;
  const signer = { call: async (tool, args) => { if (tool === 'sign_transaction' && locked-- > 0) throw new Error('sign_transaction: Signing failed: ENCRYPTED_STORAGE_LOCKED'); return kit.signer.call(tool, args); } };
  const s = createKitSender({ network: 'mainnet', sender: AGENT, signer, chain: kit.chain, guard: async () => null, waitFinal: async () => ({ success: true }), pauseMs: 1, sleep: async () => {} });
  assert.equal(await s.send(p.transaction), 'ab'.repeat(32));
  assert.equal(locked, -1, 'three locked answers, then signed');
  const broken = { call: async () => { throw new Error('sign_transaction: Signing failed: account_not_managed'); } };
  const s2 = createKitSender({ network: 'mainnet', sender: AGENT, signer: broken, chain: kit.chain, guard: async () => null, waitFinal: async () => ({ success: true }), sleep: async () => { throw new Error('should not wait'); } });
  await assert.rejects(s2.send((await prepared()).transaction), /account_not_managed/);
});

test('signOnly: an unsponsored-yet transaction (the x402 exact scheme), guard first, the kit\'s sender signature added, nothing submitted', async () => {
  const { AccountAddress, CcdAmount, SequenceNumber, TransactionExpiry } = await import('@concordium/web-sdk');
  const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(500000n), toAddress: AccountAddress.fromBase58(SELLER) })
    .addMetadata({ sender: AccountAddress.fromBase58(AGENT), nonce: SequenceNumber.create(3n), expiry: TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(Date.now() / 1000) + 200)) })
    .addSponsor(AccountAddress.fromBase58(SPONSOR)).build();
  const json = JSON.parse(JSON.stringify(Transaction.toJSON(tx), (k, v) => (typeof v === 'bigint' ? Number(v) : v)));
  const { transactionHex, sponsorSignatures } = kitHexOf(json);
  assert.equal(transactionHex.slice(0, 6), '030000');
  assert.deepEqual(sponsorSignatures, {});
  const calls = [];
  const signer = { call: async (tool, args) => { calls.push([tool, args]); return { newSignature: { 0: { 0: 'cd'.repeat(64) } }, isFullySigned: false }; } };
  const chain = { call: async (tool) => { calls.push([tool]); return {}; } };
  const asked = [];
  const s = createKitSender({ network: 'testnet', sender: AGENT, signer, chain, guard: async (i) => { asked.push(i.hook_event_name); return null; }, waitFinal: async () => ({ success: true }) });
  const out = await s.signOnly(json);
  assert.deepEqual(out.signatures.sender, { 0: { 0: 'cd'.repeat(64) } });
  assert.equal(calls[1][1].signatures, undefined, 'no empty sponsor map sent to the kit');
  assert.deepEqual(calls.map((c) => c[0]), ['sync_account_credentials', 'sign_transaction']);
  assert.deepEqual(asked, ['PreToolUse', 'PostToolUse']);
});

test('kitHexOf: a PLT token transfer (the agent paying in EUDemo, 6 Dec 2026) goes to the kit like a CCD one', async () => {
  const { AccountAddress, SequenceNumber, TransactionExpiry } = await import('@concordium/web-sdk');
  const { CborAccountAddress, TokenAmount, TokenId, createTokenUpdatePayload } = await import('@concordium/web-sdk/plt');
  const { kitHexOf: hexOf } = await import('../src/kit-signer.js');
  const to = AccountAddress.fromBase58('4J2SFgeVrLHVqPkb3dczpYKP99wFMm7FDFp3fEPwXMff3ieLi2');
  const tx = Transaction.tokenUpdate(createTokenUpdatePayload(TokenId.fromString('EUDemo'), { transfer: { amount: TokenAmount.create(400000n, 6), recipient: CborAccountAddress.fromAccountAddress(to) } }))
    .addMetadata({ sender: AccountAddress.fromBase58('3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ'), nonce: SequenceNumber.create(105n), expiry: TransactionExpiry.fromEpochSeconds(2000000000n) })
    .addSponsor(AccountAddress.fromBase58('3p6DTnSwRwczJL5JxmB89jveUFJq6x6npc1azREG7bzXvQiP6c')).build();
  const { transactionHex } = hexOf(JSON.parse(JSON.stringify(Transaction.toJSON(tx), (k, v) => (typeof v === 'bigint' ? Number(v) : v))));
  assert.ok(transactionHex.includes(Buffer.from('EUDemo').toString('hex')));
  assert.ok(transactionHex.includes(Buffer.from('transfer').toString('hex')));
});
