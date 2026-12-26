// A seller's own list of countries (extra.buyerProof: ["adult", { residenceIn: [...] }], src/proof.js): the paying
// account's owner proves "I live in one of these", and nothing is signed for anyone else. The proof's statements are
// built by Concordium's SDK, as x402 Doctor's page does; a stand-in verifier echoes them, so the zero-knowledge
// verification itself is not what these tests check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Web3StatementBuilder, buildBasicAccountSigner } from '@concordium/web-sdk';
import { BUYER_PROOF_EXTENSION, adultBound, askedFacts, buyerChallengeFor, buyerChallengeV2For, buyerProofPage, createBuyerProofCheck, createCrossNetworkBuyerCheck, createProofMemory, factsToTell, makeProofAt, notShown, requiredBuyerFacts } from '../src/proof.js';
import { createApp } from '../src/app.js';
import { page as overview } from '../src/page.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW = Date.parse('2026-12-26T12:00:00Z');
const LIST = ['AT', 'CZ', 'DE', 'DK', 'ES', 'GB', 'IE', 'LU', 'RO', 'SE'];
const FACT = `residence-in:${LIST}`;
const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK'];
const asks = (buyerProof) => requiredBuyerFacts({ extra: { buyerProof } });
const CRED = 'ab'.repeat(48);

