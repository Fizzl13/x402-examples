// GET /mandate: the owner gives their agent a mandate (src/mandate.js) with Concordium Wallet for Web, watches a
// seller check it, and pulls it back with the kill switch. Testnet by default (?net=mainnet for mainnet).
// The page plays the agent too: the agent's Web3 ID key and its credential stay in that browser. The routes below
// only read the chain (our own node per network) and run the agent's proof and the seller's check for the page:
//   GET  /mandate/info?net=            the chain's cryptographic parameters and the registry's module schema
//   GET  /mandate/owner-request?net=&account=  the challenge and statement of the owner's one-time adult proof
//   GET  /mandate/tx?net=&hash=        a transaction's outcome once final (the new registry's address for an init)
//   POST /mandate/revoke-sponsored {net, registry, holderId, sender}  the kill switch for the Concordium app on a
//                                          phone: the revocation (revokeCredentialIssuer) with this facilitator's sponsor
//                                          paying the fee, signed by the owner in the app over WalletConnect. Only for
//                                          the owner of a registry made from Concordium's credential_registry, and only
//                                          on the facilitator's own network; at most 20 a day
//   POST /mandate/sponsored {net, action, sender, …}  the owner's other steps from the Concordium app on a phone,
//                                          with this facilitator's sponsor paying the fee, signed in the app over
//                                          WalletConnect: action "init" {param} makes the owner's registry (InitContract
//                                          of Concordium's credential_registry, issuer_account = sender), made and paid
//                                          by this facilitator's sponsor account itself after the owner's adult proof
//                                          {ownerProof} (the app can't send an InitContract the sponsor pays): the
//                                          sender is its issuer, the one who can give and revoke mandates; at most 2 a
//                                          day and one per account, answer {hash}; action
//                                          "register" {registry, param} gives the agent its credential
//                                          (registerCredential, only the registry's owner). Shares the 20/day limit
//   GET  /mandate/approve?net=&payer=&payTo=&amount=&asset=  the owner approves one payment of their agent with
//                                          their Concordium account (src/approval.js: an Agent OS DecisionReceipt,
//                                          signed with Wallet for Web or the Concordium app's sign_message)
//   POST /mandate/approve/check {net, payer, payTo, amount, asset, ticket, receipt}  checks that approval's
//                                          terms and signature for the page (not the owner's adult proof, nothing paid)
//   POST /mandate/pay {net, mandate, amount}  the agent proves its mandate for a payment to the demo seller, and
//                                          the seller checks it (nothing is paid: phase 1 shows the check)
// Nothing is stored or logged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { REGISTRY_MODULE, REGISTRY_CONTRACT, credentialSchema, createExamLookup, createMandateCheck, issuerWithNode, presentMandate, registryWithNode, revokeParameter } from '../src/mandate.js';
import { buyerChallengeFor, createBuyerProofCheck } from '../src/proof.js';
import { createApprovalCheck } from '../src/approval.js';
import { dress } from '../src/site.js';

