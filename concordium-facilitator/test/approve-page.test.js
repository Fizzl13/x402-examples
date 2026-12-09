// The owner's approval page (mandate/routes.js: GET /mandate/approve, POST /mandate/approve/check): the page is served
// with the WalletConnect project, and the check accepts an approval signed by the owner's account for exactly these
// terms (as the page builds it), and refuses one for other terms. scripts/approve-e2e.mjs runs the page itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner, signMessage } from '@concordium/web-sdk';
import { createMandateRoutes } from '../mandate/routes.js';
import { APPROVAL_CATEGORY, APPROVAL_TITLE, approvalTerms, payloadDigest, receiptBytes, termsDigest } from '../src/approval.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PAYER = '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ';
const PAY_TO = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const signer = buildBasicAccountSigner(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
const OWNER = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
const info = { accountAddress: AccountAddress.fromBase58(OWNER), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') } } } } } } } };

async function serve() {
  const node = { accountInfo: async (a) => (a === OWNER ? info : null), grpc: {} };
  const handle = createMandateRoutes({ nodes: { mainnet: () => node, testnet: () => node }, walletConnect: 'ab'.repeat(16) });
  const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x').pathname));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test('GET /mandate/approve: the page, with the WalletConnect project and the network', async () => {
  const s = await serve();
  try {
    const r = await fetch(`${s.base}/mandate/approve?net=testnet&payer=${PAYER}`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const html = await r.text();
    assert.match(html, /Approve one payment/);
    assert.match(html, /<b id="net">testnet<\/b>/);
    assert.ok(html.includes(`const WC_ID = "${'ab'.repeat(16)}"`));
    assert.ok(html.includes('agent-os-decision-terms-v1:') && html.includes('agent-os-decision-receipt-v1:'));
  } finally { await s.close(); }
});

test('POST /mandate/approve/check: a signMessage approval for these terms is verified; other terms are not', async () => {
  const s = await serve();
  try {
    const ticket = randomBytes(24).toString('base64url');
    const terms = { payer: PAYER, payTo: PAY_TO, amount: '1000', asset: 'CCD' };
    const payload = { version: 1, request_id: `req-${ticket.slice(0, 8)}`, lobby_id: 'fizzl-approve', decision: 'approved', agent_id: PAYER, terms_digest: termsDigest({ title: APPROVAL_TITLE, category: APPROVAL_CATEGORY, terms: approvalTerms({ network: TESTNET, ...terms, ref: ticket }) }), decided_by: `did:ccd:testnet:acc:${OWNER}`, decided_at: new Date().toISOString() };
    const sig = await signMessage(AccountAddress.fromBase58(OWNER), receiptBytes(payload).toString('utf8'), signer);
    const receipt = { payload, payload_digest: payloadDigest(payload), signer: { scheme: 'concordium-account', id: OWNER }, signature: JSON.stringify(sig) };
    const check = async (body) => (await fetch(`${s.base}/mandate/approve/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    const good = await check({ net: 'testnet', ...terms, ticket, receipt });
    assert.deepEqual([good.status, good.owner], ['verified', OWNER], JSON.stringify(good));
    const other = await check({ net: 'testnet', ...terms, amount: '2000', ticket, receipt });
    assert.equal(other.status, 'mismatch');
    const bad = await fetch(`${s.base}/mandate/approve/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ net: 'testnet', ...terms, payer: 'nope', ticket, receipt }) });
    assert.equal(bad.status, 400);
  } finally { await s.close(); }
});
