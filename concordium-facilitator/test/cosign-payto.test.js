// Co-signed payments (extra.coSignAbove: above an amount the paying account must need 2+ signatures, Concordium's
// account threshold) and GET /payto (can a seller's payTo be paid in each token, given allow and deny lists), against
// stand-in nodes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, buildAccountSigner, buildBasicAccountSigner } from '@concordium/web-sdk';
import { buildPayment, verifyPayment, settlePayment, checkRequirements, coSignRule, signaturesNeeded } from '../src/scheme.js';
import { payToStanding, createPayToCheck } from '../src/payto.js';
import { createApp } from '../src/app.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const NOW = Date.UTC(2026, 10, 24, 20, 0, 0);
const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'), pub: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') };
};
const cred = (pub) => ({ value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } });
// One key, or two credentials (an agent's and its owner's) of which both must sign: account threshold 2.
function account({ coSigned = false } = {}) {
  const a = keyPair(), b = keyPair();
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const info = { accountAddress: AccountAddress.fromBase58(address), accountThreshold: coSigned ? 2 : 1, accountCredentials: coSigned ? { 0: cred(a.pub), 1: cred(b.pub) } : { 0: cred(a.pub) } };
  return { address, info, signer: coSigned ? buildAccountSigner({ 0: { 0: a.priv }, 1: { 0: b.priv } }) : buildBasicAccountSigner(a.priv), agentOnly: buildBasicAccountSigner(a.priv) };
}
const agent = account(), pair = account({ coSigned: true }), seller = account(), sponsor = account();
const node = () => {
  const sent = [];
  return {
    sent,
    accountInfo: async (x) => [agent, pair, seller, sponsor].find((y) => y.address === x)?.info ?? null,
    nextNonce: async () => 3n,
    balance: async () => 10n ** 12n,
    token: async () => null,
    send: async (tx) => { sent.push(tx); return `hash${sent.length}`; },
    waitFinal: async () => ({ success: true }),
  };
};
const req = (amount, over = {}) => ({ scheme: 'exact', network: TESTNET, amount, asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, coSignAbove: '50000000' }, ...over });
const pay = (r, from, signer = from.signer) => buildPayment({ requirements: r, sender: from.address, nonce: 3n, signer, signatures: from === pair ? 2 : 1, now: NOW });

test('coSignRule: only above the amount, and only for an account that needs one signature', () => {
  assert.equal(coSignRule(req('50000000'), 50_000_000n, agent.info), null, 'at the amount: fine');
  assert.match(coSignRule(req('50000001'), 50_000_001n, agent.info), /co-signed payment.*this one needs 1/);
  assert.equal(coSignRule(req('90000000'), 90_000_000n, pair.info), null);
  assert.equal(coSignRule(req('90000000', { extra: { feePayer: sponsor.address } }), 90_000_000n, agent.info), null, 'no rule: no check');
  assert.equal(checkRequirements(req('1', { extra: { feePayer: sponsor.address, coSignAbove: 'lots' } }), sponsor.address), 'invalid_payment_requirements');
  assert.equal(signaturesNeeded(agent.info), 1);
  assert.equal(signaturesNeeded(pair.info), 2);
});

test('a large payment from a 2-of-2 account verifies and settles as co-signed; from the agent alone it is refused', async () => {
  const big = req('90000000');
  const solo = await verifyPayment({ requirements: big, payload: await pay(big, agent), sponsor: sponsor.address, node: node(), now: NOW });
  assert.equal(solo.isValid, false);
  assert.match(solo.detail, /above 50000000 .*co-signed/);

  const ok = await verifyPayment({ requirements: big, payload: await pay(big, pair), sponsor: sponsor.address, node: node(), now: NOW });
  assert.equal(ok.isValid, true, ok.detail);
  assert.deepEqual(ok.signers, { threshold: 2, credentials: 2 });
  const n = node();
  const s = await settlePayment({ requirements: big, payload: await pay(big, pair), sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: n, now: NOW });
  assert.equal(s.success, true);
  assert.deepEqual(s.coSigned, { threshold: 2, credentials: 2 });
  assert.equal(n.sent.length, 1);

  // One of the two keys alone can't make a 2-of-2 payment: the signature check fails before anything is signed.
  const half = await verifyPayment({ requirements: big, payload: await pay(big, pair, pair.agentOnly), sponsor: sponsor.address, node: node(), now: NOW });
  assert.equal(half.invalidReason, 'invalid_exact_signature');

  // Small payments are the agent's own.
  const small = req('1000000');
  const mine = await settlePayment({ requirements: small, payload: await pay(small, agent), sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: node(), now: NOW });
  assert.equal(mine.success, true);
  assert.equal(mine.coSigned, undefined);
});

