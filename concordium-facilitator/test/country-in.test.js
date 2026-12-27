// A seller that accepts more than one tie to its countries (extra.buyerProof: [{ countryIn: [...], by: [...] }],
// src/proof.js): countryOfResidence is optional in a Concordium identity, so the wallet proves one of the attributes the
// seller names. Same stand-in verifier as residence-in.test.js: the zero-knowledge verification itself is not checked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Web3StatementBuilder, buildBasicAccountSigner } from '@concordium/web-sdk';
import { BUYER_PROOF_EXTENSION, adultBound, buyerChallengeFor, buyerChallengeV2For, buyerProofPage, createBuyerProofCheck, createCrossNetworkBuyerCheck, createProofMemory, factsOf, factsToTell, makeProofAt, notShown, requiredBuyerFacts } from '../src/proof.js';
import { createApp } from '../src/app.js';
import { buildPayment } from '../src/scheme.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const LIST = ['AT', 'CZ', 'DE', 'DK', 'ES', 'GB', 'IE', 'LU', 'RO', 'SE'];
const BY = ['countryOfResidence', 'nationality', 'idDocIssuer'];
const SHOWN = { countryOfResidence: 'residence-in', nationality: 'nationality-in', idDocIssuer: 'document-issuer-in' };
const RULE = { countryIn: LIST, by: BY };
const FACT = `country-in:${LIST};by=${BY}`;
const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK'];
const CRED = 'ab'.repeat(48);
const asks = (buyerProof) => requiredBuyerFacts({ extra: { buyerProof } });

