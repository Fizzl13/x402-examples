// The judge's run (src/judge.js, GET /judge, POST /judge/run, GET /demo/borrowed): the borrowed-badge seller is
// refused before anything is signed, the real seller is paid through this facilitator, and the run is rate limited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createJudge, judgePage, BORROWED_PAY_TO } from '../src/judge.js';
import { createApp } from '../src/app.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const key = () => buildBasicAccountSigner(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
const addr = () => AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
const BUYER = addr(), SPONSOR = addr(), WALLET = addr();
const node = { nextNonce: async () => 7n, token: async () => null };
const identity = (outcomes) => ({ check: async ({ payTo }) => ({ outcome: 'identity-backed', agent: { tokenId: 993, tokenAddress: 'JyP9Y8gHmf4U8QPMm1TkT', outcome: outcomes[payTo] ?? 'mismatch', reason: outcomes[payTo] ? undefined : "payTo is not the agent's registered wallet" } }) });
const demo = { payTo: WALLET };

function judgeWith({ outcomes = { [WALLET]: 'verified-wallet' }, settle, ...over } = {}) {
  const settled = [];
  const j = createJudge({ network: TESTNET, node, identity: identity(outcomes), buyer: BUYER, signer: key(), sponsor: SPONSOR, demo, settle: settle ?? (async (r, p, url) => { settled.push({ r, p, url }); return { success: true, transaction: 'ab'.repeat(32), payer: BUYER, extensions: { 'concordium-identity': { outcome: 'identity-backed', agent: { tokenId: 993, outcome: 'verified-wallet' } } } }; }), ...over });
  return { j, settled };
}

test('the borrowed badge is refused with nothing signed; the real seller is paid through settle', async () => {
  const { j, settled } = judgeWith();
  const r = await j.run('https://ccd-facilitator.fizzl.eu', 'v1');
  assert.equal(r.ok, true);
  assert.equal(r.steps[0].step, 'borrowed');
  assert.equal(r.steps[0].payTo, BORROWED_PAY_TO);
  assert.equal(r.steps[0].concordium.outcome, 'mismatch');
  assert.match(r.steps[0].decision, /^refused/);
  assert.equal(settled.length, 1, 'only the real seller is paid');
  assert.equal(settled[0].url, 'https://ccd-facilitator.fizzl.eu/demo/paid');
  assert.equal(settled[0].r.payTo, WALLET);
  assert.equal(settled[0].r.extra.feePayer, SPONSOR);
  assert.ok(settled[0].p.signedTransaction, 'a signed sponsored transaction');
  assert.equal(r.steps[1].decision, 'paid');
  assert.equal(r.steps[1].shown, '0.001 CCD');
  assert.match(r.steps[1].explorer, /^https:\/\/ccdexplorer\.io\/testnet\/transaction\/abab/);
});

test('a borrowed badge that is not caught, or Concordium unreadable: nothing is paid', async () => {
  const { j, settled } = judgeWith({ outcomes: { [WALLET]: 'verified-wallet', [BORROWED_PAY_TO]: 'verified-wallet' } });
  const r = await j.run('https://x', 'v1');
  assert.equal(r.ok, false);
  assert.match(r.error, /not caught/);
  assert.equal(settled.length, 0);
  const blind = createJudge({ network: TESTNET, node, identity: { check: async () => null }, buyer: BUYER, signer: key(), sponsor: SPONSOR, demo, settle: async () => { throw new Error('must not pay'); } });
  const b = await blind.run('https://x', 'v1');
  assert.equal(b.ok, false);
  assert.match(b.error, /could not be read/);
});

test('limits: a few runs per visitor an hour and a daily cap; testnet only', async () => {
  let t = Date.parse('2026-12-07T10:00:00Z');
  const { j } = judgeWith({ now: () => t, perVisitorPerHour: 2, dailyLimit: 3 });
  assert.equal((await j.run('https://x', 'a')).ok, true);
  assert.equal((await j.run('https://x', 'a')).ok, true);
  assert.match((await j.run('https://x', 'a')).error, /an hour per visitor/);
  assert.equal((await j.run('https://x', 'b')).ok, true);
  assert.match((await j.run('https://x', 'c')).error, /3 a day/);
  t += 24 * 60 * 60 * 1000;
  assert.equal((await j.run('https://x', 'c')).ok, true, 'a new day');
  assert.throws(() => createJudge({ network: MAINNET, node, identity: identity({}), buyer: BUYER, signer: key(), sponsor: SPONSOR, demo, settle: async () => ({}) }), /testnet only/);
});

test('the routes: /judge page, /demo/borrowed never takes a payment, nothing without a judge key', async () => {
  const sponsorSigner = key();
  const serve = async (judge) => {
    const server = createApp({ network: TESTNET, sponsor: SPONSOR, sponsorSigner, node: { ...node, accountInfo: async () => null }, identity: identity({ [WALLET]: 'verified-wallet' }), demo: { payTo: WALLET, card: Buffer.from('{}') }, judge, log: { info() {}, error() {} } });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
  };
  const on = await serve({ buyer: BUYER, signer: key() });
  try {
    const page = await fetch(`${on.base}/judge`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Two sellers, one badge/);
    const fake = await fetch(`${on.base}/demo/borrowed`);
    assert.equal(fake.status, 402);
    const req = JSON.parse(Buffer.from(fake.headers.get('payment-required'), 'base64').toString('utf8')).accepts[0];
    assert.equal(req.payTo, BORROWED_PAY_TO);
    const paid = await fetch(`${on.base}/demo/borrowed`, { headers: { 'payment-signature': Buffer.from('{}').toString('base64') } });
    assert.equal(paid.status, 402);
    assert.match((await paid.json()).error, /only exists to be refused/);
  } finally { await on.close(); }
  const off = await serve(null);
  try {
    assert.equal((await fetch(`${off.base}/judge`)).status, 404);
    assert.equal((await fetch(`${off.base}/demo/borrowed`)).status, 404);
  } finally { await off.close(); }
  assert.match(judgePage(), /No wallet needed/);
});
