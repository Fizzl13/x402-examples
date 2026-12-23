// The owner's approval page in Chromium (GET /mandate/approve), with a stand-in Concordium Wallet for Web that signs
// with a real account key (signMessage), against a stand-in chain: the page builds the receipt, the facilitator's check
// accepts it, and the JSON the page hands over passes the payment-time check (src/approval.js) for the same terms.
//   node scripts/approve-e2e.mjs   (needs Playwright's Chromium)
import http from 'node:http';
import { siteFile } from '../src/site.js';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { AccountAddress, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { createMandateRoutes } from '../mandate/routes.js';
import { createApprovalCheck } from '../src/approval.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAYER = '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ';
const PAY_TO = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const signer = buildBasicAccountSigner(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
const OWNER = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
const info = { accountAddress: AccountAddress.fromBase58(OWNER), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') } } } } } } } };
const node = { accountInfo: async (a) => (a === OWNER ? info : null), grpc: {} };

const handle = createMandateRoutes({ nodes: { testnet: () => node, mainnet: () => node } });
const server = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname, f = siteFile(path);
  if (!f) return handle(req, res, path);
  res.writeHead(200, { 'content-type': f.type });
  res.end(f.body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
let failed = false;
try {
  const page = await browser.newPage();
  await page.exposeFunction('fakeSign', async (msg) => signMessage(AccountAddress.fromBase58(OWNER), msg, signer));
  await page.addInitScript((owner) => {
    window.concordium = { requestAccounts: async () => [owner], getSelectedChain: async () => '4221332d34e1694168c2a0c0b3fd0f27', signMessage: (_a, msg) => window.fakeSign(msg) };
  }, OWNER);
  await page.goto(`${base}/mandate/approve?net=testnet&payer=${PAYER}&payTo=${PAY_TO}&amount=1000`);
  await page.click('#sign');
  await page.waitForFunction(() => !document.getElementById('out').hidden || /bad/.test(document.getElementById('status').className), null, { timeout: 15000 });
  const statusText = await page.textContent('#status');
  const json = await page.inputValue('#json');
  if (!json) throw new Error(`the page made no approval: ${statusText}`);
  const a = JSON.parse(json);
  console.log(`page: ${statusText}`);
  const check = createApprovalCheck({ network: TESTNET, node, ownerProof: async () => ({ status: 'verified', facts: ['adult'] }) });
  const out = await check({ receipt: a.receipt, ownerProof: {} }, { payer: a.payer, payTo: a.payTo, asset: a.asset, amount: a.amount, ref: a.ticket });
  if (out.status !== 'verified' || a.network !== TESTNET || a.payer !== PAYER || a.payTo !== PAY_TO || a.amount !== '1000') throw new Error(`payment-time check: ${JSON.stringify(out)}`);
  console.log(`ok   the page's approval passes the payment-time check (owner ${out.owner.slice(0, 8)}…, ticket ${a.ticket.slice(0, 8)}…)`);
  const other = await check({ receipt: a.receipt, ownerProof: {} }, { payer: a.payer, payTo: a.payTo, asset: a.asset, amount: '1001', ref: a.ticket });
  if (other.status !== 'mismatch') throw new Error('another amount was not refused');
  console.log('ok   the same approval for another amount is refused');
} catch (err) { failed = true; console.log(`FAIL ${err.message}`); }
await browser.close();
server.close();
process.exit(failed ? 1 : 0);
