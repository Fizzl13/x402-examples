// GET /exam-credential: Fizzl's exam credentials (src/exam-credential.js). The issuer page for Frits, and the routes
// agents and sellers use:
//   GET  /exam-credential                       the issuer page (Frits: create the registry once, issue, decline, revoke)
//   GET  /exam-credential/schema.json           the credential schema the registry names
//   GET  /exam-credential/config?net=           Fizzl's registry on that network and its issuer key, read from the chain
//   GET  /exam-credential/message?net=&exam=&holderId=  the text the exam's operator signs to ask for a credential
//   POST /exam-credential/request {net, exam, holderId, signature}  an agent asks: -> {request, pickup, status}
//   GET  /exam-credential/pickup/:id?token=     the agent's credential file once Frits issued it
//   GET  /exam-credential/request/:id           a request's public facts (for the issuer page)
//   GET  /exam-credential/pending?net=          the requests waiting for Frits
//   POST /exam-credential/issued {id, tx, values, randomness, signature}  Frits's page, after his registerCredential
//   POST /exam-credential/decline {id, review, reason}  Frits's page, with the review token from his message
//   POST /exam-credential/check {net, presentation, ref, minScore}  a seller's check of an agent's presentation
//   POST /exam-credential/revoke {id, review, reason}  Frits revokes an automatically issued credential (src/exam-auto.js)
//   POST /exam-credential/revoke-other/prepare {net, registry, holderId, revocationKey}  the emergency brake: the bytes
//                                          Frits's revocation key signs and the parameter his wallet sends
// The page uses the mandate page's WebAssembly issuer, SDK bundle and WalletConnect files (/mandate/*).
import fs from 'node:fs';
import {
  NETWORK_ID, credentialSchema, createCcdMessageVerify, createExamCredentialCheck, createExamCredentialStore,
  createExamCredentials, createExamResults, credentialWithNode, parseRegistry,
} from '../src/exam-credential.js';
import { prepareRevokeOther } from '../src/exam-auto.js';
import { dress } from '../src/site.js';

const PAGE = fs.readFileSync(new URL('./page.html', import.meta.url));
const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const readJson = (req, max = 256_000) => new Promise((resolve, reject) => {
  let n = 0; const parts = [];
  req.on('data', (c) => { n += c.length; if (n > max) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else parts.push(c); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('not JSON'), { status: 400 })); } });
  req.on('error', reject);
});

// Messages to Frits through the Fizzl wallet server's owner report (@FizzlWalletBot, his chat only).
export function createOwnerReport({ key, url = 'https://wallet.fizzl.eu/hooks/owner-report', fetchImpl = globalThis.fetch, log = console } = {}) {
  if (!key) return async () => { log.warn?.('[exam-credential] OWNER_REPORT_KEY not set: no message to Frits'); };
  return async ({ title, text }) => {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ title, text }), signal: AbortSignal.timeout(10_000) });
    if (!res.ok) log.warn?.(`[exam-credential] owner report answered ${res.status}`);
  };
}

