// A buyer's proof remembered for the paying account (src/proof.js createProofMemory), when the buyer asks: the next
// purchase from that account needs only the payment approved, on any device and with any seller of this facilitator.
// The presentation is the demo seller's real one relabelled with a buyer challenge, as in buyer-proof.test.js; the
// stand-in verifier echoes it, so these tests check what is kept, for how long, and when it is used or dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { BUYER_PROOF_EXTENSION, adultBound, buyerChallengeFor, createBuyerProofCheck, createProofMemory } from '../src/proof.js';
import { createApp } from '../src/app.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SELLER_FILE = JSON.parse(readFileSync(new URL('./fixtures/seller-proof-2026-11-06.json', import.meta.url), 'utf8'));
const SUBJECT = SELLER_FILE.presentation.verifiableCredential[0].credentialSubject;
const CRED = SUBJECT.id.split(':cred:')[1];
const DAY = 24 * 3600 * 1000;

function account(credId = null) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const contents = { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } }, ...(credId ? { credId } : {}) };
  return { address, signer: buildBasicAccountSigner(priv), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents } } } } };
}
const buyer = account(CRED), stranger = account('00'.repeat(48)), seller = account(), sponsor = account();
const infoOf = { [buyer.address]: buyer.info, [stranger.address]: stranger.info };
const node = { accountInfo: async (a) => infoOf[a] ?? null };

function fileFor(acct, over = {}) {
  const presentation = JSON.parse(JSON.stringify(SELLER_FILE.presentation));
  presentation.presentationContext = buyerChallengeFor('testnet', acct);
  return { type: 'concordium-x402-buyer-proof', version: 1, network: 'testnet', account: acct, proves: ['adult', 'eu-residence'], challenge: presentation.presentationContext, created: '2026-11-29T19:00:00.000Z', presentation, ...over };
}
let failing = false;
// The fixture's statements with the dob bound a wallet makes on `day` (YYYYMMDD): a buyer proof counts for 31 days.
const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const statementOn = (day) => SUBJECT.statement.map((s) => (s.attributeTag === 'dob' ? { ...s, upper: adultBound(day) } : s));
const echo = (calls = [], day = today()) => async (vp) => {
  calls.push(vp);
  if (failing) throw new Error('the credential is no longer active');
  return { challenge: vp.presentationContext, credentialStatements: [{ id: SUBJECT.id, statement: statementOn(day) }] };
};

function setup({ days = 30, path = null } = {}) {
  let t = Date.parse('2026-11-29T19:00:00Z');
  const clock = { now: () => t, add: (ms) => { t += ms; } };
  const memory = createProofMemory({ days, path, now: clock.now });
  const calls = [];
  // ttlMs 0: every use is checked against the chain again (the stand-in counts it).
  const check = createBuyerProofCheck({ network: TESTNET, node, verify: echo(calls, '20261129'), now: clock.now, ttlMs: 0, memory });
  return { memory, check, calls, clock };
}

test('remembered only when the buyer asks; then the next payment from that account needs no proof file', async () => {
  const { check, memory } = setup();
  // Not asked: verified as before, nothing kept.
  assert.equal((await check(fileFor(buyer.address), buyer.address, ['adult'])).status, 'verified');
  assert.equal(memory.size, 0);
  assert.equal((await check(null, buyer.address, ['adult'])).status, 'missing');
  // Asked: kept, and the answer says until when.
  const first = await check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  assert.equal(first.status, 'verified');
  assert.equal(first.remembered_until, '2026-12-29T19:00:00.000Z');
  const next = await check(null, buyer.address, ['adult']);
  assert.deepEqual([next.status, next.via, next.account, next.facts], ['verified', 'remembered', buyer.address, ['adult', 'eu-residence']]);
  // Another account gets nothing from it.
  assert.equal((await check(null, stranger.address, ['adult'])).status, 'missing');
});

test('a remembered proof covers only the facts it proved: a seller asking more gets "missing" (the page asks anew)', async () => {
  const { check } = setup();
  await check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  const more = await check(null, buyer.address, ['adult', 'eu-nationality']);
  assert.equal(more.status, 'missing');
});

test('kept for 30 days from the proof (using it again does not extend it), then asked anew', async () => {
  const { check, clock } = setup();
  await check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  clock.add(20 * DAY);
  // The device's kept copy is sent again with remember: same proof, same first date.
  const again = await check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  assert.equal(again.remembered_until, '2026-12-29T19:00:00.000Z');
  clock.add(9 * DAY);
  assert.equal((await check(null, buyer.address, ['adult'])).via, 'remembered');
  clock.add(1 * DAY + 1);
  assert.equal((await check(null, buyer.address, ['adult'])).status, 'missing');
});

