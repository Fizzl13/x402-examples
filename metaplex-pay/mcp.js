#!/usr/bin/env node
// x402-metaplex-pay MCP server: a Metaplex Core agent pays x402 APIs from its own wallet, within limits.
// Configured with environment variables (README.md). Speaks MCP over stdio, logs to stderr. The key file is read
// once at start; the key never leaves this process and is never part of a tool answer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  PaymentRefused, SOLANA_DEVNET, SOLANA_MAINNET, VERSION, createLimits, createMetaplexPayer, fromAtomic, readPaymentRequired,
  signerFromSecret, wrapFetch,
} from './index.js';

const MAX_BODY = 20_000;

export function configFromEnv(env = process.env) {
  const asset = env.METAPLEX_AGENT_ASSET?.trim();
  if (!asset) throw new Error('set METAPLEX_AGENT_ASSET to the agent\'s Core asset address');
  const keyFile = env.METAPLEX_SIGNER_KEY_FILE?.trim();
  if (!keyFile) throw new Error('set METAPLEX_SIGNER_KEY_FILE to the owner\'s or executive\'s Solana keypair file (JSON, 64 bytes)');
  const mode = (env.METAPLEX_SIGNER ?? 'owner').trim().toLowerCase();
  if (!['owner', 'executive'].includes(mode)) throw new Error('METAPLEX_SIGNER is owner or executive');
  const net = (env.SOLANA_NETWORK ?? 'mainnet').trim().toLowerCase();
  if (!['mainnet', 'devnet'].includes(net)) throw new Error('SOLANA_NETWORK is mainnet or devnet');
  const list = (v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    asset, keyFile, executive: mode === 'executive',
    network: net === 'devnet' ? SOLANA_DEVNET : SOLANA_MAINNET,
    rpcUrl: env.SOLANA_RPC_URL?.trim() || undefined,
    maxPerPayment: env.MAX_PER_PAYMENT?.trim() || '0.10',
    maxPerDay: env.MAX_PER_DAY?.trim() || '1.00',
    sellers: list(env.SELLERS), hosts: list(env.HOSTS),
    ledgerFile: env.LEDGER_FILE?.trim() || path.join(os.homedir(), '.fizzl', `metaplex-pay-${asset}.json`),
  };
}

// The day total survives a restart: a small JSON file next to the other Fizzl files.
export function fileStore(file) {
  return {
    load() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } },
    save(s) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, JSON.stringify(s), { mode: 0o600 }); },
  };
}

export const TOOLS = [
  {
    name: 'agent_wallet',
    description: 'The Metaplex agent\'s wallet: its address (the Core asset signer), USDC balance, who signs (owner or executive), the limits and what was spent today.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'quote_x402',
    description: 'Ask an x402 API for its price without paying: the Solana USDC option the agent would pay, and whether the limits allow it.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The paid URL' } }, required: ['url'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'pay_x402',
    description: 'Call an x402 API and, if it asks for payment, pay in USDC from the Metaplex agent\'s own wallet (Core Execute), within the per-payment and per-day limits. Returns the answer and the payment.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The paid URL' },
        method: { type: 'string', enum: ['GET', 'POST'], default: 'GET' },
        body: { type: 'string', description: 'Request body for POST (sent as application/json)' },
      },
      required: ['url'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
];

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const failure = (obj) => ({ ...text(obj), isError: true });

function checkUrl(url) {
  let u; try { u = new URL(url); } catch { return 'not a URL'; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) return 'only https URLs';
  return null;
}

