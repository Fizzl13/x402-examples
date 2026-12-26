// The buyer's zero-knowledge proof (src/proof.js createBuyerProofCheck): a seller asks, in extra.buyerProof, which facts
// the person behind the paying account must prove; the agent sends its owner's proof with the payment, and the
// facilitator checks it before it sponsors anything.
// The presentation is the real one from the demo seller's proof (made in its owner's wallet on 6 Nov 2026), relabelled
// with a buyer challenge: the stand-in verifier echoes it like Concordium's verifier does, so the zero-knowledge
// verification itself is not what these tests check (scripts/testnet.js does that live); everything around it is: the
// binding to network and paying account, the credential belonging to that account, the facts asked, and the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { BUYER_PROOF_EXTENSION, buyerChallengeFor, challengeFor, createBuyerProofCheck, requiredBuyerFacts } from '../src/proof.js';
import { buildPayment } from '../src/scheme.js';
import { createApp } from '../src/app.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const SELLER_FILE = JSON.parse(readFileSync(new URL('./fixtures/seller-proof-2026-11-06.json', import.meta.url), 'utf8'));
const SUBJECT = SELLER_FILE.presentation.verifiableCredential[0].credentialSubject;
const CRED = SUBJECT.id.split(':cred:')[1];
const NOW = Date.parse('2026-11-06T18:00:00Z');

function account(credId = null) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const contents = { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } }, ...(credId ? { credId } : {}) };
  return { address, signer: buildBasicAccountSigner(priv), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents } } } } };
}
const buyer = account(CRED), stranger = account('00'.repeat(48)), seller = account(), sponsor = account();

// The buyer's proof file, as x402 Doctor's page makes it (role=buyer).
function fileFor(acct, over = {}) {
  const presentation = JSON.parse(JSON.stringify(SELLER_FILE.presentation));
  presentation.presentationContext = buyerChallengeFor('testnet', acct);
  return { type: 'concordium-x402-buyer-proof', version: 1, network: 'testnet', account: acct, proves: ['adult', 'eu-residence'], challenge: presentation.presentationContext, created: '2026-11-06T20:00:00.000Z', presentation, ...over };
}
const echo = (calls = []) => async (vp) => { calls.push(vp); return { challenge: vp.presentationContext, credentialStatements: [{ id: SUBJECT.id, statement: SUBJECT.statement }] }; };
const infoOf = { [buyer.address]: buyer.info, [stranger.address]: stranger.info };
const node = (over = {}) => ({ accountInfo: async (a) => infoOf[a] ?? null, ...over });

test('the buyer challenge ties a proof to one network and one paying account, apart from the seller one', () => {
  assert.equal(buyerChallengeFor('testnet', buyer.address), fileFor(buyer.address).challenge);
  assert.notEqual(buyerChallengeFor('testnet', stranger.address), buyerChallengeFor('testnet', buyer.address));
  assert.notEqual(buyerChallengeFor('mainnet', buyer.address), buyerChallengeFor('testnet', buyer.address));
  assert.notEqual(buyerChallengeFor('testnet', buyer.address), challengeFor('testnet', 'https://x.example', buyer.address));
});

test('what a seller asks: extra.buyerProof as a list (or { facts }) of known facts', () => {
  assert.deepEqual(requiredBuyerFacts({ extra: {} }), []);
  assert.deepEqual(requiredBuyerFacts({ extra: { buyerProof: ['eu-residence', 'adult', 'adult'] } }), ['adult', 'eu-residence']);
  assert.deepEqual(requiredBuyerFacts({ extra: { buyerProof: { facts: ['adult'] } } }), ['adult']);
  assert.equal(requiredBuyerFacts({ extra: { buyerProof: ['rich'] } }), null);
  assert.equal(requiredBuyerFacts({ extra: { buyerProof: [] } }), null);
});

