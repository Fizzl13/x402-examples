import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as pay from '../index.js';
import { configFromEnv, createServer, fileStore } from '../mcp.js';
import { setup, verifyPayment } from './helpers.mjs';

async function connect(payer, fetchImpl) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(payer, { fetchImpl }).connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return { ...r, json: JSON.parse(r.content[0].text) }; };
  return { client, call };
}

test('config from env: needs the asset and a key file, owner and mainnet by default', () => {
  assert.throws(() => configFromEnv({}), /METAPLEX_AGENT_ASSET/);
  assert.throws(() => configFromEnv({ METAPLEX_AGENT_ASSET: 'A' }), /METAPLEX_SIGNER_KEY_FILE/);
  const c = configFromEnv({ METAPLEX_AGENT_ASSET: 'A', METAPLEX_SIGNER_KEY_FILE: '/k.json' });
  assert.equal(c.executive, false);
  assert.equal(c.network, pay.SOLANA_MAINNET);
  assert.equal(c.maxPerPayment, '0.10');
  assert.equal(c.maxPerDay, '1.00');
  const d = configFromEnv({ METAPLEX_AGENT_ASSET: 'A', METAPLEX_SIGNER_KEY_FILE: '/k.json', METAPLEX_SIGNER: 'executive', SOLANA_NETWORK: 'devnet', SELLERS: 'S1, S2', MAX_PER_DAY: '2' });
  assert.equal(d.executive, true);
  assert.equal(d.network, pay.SOLANA_DEVNET);
  assert.deepEqual(d.sellers, ['S1', 'S2']);
  assert.throws(() => configFromEnv({ METAPLEX_AGENT_ASSET: 'A', METAPLEX_SIGNER_KEY_FILE: '/k', METAPLEX_SIGNER: 'agent' }));
});

test('MCP: tools, wallet, quote, pay', async () => {
  const s = await setup();
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl });
  const { client, call } = await connect(payer, s.fetchImpl);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['agent_wallet', 'quote_x402', 'pay_x402']);

  const w = await call('agent_wallet');
  assert.equal(w.json.wallet, s.wallet);
  assert.equal(w.json.usdc, '1');
  assert.equal(w.json.signs_as, 'owner');
  assert.deepEqual(w.json.limits, { per_payment: '0.1', per_day: '1', spent_today: '0' });

  const q = await call('quote_x402', { url: 'https://seller.example/data' });
  assert.equal(q.json.payable, true);
  assert.equal(q.json.price, '0.01');
  assert.equal(s.calls.paid.length, 0, 'a quote pays nothing');

  const p = await call('pay_x402', { url: 'https://seller.example/data' });
  assert.equal(p.isError, undefined);
  assert.equal(p.json.status, 200);
  assert.equal(p.json.payment.amount, '0.01');
  assert.equal(p.json.payment.from_agent_wallet, s.wallet);
  assert.equal(p.json.payment.transaction, '5sig');
  assert.match(p.json.body, /the answer/);
  assert.ok((await verifyPayment(s.calls.paid[0], s.signer)).ok);
  assert.equal((await call('agent_wallet')).json.limits.spent_today, '0.01');
});

test('MCP: refusals come back as errors, nothing paid', async () => {
  const s = await setup({ price: '500000' });
  const payer = pay.createMetaplexPayer({ asset: s.asset, signer: s.signer, fetchImpl: s.fetchImpl });
  const { call } = await connect(payer, s.fetchImpl);
  const q = await call('quote_x402', { url: 'https://seller.example/data' });
  assert.equal(q.json.payable, false);
  assert.equal(q.json.refused, 'over_payment_limit');
  const p = await call('pay_x402', { url: 'https://seller.example/data' });
  assert.equal(p.isError, true);
  assert.equal(p.json.refused, 'over_payment_limit');
  assert.equal(s.calls.paid.length, 0);
  const bad = await call('pay_x402', { url: 'http://seller.example/data' });
  assert.equal(bad.isError, true);
  assert.equal(s.calls.seller.length, 2, 'the plain-http URL was never fetched');
});

test('the day total survives a restart (file store)', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mplx-')), 'ledger.json');
  const now = () => Date.parse('2026-12-14T10:00:00Z');
  pay.createLimits({ store: fileStore(file), now }).record(70_000n);
  const again = pay.createLimits({ store: fileStore(file), now });
  assert.equal(again.spentToday(), 70_000n);
  // Windows has no Unix file modes (stat reports 0o666); the 0o600 only means something elsewhere.
  if (process.platform !== 'win32') assert.equal((fs.statSync(file).mode & 0o777), 0o600);
});

test('run as the MCP server it starts on every OS, and without config says what is missing', () => {
  // Importing must not run the server (the tests above import it); running it must reach the config check.
  const mcp = fileURLToPath(new URL('../mcp.js', import.meta.url));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('METAPLEX_')) delete env[k];
  const r = spawnSync(process.execPath, [mcp], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /METAPLEX_AGENT_ASSET/);
});