test('checked against the chain on every use: a credential that no longer holds is forgotten', async () => {
  const { check, memory, calls } = setup();
  await check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  await check(null, buyer.address, ['adult']);
  assert.equal(calls.length, 2, 'verified again when used');
  failing = true;
  try {
    assert.equal((await check(null, buyer.address, ['adult'])).status, 'missing');
    assert.equal(memory.size, 0);
  } finally { failing = false; }
});

test('unticking "remember" with a new proof forgets the old one; a new proof replaces it', async () => {
  const { check, memory } = setup();
  await check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  await check(fileFor(buyer.address, { remember: false }), buyer.address, ['adult']);
  assert.equal(memory.size, 0);
  assert.equal((await check(null, buyer.address, ['adult'])).status, 'missing');
});

test('a proof that is refused is never remembered', async () => {
  const { check, memory } = setup();
  // The buyer's proof relabelled for the stranger: the credential isn't the stranger's.
  const r = await check(fileFor(stranger.address, { remember: true }), stranger.address, ['adult']);
  assert.equal(r.status, 'invalid');
  assert.equal(memory.size, 0);
});

test('with a file path it survives a restart, and an expired entry is not loaded', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'proof-memory-')), 'memory.json');
  const a = setup({ path });
  await a.check(fileFor(buyer.address, { remember: true }), buyer.address, ['adult']);
  await new Promise((r) => setTimeout(r, 1200)); // saved a second after the change
  assert.ok(existsSync(path));
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(saved.accounts), [buyer.address]);
  assert.equal(saved.accounts[buyer.address].file.presentation.presentationContext, buyerChallengeFor('testnet', buyer.address));
  const b = createProofMemory({ path, now: () => Date.parse('2026-12-01T00:00:00Z') });
  assert.ok(b.get(buyer.address));
  const c = createProofMemory({ path, now: () => Date.parse('2027-01-05T00:00:00Z') });
  assert.equal(c.get(buyer.address), null);
});

test('the app: /prepare for a remembered account co-signs without a proof file; without memory it asks for one', async () => {
  const quiet = { info() {}, error() {} };
  const stand = { accountInfo: async (a) => infoOf[a] ?? null, nextNonce: async () => 1n, balance: async () => 10n ** 9n, token: async () => null };
  const r = { scheme: 'exact', network: TESTNET, amount: '1000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, buyerProof: ['adult'] } };
  for (const withMemory of [true, false]) {
    const { check } = withMemory ? setup() : { check: createBuyerProofCheck({ network: TESTNET, node, verify: echo() }) };
    const app = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: stand, log: quiet, buyerProof: check, demo: { payTo: seller.address, card: Buffer.from('{}') } });
    await new Promise((ok) => app.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${app.address().port}`;
    const prepare = async (extensions) => {
      const res = await fetch(`${base}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentRequirements: r, sender: buyer.address, extensions }) });
      return { status: res.status, body: await res.json() };
    };
    try {
      // First purchase: no proof yet, so it is asked.
      assert.equal((await prepare({})).body.error, 'buyer_proof_required');
      const first = await prepare({ [BUYER_PROOF_EXTENSION]: fileFor(buyer.address, { remember: true }) });
      assert.equal(first.status, 200);
      // Next purchase, on another device: no proof file sent.
      const next = await prepare({});
      if (withMemory) {
        assert.equal(next.status, 200);
        assert.ok(next.body.transaction);
        assert.equal(next.body.extensions[BUYER_PROOF_EXTENSION].via, 'remembered');
      } else {
        assert.equal(next.body.error, 'buyer_proof_required');
      }
    } finally { await new Promise((ok) => app.close(ok)); }
  }
});

test('a buyer proof is held to the fixed statement parameters (x402#4767): another dob lower bound does not show adult', async () => {
  const day = '20261129';
  const verify = async (vp) => ({ challenge: vp.presentationContext, credentialStatements: [{ id: SUBJECT.id, statement: statementOn(day).map((s) => (s.attributeTag === 'dob' ? { ...s, lower: '19000101' } : s)) }] });
  const check = createBuyerProofCheck({ network: TESTNET, node, verify, now: () => Date.parse('2026-11-29T19:00:00Z'), ttlMs: 0 });
  const r = await check(fileFor(buyer.address), buyer.address, ['adult']);
  assert.equal(r.status, 'invalid');
  assert.match(r.reason, /does not show adult/);
  const ok = createBuyerProofCheck({ network: TESTNET, node, verify: echo([], day), now: () => Date.parse('2026-11-29T19:00:00Z'), ttlMs: 0 });
  assert.equal((await ok(fileFor(buyer.address), buyer.address, ['adult'])).status, 'verified');
});