test('verified: the paying account\'s own proof showing what is asked, checked against the chain once', async () => {
  const calls = [];
  const check = createBuyerProofCheck({ network: TESTNET, node: node(), verify: echo(calls), now: () => NOW });
  const r = await check(fileFor(buyer.address), buyer.address, ['adult']);
  assert.deepEqual(r, { status: 'verified', account: buyer.address, facts: ['adult', 'eu-residence'], issuer: 0, credential: CRED, created: '2026-11-06T16:17:59.762Z', required: ['adult'] });
  await check(fileFor(buyer.address), buyer.address, ['adult', 'eu-residence']);
  assert.equal(calls.length, 1, 'the same file from the same account is verified once');
});

test('refused: no proof, another account\'s proof, a credential of another account, a fact not shown, a failing proof', async () => {
  const check = createBuyerProofCheck({ network: TESTNET, node: node(), verify: echo(), now: () => NOW });
  assert.equal((await check(null, buyer.address, ['adult'])).status, 'missing');
  // A buyer copies someone else's proof: it is tied to that account, not to the one paying.
  assert.match((await check(fileFor(buyer.address), stranger.address, ['adult'])).reason, /another account than the one paying/);
  // Relabelled for the stranger, it still comes from the buyer's credential, which isn't the stranger's.
  assert.match((await check(fileFor(stranger.address), stranger.address, ['adult'])).reason, /not the paying account's/);
  // With several accounts in one wallet: the answer names the account the proof did come from.
  const named = createBuyerProofCheck({ network: TESTNET, node: node({ accountOfCredential: async (c) => (c === CRED ? buyer.address : null) }), verify: echo(), now: () => NOW });
  const wrong = await named(fileFor(stranger.address), stranger.address, ['adult']);
  assert.equal(wrong.credentialAccount, buyer.address);
  assert.ok(wrong.reason.includes(`it is account ${buyer.address.slice(0, 4)}…${buyer.address.slice(-4)}'s: make the proof with ${stranger.address.slice(0, 4)}…`), wrong.reason);
  // Made for another challenge (a seller proof) and passed off as a buyer proof.
  assert.match((await check({ ...fileFor(buyer.address), presentation: SELLER_FILE.presentation }, buyer.address, ['adult'])).reason, /not made for this paying account/);
  const notNational = await check(fileFor(buyer.address), buyer.address, ['eu-nationality']);
  assert.equal(notNational.status, 'invalid');
  assert.match(notNational.reason, /does not show eu-nationality/);
  const failing = createBuyerProofCheck({ network: TESTNET, node: node(), verify: async () => { throw new Error('proof check failed'); }, now: () => NOW });
  assert.match((await failing(fileFor(buyer.address), buyer.address, ['adult'])).reason, /does not verify/);
  assert.match((await check({ ...fileFor(buyer.address), network: 'mainnet' }, buyer.address, ['adult'])).reason, /for mainnet/);
  assert.match((await check({ type: 'concordium-x402-seller-proof', version: 1 }, buyer.address, ['adult'])).reason, /not a concordium-x402-buyer-proof/);
});

// The app, with a stand-in node that accepts the buyer's signed transfer.
function stand() {
  let nonce = 1n;
  const sent = [];
  return { sent, accountInfo: async (a) => infoOf[a] ?? null, nextNonce: async () => nonce, balance: async () => 10n ** 9n, token: async () => null, send: async (tx) => { sent.push(tx); nonce += 1n; return `hash${sent.length}`; }, waitFinal: async () => ({ success: true }) };
}
async function serve(n) {
  const quiet = { info() {}, error() {} };
  const buyerProof = createBuyerProofCheck({ network: TESTNET, node: n, verify: echo(), now: () => NOW });
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, log: quiet, buyerProof, demo: { payTo: seller.address, card: Buffer.from('{}') } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => (await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  return { base, post, close: () => new Promise((r) => server.close(r)) };
}
const adultsOnly = { scheme: 'exact', network: TESTNET, amount: '1000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, buyerProof: ['adult'] } };
const bodyFor = async (r, ext, nonce = 1n) => ({ x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload: await buildPayment({ requirements: r, sender: buyer.address, nonce, signer: buyer.signer }), ...(ext ? { extensions: { [BUYER_PROOF_EXTENSION]: ext } } : {}) }, paymentRequirements: r });

test('the app: /supported lists the extension; /verify and /settle sponsor only buyers who prove what the seller asks', async () => {
  const n = stand();
  const s = await serve(n);
  try {
    assert.ok((await (await fetch(`${s.base}/supported`)).json()).extensions.includes(BUYER_PROOF_EXTENSION));
    const without = await s.post('/verify', await bodyFor(adultsOnly));
    assert.deepEqual([without.isValid, without.invalidReason], [false, 'buyer_proof_required']);
    assert.match(without.invalidMessage, /sells only to buyers who prove adult/);
    const notShown = await s.post('/verify', await bodyFor({ ...adultsOnly, extra: { ...adultsOnly.extra, buyerProof: ['eu-nationality'] } }, fileFor(buyer.address)));
    assert.equal(notShown.invalidReason, 'buyer_proof_invalid');
    const ok = await s.post('/verify', await bodyFor(adultsOnly, fileFor(buyer.address)));
    assert.equal(ok.isValid, true);
    assert.deepEqual(ok.extensions[BUYER_PROOF_EXTENSION].facts, ['adult', 'eu-residence']);
    const refused = await s.post('/settle', await bodyFor(adultsOnly));
    assert.deepEqual([refused.success, refused.errorReason, n.sent.length], [false, 'buyer_proof_required', 0], 'nothing signed or sent without the proof');
    const settled = await s.post('/settle', await bodyFor(adultsOnly, fileFor(buyer.address)));
    assert.deepEqual([settled.success, settled.transaction, settled.extensions[BUYER_PROOF_EXTENSION].status], [true, 'hash1', 'verified']);
    // A seller that asks nothing: no proof needed, none reported.
    const plain = { ...adultsOnly, extra: { feePayer: sponsor.address } };
    const v = await s.post('/verify', await bodyFor(plain, null, 2n));
    assert.deepEqual([v.isValid, v.extensions], [true, undefined]);
  } finally { await s.close(); }
});

test('the demo: /demo/adult asks for an adult buyer in its 402, refuses without the proof, sells with it', async () => {
  const n = stand();
  const s = await serve(n);
  try {
    const first = await fetch(`${s.base}/demo/adult`);
    assert.equal(first.status, 402);
    const required = JSON.parse(Buffer.from(first.headers.get('payment-required'), 'base64').toString('utf8'));
    const req = required.accepts[0];
    assert.deepEqual(req.extra.buyerProof, ['adult']);
    assert.match(required.extensions[BUYER_PROOF_EXTENSION].info.make, /role=buyer/);
    // The neutral requirement: the facts, for every entry in accepts, and this proof as one accepted way to meet them.
    const neutral = required.extensions['buyer-requirements'].info;
    assert.deepEqual([neutral.facts, neutral.covers], [['adult'], 'every entry in accepts']);
    assert.deepEqual(neutral.accepted.map((a) => [a.proof, a.binding]), [[BUYER_PROOF_EXTENSION, 'payer-account']]);
    assert.equal(neutral.accepted[0].networks[0], req.network);
    const pay = async (ext) => {
      const payload = await buildPayment({ requirements: req, sender: buyer.address, nonce: 1n, signer: buyer.signer });
      const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: req, payload, ...(ext ? { extensions: { [BUYER_PROOF_EXTENSION]: ext } } : {}) })).toString('base64');
      return fetch(`${s.base}/demo/adult`, { headers: { 'payment-signature': header } });
    };
    const no = await pay(null);
    assert.equal(no.status, 402);
    assert.equal((await no.json()).error, 'buyer_proof_required', 'the code exactly (x402#4767)');
    assert.equal(n.sent.length, 0);
    const yes = await pay(fileFor(buyer.address));
    assert.equal(yes.status, 200);
    const body = await yes.json();
    assert.deepEqual([body.paid, body.buyer.status, body.buyer.facts], [true, 'verified', ['adult', 'eu-residence']]);
    assert.match(await (await fetch(`${s.base}/`)).text(), /Who pays: the buyer's proof[\s\S]*\/demo\/adult/, 'the page explains it and links the demo');
    // /demo/paid still sells to anyone.
    assert.equal((await fetch(`${s.base}/demo/paid`)).status, 402);
    const paid = JSON.parse(Buffer.from((await fetch(`${s.base}/demo/paid`)).headers.get('payment-required'), 'base64').toString('utf8'));
    assert.deepEqual([paid.accepts[0].extra.buyerProof, paid.extensions?.['buyer-requirements']], [undefined, undefined]);
  } finally { await s.close(); }
});

