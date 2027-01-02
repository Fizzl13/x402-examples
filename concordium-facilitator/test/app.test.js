// The facilitator's HTTP routes (src/app.js) with a stand-in node: /supported names the sponsor, /verify and /settle
// take x402 v2 bodies, sellers outside the list and the daily limit are refused, and nothing is submitted twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { buildPayment } from '../src/scheme.js';
import { createApp } from '../src/app.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  return { address, signer: buildBasicAccountSigner(priv), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } } } } };
}
const buyer = account(), seller = account(), sponsor = account(), other = account();
const quiet = { info() {}, error() {} };
function stand(overrides = {}) {
  let nonce = 1n;
  const sent = [];
  return {
    sent,
    accountInfo: async (a) => (a === buyer.address ? buyer.info : null),
    nextNonce: async () => nonce,
    balance: async () => 10n ** 9n,
    token: async () => null,
    send: async (tx) => { sent.push(tx); nonce += 1n; return `hash${sent.length}`; },
    waitFinal: async () => ({ success: true }),
    ...overrides,
  };
}
async function serve(opts) {
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body) => (await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {})).json();
  return { base, call, close: () => new Promise((r) => server.close(r)) };
}
const req = (over = {}) => ({ scheme: 'exact', network: TESTNET, amount: '10000', asset: 'CCD', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address }, ...over });
const body = async (r, nonce = 1n) => ({ x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload: await buildPayment({ requirements: r, sender: buyer.address, nonce, signer: buyer.signer }) }, paymentRequirements: r });

// A payment with post-quantum signatures can be larger than the 16 KB that Node takes for all headers together.
test('a payment header of 40 KB is taken, one of 80 KB is not', async () => {
  const s = await serve({ node: stand() });
  const ask = (size) => fetch(`${s.base}/health`, { headers: { 'payment-signature': 'A'.repeat(size) } }).then((r) => r.status);
  const got = [await ask(40_000), await ask(80_000)];
  await s.close();
  assert.deepEqual(got, [200, 431]);
});

test('/supported names the network and the sponsor; /health answers', async () => {
  const s = await serve({ node: stand() });
  const sup = await s.call('/supported');
  try {
    assert.deepEqual(sup.kinds, [{ x402Version: 2, scheme: 'exact', network: TESTNET, extra: { feePayer: sponsor.address, prepare: `${s.base.replace('http:', 'https:')}/prepare` } }]);
    assert.equal((await s.call('/health')).ok, true);
  } finally { await s.close(); }
});