function account(credId = null) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const verifyKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const contents = { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey } } }, ...(credId ? { credId } : {}) };
  return { address, signer: buildBasicAccountSigner(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex')), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents } } } } };
}
const buyer = account(CRED), seller = account(), sponsor = account();
const node = { accountInfo: async (a) => (a === buyer.address ? buyer.info : null) };
const presentationOf = (challenge, sets) => {
  const statement = new Web3StatementBuilder().addForIdentityCredentials([0], (b) => {
    b.addRange('dob', '18000101', adultBound('20261227'));
    for (const [attribute, codes] of Object.entries(sets)) b.addMembership(attribute, codes);
  }).getStatements()[0].statement;
  return { presentationContext: challenge, verifiableCredential: [{ issuer: 'did:ccd:testnet:idp:0', credentialSubject: { id: `did:ccd:testnet:cred:${CRED}`, statement } }], proof: { created: '2026-12-27T11:00:00.000Z' } };
};
const verify = async (vp) => ({ challenge: vp.presentationContext, credentialStatements: [vp.verifiableCredential[0].credentialSubject] });
const fileFor = (sets, over = {}) => ({ type: 'concordium-x402-buyer-proof', version: 1, network: 'testnet', account: buyer.address, proves: ['adult'], presentation: presentationOf(buyerChallengeFor('testnet', buyer.address), sets), ...over });
const checker = (over = {}) => createBuyerProofCheck({ network: TESTNET, node, verify, now: () => NOW, ...over });

test('what a seller may ask: a list, and which attributes may show it', () => {
  assert.deepEqual(asks(['adult', RULE]), ['adult', FACT]);
  assert.deepEqual(asks({ facts: [{ by: ['nationality', 'countryOfResidence', 'nationality'], countryIn: ['se', 'AT', 'AT'] }] }), ['country-in:AT,SE;by=countryOfResidence,nationality'], 'order, case and doubles make no difference');
  assert.deepEqual(asks([FACT]), [FACT], 'the spelling used in answers is accepted too');
  assert.deepEqual(asks([{ countryIn: ['AT'], by: ['nationality'] }]), ['country-in:AT;by=nationality']);
});

test('refused, never skipped: no "by", an unknown attribute, a wrong list, anything next to it', () => {
  for (const by of [undefined, null, [], 'nationality', ['residence'], ['nationality', 'sex'], ['nationality', null], [['nationality']]]) assert.equal(asks(['adult', { countryIn: LIST, by }]), null, JSON.stringify(by));
  assert.equal(asks([{ countryIn: LIST }]), null);
  assert.equal(asks([{ by: BY }]), null);
  for (const countryIn of [[], 'AT', null, ['UK'], ['EU'], ['AT', 5], ['AT;by=nationality']]) assert.equal(asks([{ countryIn, by: BY }]), null, JSON.stringify(countryIn));
  assert.equal(asks([{ ...RULE, residenceIn: ['AT'] }]), null);
  assert.equal(asks({ facts: ['adult'], countryIn: LIST, by: BY }), null);
  for (const f of ['country-in:AT', 'country-in:AT;by=', 'country-in:;by=nationality', 'country-in:AT;by=nationality;by=sex', 'nationality-in:AT', 'document-issuer-in:AT']) assert.equal(asks([f]), null, f);
});

test('refused when a wallet has nothing left to prove it with: one statement per attribute', () => {
  const by = (...a) => ({ countryIn: LIST, by: a });
  for (const list of [['eu-residence', by('countryOfResidence')], ['eu-nationality', by('nationality')], [{ residenceIn: ['AT'] }, by('countryOfResidence')], ['outside-embargo', by('countryOfResidence', 'nationality')], ['eu-residence', 'eu-nationality', by('countryOfResidence', 'nationality')], [by('nationality'), by('idDocIssuer')]]) assert.equal(asks(list), null, JSON.stringify(list));
  for (const list of [['outside-embargo', RULE], ['eu-nationality', by('nationality', 'countryOfResidence')], [{ residenceIn: ['AT'] }, by('nationality')], [RULE, RULE]]) assert.ok(asks(list), JSON.stringify(list));
});

test('one proven attribute is enough, and only one the seller named', async () => {
  for (const attribute of BY) {
    const r = await checker()(fileFor({ [attribute]: LIST }), buyer.address, ['adult', FACT]);
    assert.deepEqual([r.status, r.facts], ['verified', ['adult', FACT, `${SHOWN[attribute]}:${LIST}`].sort()], attribute);
    const others = BY.filter((a) => a !== attribute);
    const no = await checker()(fileFor({ [attribute]: LIST }), buyer.address, ['adult', `country-in:${LIST};by=${others}`]);
    assert.equal(no.status, 'invalid', `${attribute} is not what this seller accepts`);
    assert.deepEqual(no.facts, ['adult']);
    assert.match(no.reason, /does not show country-in:AT,CZ/);
    assert.ok(no.reason.includes(`&country=${LIST}&by=${others}`), no.reason);
  }
  assert.equal((await checker()(fileFor({ nationality: ['NL', 'DE'] }), buyer.address, ['adult', FACT])).status, 'invalid', 'a longer list shows nothing');
  assert.equal((await checker()(fileFor({}, { proves: ['adult', FACT] }), buyer.address, ['adult', FACT])).status, 'invalid', 'a file that only claims it');
});

test('residenceIn stays residence: nationality or a document never shows it', async () => {
  const residence = `residence-in:${LIST}`;
  for (const attribute of ['nationality', 'idDocIssuer']) assert.equal((await checker()(fileFor({ [attribute]: LIST }), buyer.address, ['adult', residence])).status, 'invalid', attribute);
  assert.deepEqual(notShown(['nationality-in:AT', 'document-issuer-in:AT', 'eu-nationality'], [residence, 'eu-residence']), [residence, 'eu-residence']);
  assert.deepEqual(notShown(['nationality-in:AT'], ['eu-nationality']), ['eu-nationality']);
  assert.deepEqual(notShown([FACT], [residence]), [residence]);
});

test('the answer never says more than was asked', async () => {
  const shorter = await checker()(fileFor({ nationality: ['DE'] }), buyer.address, ['adult', FACT]);
  assert.deepEqual([shorter.status, shorter.facts], ['verified', ['adult', FACT, `nationality-in:${LIST}`].sort()]);
  assert.doesNotMatch(JSON.stringify(shorter), /-in:DE/);
  const wrong = await checker()(fileFor({ nationality: ['NL'], idDocIssuer: ['PL'] }), buyer.address, ['adult', FACT]);
  assert.doesNotMatch(JSON.stringify(wrong), /NL|PL/);
  assert.deepEqual((await checker()(fileFor({ nationality: ['DE'], idDocIssuer: ['DE'] }), buyer.address, ['adult'])).facts, ['adult'], 'a seller that asks no country hears none');
  // The other attribute is told only when it shows this seller's list.
  assert.deepEqual((await checker()(fileFor({ nationality: ['DE'], countryOfResidence: ['US'] }), buyer.address, ['adult', FACT])).facts, ['adult', FACT, `nationality-in:${LIST}`].sort());
  // "An EU national" would rule out the other countries on a longer list.
  const wide = `country-in:${[...EU, 'GB'].sort()};by=nationality`;
  const eu = await checker()(fileFor({ nationality: EU }), buyer.address, ['adult', wide]);
  assert.deepEqual([eu.status, eu.facts], ['verified', ['adult', wide, `nationality-in:${[...EU, 'GB'].sort()}`].sort()]);
  const refused = await checker()(fileFor({ nationality: EU }), buyer.address, ['adult', FACT]);
  assert.doesNotMatch(JSON.stringify(refused), /eu-nationality/);
  assert.deepEqual(factsToTell(['adult', 'eu-nationality', 'residence-in:AT'], ['eu-nationality', `country-in:${LIST};by=countryOfResidence,nationality`]).includes('eu-nationality'), true, 'asked for by name');
});

test('only strict buyer proofs make these facts; a region code is no country', () => {
  const st = (tag, set) => [{ type: 'AttributeInSet', attributeTag: tag, set }];
  assert.deepEqual(factsOf(st('nationality', ['NL']), NOW), ['eu-nationality'], 'a seller\'s own proof reads as before');
  assert.deepEqual(factsOf(st('idDocIssuer', ['NL']), NOW), []);
  assert.deepEqual(factsOf(st('idDocIssuer', EU), NOW, { strict: true }), [`document-issuer-in:${EU}`], 'no EU fact of its own');
  assert.deepEqual(factsOf(st('idDocIssuer', ['DE-BY', 'DE']), NOW, { strict: true }), []);
  assert.deepEqual(factsOf([{ type: 'AttributeNotInSet', attributeTag: 'nationality', set: ['NL'] }], NOW, { strict: true }), []);
  assert.deepEqual(factsOf(st('sex', ['NL']), NOW, { strict: true }), []);
});

test('the page to make it, a remembered proof, and a buyer on another network', async () => {
  const page = buyerProofPage(TESTNET);
  assert.equal(makeProofAt(['adult', FACT], page), `${page}&country=${LIST}&by=${BY}`);
  assert.equal(makeProofAt(['residence-in:AT', 'country-in:DE;by=nationality'], page), `${page}&residence=AT&country=DE&by=nationality`);
  const memory = createProofMemory({ now: () => NOW });
  const check = checker({ memory });
  await check(fileFor({ nationality: LIST }, { remember: true }), buyer.address, ['adult', FACT]);
  assert.deepEqual((await check(null, buyer.address, ['adult'])).facts, ['adult']);
  const asked = await check(null, buyer.address, ['adult', FACT]);
  assert.equal(asked.status, 'missing', 'a list is never answered from memory');
  assert.ok(asked.reason.includes(makeProofAt([FACT], page)));
  const payer = { network: 'eip155:8453', address: `0x${'ab'.repeat(20)}` }, origin = 'https://shop.example';
  const cross = createCrossNetworkBuyerCheck({ network: TESTNET, origin, node, verify, now: () => NOW });
  const file = (sets) => ({ type: 'concordium-x402-buyer-proof', version: 2, network: 'testnet', origin, payer, presentation: presentationOf(buyerChallengeV2For('testnet', origin, payer.network, payer.address), sets) });
  assert.equal((await cross(file({ idDocIssuer: LIST }), payer, ['adult', FACT])).status, 'verified');
  assert.equal((await cross(file({ idDocIssuer: ['NL'] }), payer, ['adult', FACT])).status, 'invalid');
});

test('the app: /prepare signs, and /verify passes, only with one of the three; /verify and /settle check it again', async () => {
  let signed = 0, sent = 0;
  const n = { ...node, accountInfo: async (a) => (a === buyer.address ? buyer.info : a === seller.address ? seller.info : null), nextNonce: async () => 1n, balance: async () => 10n ** 9n, token: async () => null, send: async () => { sent++; return 'hash1'; }, waitFinal: async () => ({ success: true }) };
  const sponsorSigner = { ...sponsor.signer, sign: async (...a) => { signed++; return sponsor.signer.sign(...a); } };
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner, node: n, log: { info() {}, error() {} }, buyerProof: checker(), sponsorFirst: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = async (path, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
  const terms = (buyerProof) => ({ scheme: 'exact', network: TESTNET, amount: '1000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, buyerProof } });
  const prepare = (buyerProof, sets) => post('/prepare', { sender: buyer.address, paymentRequirements: terms(buyerProof), ...(sets ? { extensions: { [BUYER_PROOF_EXTENSION]: fileFor(sets) } } : {}) });
  try {
    assert.match((await prepare(['adult', RULE])).text, /buyer_proof_required/);
    assert.match((await prepare(['adult', RULE], { nationality: ['NL'] })).text, /buyer_proof_invalid/);
    assert.match((await prepare(['adult', { residenceIn: LIST }], { nationality: LIST })).text, /buyer_proof_invalid/);
    assert.match((await prepare(['adult', { countryIn: LIST }], { nationality: LIST })).text, /invalid_payment_requirements.*countryIn/);
    assert.equal(signed, 0, 'nothing signed for any of them');
    for (const attribute of BY) assert.equal((await prepare(['adult', RULE], { [attribute]: LIST })).status, 200, attribute);
    assert.equal(signed, 3);
    // The seller's own requirements stop it again when the payment itself comes in, signed and otherwise valid.
    const pay = async (path, buyerProof, sets) => {
      const requirements = terms(buyerProof);
      const payload = await buildPayment({ requirements, sender: buyer.address, nonce: 1n, signer: buyer.signer });
      return JSON.parse((await post(path, { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload, ...(sets ? { extensions: { [BUYER_PROOF_EXTENSION]: fileFor(sets) } } : {}) }, paymentRequirements: requirements })).text);
    };
    for (const [path, reason] of [['/verify', 'invalidReason'], ['/settle', 'errorReason']]) {
      assert.equal((await pay(path, ['adult', RULE]))[reason], 'buyer_proof_required', path);
      assert.equal((await pay(path, ['adult', RULE], { nationality: ['NL'] }))[reason], 'buyer_proof_invalid', path);
      assert.equal((await pay(path, ['adult', { residenceIn: LIST }], { nationality: LIST }))[reason], 'buyer_proof_invalid', path);
      assert.equal((await pay(path, ['adult', { countryIn: LIST }], { nationality: LIST }))[reason], 'invalid_payment_requirements', path);
    }
    assert.deepEqual([signed, sent], [3, 0], 'nothing signed or sent for any of them');
    const good = await pay('/verify', ['adult', RULE], { nationality: LIST });
    assert.equal(good.isValid, true, JSON.stringify(good));
    assert.deepEqual(good.extensions[BUYER_PROOF_EXTENSION].facts, ['adult', FACT, `nationality-in:${LIST}`]);
    const settled = await pay('/settle', ['adult', RULE], { nationality: LIST });
    assert.deepEqual([settled.success, sent], [true, 1], JSON.stringify(settled));
  } finally { await new Promise((r) => server.close(r)); }
});
