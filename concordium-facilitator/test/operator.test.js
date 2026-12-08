// GET /supported's optional `operator` block: who runs the facilitator, its terms, its transactions pages and the
// sponsorship limits it really enforces (Ronni, Agent OS, 8 Dec 2026). Left out when not configured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const SPONSOR = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
const quiet = { log() {}, warn() {}, error() {} };

async function supported(opts) {
  const server = createApp({ network: MAINNET, sponsor: SPONSOR, sponsorSigner: null, node: {}, log: quiet, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { return await fetch(`http://127.0.0.1:${server.address().port}/supported`).then((r) => r.json()); } finally { server.close(); }
}

test('operator block: name, contact, terms, transactions pages, the limits enforced', async () => {
  const s = await supported({
    publicUrl: 'https://checkout.fizzl.eu', dailyLimit: 25, buyerDailyLimit: 10,
    explorer: { get: async () => null }, feeCredit: { freePerDay: 3 },
    operator: { name: 'Fizzl', contact: 'Fizzl13@protonmail.com', termsUrl: 'https://fizzl.eu/terms/' },
  });
  assert.equal(s.kinds[0].extra.feePayer, SPONSOR, 'the x402 part is unchanged');
  assert.deepEqual(s.operator, {
    name: 'Fizzl', contact: 'Fizzl13@protonmail.com', termsUrl: 'https://fizzl.eu/terms/',
    transactionsUrl: 'https://checkout.fizzl.eu/transactions', transactionsJsonUrl: 'https://checkout.fizzl.eu/transactions.json',
    sponsorshipCaps: { daily: 25, perBuyerDaily: 10, perSellerDailyFree: 3, feesUrl: 'https://checkout.fizzl.eu/fees?payTo=' },
  });
});

test('only what is on: no transactions pages, no buyer limit, no fee credit -> only the daily limit', async () => {
  const s = await supported({ publicUrl: 'https://x.example', dailyLimit: 50, operator: { name: 'Fizzl' } });
  assert.deepEqual(s.operator, { name: 'Fizzl', sponsorshipCaps: { daily: 50 } });
});

test('no operator configured: /supported as before', async () => {
  const s = await supported({ publicUrl: 'https://x.example' });
  assert.equal('operator' in s, false);
});

async function home(opts) {
  const server = createApp({ network: MAINNET, sponsor: SPONSOR, sponsorSigner: null, node: {}, log: quiet, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { return await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { accept: 'text/html' } }).then((r) => r.text()); } finally { server.close(); }
}

test('the facilitator page shows the same operator details and limits for people', async () => {
  const html = await home({
    publicUrl: 'https://checkout.fizzl.eu', dailyLimit: 25, buyerDailyLimit: 10,
    explorer: { get: async () => null }, feeCredit: { freePerDay: 3 },
    operator: { name: 'Fizzl', contact: 'Fizzl13@protonmail.com', termsUrl: 'https://fizzl.eu/terms/' },
  });
  assert.match(html, /<h2>Who runs this facilitator<\/h2>/);
  assert.match(html, /<td>Run by<\/td><td>Fizzl<\/td>/);
  assert.match(html, /href="mailto:Fizzl13@protonmail.com"/);
  assert.match(html, /href="https:\/\/fizzl.eu\/terms\/">fizzl.eu\/terms\/<\/a>/);
  assert.match(html, /href="https:\/\/checkout.fizzl.eu\/transactions">every sponsored transaction/);
  assert.match(html, /at most 25 sponsored payments in all/);
  assert.match(html, /at most 10 sponsored payments per buyer account a day/);
  assert.match(html, /3 sponsored payments a day free for a seller/);
  assert.match(html, /who runs this facilitator \(<code>operator<\/code>\)/);
});

test('no operator: no section on the page', async () => {
  const html = await home({ publicUrl: 'https://x.example' });
  assert.doesNotMatch(html, /Who runs this facilitator/);
});
