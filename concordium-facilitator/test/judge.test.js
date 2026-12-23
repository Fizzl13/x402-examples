// The judge's run (src/judge.js, GET /judge, POST /judge/run, GET /demo/borrowed): the borrowed-badge seller is
// refused before anything is signed, the real seller is paid through this facilitator, and the run is rate limited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { createJudge, judgePage, lastRunHtml, BORROWED_PAY_TO } from '../src/judge.js';
import { createApp } from '../src/app.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const key = () => buildBasicAccountSigner(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
const addr = () => AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
const BUYER = addr(), SPONSOR = addr(), WALLET = addr();
const node = { nextNonce: async () => 7n, token: async () => null };
const identity = (outcomes) => ({ check: async ({ payTo }) => ({ outcome: 'identity-backed', agent: { tokenId: 993, tokenAddress: 'JyP9Y8gHmf4U8QPMm1TkT', status: 'Active', agentWallet: WALLET, outcome: outcomes[payTo] ?? 'mismatch', reason: outcomes[payTo] ? undefined : "payTo is not the agent's registered wallet" } }) });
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
  // The registry is down: that is no answer (null), not a refusal, and the run stops before it pays seller 2.
  const down = createJudge({ network: TESTNET, node, identity: { check: async () => ({ outcome: 'identity-backed', agent: { outcome: 'not-read', reason: 'registry HTTP 503' } }) }, buyer: BUYER, signer: key(), sponsor: SPONSOR, demo, settle: async () => { throw new Error('must not pay'); }, fetchImpl: async () => ({ ok: false }) });
  const d = await down.run('https://x', 'v1');
  assert.equal(d.ok, false);
  assert.match(d.error, /could not be read .*registry HTTP 503.*nothing was paid/);
  assert.equal(d.steps.length, 1);
  assert.equal(d.steps[0].concordium, null);
  assert.equal(d.steps[0].decision, 'not refused');
  const view = await down.lastRun('https://x');
  assert.equal(view.borrowed, null);
  assert.equal(view.real, null);
  assert.doesNotMatch(judgePage(view), /not-read/);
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
  const chain = async () => ({ ok: true, json: async () => ({ transactions: [] }) });
  const on = await serve({ buyer: BUYER, signer: key(), fetchImpl: chain });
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

test('/judge shows a result before the button is pressed: the chain first, then the last run here', async () => {
  const tx = (hash, to, amount) => ({ transactionHash: hash, blockTime: 1795940000, sponsor: { sponsor: SPONSOR, cost: '5000000' }, details: { type: 'transfer', outcome: 'success', transferSource: BUYER, transferDestination: to, transferAmount: amount } });
  let asked = 0;
  const fetchImpl = async (url) => { asked += 1; assert.match(url, new RegExp(`/v0/accTransactions/${BUYER}`)); return { ok: true, json: async () => ({ transactions: [tx('cc'.repeat(32), BORROWED_PAY_TO, '1000'), tx('dd'.repeat(32), WALLET, '1000')] }) }; };
  const { j } = judgeWith({ fetchImpl });
  const before = await j.lastRun('https://ccd-facilitator.fizzl.eu');
  assert.equal(before.source, 'chain');
  assert.equal(before.borrowed.outcome, 'mismatch', 'Concordium asked live about the borrowed-badge seller');
  assert.equal(before.paid.transaction, 'dd'.repeat(32), 'the latest sponsored payment to the real seller, not to anyone else');
  assert.equal(before.paid.amount, '0.001 CCD');
  await j.lastRun('https://ccd-facilitator.fizzl.eu');
  assert.equal(asked, 1, 'cached for ten minutes');
  assert.equal(before.real.outcome, 'verified-wallet', 'the registry names seller 2\'s payTo as the agent\'s wallet');
  const html = lastRunHtml(before);
  assert.match(html, /Why seller 2 is the real one/);
  assert.match(html, /the same account/);
  assert.match(html, /Without pressing the button/);
  assert.match(html, /mismatch/);
  assert.match(html, /ccdexplorer\.io\/testnet\/transaction\/dddd/);
  const r = await j.run('https://ccd-facilitator.fizzl.eu', 'v1');
  assert.equal(r.ok, true);
  const after = await j.lastRun('https://ccd-facilitator.fizzl.eu');
  assert.equal(after.source, 'run');
  const page = judgePage(after);
  assert.match(page, /The last run of the button on this server .*started by a visitor/);
  assert.match(page, /Why seller 2 is the real one/);
  assert.match(page, /refused: nothing signed, nothing paid/);
  assert.match(page, /abababab/);
  assert.equal(lastRunHtml(null), '');
  assert.ok(!lastRunHtml({ source: 'chain', at: '2026-11-29T11:00:00Z', borrowed: { outcome: '<img src=x onerror=1>' }, paid: null }).includes('<img'), 'escaped');
});

// GET /judge never waits for the registry or the chain once it has a value: after ten minutes the old value is served
// at once and one refresh runs behind it (10 Dec 2026: a first visitor after a quiet spell waited 15-20 s).
test('/judge after the ten minutes: the old view is served at once and refreshed once in the background', async () => {
  let t = Date.parse('2026-12-10T15:00:00Z');
  let reads = 0;
  let release = null;
  const slow = { check: async ({ payTo }) => { reads += 1; if (release) await new Promise((ok) => { const r = release; release = () => { r(); ok(); }; }); return { agent: { outcome: payTo === WALLET ? 'verified-wallet' : 'mismatch', tokenId: 993, status: 'Active', agentWallet: WALLET } }; } };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ transactions: [] }) });
  const { j } = judgeWith({ identity: slow, fetchImpl, now: () => t });
  const base = 'https://ccd-facilitator.fizzl.eu';
  const first = await j.lastRun(base);
  assert.equal(first.borrowed.outcome, 'mismatch');
  assert.equal(reads, 2, 'the first view reads the registry for both sellers');
  t += 11 * 60 * 1000; // stale now; the next registry reads hang until released
  release = () => {};
  const started = Date.now();
  const stale = await j.lastRun(base);
  assert.ok(Date.now() - started < 500, 'served without waiting for the registry');
  assert.equal(stale.at, first.at, 'the old view');
  await j.lastRun(base);
  assert.equal(reads, 4, 'one refresh per value, not one per visitor');
  release();
  await new Promise((ok) => setTimeout(ok, 20));
  const fresh = await j.lastRun(base);
  assert.notEqual(fresh.at, first.at, 'the refreshed view is served once it is in');
});

test('/judge first view after a start waits at most the read timeout when the registry hangs', async () => {
  const hang = { check: () => new Promise(() => {}) };
  const fetchImpl = () => new Promise(() => {});
  const { j } = judgeWith({ identity: hang, fetchImpl, readTimeoutMs: 50 });
  const started = Date.now();
  const v = await j.lastRun('https://ccd-facilitator.fizzl.eu');
  assert.ok(Date.now() - started < 1000, 'bounded by the read timeout');
  assert.equal(v.source, 'chain');
  assert.equal(v.borrowed, null);
  assert.equal(v.paid, null);
  assert.equal(v.real, null);
});
