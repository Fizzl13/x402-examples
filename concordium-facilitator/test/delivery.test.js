import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeliveryLookup, deliveryConfig, DELIVERY_PROFILE } from '../src/delivery.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAY = '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG';
const TX = 'ab'.repeat(32);
const proof = (tx = TX, extra = {}) => ({ key: `fzp:${'1'.repeat(64)}`, record: { v: 1, day: '2026-12-12', tx, network: MAINNET, body_sha256: 'c'.repeat(64) }, leaf: 'd'.repeat(64), path: [{ s: 'R', h: 'e'.repeat(64) }], root: 'f'.repeat(64), day: '2026-12-12', count: 2, root_final: true, anchor: null, ...extra });
const answer = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test('config: on by default on mainnet for Fizzl Pay, off on testnet and when asked', () => {
  assert.deepEqual(deliveryConfig({}, MAINNET), { proofUrl: 'https://buy.fizzl.eu/v1/delivery-proof', payTo: [PAY], since: '2026-12-17T08:00:00.000Z' });
  assert.equal(deliveryConfig({ DELIVERY_SINCE: '2026-12-18T00:00:00Z' }, MAINNET).since, '2026-12-18T00:00:00.000Z');
  assert.equal(deliveryConfig({ DELIVERY_SINCE: 'not a time' }, MAINNET).since, undefined);
  assert.equal(deliveryConfig({}, TESTNET), null);
  assert.equal(deliveryConfig({ DELIVERY_PROOFS: 'off' }, MAINNET), null);
  assert.equal(deliveryConfig({ DELIVERY_PROOFS: 'http://insecure.test/p' }, MAINNET), null);
  assert.deepEqual(deliveryConfig({ DELIVERY_PROOFS: 'https://p.test/v1/delivery-proof', DELIVERY_PAY_TO: `${PAY}, bad` }, TESTNET), { proofUrl: 'https://p.test/v1/delivery-proof', payTo: [PAY] });
});

test('only settled payments into a recording seller get a delivery link', () => {
  const d = createDeliveryLookup({ proofUrl: 'https://p.test/x', payTo: [PAY] });
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: true }), true);
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: false }), false);
  assert.equal(d.recorded({ tx: TX, to: '4'.repeat(50), ok: true }), false);
  assert.equal(d.recorded({ tx: 'short', to: PAY, ok: true }), false);
});

test('payments before records started get no delivery link (it would only answer 404)', () => {
  const d = createDeliveryLookup({ proofUrl: 'https://p.test/x', payTo: [PAY], since: '2026-12-17T08:00:00Z' });
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: true, time: '2026-12-07T02:25:34.000Z' }), false);
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: true, time: '2026-12-17T07:59:59.000Z' }), false);
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: true, time: '2026-12-17T08:00:00.000Z' }), true);
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: true, time: '2026-12-18T10:00:00.000Z' }), true);
  assert.equal(d.recorded({ tx: TX, to: PAY, ok: true }), false); // no time: unknown, no link
  assert.equal(d.info('https://f.test').since, '2026-12-17T08:00:00.000Z');
});

test('a proof is passed on only when it is for this payment; misses are cached briefly, hits longer', async () => {
  let t = 0; const asked = [];
  let next = () => answer(200, proof());
  const d = createDeliveryLookup({ proofUrl: 'https://p.test/x', payTo: [PAY], now: () => t, fetchImpl: async (url) => { asked.push(url); return next(); } });
  const a = await d.get(TX.toUpperCase());
  assert.equal(a.status, 200);
  assert.equal(a.body.tx, TX);
  assert.equal(a.body.profile, DELIVERY_PROFILE);
  assert.equal(a.body.root, 'f'.repeat(64));
  assert.equal(asked[0], `https://p.test/x?tx=${TX}`);
  await d.get(TX);
  assert.equal(asked.length, 1, 'cached');
  t = 11 * 60_000;
  await d.get(TX);
  assert.equal(asked.length, 2, 'today\'s root may grow: asked again after 10 min');

  const other = 'cd'.repeat(32);
  next = () => answer(200, proof(TX)); // a proof for another payment
  assert.equal((await d.get(other)).status, 502);
  next = () => answer(200, { record: {} });
  assert.equal((await d.get('ef'.repeat(32))).status, 502);
  next = () => answer(404, { error: 'none' });
  const miss = await d.get('12'.repeat(32));
  assert.equal(miss.status, 404);
  assert.equal(miss.body.profile, DELIVERY_PROFILE);
  next = () => { throw new Error('down'); };
  assert.equal((await d.get('12'.repeat(32))).status, 404, 'a miss is cached for a minute');
  t += 61_000;
  assert.equal((await d.get('12'.repeat(32))).status, 502, 'then asked again: the service is down');
  assert.equal((await d.get('nothex')).status, 400);
});