test('GET / is a page with the network, the sponsor and how to use it', async () => {
  const s = await serve({ node: stand() });
  try {
    const res = await fetch(`${s.base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /Concordium testnet/);
    assert.ok(html.includes(sponsor.address));
    assert.ok(html.includes('&quot;feePayer&quot;'), 'the 402 example names the fee payer');
    const again = await fetch(`${s.base}/facilitator`);
    assert.equal(again.status, 200, 'the same page at /facilitator, for a host whose root shows Checkout');
    assert.match(await again.text(), /Concordium testnet/);
    assert.match(html, /\/settle/);
    assert.ok(html.includes(new URL(s.base).host), 'shows its own host as the facilitator URL');
    assert.equal((await s.call('/health')).settled_today, 0);
  } finally { await s.close(); }
});

test('/verify then /settle: valid, settled once, the same payment again is refused (used nonce)', async () => {
  const node = stand();
  const s = await serve({ node });
  const b = await body(req());
  assert.deepEqual(await s.call('/verify', b), { isValid: true, payer: buyer.address });
  const first = await s.call('/settle', b);
  assert.deepEqual([first.success, first.transaction, first.payer], [true, 'hash1', buyer.address]);
  const again = await s.call('/settle', b);
  assert.equal(again.success, false);
  assert.match(again.errorMessage, /nonce/);
  assert.equal(node.sent.length, 1);
  await s.close();
});

// Agent OS v2.4.0's evaluateFacilitatorCapFallback (packages/concordium-commerce/src/facilitator-registry.ts), the
// part that decides from a refused settlement whether a sponsorship cap was hit, and whether the seller can prepay:
// our refusals must read as caps there, not as broken payments.
function agentOsCap(httpStatus, body) {
  const lower = JSON.stringify(body).toLowerCase();
  const isCap = httpStatus === 429 || ['cap', 'quota', 'daily limit', 'sponsor_cap_exceeded', 'prepay'].some((w) => lower.includes(w));
  return !isCap ? 'none' : ['seller', 'prepay', 'deposit'].some((w) => lower.includes(w)) ? 'seller-prepaid-fees' : 'self-hosted';
}

test('only listed sellers are sponsored, other networks are refused, and the daily limit holds', async () => {
  const s = await serve({ node: stand(), sellers: [seller.address], dailyLimit: 1 });
  assert.equal((await s.call('/verify', await body(req({ payTo: other.address })))).invalidReason, 'seller_not_sponsored');
  assert.equal((await s.call('/verify', await body(req({ network: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb' })))).invalidReason, 'invalid_network');
  assert.equal((await s.call('/settle', await body(req()))).success, true);
  const capped = await s.call('/settle', await body(req(), 2n));
  assert.equal(capped.errorReason, 'facilitator_daily_limit');
  assert.match(capped.errorMessage, /daily limit of 1 sponsored payments \(its sponsorship cap\) is reached/);
  assert.equal(agentOsCap(200, capped), 'self-hosted', 'reads as a cap in Agent OS');
  await s.close();
});

test('a transaction that does not parse is invalid, an unknown route a 404', async () => {
  const s = await serve({ node: stand() });
  const bad = await s.call('/verify', { paymentPayload: { payload: { transaction: 'x' } }, paymentRequirements: req() });
  assert.equal(bad.isValid, false);
  assert.equal((await s.call('/nope')).error, 'not found');
  await s.close();
});

test('identity: report mode adds what Concordium says about the seller; agent mode sponsors only verified agents', async () => {
  const id = (outcome) => ({ check: async ({ payTo }) => ({ outcome, agent: { outcome: outcome === 'verified-agent' ? 'verified-wallet' : 'mismatch', reason: 'payTo is not the agent\'s registered wallet' }, payTo }) });
  const report = await serve({ node: stand(), identity: id('identity-backed'), identityMode: 'report' });
  const v = await report.call('/verify', await body(req()));
  assert.equal(v.isValid, true);
  assert.equal(v.extensions['concordium-identity'].outcome, 'identity-backed');
  await report.close();

  const node = stand();
  const strict = await serve({ node, identity: id('identity-backed'), identityMode: 'agent' });
  const refused = await strict.call('/verify', await body(req()));
  assert.deepEqual([refused.isValid, refused.invalidReason], [false, 'seller_identity_not_verified']);
  const notSettled = await strict.call('/settle', await body(req()));
  assert.deepEqual([notSettled.success, notSettled.errorReason], [false, 'seller_identity_not_verified']);
  assert.equal(node.sent.length, 0, 'nothing sponsored');
  await strict.close();

  const verified = await serve({ node: stand(), identity: id('verified-agent'), identityMode: 'agent' });
  const s = await verified.call('/settle', await body(req()));
  assert.equal(s.success, true);
  assert.equal(s.extensions['concordium-identity'].outcome, 'verified-agent');
  await verified.close();

  const off = await serve({ node: stand(), identity: id('identity-backed'), identityMode: 'off' });
  assert.equal((await off.call('/verify', await body(req()))).extensions, undefined);
  await off.close();
});

test('identity: proof mode sponsors only sellers with a verified zero-knowledge proof', async () => {
  const id = (proof) => ({ check: async () => ({ outcome: 'identity-backed', ...(proof ? { proof } : {}) }) });
  const node = stand();
  const none = await serve({ node, identity: id(null), identityMode: 'proof' });
  const refused = await none.call('/verify', await body(req()));
  assert.deepEqual([refused.isValid, refused.invalidReason], [false, 'seller_identity_not_verified']);
  assert.match(refused.invalidMessage, /concordium-proof\.json: none served/);
  const bad = await serve({ node, identity: id({ status: 'invalid', reason: 'the proof is tied to another payTo' }), identityMode: 'proof' });
  assert.match((await bad.call('/settle', await body(req()))).errorMessage, /another payTo/);
  assert.equal(node.sent.length, 0, 'nothing sponsored');
  await none.close(); await bad.close();

  const proven = await serve({ node: stand(), identity: id({ status: 'verified', facts: ['adult', 'eu-residence'] }), identityMode: 'proof' });
  const s = await proven.call('/settle', await body(req()));
  assert.equal(s.success, true);
  assert.deepEqual(s.extensions['concordium-identity'].proof.facts, ['adult', 'eu-residence']);
  await proven.close();
});

test('demo seller: its card byte for byte, a 402 with the facilitator as fee payer, then paid and settled', async () => {
  const card = Buffer.from('{"name":"demo — seller"}');
  const node = stand();
  const s = await serve({ node, demo: { payTo: seller.address, card }, identity: { check: async () => ({ outcome: 'verified-agent' }) } });
  const got = await fetch(`${s.base}/.well-known/agent-card.json`);
  assert.equal(got.headers.get('access-control-allow-origin'), '*', 'a pin page on another origin can read and hash it');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), card);
  const first = await fetch(`${s.base}/demo/paid`);
  assert.equal(first.status, 402);
  const required = JSON.parse(Buffer.from(first.headers.get('payment-required'), 'base64').toString());
  const r = required.accepts[0];
  assert.deepEqual([r.payTo, r.extra.feePayer, r.amount, r.asset], [seller.address, sponsor.address, '1000', 'CCD']);
  assert.match(required.resource.url, /\/demo\/paid$/);
  const payload = await buildPayment({ requirements: r, sender: buyer.address, nonce: 1n, signer: buyer.signer });
  const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: r, payload })).toString('base64');
  const paid = await fetch(`${s.base}/demo/paid`, { headers: { 'payment-signature': header } });
  assert.equal(paid.status, 200);
  const answer = await paid.json();
  assert.deepEqual([answer.paid, answer.transaction, answer.identity.outcome], [true, 'hash1', 'verified-agent']);
  const receipt = JSON.parse(Buffer.from(paid.headers.get('payment-response'), 'base64').toString());
  assert.equal(receipt.success, true);
  assert.equal(node.sent.length, 1);
  const again = await fetch(`${s.base}/demo/paid`, { headers: { 'payment-signature': header } });
  assert.equal(again.status, 402, 'the same payment again: its nonce is used');
  await s.close();
});

test('buyerDailyLimit: one buyer account can not use up the daily limit for everyone', async () => {
  const node = stand();
  const s = await serve({ node, buyerDailyLimit: 1 });
  try {
    assert.equal((await s.call('/settle', await body(req()))).success, true);
    const second = await s.call('/settle', await body(req(), 2n));
    assert.equal(second.errorReason, 'buyer_daily_limit');
    assert.match(second.errorMessage, /daily limit per buyer reached/);
    assert.equal(agentOsCap(200, second), 'self-hosted', 'reads as a cap in Agent OS');
    assert.equal(node.sent.length, 1, 'nothing submitted for the refused payment');
  } finally { await s.close(); }
});

test('fee credit: a seller not on the list is sponsored while it has credit, refused with how to top up after', async () => {
  let ok = true; const counted = [];
  const feeCredit = { freePerDay: 3, standing: async (payTo) => ({ payTo, ok }), take: async (p) => { if (ok) counted.push(p); return { ok, release() { counted.pop(); } }; } };
  const s = await serve({ node: stand(), sellers: [seller.address], feeCredit });
  try {
    assert.equal((await s.call('/verify', await body(req({ payTo: other.address })))).isValid, true);
    assert.equal((await s.call('/settle', await body(req({ payTo: other.address })))).success, true);
    assert.deepEqual(counted, [other.address]);
    await s.call('/settle', await body(req(), 2n));
    assert.deepEqual(counted, [other.address], 'a listed seller is not counted');
    ok = false;
    const v = await s.call('/verify', await body(req({ payTo: other.address }), 3n));
    assert.equal(v.invalidReason, 'seller_fee_credit_needed');
    assert.match(v.invalidMessage, new RegExp(`send CCD from the payTo account to the sponsor ${sponsor.address}`));
    assert.equal(agentOsCap(200, v), 'seller-prepaid-fees', 'Agent OS points the seller to prepay (feesUrl)');
    const st = await s.call('/settle', await body(req({ payTo: other.address }), 3n));
    assert.equal(st.errorReason, 'seller_fee_credit_needed');
    assert.equal(agentOsCap(200, st), 'seller-prepaid-fees');
    assert.equal((await s.call('/verify', await body(req(), 3n))).isValid, true, 'a listed seller needs no credit');
    assert.equal((await s.call(`/fees?payTo=${seller.address}`)).listed, true);
    const short = await s.call(`/fees?payTo=${other.address}`);
    assert.equal(short.ok, false);
    assert.match(short.how, /^free daily sponsorship cap reached for this seller: 3 sponsored payments a day are free/);
    ok = true;
    assert.match((await s.call(`/fees?payTo=${other.address}`)).how, /^3 sponsored payments a day are free/, 'no "cap reached" while the next payment is sponsored');
    assert.match(await (await fetch(`${s.base}/`)).text(), /Who pays the fees/);
  } finally { await s.close(); }
});

test('payments at the same moment can not pass the day limit, the buyer limit or the fee credit together', async () => {
  const buyers = Array.from({ length: 6 }, account);
  const accountInfo = async (a) => buyers.find((b) => b.address === a)?.info ?? null;
  const bodyOf = async (b, r) => ({ x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload: await buildPayment({ requirements: r, sender: b.address, nonce: 1n, signer: b.signer }) }, paymentRequirements: r });
  const slow = (over = {}) => stand({ accountInfo, nextNonce: async () => 1n, waitFinal: async () => { await new Promise((r) => setTimeout(r, 40)); return { success: true }; }, ...over });
  const all = async (s, list) => Promise.all((await Promise.all(list.map((b) => bodyOf(b, req())))).map((b) => s.call('/settle', b)));
  const reasons = (out) => out.map((o) => (o.success ? 'ok' : o.errorReason)).sort();

  let node = slow();
  let s = await serve({ node, dailyLimit: 2 });
  try {
    assert.deepEqual(reasons(await all(s, buyers)), [...Array(4).fill('facilitator_daily_limit'), 'ok', 'ok']);
    assert.equal(node.sent.length, 2);
    assert.equal((await s.call('/health')).settled_today, 2);
  } finally { await s.close(); }

  let left = 3;
  const feeCredit = { freePerDay: 3, standing: async (payTo) => ({ payTo, ok: left > 0 }), take: async () => { if (!left) return { ok: false }; left -= 1; await new Promise((r) => setTimeout(r, 20)); return { ok: true, release() { left += 1; } }; } };
  node = slow();
  s = await serve({ node, sellers: [other.address], feeCredit });
  try {
    assert.deepEqual(reasons(await all(s, buyers)), ['ok', 'ok', 'ok', ...Array(3).fill('seller_fee_credit_needed')]);
    assert.equal(node.sent.length, 3);
  } finally { await s.close(); }

  // One buyer, under two aliases of its account: the limit is the account's. What is refused takes no credit.
  left = 5;
  node = slow({ accountInfo: async () => buyers[0].info });
  s = await serve({ node, sellers: [other.address], feeCredit, buyerDailyLimit: 1 });
  try {
    const alias = AccountAddress.toBase58(AccountAddress.getAlias(AccountAddress.fromBase58(buyers[0].address), 77));
    assert.deepEqual(reasons(await all(s, [buyers[0], { ...buyers[0], address: alias }])), ['buyer_daily_limit', 'ok']);
    assert.deepEqual([left, node.sent.length], [4, 1]);
  } finally { await s.close(); }

  // Given back after midnight: it was counted yesterday, so today's count stays.
  let clock = Date.parse('2026-12-20T23:59:59Z');
  node = slow({ send: async () => { clock += 5000; await s.call('/health'); throw new Error('the node is down'); } });
  s = await serve({ node, dailyLimit: 5, now: () => clock });
  try {
    const r = req();
    const payload = await buildPayment({ requirements: r, sender: buyers[0].address, nonce: 1n, signer: buyers[0].signer, now: clock });
    await s.call('/settle', { x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload }, paymentRequirements: r });
    assert.ok(clock > Date.parse('2026-12-21T00:00:00Z'));
    assert.equal((await s.call('/health')).settled_today, 0);
  } finally { await s.close(); }

  // Nothing was sent: the slot is given back, in the day count and in the seller's credit.
  left = 1;
  let broken = true;
  node = slow();
  const send = node.send;
  node.send = async (tx) => { if (broken) throw new Error('the node is down'); return send(tx); };
  s = await serve({ node, sellers: [other.address], feeCredit, dailyLimit: 1 });
  try {
    await s.call('/settle', await bodyOf(buyers[0], req()));
    assert.deepEqual([left, (await s.call('/health')).settled_today], [1, 0]);
    broken = false;
    assert.equal((await s.call('/settle', await bodyOf(buyers[0], req()))).success, true);
    assert.deepEqual([left, (await s.call('/health')).settled_today], [0, 1]);
  } finally { await s.close(); }
});

// What node.js throws when the node gives no answer.
const down = async () => { throw Object.assign(new Error('the Concordium node could not be asked: 14 UNAVAILABLE'), { unavailable: true }); };
for (const ask of ['accountInfo', 'accountExists', 'nextNonce', 'balance']) {
  test(`a node that doesn't answer ${ask}: node_unavailable, nothing sent, and the same payment works afterwards`, async () => {
    const node = stand({ accountExists: async () => true });
    const answers = node[ask];
    node[ask] = down;
    const s = await serve({ node, dailyLimit: 1 });
    try {
      const b = await body(req());
      const v = await s.call('/verify', b);
      assert.equal(v.isValid, false);
      assert.equal(v.invalidReason, 'node_unavailable');
      assert.match(v.invalidMessage, /this request signed and sent nothing: send this same payment again in a minute\. If an earlier request with it got no answer, it may have paid/);
      const first = await s.call('/settle', b);
      assert.deepEqual([first.success, first.errorReason, first.transaction], [false, 'node_unavailable', '']);
      assert.equal(node.sent.length, 0);
      assert.equal((await s.call('/health')).settled_today, 0, 'no place of the day is used');
      node[ask] = answers;
      assert.equal((await s.call('/settle', b)).success, true);
      assert.equal(node.sent.length, 1);
    } finally { await s.close(); }
  });
}

test('another error of the node is not called node_unavailable', async () => {
  const s = await serve({ node: stand({ nextNonce: async () => { throw new Error('something else'); } }) });
  try { assert.deepEqual(await s.call('/verify', await body(req())), { error: 'facilitator error' }); } finally { await s.close(); }
});

test('/demo/paid answers 503 with Retry-After when the node is silent, not a 402 for a second payment', async () => {
  const node = stand({ accountInfo: down });
  const s = await serve({ node, demo: { payTo: seller.address } });
  try {
    const offer = await (await fetch(`${s.base}/demo/paid`)).json();
    const r = offer.accepts[0];
    const { paymentPayload } = await body(r);
    const pay = () => fetch(`${s.base}/demo/paid`, { headers: { 'payment-signature': Buffer.from(JSON.stringify(paymentPayload)).toString('base64') } });
    const res = await pay();
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '30');
    assert.equal((await res.json()).error, 'node_unavailable');
    node.accountInfo = async () => buyer.info;
    assert.equal((await pay()).status, 200);
  } finally { await s.close(); }
});