function account(credId = null) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const verifyKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const contents = { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey } } }, ...(credId ? { credId } : {}) };
  return { address, signer: buildBasicAccountSigner(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex')), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents } } } } };
}
const buyer = account(CRED), seller = account(), sponsor = account();
const node = { accountInfo: async (a) => (a === buyer.address ? buyer.info : null) };
// What a wallet is asked for an adult living in one of `countries`, by the SDK's own builder.
const statementFor = (countries) => new Web3StatementBuilder().addForIdentityCredentials([0], (b) => {
  b.addRange('dob', '18000101', adultBound('20261226'));
  if (countries) b.addMembership('countryOfResidence', countries);
}).getStatements()[0].statement;
const presentationOf = (challenge, statement) => ({ presentationContext: challenge, verifiableCredential: [{ issuer: 'did:ccd:testnet:idp:0', credentialSubject: { id: `did:ccd:testnet:cred:${CRED}`, statement } }], proof: { created: '2026-12-26T11:00:00.000Z' } });
const verify = async (vp) => ({ challenge: vp.presentationContext, credentialStatements: [vp.verifiableCredential[0].credentialSubject] });
const fileFor = (countries, over = {}) => ({ type: 'concordium-x402-buyer-proof', version: 1, network: 'testnet', account: buyer.address, proves: ['adult', ...(countries ? [`residence-in:${[...countries].sort()}`] : [])], presentation: presentationOf(buyerChallengeFor('testnet', buyer.address), statementFor(countries)), ...over });
const checker = (over = {}) => createBuyerProofCheck({ network: TESTNET, node, verify, now: () => NOW, ...over });

test('what a seller may ask: a list of countries, in one spelling', () => {
  assert.deepEqual(asks(['adult', { residenceIn: LIST }]), ['adult', FACT]);
  assert.deepEqual(asks({ facts: [{ residenceIn: ['se', 'AT', 'AT'] }] }), ['residence-in:AT,SE'], 'order, case and doubles make no difference');
  assert.deepEqual(asks(['residence-in:SE,AT']), ['residence-in:AT,SE'], 'the spelling used in answers is accepted too');
});

test('a list that can\'t be meant or can\'t be proven is refused, never skipped', () => {
  for (const residenceIn of [[], 'AT', null, ['UK'], ['EU'], ['ß'], ['A1'], ['Austria'], ['AT', ''], ['AT', 5], ['AT,DE'], [['AT']], { 0: 'AT' }]) assert.equal(asks(['adult', { residenceIn }]), null, JSON.stringify(residenceIn));
  assert.equal(asks(['adult', { residenceIn: ['AT'], nationalityIn: ['AT'] }]), null, 'an unknown rule next to it');
  assert.equal(asks({ facts: ['adult'], residenceIn: ['AT'] }), null, 'a list in the wrong place is not left out');
  for (const other of ['eu-residence', 'outside-embargo', { residenceIn: ['DE'] }]) assert.equal(asks([other, { residenceIn: ['AT'] }]), null, 'a wallet proves one thing about the country of residence');
  assert.deepEqual(asks([{ residenceIn: ['AT'] }, { residenceIn: ['at'] }]), ['residence-in:AT'], 'the same list twice is one');
  assert.equal(askedFacts('adult'), null);
  assert.deepEqual(askedFacts([]), []);
  // The SDK builds no two statements about one attribute: that is why.
  assert.throws(() => new Web3StatementBuilder().addForIdentityCredentials([0], (b) => { b.addMembership('countryOfResidence', ['AT']); b.addNonMembership('countryOfResidence', ['CU']); }), /Only 1 statement/);
});

test('shown: the same list or a shorter one, and the EU only for a list with all of it', () => {
  assert.deepEqual(notShown(['adult', FACT], ['adult', FACT]), []);
  assert.deepEqual(notShown(['residence-in:AT,DE'], [FACT]), []);
  assert.deepEqual(notShown(['residence-in:AT,NL'], [FACT]), [FACT], 'someone from NL could have made this proof');
  assert.deepEqual(notShown(['eu-residence'], [FACT]), [FACT]);
  assert.deepEqual(notShown(['eu-residence'], [`residence-in:${[...EU, 'GB'].sort()}`]), []);
  assert.deepEqual(notShown(['residence-in:AT'], ['eu-residence']), ['eu-residence']);
  assert.deepEqual(notShown(null, [FACT]), [FACT]);
});

test('verified: the buyer lives in one of the countries; the answer never says more than was asked', async () => {
  const same = await checker()(fileFor(LIST), buyer.address, ['adult', FACT]);
  assert.deepEqual([same.status, same.facts], ['verified', ['adult', FACT]]);
  const shorter = await checker()(fileFor(['DE']), buyer.address, ['adult', FACT]);
  assert.deepEqual([shorter.status, shorter.facts], ['verified', ['adult', FACT]]);
  assert.doesNotMatch(JSON.stringify(shorter), /residence-in:DE/, 'a proof for one country is not passed on');
  // "Lives in the EU" would rule out the other countries on a longer list.
  const wide = `residence-in:${[...EU, 'CH', 'GB', 'NO'].sort()}`;
  const eu = await checker()(fileFor(EU), buyer.address, ['adult', wide]);
  assert.deepEqual([eu.status, eu.facts], ['verified', ['adult', wide]]);
  const euRefused = await checker()(fileFor(EU), buyer.address, ['adult', FACT]);
  assert.equal(euRefused.status, 'invalid');
  assert.doesNotMatch(JSON.stringify(euRefused), /eu-residence/);
  const adultOnly = await checker()(fileFor(['DE']), buyer.address, ['adult']);
  assert.deepEqual(adultOnly.facts, ['adult'], 'a seller that asks no country hears none');
  assert.deepEqual(factsToTell(['adult', 'eu-residence'], ['adult']), ['adult', 'eu-residence'], 'the facts there were before are told as before');
});

test('refused: another list, no list, and a file that only claims it', async () => {
  const wrong = await checker()(fileFor(['NL', 'DE']), buyer.address, ['adult', FACT]);
  assert.equal(wrong.status, 'invalid');
  assert.match(wrong.reason, /does not show residence-in:AT,CZ/);
  assert.ok(wrong.reason.includes(`&residence=${LIST}`), 'the answer says where to make the right one');
  assert.doesNotMatch(JSON.stringify(wrong), /NL/, 'and not which list the other proof was for');
  assert.equal((await checker()(fileFor(null, { proves: ['adult', FACT] }), buyer.address, ['adult', FACT])).status, 'invalid');
  const none = await checker()(null, buyer.address, ['adult', FACT]);
  assert.equal(none.status, 'missing');
  assert.ok(none.reason.includes(makeProofAt([FACT], buyerProofPage(TESTNET))));
});

test('the link to the proof page names the network the proof has to be for', async () => {
  const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', page = 'https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer';
  assert.deepEqual([buyerProofPage(TESTNET), buyerProofPage(MAINNET)], [page, `${page}&network=mainnet`], 'the page itself starts on testnet');
  for (const network of [TESTNET, MAINNET]) {
    const on = network === MAINNET ? 'mainnet' : 'testnet', at = buyerProofPage(network);
    const check = createBuyerProofCheck({ network, node, verify, now: () => NOW });
    const proof = (countries) => fileFor(countries, { network: on, presentation: presentationOf(buyerChallengeFor(on, buyer.address), statementFor(countries)) });
    const none = await check(null, buyer.address, ['adult', FACT]), wrong = await check(proof(['NL']), buyer.address, ['adult', FACT]);
    assert.deepEqual([none.status, wrong.status], ['missing', 'invalid']);
    for (const r of [none, wrong]) assert.ok(r.reason.includes(`${at}&residence=${LIST}`), r.reason);
    const cross = await createCrossNetworkBuyerCheck({ network, origin: 'https://shop.example', node, verify, now: () => NOW })(null, { network: 'eip155:8453', address: `0x${'1'.repeat(40)}` }, ['adult']);
    assert.ok(cross.reason.includes(`${at}&pay=other`), cross.reason);
    const payer = { network: 'eip155:8453', address: `0x${'1'.repeat(40)}` }, origin = 'https://shop.example';
    const other = { type: 'concordium-x402-buyer-proof', version: 2, network: on, origin, payer, presentation: presentationOf(buyerChallengeV2For(on, origin, payer.network, payer.address), statementFor(['NL'])) };
    const elsewhere = await createCrossNetworkBuyerCheck({ network, origin, node, verify, now: () => NOW })(other, payer, [FACT]);
    assert.ok(elsewhere.reason.includes(`does not show`) && elsewhere.reason.includes(`${at}&pay=other&residence=${LIST}`), elsewhere.reason);
    const html = overview({ network, sponsor: sponsor.address, buyerProof: true }), links = html.match(/https:\/\/x402-doctor\.fizzl\.eu\/concordium-proof\.html[^"]*/g);
    assert.deepEqual(links.map((l) => /network=mainnet/.test(l)), links.map(() => on === 'mainnet'), links.join(' '));
    assert.ok(links.includes(at.replace('&', '&amp;')));
  }
});

test('a remembered proof never answers for a list of countries, only for the other facts', async () => {
  const memory = createProofMemory({ now: () => NOW });
  const check = checker({ memory });
  await check(fileFor(['DE', 'AT'], { remember: true }), buyer.address, ['adult', 'residence-in:AT,DE']);
  const again = await check(null, buyer.address, ['adult']);
  assert.deepEqual([again.status, again.via, again.facts], ['verified', 'remembered', ['adult']]);
  // Anyone can ask about an account they name: from memory, every list gets the same answer.
  const answers = [];
  for (const list of [FACT, 'residence-in:AT,DE', 'residence-in:SE']) { const r = await check(null, buyer.address, ['adult', list]); answers.push(r.status); assert.ok(!('facts' in r)); }
  assert.deepEqual(answers, ['missing', 'missing', 'missing']);
  await check(fileFor(['DE'], { remember: true, proves: 'adult' }), buyer.address, ['adult']);
  assert.equal((await check(null, buyer.address, ['adult'])).status, 'missing', 'a file whose proves is no list breaks nothing');
});

test('an owner\'s approval covers a list of countries when the owner\'s proof shows it, and tells no more', async () => {
  let n1 = 0;
  const seen = [];
  const approval = async (_file, _p) => { const who = await checker()(fileFor(['AT', 'DE']), buyer.address, ['adult'], { allFacts: true }); seen.push(who.facts); return { status: 'verified', via: 'approval', owner: buyer.address, facts: who.facts }; };
  const n = { ...node, accountInfo: async (a) => (a === seller.address ? seller.info : buyer.info), nextNonce: async () => 1n, balance: async () => 10n ** 9n, token: async () => null };
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, log: { info() {}, error() {} }, buyerProof: checker(), approval, sponsorFirst: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const prepare = async (buyerProof) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sender: buyer.address, ticket: `${'t'.repeat(30)}${10 + n1++}`, paymentRequirements: { scheme: 'exact', network: TESTNET, amount: '1000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, buyerProof } }, extensions: { 'agent-os-decision-receipt': { receipt: {}, ownerProof: {} } } }) }); return { status: r.status, text: await r.text() }; };
  try {
    const ok = await prepare(['adult', { residenceIn: LIST }]);
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(seen[0], ['adult', 'residence-in:AT,DE'], 'as proven, for the app to cut down');
    assert.doesNotMatch(ok.text, /residence-in:AT,DE/);
    assert.match(ok.text, new RegExp(FACT));
    assert.doesNotMatch((await prepare(['adult'])).text, /residence-in/);
    assert.match((await prepare(['adult', { residenceIn: ['SE'] }])).text, /buyer_proof_required/);
  } finally { await new Promise((r) => server.close(r)); }
});

test('a refused owner\'s proof doesn\'t tell where the owner lives', async () => {
  for (const countries of [['DE'], EU]) {
    const file = fileFor(countries, { proves: undefined });
    const subject = file.presentation.verifiableCredential[0].credentialSubject;
    subject.statement = subject.statement.filter((x) => x.attributeTag !== 'dob');
    const r = await checker()(file, buyer.address, ['adult'], { allFacts: true });
    assert.equal(r.status, 'invalid');
    assert.match(r.reason, /does not show adult$/);
    assert.doesNotMatch(JSON.stringify(r), /residence/);
  }
});

test('a buyer paying on another network proves it the same way', async () => {
  const payer = { network: 'eip155:8453', address: `0x${'ab'.repeat(20)}` };
  const check = createCrossNetworkBuyerCheck({ network: TESTNET, origin: 'https://shop.example', node, verify, now: () => NOW });
  const file = (c) => ({ type: 'concordium-x402-buyer-proof', version: 2, network: 'testnet', origin: 'https://shop.example', payer, presentation: presentationOf(buyerChallengeV2For('testnet', 'https://shop.example', payer.network, payer.address), statementFor(c)) });
  assert.deepEqual((await check(file(LIST), payer, ['adult', FACT])).facts, ['adult', FACT]);
  const no = await check(file(['NL']), payer, [FACT]);
  assert.equal(no.status, 'invalid');
  assert.doesNotMatch(JSON.stringify(no), /NL/);
  assert.ok((await check(null, payer, [FACT])).reason.includes('&pay=other&residence=AT'));
});

test('the app: /prepare signs nothing for a buyer who doesn\'t prove it, and a payment for one who does', async () => {
  const quiet = { info() {}, error() {} };
  const n = { ...node, accountInfo: async (a) => (a === buyer.address ? buyer.info : a === seller.address ? seller.info : null), nextNonce: async () => 1n, balance: async () => 10n ** 9n, token: async () => null, send: async () => { throw new Error('nothing may be sent here'); } };
  let signed = 0;
  const sponsorSigner = { ...sponsor.signer, sign: async (...a) => { signed++; return sponsor.signer.sign(...a); } };
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner, node: n, log: quiet, buyerProof: checker(), crossBuyerProof: async (_o, _p, _payer, facts) => ({ status: 'verified', facts }), sponsorFirst: true });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = async (path, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const prepare = (buyerProof, file) => post('/prepare', { sender: buyer.address, paymentRequirements: { scheme: 'exact', network: TESTNET, amount: '1000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, buyerProof } }, ...(file ? { extensions: { [BUYER_PROOF_EXTENSION]: file } } : {}) });
  const ask = ['adult', { residenceIn: LIST }];
  try {
    const none = await prepare(ask);
    assert.match(JSON.stringify(none.body), /buyer_proof_required/);
    assert.ok(JSON.stringify(none.body).includes(`residence=${LIST}`), JSON.stringify(none.body));
    assert.match(JSON.stringify((await prepare(ask, fileFor(['NL']))).body), /buyer_proof_invalid/);
    const bad = await prepare(['adult', { residenceIn: ['UK'] }], fileFor(LIST));
    assert.match(JSON.stringify(bad.body), /invalid_payment_requirements.*GB, not UK/);
    assert.equal(signed, 0, 'nothing signed for any of them');
    const ok = await prepare(ask, fileFor(LIST));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.transaction);
    assert.equal(signed, 1);
    assert.deepEqual((await post('/buyer-proof/check', { origin: 'https://shop.example', facts: ask })).body.facts, ['adult', FACT]);
    assert.equal((await post('/buyer-proof/check', { origin: 'https://shop.example', facts: [{ residenceIn: [] }] })).status, 400);
  } finally { await new Promise((r) => server.close(r)); }
});