test('the /supported block tells a verifier where and how', () => {
  const info = createDeliveryLookup({ proofUrl: 'https://p.test/x', payTo: [PAY] }).info('https://checkout.test');
  assert.equal(info.proof, 'https://checkout.test/delivery/{tx}');
  assert.equal(info.profile, 'fizzl-fzdl-v1');
  assert.equal(info.transactionsField, 'delivery');
  assert.deepEqual(info.payTo, [PAY]);
  assert.match(info.anchor.line, /"FZDL":1/);
});

test('the facilitator: /supported names it, /transactions.json links it, GET /delivery/:tx serves it', async () => {
  const { createApp } = await import('../src/app.js');
  const { createExplorer, whoIs } = await import('../src/explorer.js');
  const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
  const BUYER = '38ZJQYUNKgMph9j1pRtVudDcX9vaEp96Jv3hjZcvw97yRiCsJv';
  const OTHER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
  // As the mainnet wallet proxy lists the sponsor's transactions (test/explorer.test.js).
  const t = (id, hash, to, outcome = 'success') => ({ id, blockTime: 1797000000 + id, transactionHash: hash, origin: { type: 'account', address: BUYER }, sponsor: { cost: '8107818', sponsor: SPONSOR }, details: { description: 'Transfer', outcome, type: 'transfer', transferAmount: '1000000', transferSource: BUYER, transferDestination: to, events: [] } });
  const TXS = [t(3, TX, PAY), t(2, 'cd'.repeat(32), OTHER), t(1, 'ef'.repeat(32), PAY, 'reject')];
  const explorer = createExplorer({ network: MAINNET, sponsor: SPONSOR, fetch: async () => ({ ok: true, json: async () => ({ transactions: TXS }) }), who: whoIs({ sponsor: SPONSOR, accounts: [], agents: [], own: [] }) });
  const asked = [];
  const delivery = createDeliveryLookup({ proofUrl: 'https://p.test/v1/delivery-proof', payTo: [PAY], fetchImpl: async (url) => { asked.push(url); return url.endsWith(TX) ? answer(200, proof()) : answer(404, { error: 'none' }); } });
  const quiet = { log() {}, warn() {}, error() {} };
  const server = createApp({ network: MAINNET, sponsor: SPONSOR, sponsorSigner: null, node: {}, log: quiet, explorer, delivery, publicUrl: 'https://checkout.test' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const sup = await fetch(`${base}/supported`).then((r) => r.json());
    assert.equal(sup.delivery.proof, 'https://checkout.test/delivery/{tx}');
    assert.equal(sup.delivery.profile, 'fizzl-fzdl-v1');
    const j = await fetch(`${base}/transactions.json`).then((r) => r.json());
    const by = Object.fromEntries(j.transactions.map((x) => [x.txHash, x]));
    assert.equal(by[TX].delivery, `https://checkout.test/delivery/${TX}`);
    assert.equal(by['cd'.repeat(32)].delivery, undefined, 'another seller: no records');
    assert.equal(by['ef'.repeat(32)]?.delivery, undefined, 'a failed payment: no delivery');
    assert.equal(asked.length, 0, 'listing never asks the proof service');
    const r = await fetch(`${base}/delivery/${TX}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const p = await r.json();
    assert.deepEqual([p.tx, p.profile, p.root, p.record.tx], [TX, 'fizzl-fzdl-v1', 'f'.repeat(64), TX]);
    assert.equal((await fetch(`${base}/delivery/${'12'.repeat(32)}`)).status, 404);
    assert.equal((await fetch(`${base}/delivery/nothex`)).status, 400);
    assert.equal((await fetch(`${base}/delivery/%E0%A4%A`)).status, 400, 'a broken escape is a bad request, not an error');
  } finally { server.close(); }
});

test('without delivery configured nothing changes', async () => {
  const { createApp } = await import('../src/app.js');
  const quiet = { log() {}, warn() {}, error() {} };
  const server = createApp({ network: TESTNET, sponsor: '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ', sponsorSigner: null, node: {}, log: quiet });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/supported`).then((r) => r.json())).delivery, undefined);
    assert.equal((await fetch(`${base}/delivery/${TX}`)).status, 404);
  } finally { server.close(); }
});