// x402#4767 (fa99345): every accepted entry names its verifier, and a verifier that cannot finish its checks answers
// buyer_proof_verifier_unavailable (a seller: 503 + Retry-After) and settles nothing.
test('the 402 names the verifier: each accepted entry has proof, binding and verifier (the draft schema\'s required set)', async () => {
  const s = await serve(stand());
  try {
    const required = JSON.parse(Buffer.from((await fetch(`${s.base}/demo/adult`)).headers.get('payment-required'), 'base64').toString('utf8'));
    const info = required.extensions['buyer-requirements'].info;
    assert.ok(Array.isArray(info.facts) && info.facts.length && Array.isArray(info.accepted) && info.accepted.length);
    for (const a of info.accepted) {
      for (const k of ['proof', 'binding', 'verifier']) assert.equal(typeof a[k], 'string', `${k} missing`);
      assert.ok(['seller', 'facilitator'].includes(a.verifier));
      assert.ok(['payer-account', 'origin+payer', 'payer-key', 'request'].includes(a.binding));
      if (a.binding === 'request') assert.ok(a.challenge, 'a request binding needs a challenge');
    }
    assert.equal(info.accepted[0].verifier, 'facilitator');
  } finally { await s.close(); }
});

test('a verifier that cannot finish (the node does not answer): buyer_proof_verifier_unavailable, 503 + Retry-After at the seller, nothing settled', async () => {
  const n = stand();
  const quiet = { info() {}, error() {} };
  const down = { accountInfo: async () => { throw new Error('deadline exceeded'); } };
  const buyerProof = createBuyerProofCheck({ network: TESTNET, node: down, verify: echo(), now: () => NOW });
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, log: quiet, buyerProof, demo: { payTo: seller.address, card: Buffer.from('{}') } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body) => (await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
  try {
    const v = await post('/verify', await bodyFor(adultsOnly, fileFor(buyer.address)));
    assert.deepEqual([v.isValid, v.invalidReason], [false, 'buyer_proof_verifier_unavailable']);
    assert.match(v.invalidMessage, /could not be checked right now/);
    const st = await post('/settle', await bodyFor(adultsOnly, fileFor(buyer.address)));
    assert.deepEqual([st.success, st.errorReason, n.sent.length], [false, 'buyer_proof_verifier_unavailable', 0], 'nothing signed or sent');
    // The seller (the demo): 503 with Retry-After, not a 402 asking for a new proof.
    const required = JSON.parse(Buffer.from((await fetch(`${base}/demo/adult`)).headers.get('payment-required'), 'base64').toString('utf8'));
    const req = required.accepts[0];
    const payload = await buildPayment({ requirements: req, sender: buyer.address, nonce: 1n, signer: buyer.signer });
    const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: req, payload, extensions: { [BUYER_PROOF_EXTENSION]: fileFor(buyer.address) } })).toString('base64');
    const res = await fetch(`${base}/demo/adult`, { headers: { 'payment-signature': header } });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '30');
    assert.equal(res.headers.get('payment-response'), null);
    assert.deepEqual(await res.json(), { x402Version: 2, error: 'buyer_proof_verifier_unavailable' }, 'the 503 body exactly (x402#4767)');
    assert.equal(n.sent.length, 0, 'zero settlement while the verifier is unreachable');
  } finally { await new Promise((r) => server.close(r)); }
});