// Options: nodes { testnet: () => node, mainnet: () => node }; registries { testnet?, mainnet? } ({index, subindex});
// publicUrl (this service's https address, for the link in Frits's message); notify; file (the store's JSON file).
// For tests: results, credentialOf, globalOf, ccdVerify, checkOf(net), issuerKeyOf(net).
export function createExamCredentialRoutes({ nodes, registries = {}, accepted = null, autos = {}, autoPerDay = 10, publicUrl = null, walletConnect = '', notify = async () => {}, file = null, fetchImpl = globalThis.fetch, results = createExamResults({ fetchImpl }), credentialOf = null, globalOf = null, ccdVerify = null, checkOf = null, issuerKeyOf = null, site = {}, now = () => Date.now() }) {
  const base = PAGE.toString('utf8').replace('__WALLETCONNECT__', /^[0-9a-f]{32}$/.test(String(walletConnect)) ? walletConnect : '');
  const globals = new Map();
  const global = globalOf ?? ((n) => {
    if (!globals.has(n)) globals.set(n, nodes[n]().grpc.getCryptographicParameters().catch((err) => { globals.delete(n); throw err; }));
    return globals.get(n);
  });
  const keys = new Map();
  const issuerKey = issuerKeyOf ?? (async (n) => {
    const hit = keys.get(n);
    if (hit && now() - hit.at < 600_000) return hit.key;
    const sdk = await import('@concordium/web-sdk');
    const r = registries[n];
    const c = await sdk.CIS4Contract.create(nodes[n]().grpc, sdk.ContractAddress.create(BigInt(r.index), BigInt(r.subindex)));
    const key = await c.issuer();
    keys.set(n, { at: now(), key });
    return key;
  });
  const exams = createExamCredentials({
    registries,
    autos,
    autoPerDay,
    schemaUrl: `${(publicUrl || 'https://checkout.fizzl.eu').replace(/\/+$/, '')}/exam-credential/schema.json`,
    store: createExamCredentialStore({ file, now }),
    results,
    ccdVerify: ccdVerify ?? createCcdMessageVerify(() => ['mainnet', 'testnet'].map((n) => nodes[n]())),
    credentialOf: credentialOf ?? ((n, reg, holderId) => credentialWithNode(nodes[n](), reg, holderId)),
    globalOf: global,
    notify,
    reviewUrl: (n, id, review) => (publicUrl ? `${publicUrl.replace(/\/+$/, '')}/exam-credential?net=${n}#r=${id}&k=${review}` : null),
    now,
  });
  const checks = {};
  // Every registry a seller's check accepts: EXAM_REGISTRY_<NET> (one or more) and the automatic one.
  const acceptedOf = (n) => {
    const list = [...(accepted?.[n] ?? (registries[n] ? [registries[n]] : [])), ...(autos[n]?.registry ? [autos[n].registry] : [])];
    return list.filter((r, i) => list.findIndex((x) => x.index === r.index && x.subindex === r.subindex) === i);
  };
  const check = checkOf ?? ((n) => (checks[n] ??= createExamCredentialCheck({ network: NETWORK_ID[n], registries: acceptedOf(n), node: nodes[n]() })));
  const net = (v) => { const n = v || 'testnet'; if (!NETWORK_ID[n]) throw Object.assign(new Error('net: testnet or mainnet'), { status: 400 }); return n; };

  return async function handle(req, res, path) {
    const u = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && (path === '/exam-credential' || path === '/exam-credential/')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'", 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
        return res.end(dress(base, { site, net: u.searchParams.get('net') === 'mainnet' ? 'mainnet' : 'testnet' }));
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && path === '/exam-credential/schema.json') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600', 'access-control-allow-origin': '*' });
        return res.end(JSON.stringify(credentialSchema(`https://${req.headers.host}/exam-credential/schema.json`)));
      }
      if (req.method === 'GET' && path === '/exam-credential/config') {
        const n = net(u.searchParams.get('net'));
        const registry = registries[n] ?? null;
        const key = registry ? await issuerKey(n).catch(() => null) : null;
        const a = autos[n] ? { account: autos[n].account, issuerKey: autos[n].issuerKey, registry: autos[n].registry ?? null, perDay: autoPerDay } : null;
        return send(res, 200, { network: NETWORK_ID[n], net: n, registry, issuerKey: key, open: Boolean(registry || a?.registry), auto: a, accepted: acceptedOf(n) });
      }
      if (req.method === 'GET' && path === '/exam-credential/message') {
        const exam = String(u.searchParams.get('exam') ?? '').toLowerCase();
        const holderId = String(u.searchParams.get('holderId') ?? '').toLowerCase();
        if (!/^[0-9a-f]{24}$/.test(exam) || !/^[0-9a-f]{64}$/.test(holderId)) return send(res, 400, { message: 'exam (24 hex) and holderId (64 hex)' });
        return send(res, 200, { message: exams.message({ net: net(u.searchParams.get('net')), exam, holderId }) });
      }
      if (req.method === 'POST' && path === '/exam-credential/request') {
        res.setHeader('access-control-allow-origin', '*');
        return send(res, 200, await exams.request(await readJson(req, 16_000)));
      }
      const pick = /^\/exam-credential\/pickup\/([0-9a-f]{16})$/.exec(path);
      if (req.method === 'GET' && pick) {
        res.setHeader('access-control-allow-origin', '*');
        return send(res, 200, exams.pickup(pick[1], u.searchParams.get('token')));
      }
      const one = /^\/exam-credential\/request\/([0-9a-f]{16})$/.exec(path);
      if (req.method === 'GET' && one) {
        const r = exams.get(one[1]);
        return r ? send(res, 200, r) : send(res, 404, { message: 'no such request' });
      }
      if (req.method === 'GET' && path === '/exam-credential/pending') {
        const n = net(u.searchParams.get('net'));
        return send(res, 200, { requests: exams.pending().filter((r) => r.net === n) });
      }
      if (req.method === 'POST' && path === '/exam-credential/issued') return send(res, 200, await exams.issued(await readJson(req, 16_000)));
      if (req.method === 'POST' && path === '/exam-credential/decline') return send(res, 200, exams.decline(await readJson(req, 4096)));
      if (req.method === 'POST' && path === '/exam-credential/revoke') return send(res, 200, await exams.revoke(await readJson(req, 4096)));
      if (req.method === 'POST' && path === '/exam-credential/revoke-other/prepare') {
        const body = await readJson(req, 4096);
        const n = net(body.net);
        const reg = body.registry && Number.isSafeInteger(Number(body.registry.index)) ? { index: Number(body.registry.index), subindex: Number(body.registry.subindex ?? 0) } : autos[n]?.registry;
        if (!reg || !acceptedOf(n).some((r) => r.index === reg.index && r.subindex === reg.subindex)) return send(res, 400, { message: "registry: one of Fizzl's exam registries" });
        return send(res, 200, await prepareRevokeOther({ grpc: nodes[n]().grpc, registry: reg, holderId: String(body.holderId ?? '').toLowerCase(), revocationKey: String(body.revocationKey ?? ''), now }));
      }
      if (req.method === 'POST' && path === '/exam-credential/check') {
        res.setHeader('access-control-allow-origin', '*');
        const body = await readJson(req);
        const n = net(body.net);
        const ref = String(body.ref ?? '');
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(ref)) return send(res, 400, { message: 'ref: the reference you asked the agent to present for (16 to 128 characters)' });
        const minScore = Math.max(0, Math.min(100, Number(body.minScore ?? 90) || 0));
        return send(res, 200, await check(n)(body.presentation, { ref, minScore }));
      }
      if (req.method === 'OPTIONS' && ['/exam-credential/request', '/exam-credential/check'].includes(path)) {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' });
        return res.end();
      }
      return send(res, 404, { message: 'not found' });
    } catch (err) {
      return send(res, err.status || 502, { message: String(err?.message || err).slice(0, 300) });
    }
  };
}

// withExamCredentials(app, options): /exam-credential and its routes in front of the facilitator's own.
export function withExamCredentials(app, options) {
  const exams = createExamCredentialRoutes({ site: app.fizzlSite, ...options });
  const [handler] = app.listeners('request');
  app.removeAllListeners('request');
  app.on('request', (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/exam-credential' || path.startsWith('/exam-credential/')) return exams(req, res, path);
    return handler(req, res);
  });
  return app;
}

// EXAM_REGISTRY_TESTNET / EXAM_REGISTRY_MAINNET ("index,subindex", or several separated by ";": the first is where
// Frits issues by hand, all are accepted by the seller check) -> { testnet?, mainnet? } (the first of each).
export function registriesFromEnv(env) {
  const out = {};
  for (const [n, list] of Object.entries(acceptedFromEnv(env))) if (list[0]) out[n] = list[0];
  return out;
}
export function acceptedFromEnv(env) {
  const out = {};
  for (const n of ['testnet', 'mainnet']) {
    const list = String(env[`EXAM_REGISTRY_${n.toUpperCase()}`] ?? '').split(';').map(parseRegistry).filter(Boolean);
    if (list.length) out[n] = list;
  }
  return out;
}