export function createServer(payer, { fetchImpl = fetch, network = SOLANA_MAINNET } = {}) {
  const paidFetch = wrapFetch(fetchImpl, payer);
  const server = new Server({ name: 'x402-metaplex-pay', version: VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;
    const d = payer.limits.decimals;
    try {
      if (name === 'agent_wallet') {
        let balance = null;
        try { balance = await payer.balance(network); } catch (err) { balance = { error: err.message }; }
        return text({
          asset: payer.asset, wallet: await payer.wallet(), network, signer: payer.signer, signs_as: payer.executive ? 'executive' : 'owner',
          usdc: balance?.error ? balance : balance?.amount ?? '0',
          limits: { per_payment: fromAtomic(payer.limits.maxPerPayment, d), per_day: fromAtomic(payer.limits.maxPerDay, d), spent_today: fromAtomic(payer.limits.spentToday(), d) },
        });
      }
      if (name === 'quote_x402') {
        const bad = checkUrl(args.url); if (bad) return failure({ error: bad, paid: false });
        const r = await fetchImpl(args.url, { headers: { accept: 'application/json' } });
        if (r.status !== 402) return text({ status: r.status, paid: false, note: 'this URL did not ask for payment' });
        const required = await readPaymentRequired(r);
        const q = required && payer.quote(required);
        if (!q) return text({ status: 402, payable: false, reason: 'no exact Solana USDC option with a facilitator fee payer', options: (required?.accepts ?? []).map((o) => ({ scheme: o.scheme, network: o.network, asset: o.asset })) });
        const verdict = payer.limits.check({ amount: q.amount, payTo: q.option.payTo, url: args.url });
        return text({ status: 402, payable: verdict.ok, price: fromAtomic(q.amount, d), payTo: q.option.payTo, network: q.option.network, facilitator_fee_payer: q.option.extra.feePayer, ...(verdict.ok ? {} : { refused: verdict.code, reason: verdict.reason }) });
      }
      if (name === 'pay_x402') {
        const bad = checkUrl(args.url); if (bad) return failure({ error: bad, paid: false });
        const method = args.method ?? 'GET';
        const init = { method, headers: { accept: 'application/json', ...(args.body ? { 'content-type': 'application/json' } : {}) }, ...(method === 'POST' && args.body ? { body: args.body } : {}) };
        const r = await paidFetch(args.url, init);
        const body = (await r.text()).slice(0, MAX_BODY);
        const p = r.payment;
        return (r.ok ? text : failure)({
          status: r.status,
          ...(p ? { payment: { amount: fromAtomic(p.amount, d), payTo: p.payTo, network: p.network, from_agent_wallet: p.wallet, transaction: p.settlement?.transaction ?? null, settled: p.settlement?.success ?? null } } : { payment: null }),
          body,
        });
      }
      return failure({ error: `unknown tool ${name}` });
    } catch (err) {
      if (err instanceof PaymentRefused) return failure({ refused: err.code, reason: err.message, paid: false });
      return failure({ error: err.message });
    }
  });
  return server;
}

export async function payerFromConfig(config) {
  const signer = await signerFromSecret(fs.readFileSync(config.keyFile, 'utf8'));
  const limits = createLimits({ maxPerPayment: config.maxPerPayment, maxPerDay: config.maxPerDay, sellers: config.sellers, hosts: config.hosts, store: fileStore(config.ledgerFile) });
  return createMetaplexPayer({ asset: config.asset, signer, executive: config.executive, networks: [config.network], rpcUrl: config.rpcUrl, limits });
}

// Run as the MCP server (npx x402-metaplex-pay, or node mcp.js), not when imported. fileURLToPath, not URL.pathname:
// on Windows the pathname is "/C:/…", which no file system call accepts (17 Dec 2026, found by Frits's npm test).
const sameFile = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; } };
const isMain = Boolean(process.argv[1]) && sameFile(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const config = configFromEnv();
    const payer = await payerFromConfig(config);
    await createServer(payer, { network: config.network }).connect(new StdioServerTransport());
    console.error(`[x402-metaplex-pay ${VERSION}] agent ${config.asset}, wallet ${await payer.wallet()}, signs as ${config.executive ? 'executive' : 'owner'} ${payer.signer}, limits ${config.maxPerPayment}/payment ${config.maxPerDay}/day`);
  } catch (err) {
    console.error(`[x402-metaplex-pay] ${err.message}`);
    process.exit(1);
  }
}
