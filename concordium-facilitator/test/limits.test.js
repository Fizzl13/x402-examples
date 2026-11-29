// Per-client limits (src/limits.js): the client is the address our host's proxy appended, a flood gets 429 before any
// node call, other clients and free pages are untouched, and Checkout asks the node about an account once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { clientOf, createLimiter, createRouteLimits } from '../src/limits.js';
import { createApp } from '../src/app.js';
import { withCheckout } from '../checkout/routes.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SELLER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const sponsor = { address: AccountAddress.fromBuffer(Buffer.alloc(32, 9)).address, signer: buildBasicAccountSigner(generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex')) };

test('the client: X-Real-IP (Railway\'s edge), else the last X-Forwarded-For entry, else the socket', () => {
  assert.equal(clientOf({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 9.9.9.9' } }), '9.9.9.9');
  assert.equal(clientOf({ headers: { 'x-forwarded-for': ' 9.9.9.9 ' } }), '9.9.9.9');
  assert.equal(clientOf({ headers: { 'x-real-ip': '84.105.93.175', 'x-forwarded-for': '1.1.1.1, 152.233.30.101' } }), '84.105.93.175', 'Railway: X-Real-IP first');
  assert.equal(clientOf({ headers: {}, socket: { remoteAddress: '::1' } }), '::1');
  assert.equal(clientOf({ headers: {} }), 'unknown');
});

test('a fixed window per client', () => {
  let t = 0;
  const allow = createLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true]);
  t = 1000;
  assert.equal(allow('a'), true, 'a new window');
  const small = createLimiter({ limit: 1, maxClients: 2, now: () => t });
  small('x'); small('y'); small('z');
  assert.equal(small('x'), true, 'the oldest client was dropped to keep memory bounded');
  const check = createRouteLimits({ limits: { 'POST /prepare': 1 }, now: () => t });
  const req = (ip) => ({ method: 'POST', headers: { 'x-forwarded-for': ip } });
  assert.equal(check(req('1.1.1.1'), '/prepare'), null);
  assert.equal(check(req('1.1.1.1'), '/prepare'), 60);
  assert.equal(check(req('1.1.1.1'), '/supported'), null, 'unlisted routes are not limited');
});

async function serve(node, limits) {
  const app = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node, log: { info() {}, error() {} }, ...(limits ? { limits } : {}) });
  withCheckout(app, { network: TESTNET, sponsor: sponsor.address, node, secret: 'limits-test-secret-0123456789', rate: { rates: async () => [] } });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  return { base, close: () => new Promise((r) => app.close(r)) };
}

test('a flood of /prepare from one client: 429 before the node is asked; others and free pages go on', async () => {
  let asked = 0;
  const node = { accountInfo: async () => { asked += 1; return null; } };
  const s = await serve(node, createRouteLimits({ limits: { 'POST /prepare': 3 } }));
  try {
    const prepare = (ip) => fetch(`${s.base}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ sender: SELLER, paymentRequirements: {} }) });
    for (let i = 0; i < 3; i++) assert.notEqual((await prepare(`10.0.0.${i}, 5.5.5.5`)).status, 429);
    const over = await prepare('10.0.0.99, 5.5.5.5');
    assert.equal(over.status, 429, 'a fresh first X-Forwarded-For entry is no new identity');
    assert.equal(over.headers.get('retry-after'), '60');
    const body = await over.json();
    assert.equal(body.error, 'rate_limited');
    assert.equal(body.counted_as, '5.5.5.5', 'the address the limit counted');
    const before = asked;
    await prepare('5.5.5.5');
    assert.equal(asked, before, 'refused before any node call');
    assert.notEqual((await prepare('6.6.6.6')).status, 429, 'another client is not affected');
    assert.equal((await fetch(`${s.base}/supported`, { headers: { 'x-forwarded-for': '5.5.5.5' } })).status, 200, 'free pages stay open');
  } finally { await s.close(); }
});

test('Checkout: new links are limited per client, and the node is asked about an account once', async () => {
  let asked = 0;
  const node = { accountInfo: async (a) => { asked += 1; return a === SELLER ? {} : null; } };
  const s = await serve(node);
  try {
    const make = (ip) => fetch(`${s.base}/checkout/new`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ title: 'Tea', payTo: SELLER, price: '2', currency: 'CCD' }) });
    for (let i = 0; i < 10; i++) assert.equal((await make('7.7.7.7')).status, 200);
    assert.equal(asked, 1, 'one node call for ten links to the same account');
    assert.equal((await make('7.7.7.7')).status, 429, 'the 11th link in a minute');
    assert.equal((await make('8.8.8.8')).status, 200);
  } finally { await s.close(); }
});
