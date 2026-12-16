// Devnet run: this package pays a real x402 seller from a Metaplex Core agent's wallet, and the seller settles it
// through Fizzl's Solana facilitator code (x402 Doctor lib/solana-facilitator.js, the code that serves mainnet).
//
// The seller runs in this process on localhost: it answers 402 with the price, then verifies and settles the payment
// through the facilitator. The buyer side is only this package (wrapFetch + createMetaplexPayer), signed by the
// agent's owner. Devnet only: the script checks the cluster's genesis hash first.
//
//   DOCTOR_DIR=../x402-doctor DEVNET_DIR=../x402-doctor/scripts/metaplex-devnet/.devnet node scripts/devnet.mjs [good|over]
//
// DEVNET_DIR holds throwaway devnet keys and state.json from x402 Doctor's scripts/metaplex-devnet/pay.mjs (owner,
// fee payer, test mint, Core asset, seller). Keys are never printed.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as pay from '../index.js';

const mode = process.argv[2] || 'good';
const RPC = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const dir = process.env.DEVNET_DIR, doctor = process.env.DOCTOR_DIR;
if (!dir || !doctor) throw new Error('set DOCTOR_DIR and DEVNET_DIR');
const genesis = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }) })).json();
if (!pay.SOLANA_DEVNET.endsWith(genesis.result?.slice(0, 32) ?? '?')) throw new Error(`not devnet (${genesis.result}); refusing to run`);

const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
const { createSolanaFacilitator } = createRequire(path.resolve(doctor, 'package.json'))('./lib/solana-facilitator.js');
const feeKey = JSON.parse(fs.readFileSync(path.join(dir, 'fee-payer.json'), 'utf8'));
const { getBase58Decoder } = await import('@solana/kit');
const facilitator = createSolanaFacilitator({ privateKey: getBase58Decoder().decode(Uint8Array.from(feeKey)), rpcUrl: RPC, network: pay.SOLANA_DEVNET, log: { log() {}, error: console.error } });

// The seller: one paid route at 0.02 test tokens.
const option = { scheme: 'exact', network: pay.SOLANA_DEVNET, asset: s.mint, amount: '20000', payTo: s.payTo, maxTimeoutSeconds: 120, extra: { feePayer: s.feePayer } };
const server = http.createServer(async (req, res) => {
  const sent = req.headers['payment-signature'];
  const required = { x402Version: 2, error: 'payment required', resource: { url: `http://localhost:${server.address().port}/weather` }, accepts: [option] };
  if (!sent) { res.writeHead(402, { 'payment-required': pay.encodeHeader(required), 'content-type': 'application/json' }); return res.end('{}'); }
  const payload = pay.decodeHeader(sent);
  const verified = await facilitator.verify(payload, option);
  console.log(`seller: verify ${JSON.stringify(verified)}`);
  if (!verified.isValid) { res.writeHead(402, { 'payment-required': pay.encodeHeader({ ...required, error: verified.invalidReason }) }); return res.end('{}'); }
  const settled = await facilitator.settle(payload, option);
  console.log(`seller: settle ${JSON.stringify({ success: settled.success, transaction: settled.transaction, payer: settled.payer })}`);
  res.writeHead(settled.success ? 200 : 402, { 'content-type': 'application/json', 'payment-response': pay.encodeHeader(settled) });
  res.end(JSON.stringify({ city: 'Utrecht', forecast: 'rain, 6°C' }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://localhost:${server.address().port}/weather`;

// The buyer: this package, signed by the agent's owner, limits in front.
const signer = await pay.signerFromSecret(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
const limits = pay.createLimits({ maxPerPayment: mode === 'over' ? '0.01' : '0.05', maxPerDay: '0.10', sellers: [s.payTo] });
const payer = pay.createMetaplexPayer({ asset: s.asset, signer, networks: [pay.SOLANA_DEVNET], mints: { [pay.SOLANA_DEVNET]: [s.mint] }, rpcUrl: RPC, limits });
console.log(`agent ${s.asset}, wallet ${await payer.wallet()}, balance ${(await payer.balance(pay.SOLANA_DEVNET, s.mint)).amount}`);
try {
  const r = await pay.wrapFetch(fetch, payer)(url);
  console.log(`buyer: HTTP ${r.status} ${await r.text()}`);
  if (r.payment?.settlement?.transaction) console.log(`https://explorer.solana.com/tx/${r.payment.settlement.transaction}?cluster=devnet`);
  process.exitCode = r.ok ? 0 : 1;
} catch (err) {
  console.log(`buyer: refused ${err.code}: ${err.message}`);
  process.exitCode = mode === 'over' && err.code === 'over_payment_limit' ? 0 : 1;
} finally { server.close(); }