const file = (name) => fs.readFileSync(new URL(name, import.meta.url));
const PAGE = file('./page.html');
const APPROVE = file('./approve.html');
const ISSUER_JS = file('./mandate_issuer.js');
const ISSUER_WASM = file('./mandate_issuer_bg.wasm');
const SDK = file('./sdk.js');
const PHONE_SDK = file('./concordium.js');
const WC = file('./concordium-wc.js');
export const NETWORK_ID = { mainnet: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', testnet: 'ccd:4221332d34e1694168c2a0c0b3fd0f27' };
// The demo seller the agent "pays" (testnet agent #993's wallet, as /demo/paid).
const DEMO_PAY_TO = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3';
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
// Execution energy for the sponsored owner steps. The node refuses a sponsored transaction whose sponsor can't pay the
// most it could cost (energy limit x price, ~0.007 CCD an energy on mainnet in Nov 2026): 30,000 would ask ~216 CCD of
// the sponsor. Measured on mainnet: init ~1,870, registerCredential ~1,950, revoke ~1,600 in all (16 Nov 2026).
const SPONSORED_ENERGY = 3000;
// The registry init the sponsor makes for a phone owner (~13 CCD on mainnet; 5,000 energy: the node wants limit x
// price covered by the sender's balance). At most 2 a day and one per owner account, after the owner's adult proof.
const OWNER_INIT_ENERGY = 5000;
const INITS_PER_DAY = 2;

const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const readJson = (req, max = 256_000) => new Promise((resolve, reject) => {
  let n = 0; const parts = [];
  req.on('data', (c) => { n += c.length; if (n > max) { reject(new Error('too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { reject(new Error('not JSON')); } });
  req.on('error', reject);
});

// nodes: { testnet: () => node, mainnet: () => node } (created when first used). checkOf(net) and outcome(node, hash)
// can be given to test the page against a stand-in chain (scripts/mandate-e2e.mjs).
// sponsors: { mainnet?: { address, signer }, testnet?: … } for the phone kill switch; walletConnect: a Reown project id.
export function createMandateRoutes({ nodes, fetchImpl = globalThis.fetch, payTo = DEMO_PAY_TO, checkOf: checkFor = null, outcome = outcomeOf, sponsors = {}, walletConnect = '', registryOf = registryWithNode, issuerOf = issuerWithNode, ownerProofOf = null, schemaOf = null, site = {}, now = () => Date.now() }) {
  const base = PAGE.toString('utf8').replace('__WALLETCONNECT__', /^[0-9a-f]{32}$/.test(String(walletConnect)) ? walletConnect : '').replace('__PHONE_NETS__', Object.keys(sponsors).filter((k) => sponsors[k]).join(','));
  // The bars, style and footer are added per request: the menu depends on what else this service has (src/site.js).
  const dressed = (html, n) => dress(html, { here: 'mandate', site: { mandate: true, ...site }, net: n });
  const approvePage = (n) => dressed(APPROVE.toString('utf8').replace('__WALLETCONNECT__', /^[0-9a-f]{32}$/.test(String(walletConnect)) ? walletConnect : '').replace('<b id="net"></b>', `<b id="net">${n}</b>`), n);
  // The network is in the HTML itself, so the page names it before (or without) its script.
  const pages = Object.fromEntries(['testnet', 'mainnet'].map((n) => [n, base.replace('<b id="net"></b>', `<b id="net">${n}</b>`).replace('<span id="net2"></span>', `<span id="net2">${n}</span>`)]));
  let sponsoredDay = '', sponsoredCount = 0, initDay = '', initCount = 0;
  const initFor = new Set();
  const proofChecks = {};
  const proofOf = (n) => ownerProofOf?.(n) ?? (proofChecks[n] ??= createBuyerProofCheck({ network: NETWORK_ID[n], node: nodes[n]() }));
  const isIssuer = (n, reg, index, subindex, account) => (reg.owner === account ? Promise.resolve(true) : issuerOf(nodes[n](), index, subindex, account).catch(() => false));
  const info = new Map();
  const net = (n) => { const v = n || 'testnet'; if (!NETWORK_ID[v]) throw Object.assign(new Error('net: testnet or mainnet'), { status: 400 }); return v; };
  async function infoOf(n) {
    if (!info.has(n)) {
      info.set(n, (async () => {
        const sdk = await import('@concordium/web-sdk');
        const grpc = nodes[n]().grpc;
        const schema = schemaOf ? await schemaOf(n) : await sdk.getEmbeddedModuleSchema(await grpc.getModuleSource(sdk.ModuleReference.fromHexString(REGISTRY_MODULE)));
        const global = await grpc.getCryptographicParameters();
        return { module: REGISTRY_MODULE, contract: REGISTRY_CONTRACT, registrySchema: Buffer.from(schema.buffer).toString('base64'), schemaVersion: schema.version ?? null, global };
      })().catch((err) => { info.delete(n); throw err; }));
    }
    return info.get(n);
  }
  const checkOf = (n) => checkFor?.(n) ?? createMandateCheck({ network: NETWORK_ID[n], node: nodes[n](), ownerProof: createBuyerProofCheck({ network: NETWORK_ID[n], node: nodes[n]() }), exam: createExamLookup({ fetchImpl }) });

  return async function handle(req, res, path) {
    const u = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && (path === '/mandate' || path === '/mandate/')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'", 'x-robots-tag': 'noindex' });
        const n = u.searchParams.get('net') === 'mainnet' ? 'mainnet' : 'testnet';
        return res.end(dressed(pages[n], n));
      }
      if (req.method === 'GET' && (path === '/mandate/approve' || path === '/mandate/approve/')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'", 'x-robots-tag': 'noindex' });
        return res.end(approvePage(u.searchParams.get('net') === 'mainnet' ? 'mainnet' : 'testnet'));
      }
      if (req.method === 'POST' && path === '/mandate/approve/check') {
        const body = await readJson(req, 32_000);
        const n = net(body.net);
        const { payer, payTo, asset, ticket, receipt } = body;
        const amount = String(body.amount ?? '');
        if (!ACCOUNT_RE.test(payer ?? '') || !ACCOUNT_RE.test(payTo ?? '')) return send(res, 400, { message: 'payer and payTo: Concordium account addresses' });
        if (!/^\d{1,16}$/.test(amount) || typeof asset !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(String(ticket ?? ''))) return send(res, 400, { message: 'amount, asset and ticket as the page makes them' });
        // Terms and signature only: the owner's adult proof is checked where the agent pays.
        const check = createApprovalCheck({ network: NETWORK_ID[n], node: nodes[n](), ownerProof: async () => ({ status: 'verified', facts: [] }) });
        const out = await check({ receipt, ownerProof: null }, { payer, payTo, asset, amount, ref: ticket });
        return send(res, 200, out.status === 'verified' ? { status: 'verified', owner: out.owner, decided_at: out.decided_at } : { status: out.status, reason: out.reason });
      }
      if (req.method === 'GET' && path === '/mandate/issuer.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }); return res.end(ISSUER_JS); }
      if (req.method === 'GET' && path === '/mandate/mandate_issuer_bg.wasm') { res.writeHead(200, { 'content-type': 'application/wasm', 'cache-control': 'public, max-age=3600' }); return res.end(ISSUER_WASM); }
      if (req.method === 'GET' && path === '/mandate/concordium.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }); return res.end(PHONE_SDK); }
      if (req.method === 'GET' && path === '/mandate/concordium-wc.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }); return res.end(WC); }
      if (req.method === 'GET' && path === '/mandate/sdk.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600' }); return res.end(SDK); }
      // HEAD too: some wallets and link checkers ask HEAD first (it answered 404 until 1 Dec 2026). Node sends no body for HEAD.
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/mandate/schema.json') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' });
        return res.end(JSON.stringify(credentialSchema(`https://${req.headers.host}/mandate/schema.json`)));
      }
      if (req.method === 'GET' && path === '/mandate/info') return send(res, 200, await infoOf(net(u.searchParams.get('net'))));
      if (req.method === 'GET' && path === '/mandate/owner-request') {
        const n = net(u.searchParams.get('net'));
        const account = u.searchParams.get('account');
        if (!ACCOUNT_RE.test(account ?? '')) return send(res, 400, { message: 'account: a Concordium account address' });
        // "18 or older" from any identity provider, as x402 Doctor's buyer proof page asks it.
        const sdk = await import('@concordium/web-sdk');
        const statements = new sdk.Web3StatementBuilder().addForIdentityCredentials(Array.from({ length: 16 }, (_, i) => i), (b) => b.addMinimumAge(18)).getStatements();
        return send(res, 200, { network: n, account, challenge: buyerChallengeFor(n, account), statements });
      }
      if (req.method === 'GET' && path === '/mandate/tx') {
        const n = net(u.searchParams.get('net'));
        const hash = String(u.searchParams.get('hash') ?? '');
        if (!/^[0-9a-f]{64}$/.test(hash)) return send(res, 400, { message: 'hash: a transaction hash' });
        return send(res, 200, await outcome(nodes[n](), hash));
      }
      if (req.method === 'POST' && path === '/mandate/sponsored') {
        const body = await readJson(req, 16384);
        const n = net(body.net);
        const sp = sponsors[n];
        if (!sp) return send(res, 400, { message: `this facilitator has no sponsor on ${n}: use Concordium Wallet for Web` });
        const sender = String(body.sender ?? '');
        if (!ACCOUNT_RE.test(sender)) return send(res, 400, { message: 'sender: the owner\'s account' });
        if (sender === sp.address) return send(res, 400, { message: 'the sender is the sponsor' });
        const p = body.param ?? {};
        const sdk = await import('@concordium/web-sdk');
        const { registrySchema } = await infoOf(n);
        const schema = Buffer.from(registrySchema, 'base64');
        const shortUrl = (o) => o && typeof o.url === 'string' && o.url.length <= 200 && /^https:\/\//.test(o.url) && JSON.stringify(o.hash) === '{"None":[]}';
        let tx;
        if (body.action === 'init') {
          // Only the shape /mandate makes: an AgentMandate registry whose issuer is the sender, no revocation keys.
          const ok = p.credential_type?.credential_type === 'AgentMandate' && JSON.stringify(p.issuer_account) === JSON.stringify({ Some: [sender] })
            && /^[0-9a-f]{64}$/.test(String(p.issuer_key)) && Array.isArray(p.revocation_keys) && p.revocation_keys.length === 0
            && shortUrl(p.issuer_metadata) && shortUrl(p.schema?.schema_ref) && Object.keys(p).length === 6;
          if (!ok) return send(res, 400, { message: 'param: the registry parameter /mandate makes' });
          // The node refuses a sponsored InitContract (testnet diag, 16 Nov 2026: "Internal error: transaction" for
          // either signing order; the same init unsponsored lands) and the Concordium app has no plain
          // sign_and_send_transaction ("Unsupported method"). So the sponsor account makes the registry itself with
          // the owner as issuer_account: the contract then lets only the owner register and revoke (src/mandate.js
          // issuerWithNode), and the check pins the module, so the sponsor's right to upgrade the instance would show.
          const proof = await proofOf(n)(body.ownerProof, sender, ['adult']).catch((err) => ({ status: 'invalid', reason: err.message }));
          if (proof?.status !== 'verified') return send(res, 403, { message: `first prove that ${sender} is an identity-verified adult (step 1): ${proof?.reason ?? proof?.status}` });
          const today = new Date(now()).toISOString().slice(0, 10);
          if (today !== initDay) { initDay = today; initCount = 0; }
          if (initFor.has(`${n}|${sender}`)) return send(res, 429, { message: 'this facilitator already made a registry for this account: use that one' });
          if (initCount >= INITS_PER_DAY) return send(res, 429, { message: 'the sponsor makes at most 2 registries a day: try again tomorrow, or use Concordium Wallet for Web' });
          const initName = sdk.ContractName.fromString(REGISTRY_CONTRACT);
          const spNonce = await nodes[n]().nextNonce(sp.address);
          const own = sdk.Transaction.initContract({
            amount: sdk.CcdAmount.zero(),
            moduleRef: sdk.ModuleReference.fromHexString(REGISTRY_MODULE),
            initName,
            param: sdk.serializeInitContractParameters(initName, p, schema),
          }, sdk.Energy.create(OWNER_INIT_ENERGY))
            .addMetadata({ sender: sdk.AccountAddress.fromBase58(sp.address), nonce: sdk.SequenceNumber.create(BigInt(spNonce)), expiry: sdk.TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now() / 1000) + 300)) })
            .build();
          initCount += 1;
          const hash = await nodes[n]().send(sdk.Transaction.finalize(await sdk.Transaction.sign(own, sp.signer)));
          initFor.add(`${n}|${sender}`);
          return send(res, 200, { hash, madeBy: sp.address, issuer: sender });
        } else if (body.action === 'register') {
          const index = Number(body.registry?.index), subindex = Number(body.registry?.subindex ?? 0);
          if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(subindex) || subindex < 0) return send(res, 400, { message: 'registry: {index, subindex}' });
          const ci = p.credential_info ?? {};
          const iso = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
          const ok = /^[0-9a-f]{64}$/.test(String(ci.holder_id)) && typeof ci.holder_revocable === 'boolean' && iso(ci.valid_from)
            && (ci.valid_until?.None !== undefined || iso(ci.valid_until?.Some?.[0])) && shortUrl(ci.metadata_url)
            && Array.isArray(p.auxiliary_data) && p.auxiliary_data.length === 0 && Object.keys(p).length === 2;
          if (!ok) return send(res, 400, { message: 'param: the credential parameter /mandate makes' });
          const reg = await registryOf(nodes[n](), index, subindex).catch(() => null);
          if (!reg || reg.module !== REGISTRY_MODULE || reg.name !== `init_${REGISTRY_CONTRACT}`) return send(res, 400, { message: 'that is not a registry made from Concordium\'s credential_registry' });
          if (!(await isIssuer(n, reg, index, subindex, sender))) return send(res, 403, { message: 'only the registry\'s owner (its issuer) can give mandates in it' });
          tx = sdk.Transaction.updateContract({
            amount: sdk.CcdAmount.zero(),
            address: sdk.ContractAddress.create(BigInt(index), BigInt(subindex)),
            receiveName: sdk.ReceiveName.fromString(`${REGISTRY_CONTRACT}.registerCredential`),
            message: sdk.serializeUpdateContractParameters(sdk.ContractName.fromString(REGISTRY_CONTRACT), sdk.EntrypointName.fromString('registerCredential'), p, schema),
          }, sdk.Energy.create(SPONSORED_ENERGY));
        } else return send(res, 400, { message: 'action: init or register' });
        const day = new Date(now()).toISOString().slice(0, 10);
        if (day !== sponsoredDay) { sponsoredDay = day; sponsoredCount = 0; }
        if (sponsoredCount >= 20) return send(res, 429, { message: 'the sponsor\'s limit for today is reached: use Concordium Wallet for Web' });
        const nonce = await nodes[n]().nextNonce(sender);
        const signable = tx
          .addMetadata({ sender: sdk.AccountAddress.fromBase58(sender), nonce: sdk.SequenceNumber.create(BigInt(nonce)), expiry: sdk.TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now() / 1000) + 300)) })
          .addSponsor(sdk.AccountAddress.fromBase58(sp.address))
          .build();
        const sponsored = await sdk.Transaction.sponsor(signable, sp.signer);
        sponsoredCount += 1;
        return send(res, 200, { transaction: JSON.parse(sdk.Transaction.toJSONString(sponsored)), sponsor: sp.address });
      }
      if (req.method === 'POST' && path === '/mandate/revoke-sponsored') {
        const body = await readJson(req, 4096);
        const n = net(body.net);
        const sp = sponsors[n];
        if (!sp) return send(res, 400, { message: `this facilitator has no sponsor on ${n}: revoke with Concordium Wallet for Web` });
        const sender = String(body.sender ?? '');
        const holderId = String(body.holderId ?? '');
        const index = Number(body.registry?.index), subindex = Number(body.registry?.subindex ?? 0);
        if (!ACCOUNT_RE.test(sender)) return send(res, 400, { message: 'sender: the owner\'s account' });
        if (!/^[0-9a-f]{64}$/.test(holderId)) return send(res, 400, { message: 'holderId: the credential\'s holder key (64 hex)' });
        if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(subindex) || subindex < 0) return send(res, 400, { message: 'registry: {index, subindex}' });
        if (sender === sp.address) return send(res, 400, { message: 'the sender is the sponsor' });
        const reg = await registryOf(nodes[n](), index, subindex).catch(() => null);
        if (!reg || reg.module !== REGISTRY_MODULE || reg.name !== `init_${REGISTRY_CONTRACT}`) return send(res, 400, { message: 'that is not a registry made from Concordium\'s credential_registry' });
        if (!(await isIssuer(n, reg, index, subindex, sender))) return send(res, 403, { message: 'only the registry\'s owner (its issuer) can revoke in it' });
        const day = new Date(now()).toISOString().slice(0, 10);
        if (day !== sponsoredDay) { sponsoredDay = day; sponsoredCount = 0; }
        if (sponsoredCount >= 20) return send(res, 429, { message: 'the sponsor\'s limit for today is reached: revoke with Concordium Wallet for Web' });
        const sdk = await import('@concordium/web-sdk');
        const { registrySchema } = await infoOf(n);
        const parameter = sdk.serializeUpdateContractParameters(sdk.ContractName.fromString(REGISTRY_CONTRACT), sdk.EntrypointName.fromString('revokeCredentialIssuer'), revokeParameter({ holderId }), Buffer.from(registrySchema, 'base64'));
        const nonce = await nodes[n]().nextNonce(sender);
        const signable = sdk.Transaction.updateContract({
          amount: sdk.CcdAmount.zero(),
          address: sdk.ContractAddress.create(BigInt(index), BigInt(subindex)),
          receiveName: sdk.ReceiveName.fromString(`${REGISTRY_CONTRACT}.revokeCredentialIssuer`),
          message: parameter,
        }, sdk.Energy.create(SPONSORED_ENERGY))
          .addMetadata({ sender: sdk.AccountAddress.fromBase58(sender), nonce: sdk.SequenceNumber.create(BigInt(nonce)), expiry: sdk.TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now() / 1000) + 300)) })
          .addSponsor(sdk.AccountAddress.fromBase58(sp.address))
          .build();
        const sponsored = await sdk.Transaction.sponsor(signable, sp.signer);
        sponsoredCount += 1;
        return send(res, 200, { transaction: JSON.parse(sdk.Transaction.toJSONString(sponsored)), sponsor: sp.address });
      }
      if (req.method === 'POST' && path === '/mandate/pay') {
        const body = await readJson(req);
        const n = net(body.net);
        const { mandate } = body;
        const amount = String(body.amount ?? '');
        if (!/^\d{1,16}$/.test(amount) || amount === '0') return send(res, 400, { message: 'amount: atomic units, more than 0' });
        if (!mandate?.holder?.secret || !mandate?.values || !mandate?.registry) return send(res, 400, { message: 'mandate: the file the page made' });
        if (mandate.network !== NETWORK_ID[n]) return send(res, 400, { message: 'that mandate is for another network' });
        const { global } = await infoOf(n);
        const ref = crypto.randomBytes(32).toString('hex'); // the seller's nonce for this payment
        let presented;
        try { presented = await presentMandate({ mandate, payTo, amount, ref, dayTotal: amount, global }); } catch (err) {
          return send(res, 200, { agent: { refused: err.message }, seller: null });
        }
        const seller = await checkOf(n)(presented, { payer: mandate.payer, payTo, asset: mandate.values.asset, amount, ref, dayTotal: amount });
        // What the seller saw: the statements and revealed values, not the agent's secrets.
        const cred = presented.presentation.verifiableCredential[0];
        const proofs = cred.credentialSubject.proof.proofValue;
        const saw = cred.credentialSubject.statement.map((s, i) => (s.type === 'RevealAttribute' ? { [s.attributeTag]: proofs[i]?.attribute } : { [s.attributeTag]: `at least ${s.lower}` }));
        return send(res, 200, { agent: { presented: true, bytes: JSON.stringify(presented).length }, payTo, amount, saw, seller });
      }
      return send(res, 404, { message: 'not found' });
    } catch (err) {
      return send(res, err.status || 502, { message: String(err?.message || err).slice(0, 300) });
    }
  };
}