test('a token\'s list refusal says whose side it is', async () => {
  const r = req('1000', { asset: 'EURR', extra: { feePayer: sponsor.address } });
  const tokenNode = (who) => ({ ...node(), token: async () => ({ decimals: 6 }), checkTransfer: async () => `Transfering funds from or to the account specified is currently not allowed (${who}) because of the allow/deny list.` });
  const payload = await buildPayment({ requirements: r, sender: agent.address, nonce: 3n, signer: agent.signer, token: { decimals: 6 }, now: NOW });
  const toSeller = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: tokenNode(seller.address), now: NOW });
  assert.match(toSeller.detail, /the seller's payTo may not receive EURR/);
  const fromBuyer = await verifyPayment({ requirements: r, payload, sponsor: sponsor.address, node: tokenNode(agent.address), now: NOW });
  assert.match(fromBuyer.detail, /the buyer's account may not send EURR/);
});

test('payToStanding: paused, deny list, allow list', () => {
  const rules = [
    { asset: 'USDR', allowList: false, denyList: true, paused: false },
    { asset: 'eUSD', allowList: true, denyList: true, paused: false },
    { asset: 'eEUR', allowList: true, denyList: true, paused: false },
    { asset: 'OLD', allowList: false, denyList: false, paused: true },
    { asset: 't-USDC', allowList: false, denyList: false, paused: false },
  ];
  const out = payToStanding(rules, { USDR: { denyList: true }, eEUR: { allowList: true } });
  assert.deepEqual(out.map((x) => [x.asset, x.can_receive]), [['USDR', false], ['eUSD', false], ['eEUR', true], ['OLD', false], ['t-USDC', true]]);
  assert.match(out[0].why, /deny list/);
  assert.match(out[1].why, /allow list and payTo is not on it/);
  assert.match(out[3].why, /paused/);
});

test('GET /payto: per token, from the chain; 404 for an unknown account; tokens read once per ten minutes', async () => {
  let reads = 0;
  const chain = {
    ...node(),
    tokenList: async () => { reads += 1; return ['USDR', 'eUSD']; },
    tokenRules: async (id) => (id === 'USDR' ? { allowList: false, denyList: true, paused: false } : { allowList: true, denyList: true, paused: false }),
    listMembership: async (a) => (a === seller.address ? { USDR: { allowList: false, denyList: false } } : null),
  };
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node: chain, payToCheck: createPayToCheck({ node: chain }), log: { info() {}, error() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/payto?payTo=${seller.address}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.tokens.map((x) => [x.asset, x.can_receive]), [['USDR', true], ['eUSD', false]]);
    assert.equal(body.ccd.can_receive, true);
    assert.equal((await fetch(`${base}/payto?payTo=${agent.address}`)).status, 404);
    assert.equal((await fetch(`${base}/payto?payTo=nope`)).status, 400);
    assert.equal(reads, 1, 'the token list is cached');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('/prepare (sponsor first) builds a co-signed account\'s transfer for all its signatures', async () => {
  const { preparePayment } = await import('../src/sponsor-first.js');
  const { Transaction } = await import('@concordium/web-sdk');
  const r = req('90000000');
  const p = await preparePayment({ requirements: r, sender: pair.address, sponsor: sponsor.address, sponsorSigner: sponsor.signer, nonce: 3n, signatures: signaturesNeeded(pair.info), now: NOW });
  const tx = Transaction.signableFromJSON(p.transaction);
  assert.equal(tx.header.numSignatures, 2n);
  const signed = await Transaction.sign(tx, pair.signer);
  assert.equal(await Transaction.verifySignature(signed, signed.signatures.sender, pair.info), true, 'both keys signed what /prepare built');
});