test('/demo/adult-verifier-down (testnet only): a valid proof with a signed payment gets 503 + Retry-After, nothing sent', async () => {
  const n = stand();
  const s = await serve(n);
  try {
    const first = await fetch(`${s.base}/demo/adult-verifier-down`);
    assert.equal(first.status, 402);
    const required = JSON.parse(Buffer.from(first.headers.get('payment-required'), 'base64').toString('utf8'));
    const req = required.accepts[0];
    assert.deepEqual(req.extra.buyerProof, ['adult']);
    assert.equal(req.extra.prepare, undefined, 'no /prepare: the wallet would send the transfer itself');
    assert.equal(required.extensions['buyer-requirements'].info.accepted[0].verifier, 'facilitator');
    assert.match(required.resource.description, /testnet only/i);
    const pay = async (ext) => {
      const payload = await buildPayment({ requirements: req, sender: buyer.address, nonce: 1n, signer: buyer.signer });
      const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: req, payload, ...(ext ? { extensions: { [BUYER_PROOF_EXTENSION]: ext } } : {}) })).toString('base64');
      return fetch(`${s.base}/demo/adult-verifier-down`, { headers: { 'payment-signature': header } });
    };
    const no = await pay(null);
    assert.equal(no.status, 402, 'no proof: the verifier is not needed to refuse');
    assert.equal((await no.json()).error, 'buyer_proof_required', 'the code exactly (x402#4767)');
    const down = await pay(fileFor(buyer.address));
    assert.equal(down.status, 503);
    assert.equal(down.headers.get('retry-after'), '30');
    assert.equal(down.headers.get('payment-response'), null);
    assert.deepEqual(await down.json(), { x402Version: 2, error: 'buyer_proof_verifier_unavailable' }, 'the 503 body exactly (x402#4767)');
    assert.equal(n.sent.length, 0, 'zero settlement');
    // The real /demo/adult on the same instance still sells with the same proof.
    const real = JSON.parse(Buffer.from((await fetch(`${s.base}/demo/adult`)).headers.get('payment-required'), 'base64').toString('utf8'));
    const payload = await buildPayment({ requirements: real.accepts[0], sender: buyer.address, nonce: 1n, signer: buyer.signer });
    const ok = await fetch(`${s.base}/demo/adult`, { headers: { 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, resource: real.resource, accepted: real.accepts[0], payload, extensions: { [BUYER_PROOF_EXTENSION]: fileFor(buyer.address) } })).toString('base64') } });
    assert.equal(ok.status, 200);
    assert.equal(n.sent.length, 1);
  } finally { await s.close(); }
});