// A transaction's outcome: { final: false } until it is final, then { final: true, ok, contract?, reason? }.
export async function outcomeOf(node, hash) {
  const sdk = await import('@concordium/web-sdk');
  let status;
  try { status = await node.grpc.getBlockItemStatus(sdk.TransactionHash.fromHexString(hash)); } catch (err) {
    if (/not ?found/i.test(String(err?.message ?? err))) return { final: false, seen: false };
    throw err;
  }
  if (status.status !== 'finalized') return { final: false, seen: true };
  const summary = status.outcome.summary;
  if (summary.type !== 'accountTransaction') return { final: true, ok: false, reason: 'not an account transaction' };
  if (summary.transactionType === 'failed') return { final: true, ok: false, reason: JSON.stringify(summary.failedTransaction?.rejectReason ?? {}).slice(0, 200) };
  const out = { final: true, ok: true, kind: summary.transactionType, sender: sdk.AccountAddress.toBase58(summary.sender) };
  if (summary.transactionType === 'initContract') {
    const a = summary.contractInitialized.address;
    Object.assign(out, { contract: { index: Number(a.index), subindex: Number(a.subindex) }, module: sdk.ModuleReference.toHexString(summary.contractInitialized.ref) });
  }
  return out;
}

// withMandatePage(app, { nodes, walletConnect, sponsors }): GET /mandate and its routes in front of the facilitator's
// own (the same http server). nodes: { testnet: () => node, mainnet: () => node }.
export function withMandatePage(app, options) {
  if (app.fizzlSite) app.fizzlSite.mandate = true; // in the pages' menu (src/site.js)
  const mandate = createMandateRoutes({ site: app.fizzlSite, ...options });
  const [handler] = app.listeners('request');
  app.removeAllListeners('request');
  app.on('request', (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/mandate' || path.startsWith('/mandate/')) return mandate(req, res, path);
    return handler(req, res);
  });
  return app;
}
