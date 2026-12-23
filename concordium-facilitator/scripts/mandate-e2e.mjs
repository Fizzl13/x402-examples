// End-to-end check of /mandate in Chromium: the real page, the real routes, the real WebAssembly issuer in the
// browser, the real agent proof and the real seller check (src/mandate.js) on the server. Stood in: the chain (a
// registry made by the init, its credentials and their status) and the wallet (window.concordium: it serializes every
// parameter with the registry's schema, built from Concordium's source, as Concordium Wallet for Web does, and makes a
// stand-in adult proof). No network, no keys, nothing paid.
//
//   node scripts/mandate-e2e.mjs        (from concordium-facilitator/; needs Playwright's Chromium)
import http from 'node:http';
import { siteFile } from '../src/site.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import * as sdk from '@concordium/web-sdk';
import { withMandatePage } from '../mandate/routes.js';
import { REGISTRY_MODULE, REGISTRY_CONTRACT, createMandateCheck } from '../src/mandate.js';
import { buyerChallengeFor } from '../src/proof.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const fixture = (f) => readFileSync(new URL(`../test/fixtures/${f}`, import.meta.url));
const global = JSON.parse(fixture('global-testnet.json'));
const wasm = fixture('credential-registry.wasm.v1').subarray(8); // version + length header
const schema = Buffer.from(fixture('credential-registry-schema.b64').toString('utf8').trim(), 'base64');
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const OWNER = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB';

// The chain, standing in.
const registries = new Map(); // index -> { owner, issuerPk, creds: Map(holder -> status) }
const txs = new Map(); // hash -> outcome
let nextIndex = 13100;
const hashOf = () => Buffer.from(Array.from({ length: 32 }, () => Math.floor(Math.random() * 256))).toString('hex');
const node = { grpc: { getModuleSource: async () => ({ version: 1, source: wasm }), getCryptographicParameters: async () => global } };
const name = sdk.ContractName.fromString(REGISTRY_CONTRACT);
function send(account, type, payload, params) {
  const hash = hashOf();
  if (type === sdk.AccountTransactionType.InitContract) {
    assert.equal(sdk.ModuleReference.toHexString(payload.moduleRef), REGISTRY_MODULE);
    sdk.serializeInitContractParameters(name, params, schema); // throws on a wrong shape, as the wallet would
    const index = nextIndex++;
    registries.set(index, { owner: account, issuerPk: params.issuer_key, creds: new Map() });
    txs.set(hash, { final: true, ok: true, kind: 'initContract', contract: { index, subindex: 0 } });
  } else if (type === sdk.AccountTransactionType.Update) {
    const entry = sdk.ReceiveName.toString(payload.receiveName).split('.')[1];
    sdk.serializeUpdateContractParameters(name, sdk.EntrypointName.fromString(entry), params, schema);
    const reg = registries.get(Number(payload.address.index));
    if (reg.owner !== account) throw new Error('not the issuer');
    if (entry === 'registerCredential') reg.creds.set(params.credential_info.holder_id, 'active');
    else if (entry === 'revokeCredentialIssuer') reg.creds.set(params.credential_id, 'revoked');
    else throw new Error(`unexpected entrypoint ${entry}`);
    txs.set(hash, { final: true, ok: true, kind: 'update' });
  } else throw new Error(`unexpected transaction type ${type}`);
  return hash;
}
const checkOf = () => createMandateCheck({
  network: NET, node: null,
  registry: async (index) => ({ module: REGISTRY_MODULE, name: `init_${REGISTRY_CONTRACT}`, owner: registries.get(index).owner }),
  verify: async (vp) => {
    const index = Number(vp.verifiableCredential[0].issuer.split(':')[4]);
    const holder = vp.verifiableCredential[0].credentialSubject.id.split(':pkc:')[1];
    const reg = registries.get(index);
    const status = reg.creds.get(holder) ?? 'not yet active';
    if (status !== 'active') return { status };
    return { status, verified: sdk.verifyPresentation(sdk.VerifiablePresentation.fromString(JSON.stringify(vp)), global, [{ type: 'web3', issuerPk: reg.issuerPk }]) };
  },
  ownerProof: async (file, account, facts) => (file?.account === account && file.presentation?.presentationContext === buyerChallengeFor('testnet', account) && facts.includes('adult') ? { status: 'verified', facts: ['adult'] } : { status: 'invalid', reason: 'stand-in: not this account' }),
  exam: async (id) => ({ id, valid: true, admitted: true, score: 94 }),
});

