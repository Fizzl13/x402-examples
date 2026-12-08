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