test('/demo/adult-verifier-down does not exist on mainnet', async () => {
  const quiet = { info() {}, error() {} };
  const n = stand();
  const buyerProof = createBuyerProofCheck({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', node: n, verify: echo(), now: () => NOW });
  const server = createApp({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, log: quiet, buyerProof, demo: { payTo: seller.address, card: Buffer.from('{}') } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(`${base}/demo/adult-verifier-down`)).status, 404);
    const normal = await fetch(`${base}/demo/adult`);
    assert.equal(normal.status, 402, 'the normal demo is unaffected');
    assert.equal((JSON.stringify(await normal.json()).match(/role=buyer&network=mainnet"/g) ?? []).length, 2, 'both places say where to make a mainnet proof');
  } finally { await new Promise((r) => server.close(r)); }
});

// --- A buyer paying on another network (v2: bound to the seller's origin and the paying address) ---------------------
import { buyerChallengeV2For, buyerRequirementsInfo, createCrossNetworkBuyerCheck, createCrossNetworkBuyerVerifier } from '../src/proof.js';

const SHOP = 'https://shop.example';
const BASE = 'eip155:84532';
const PAYER = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01';
function v2File(over = {}, { origin = SHOP, network = BASE, address = PAYER } = {}) {
  const presentation = JSON.parse(JSON.stringify(SELLER_FILE.presentation));
  presentation.presentationContext = buyerChallengeV2For('testnet', origin, network, address);
  return { type: 'concordium-x402-buyer-proof', version: 2, network: 'testnet', origin, payer: { network, address }, proves: ['adult'], challenge: presentation.presentationContext, created: '2026-11-23T12:00:00.000Z', presentation, ...over };
}
const noAccounts = () => ({ accountInfo: async () => { throw new Error('a cross-network proof must not read a Concordium account'); } });

test('the v2 challenge binds the seller origin and the paying address, not the spelling of either', () => {
  const c = buyerChallengeV2For('testnet', SHOP, BASE, PAYER);
  assert.equal(c, buyerChallengeV2For('testnet', 'https://SHOP.example/some/path?q=1', BASE, PAYER.toLowerCase()));
  assert.notEqual(c, buyerChallengeV2For('testnet', 'https://other.example', BASE, PAYER));
  assert.notEqual(c, buyerChallengeV2For('testnet', SHOP, 'eip155:8453', PAYER));
  assert.notEqual(c, buyerChallengeV2For('mainnet', SHOP, BASE, PAYER));
  assert.notEqual(c, buyerChallengeFor('testnet', PAYER));
  // Solana addresses are case-sensitive.
  const sol = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
  assert.notEqual(buyerChallengeV2For('testnet', SHOP, sol, 'AbC'), buyerChallengeV2For('testnet', SHOP, sol, 'abc'));
});

test('verified: a Base payer\'s v2 proof for this seller, with no Concordium account involved, checked once', async () => {
  const calls = [];
  const check = createCrossNetworkBuyerCheck({ network: TESTNET, origin: SHOP, node: noAccounts(), verify: echo(calls), now: () => NOW });
  const r = await check(v2File(), { network: BASE, address: PAYER.toLowerCase() }, ['adult']);
  assert.equal(r.status, 'verified', r.reason);
  assert.deepEqual(r.payer, { network: BASE, address: PAYER.toLowerCase() });
  assert.ok(r.facts.includes('adult'));
  assert.equal(r.credential, CRED.toLowerCase());
  await check(v2File(), { network: BASE, address: PAYER }, ['adult']);
  assert.equal(calls.length, 1);
});

test('refused: another seller, another address, another network, v1 files, missing facts, no payer', async () => {
  const check = createCrossNetworkBuyerCheck({ network: TESTNET, origin: SHOP, node: noAccounts(), verify: echo(), now: () => NOW });
  const payer = { network: BASE, address: PAYER };
  assert.equal((await check(null, payer, ['adult'])).status, 'missing');
  assert.match((await check(v2File({}, { origin: 'https://other.example' }), payer)).reason, /another seller/);
  assert.match((await check(v2File(), { network: BASE, address: '0x' + '11'.repeat(20) })).reason, /another network or address/);
  assert.match((await check(v2File(), { network: 'eip155:8453', address: PAYER })).reason, /another network or address/);
  assert.match((await check(fileFor(buyer.address), payer)).reason, /v2 file/);
  assert.match((await check(v2File(), payer, ['eu-nationality'])).reason, /does not show eu-nationality/);
  assert.match((await check(v2File(), null)).reason, /give the payer/);
  // A file whose labels were rewritten to another address still carries the presentation made for the first one.
  const moved = v2File({ payer: { network: BASE, address: '0x' + '22'.repeat(20) } });
  assert.match((await check(moved, { network: BASE, address: '0x' + '22'.repeat(20) })).reason, /not made for this seller and paying address/);
});

test('the neutral requirement lists the cross-network way next to the Concordium one', () => {
  const info = buyerRequirementsInfo({ facts: ['adult'], network: TESTNET, make: 'm', crossNetwork: { networks: ['eip155:84532'], origin: SHOP, make: 'm2', check: 'https://f.example/buyer-proof/check' } });
  assert.deepEqual(info.accepted.map((a) => [a.binding, a.networks[0]]), [['payer-account', TESTNET], ['origin+payer', 'eip155:84532'], ['payer-key', 'eip155:84532']]);
  assert.equal(info.accepted[2].via, 'CIS-8');
  assert.equal(buyerRequirementsInfo({ facts: ['adult'], crossNetwork: { networks: ['eip155:8453'] } }).accepted.length, 2);
});

test('POST /buyer-proof/check: the service for sellers paid on other networks', async () => {
  const crossBuyerProof = createCrossNetworkBuyerVerifier({ network: TESTNET, node: noAccounts(), verify: echo(), now: () => NOW });
  const app = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: node(), crossBuyerProof, log: { error() {} } });
  await new Promise((r) => app.listen(0, r));
  const url = `http://127.0.0.1:${app.address().port}/buyer-proof/check`;
  const post = (body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const ok = await (await post({ origin: SHOP, payer: { network: BASE, address: PAYER }, facts: ['adult'], proof: v2File() })).json();
    assert.equal(ok.status, 'verified', ok.reason);
    const other = await (await post({ origin: 'https://other.example', payer: { network: BASE, address: PAYER }, facts: ['adult'], proof: v2File() })).json();
    assert.equal(other.status, 'invalid');
    assert.equal((await post({ origin: SHOP, payer: { network: BASE, address: PAYER }, facts: ['rich'], proof: v2File() })).status, 400);
    assert.match((await (await post({ origin: 'not a url', payer: { network: BASE, address: PAYER }, proof: v2File() })).json()).reason, /give origin/);
  } finally { app.close(); }
});

// --- Binding payer-key: the payer's key bound with CIS-8 to the account whose credential made the proof -----------
import { keyAddress } from '../src/proof.js';
import { keccak_256 } from '@noble/hashes/sha3';
import bs58 from 'bs58';

// An EVM key and its address, computed independently of keyAddress (uncompressed secp256k1 X||Y; a test vector, not a key).
const EVM_KEY_HEX = '4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa385b6b1b8ead809ca67454d9683fcf2ba03456d6fe2c4abe2b07f0fbdbb2f1c1';
const EVM_ADDR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'; // viem privateKeyToAccount('0x11…11').address, lowercased
const KEY = { namespace: BASE, key_type: 'secp256k1-uncompressed', public_key_hex: EVM_KEY_HEX };
const keyFile = (key = KEY, address = EVM_ADDR) => {
  const f = v2File({}, { address });
  return { ...f, payer: { ...f.payer, key } };
};
const registry = (owner, status = 'Active', calls = []) => async (key, net) => { calls.push([key.public_key_hex, net]); return owner ? { owner, status } : null; };

test('keyAddress: the EVM address of an uncompressed secp256k1 key, the Solana address of an ed25519 key', () => {
  assert.equal(`0x${Buffer.from(keccak_256(Buffer.from(EVM_KEY_HEX, 'hex'))).subarray(-20).toString('hex')}`, EVM_ADDR);
  assert.equal(keyAddress(BASE, KEY), EVM_ADDR);
  assert.equal(keyAddress(BASE, { ...KEY, public_key_hex: `04${EVM_KEY_HEX}` }), EVM_ADDR, 'with or without the 04 prefix');
  const ed = '11'.repeat(32);
  assert.equal(keyAddress('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', { key_type: 'ed25519', public_key_hex: ed }), bs58.encode(Buffer.from(ed, 'hex')));
  assert.equal(keyAddress(BASE, { key_type: 'ed25519', public_key_hex: ed }), null, 'an ed25519 key is no EVM address');
  // Algorand and Stellar: the Stellar demo key bound on mainnet 24 Nov 2026, and Algorand's zero-key vector.
  const demo = 'b02544164c154537d90c672d519d3b71c6b3f65476f385996b7435c46aa28ad3';
  assert.equal(keyAddress('stellar:pubnet', { key_type: 'ed25519', public_key_hex: demo }), 'GCYCKRAWJQKUKN6ZBRTS2UM5HNY4NM7WKR3PHBMZNN2DLRDKUKFNGDVJ');
  assert.equal(keyAddress('algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=', { key_type: 'ed25519', public_key_hex: '00'.repeat(32) }), 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ');
  assert.equal(keyAddress(BASE, { key_type: 'secp256k1-compressed', public_key_hex: '02' + '11'.repeat(32) }), null);
});

test('payer-key: the key of the paying address, bound with CIS-8 to the account whose credential proved the facts', async () => {
  const calls = [];
  const check = createCrossNetworkBuyerCheck({ network: TESTNET, origin: SHOP, node: node(), verify: echo(), ownerOfKey: registry(buyer.address, 'Active', calls), now: () => NOW });
  const r = await check(keyFile(), { network: BASE, address: EVM_ADDR }, ['adult']);
  assert.equal(r.status, 'verified', r.reason);
  assert.deepEqual([r.binding, r.account, r.key.status], ['payer-key', buyer.address, 'bound']);
  assert.deepEqual(calls, [[EVM_KEY_HEX, 'testnet']]);
  const strict = await check(keyFile(), { network: BASE, address: EVM_ADDR }, ['adult'], { needBinding: 'payer-key' });
  assert.equal(strict.status, 'verified');
});

test('payer-key refused, origin+payer kept: no key, another address\'s key, not bound, bound to another account, unreadable', async () => {
  const payer = { network: BASE, address: EVM_ADDR };
  const make = (ownerOfKey) => createCrossNetworkBuyerCheck({ network: TESTNET, origin: SHOP, node: node(), verify: echo(), ownerOfKey, now: () => NOW });
  const plain = await make(registry(buyer.address))(v2File({}, { address: EVM_ADDR }), payer, ['adult']);
  assert.deepEqual([plain.status, plain.binding, plain.key], ['verified', 'origin+payer', undefined]);
  const wrongKey = await make(registry(buyer.address))(keyFile({ ...KEY, public_key_hex: '22'.repeat(64) }), payer, ['adult']);
  assert.deepEqual([wrongKey.status, wrongKey.binding, wrongKey.key.status], ['verified', 'origin+payer', 'invalid']);
  const unbound = await make(registry(null))(keyFile(), payer, ['adult']);
  assert.equal(unbound.key.status, 'not-bound');
  const revoked = await make(registry(buyer.address, 'Revoked'))(keyFile(), payer, ['adult']);
  assert.equal(revoked.key.status, 'not-bound');
  const other = await make(registry(stranger.address))(keyFile(), payer, ['adult']);
  assert.deepEqual([other.binding, other.key.status], ['origin+payer', 'other-account']);
  const down = await make(async () => { throw new Error('HTTP 503'); })(keyFile(), payer, ['adult']);
  assert.deepEqual([down.binding, down.key.status], ['origin+payer', 'not-read']);
  // A seller that accepts only control refuses all of these, saying why.
  const strict = await make(registry(stranger.address))(keyFile(), payer, ['adult'], { needBinding: 'payer-key' });
  assert.deepEqual([strict.status, strict.needBinding], ['invalid', 'payer-key']);
  assert.match(strict.reason, /CIS-8/);
  assert.match((await make(registry(buyer.address))(v2File({}, { address: EVM_ADDR }), payer, ['adult'], { needBinding: 'payer-key' })).reason, /names no key/);
});

test('POST /buyer-proof/check takes binding: payer-key', async () => {
  const crossBuyerProof = createCrossNetworkBuyerVerifier({ network: TESTNET, node: node(), verify: echo(), now: () => NOW });
  const app = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: node(), crossBuyerProof, log: { error() {} } });
  await new Promise((r) => app.listen(0, r));
  const url = `http://127.0.0.1:${app.address().port}/buyer-proof/check`;
  const post = (body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ origin: SHOP, payer: { network: BASE, address: EVM_ADDR }, facts: ['adult'], proof: v2File({}, { address: EVM_ADDR }), binding: 'anything' })).status, 400);
    const r = await (await post({ origin: SHOP, payer: { network: BASE, address: EVM_ADDR }, facts: ['adult'], proof: v2File({}, { address: EVM_ADDR }), binding: 'payer-key' })).json();
    assert.deepEqual([r.status, r.needBinding], ['invalid', 'payer-key']);
  } finally { app.close(); }
});