const server = withMandatePage(http.createServer((req, res) => { const f = siteFile(new URL(req.url, 'http://x').pathname); res.writeHead(f ? 200 : 404, f ? { 'content-type': f.type } : {}); res.end(f?.body); }), {
  nodes: { testnet: () => node, mainnet: () => node },
  checkOf, outcome: async (_n, hash) => txs.get(hash) ?? { final: false },
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
// The bridge carries plain JSON; the page side turns the SDK objects into strings, this side back into SDK objects.
await page.exposeFunction('__send', (account, type, p, params) => send(account, type, {
  ...(p.moduleRef ? { moduleRef: sdk.ModuleReference.fromHexString(p.moduleRef) } : {}),
  ...(p.receiveName ? { receiveName: sdk.ReceiveName.fromString(p.receiveName) } : {}),
  ...(p.address ? { address: { index: BigInt(p.address.index), subindex: BigInt(p.address.subindex) } } : {}),
}, params));
await page.addInitScript(({ owner, agentAccount }) => {
  window.concordium = {
    requestAccounts: async () => [agentAccount, owner], // two accounts connected, the owner second (as in Frits's wallet)
    getMostRecentlySelectedAccount: async () => owner,
    getSelectedChain: async () => '4221332d34e1694168c2a0c0b3fd0f27',
    requestVerifiablePresentation: async (challenge, statements) => ({ presentationContext: challenge, standIn: true, statements }),
    sendTransaction: async (account, type, payload, params, schema) => {
      if (schema?.type !== 'module' || !schema.value) throw new Error('stand-in wallet: no module schema given');
      return window.__send(account, type, {
        ...(payload.moduleRef ? { moduleRef: String(payload.moduleRef.moduleRef) } : {}),
        ...(payload.receiveName ? { receiveName: String(payload.receiveName.value) } : {}),
        ...(payload.address ? { address: { index: String(payload.address.index), subindex: String(payload.address.subindex) } } : {}),
      }, params);
    },
  };
}, { owner: OWNER, agentAccount: '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ' });

const step = async (btn, until) => { await page.click(`#${btn}`); await page.waitForFunction(until, null, { timeout: 30000 }); };
await page.goto(`${base}/mandate`);
await step('b1', () => document.getElementById('s1').textContent.includes('adult'));
await step('b2', () => document.getElementById('s2').textContent.startsWith('<'));
// The checks below pay 16 and 25 CCD: give the mandate 20 per payment, 50 per day (the page's default is 2 and 5).
await page.fill('#perPay', '20');
await page.fill('#perDay', '50');
await page.fill('#exam', '0123456789abcdef01234567');
await step('b3', () => document.getElementById('s3').textContent.includes('holder'));
await step('b4', () => document.getElementById('seller').textContent.includes('Seller'));
const yes = await page.textContent('#seller');
assert.match(yes, /Seller accepts the agent/);
assert.match(yes, /Exam 0123456789abcdef01234567: passed, score 94/);
assert.doesNotMatch(yes, /\b20\b CCD|50 CCD/, 'the limits are not shown to the seller');
console.log('ok   the seller accepts the agent:', yes.replace(/\s+/g, ' ').slice(0, 220));
await page.click('#b4b');
await page.waitForFunction(() => document.getElementById('seller').textContent.includes('does not pay'));
console.log('ok   25 CCD (over the mandate): the agent does not pay');
await step('b5', () => document.getElementById('s5').textContent.includes('revoked'));
await page.click('#b4');
await page.waitForFunction(() => document.getElementById('seller').textContent.includes('refuses'), null, { timeout: 30000 });
const no = await page.textContent('#seller');
assert.match(no, /the owner revoked this mandate/);
console.log('ok   after the kill switch:', no.replace(/\s+/g, ' ').slice(0, 120));
await page.setViewportSize({ width: 900, height: 1500 });
await page.screenshot({ path: process.env.SHOT || '/tmp/mandate-e2e.png', fullPage: true });
assert.deepEqual(errors, []);
console.log('ok   no page errors; registry', [...registries.keys()].join(','), 'credentials', [...registries.values()].map((r) => [...r.creds.values()].join('/')).join(','));
await browser.close();
server.close();
