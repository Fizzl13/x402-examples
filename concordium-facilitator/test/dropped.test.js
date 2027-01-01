// /demo/paid-dropped (src/dropped.js, testnet only): the payment settles, the answer is lost on purpose, and the same
// payment with the same payment-identifier gets it without a second settlement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { buildPayment, transferOf } from '../src/scheme.js';
import { memoText } from '../src/sponsor-first.js';
import { createApp } from '../src/app.js';
import { createDroppedAnswers, paymentIdOf } from '../src/dropped.js';

const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27', MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const verifyKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  return { address, signer: buildBasicAccountSigner(priv), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey } } } } } } } } };
}
const buyer = account(), seller = account(), sponsor = account();
const ID = 'pay_0123456789abcdef0123', OTHER_ID = 'pay_ffffffffffffffffffff';
const un = (r) => JSON.parse(Buffer.from(r.headers.get('payment-required'), 'base64').toString());

async function serve({ network = TESTNET, final = async () => ({ success: true }) } = {}) {
  let skew = 0; // the clock of the server, ahead of ours by this
  let nonce = 1n;
  const sent = [], landed = new Map();
  const node = {
    accountInfo: async (a) => (a === buyer.address ? buyer.info : null),
    nextNonce: async () => nonce,
    balance: async () => 10n ** 9n,
    token: async () => null,
    checkTransfer: async () => null,
    send: async (tx) => { sent.push(tx); nonce += 1n; return `hash${sent.length}`; },
    waitFinal: final,
    outcome: async (hash) => landed.get(hash) ?? null,
  };
  const server = createApp({ now: () => Date.now() + skew, network, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node, log: { info() {}, error() {} }, demo: { payTo: seller.address, card: Buffer.from('{}') } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = `${base}/demo/paid-dropped`;
  return {
    base, url, node, sent, landed,
    later: () => { skew += 2001; },
    required: async () => un(await fetch(url)),
    pay: (payload, id = ID, required = {}) => fetch(url, { headers: { 'payment-signature': Buffer.from(JSON.stringify({ x402Version: 2, resource: required.resource, accepted: required.accepts?.[0], payload, ...(id ? { extensions: { 'payment-identifier': { info: { required: true, id } } } } : {}) })).toString('base64') } }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
const signed = async (s) => { const q = await s.required(); return buildPayment({ requirements: q.accepts[0], sender: buyer.address, nonce: 1n, signer: buyer.signer }); };

test('settled, dropped, and the same payment and id get the answer; settled once', async () => {
  const s = await serve();
  try {
    const q = await s.required();
    assert.equal(q.extensions['payment-identifier'].info.required, true);
    assert.match(q.resource.description, /testnet only/);
    assert.match(q.accepts[0].extra.prepare, /\/prepare$/);
    const payload = await signed(s);
    await assert.rejects(s.pay(payload), /fetch failed/, 'no answer at all');
    assert.equal(s.sent.length, 1, 'but the payment settled');
    await assert.rejects(s.pay(payload), /fetch failed/, 'sent again at once, as some clients and proxies do unasked: lost too');
    s.later();
    for (let i = 0; i < 2; i++) {
      const r = await s.pay(payload);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.deepEqual([j.paid, j.recovered, j.transaction, j.payer], [true, true, 'hash1', buyer.address]);
      const receipt = JSON.parse(Buffer.from(r.headers.get('payment-response'), 'base64').toString());
      assert.deepEqual([receipt.success, receipt.transaction], [true, 'hash1']);
    }
    assert.equal(s.sent.length, 1, 'nothing settled again');
    const stranger = await s.pay(payload, OTHER_ID);
    assert.equal(stranger.status, 402, 'the same payment with another id is not a retry');
  } finally { await s.close(); }
});

test('another payment with the same id: 409 before it settles, and it still works with an id of its own', async () => {
  let go; const landed = new Promise((r) => { go = r; });
  const s = await serve({ final: () => landed });
  try {
    const first = await signed(s);
    const again = await buildPayment({ requirements: (await s.required()).accepts[0], sender: buyer.address, nonce: 2n, signer: buyer.signer });
    const refused = async (r) => {
      const j = await r.json();
      assert.deepEqual([r.status, j.error, r.headers.get('payment-response')], [409, 'payment_identifier_conflict', null]);
      assert.doesNotMatch(JSON.stringify(j), /hash1|paid/, 'nothing of the other purchase');
    };
    const lost = s.pay(first).then(() => 'answered', () => 'dropped');
    while (!s.sent.length) await new Promise((r) => setTimeout(r, 5));
    await refused(await s.pay(again)); // while the first is still settling
    go({ success: true });
    assert.equal(await lost, 'dropped');
    await refused(await s.pay(again)); // just after it
    s.later();
    await refused(await s.pay(again));
    const sentAlready = { submittedTransaction: { hash: 'ab'.repeat(32), ticket: 'A'.repeat(32) } };
    assert.match((await (await s.pay(sentAlready)).clone().json()).message, /on chain already: send it with a new id within 3 minutes/);
    await refused(await s.pay(sentAlready));
    assert.equal(s.sent.length, 1, 'settled once');
    assert.equal((await (await s.pay(first)).json()).transaction, 'hash1', 'the first payment still gets its answer');
    await assert.rejects(s.pay(again, OTHER_ID));
    s.later();
    assert.equal((await (await s.pay(again, OTHER_ID)).json()).transaction, 'hash2');
    assert.equal(s.sent.length, 2);
  } finally { await s.close(); }
});

test('settling broke off after the payment was sent: the same id with a new payment does not pay a second time', async () => {
  let broken = true;
  const s = await serve({ final: async () => { if (broken) throw new Error('node went quiet'); return { success: true }; } });
  try {
    const first = await signed(s);
    const again = await buildPayment({ requirements: (await s.required()).accepts[0], sender: buyer.address, nonce: 2n, signer: buyer.signer });
    assert.equal((await s.pay(first)).status, 500);
    assert.equal(s.sent.length, 1, 'on chain all the same');
    broken = false;
    assert.equal((await s.pay(again)).status, 409);
    assert.equal((await s.pay(first)).status, 402, 'the payment itself may be tried again: its nonce is used');
    assert.equal((await s.pay(again)).status, 409, 'and the id stays with it');
    assert.equal(s.sent.length, 1);
  } finally { await s.close(); }
});

test('a payment without a usable id is refused and nothing is settled; the same payment then works with one', async () => {
  const s = await serve();
  try {
    const payload = await signed(s);
    for (const id of [null, 'short', 'has spaces in it, long enough', 'x'.repeat(129)]) {
      const r = await s.pay(payload, id);
      assert.equal(r.status, 400, String(id));
      assert.equal((await r.json()).error, 'payment_identifier_required');
    }
    assert.equal(s.sent.length, 0);
    await assert.rejects(s.pay(payload));
    s.later();
    assert.equal((await s.pay(payload)).status, 200);
  } finally { await s.close(); }
});

test('a retry while the first is still settling waits for it', async () => {
  let go; const landed = new Promise((r) => { go = r; });
  const s = await serve({ final: () => landed });
  try {
    const payload = await signed(s);
    const first = s.pay(payload).then(() => 'answered', () => 'dropped');
    while (!s.sent.length) await new Promise((r) => setTimeout(r, 5));
    const retry = s.pay(payload);
    await new Promise((r) => setTimeout(r, 30));
    go({ success: true });
    assert.equal(await first, 'dropped');
    assert.equal((await retry).status, 200);
    assert.equal(s.sent.length, 1);
  } finally { await s.close(); }
});

test('a payment that is refused gets its 402 at once and is not kept', async () => {
  const s = await serve();
  try {
    const q = await s.required();
    const cheap = await buildPayment({ requirements: { ...q.accepts[0], amount: '1' }, sender: buyer.address, nonce: 1n, signer: buyer.signer });
    for (let i = 0; i < 2; i++) {
      const r = await s.pay(cheap);
      assert.equal(r.status, 402);
      assert.match((await r.json()).error, /amount/);
    }
    assert.equal(s.sent.length, 0);
  } finally { await s.close(); }
});

test('the sponsor-first payment too: its hash and ticket pay once, the answer is dropped, then given', async () => {
  const s = await serve();
  try {
    const q = await s.required();
    const p = await (await fetch(`${s.base}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentRequirements: q.accepts[0], sender: buyer.address, resource: q.resource.url }) })).json();
    const tx = await Transaction.sign(Transaction.signableFromJSON(p.transaction), buyer.signer);
    const hash = 'ab'.repeat(32);
    s.landed.set(hash, { finalized: true, success: true, sender: buyer.address, sponsor: sponsor.address, time: Date.now(), transfers: [{ ...transferOf(tx), memo: memoText(Buffer.from(tx.payload.memo.data).toString('hex')) }] });
    const payload = { submittedTransaction: { hash, ticket: p.ticket, resource: q.resource.url } };
    await assert.rejects(s.pay(payload));
    s.later();
    const r = await s.pay(payload);
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal((await r.json()).transaction, hash);
    const written = { submittedTransaction: { ticket: p.ticket, hash: hash.toUpperCase() } };
    assert.equal((await s.pay(written)).status, 200, 'the same payment, written another way');
    const stranger = { submittedTransaction: { ...payload.submittedTransaction, ticket: 'A'.repeat(32) } };
    assert.equal((await s.pay(stranger, OTHER_ID)).status, 402, 'the public hash with a made-up ticket');
    assert.equal((await s.pay(stranger)).status, 409, 'with the id too: not that payment');
  } finally { await s.close(); }
});

test('requests that pay nothing can not push out a paid answer', async () => {
  const s = await serve();
  try {
    const payload = await signed(s);
    await assert.rejects(s.pay(payload));
    const d = createDroppedAnswers({ max: 3 });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await d.take(ID, { paid: 1 }, async () => ({ status: 200 }));
    const slow = d.take(OTHER_ID, { paid: 2 }, async () => { await wait(20); return { status: 200, slow: true }; });
    await Promise.all(Array.from({ length: 20 }, (_, i) => d.take(`${ID}_${i}`, { fake: i }, async () => { await wait(10); return { status: 402 }; })));
    const waited = d.take(OTHER_ID, { paid: 2 }, async () => ({ status: 200, again: true }));
    assert.deepEqual(await waited, { answer: { status: 200, slow: true }, drop: false }, 'still running: waits for it');
    await slow;
    assert.equal(d.size(), 2);
    const fakes = await Promise.all(Array.from({ length: 40 }, (_, i) => s.pay({ submittedTransaction: { hash: String(i).padStart(64, '0'), ticket: 'A'.repeat(32) } }, OTHER_ID)));
    assert.ok(fakes.every((r) => r.status === 402));
    s.later();
    assert.equal((await s.pay(payload)).status, 200);
  } finally { await s.close(); }
});

test('it does not exist on mainnet', async () => {
  const s = await serve({ network: MAINNET });
  try {
    assert.equal((await fetch(s.url)).status, 404);
    assert.equal((await fetch(`${s.base}/demo/paid`)).status, 402);
  } finally { await s.close(); }
});

test('the kept answers: forgotten after a while, at most max, and a settle that threw can be tried again', async () => {
  let t = 0, runs = 0;
  const d = createDroppedAnswers({ keepMs: 100, dropMs: 10, max: 2, now: () => t });
  const ok = async () => ({ status: 200, n: ++runs });
  const one = { status: 200, n: 1 };
  assert.deepEqual(await d.take(ID, { a: 1 }, ok), { answer: one, drop: true });
  assert.deepEqual(await d.take(ID, { a: 1 }, ok), { answer: one, drop: true }, 'at once: dropped again');
  t = 10;
  assert.deepEqual(await d.take(ID, { a: 1 }, ok), { answer: one, drop: false });
  assert.deepEqual(await d.take(ID, { a: 2 }, ok), { conflict: true }, 'the id belongs to the first payment');
  t = 100;
  assert.deepEqual(await d.take(ID, { a: 1 }, ok), { answer: { status: 200, n: 2 }, drop: true }, 'forgotten');
  await d.take('id2', { a: 2 }, ok); await d.take('id3', { a: 3 }, ok);
  assert.equal(d.size(), 2);
  await assert.rejects(d.take('id4', { a: 4 }, async () => { throw new Error('node down'); }), /node down/);
  assert.deepEqual(await d.take('id4', { a: 5 }, ok), { conflict: true }, 'the id stays with that payment');
  assert.equal((await d.take('id4', { a: 4 }, async () => ({ status: 402 }))).answer.status, 402);
  assert.deepEqual(await d.take('id4', { a: 5 }, ok), { conflict: true });
  assert.equal((await d.take('id4', { a: 4 }, ok)).answer.status, 200, 'which can be tried again');
  await assert.rejects(d.take('id9', { a: 9 }, async () => { throw new Error('node down'); }));
  t += 100;
  assert.equal((await d.take('id9', { a: 10 }, ok)).answer.status, 200, 'until it is forgotten');
  assert.equal((await d.take('id5', { a: 6 }, async () => ({ status: 402 }))).answer.status, 402);
  assert.equal((await d.take('id5', { a: 7 }, ok)).answer.status, 200, 'a refusal is not kept, and frees the id');
  assert.equal(paymentIdOf({ extensions: { 'payment-identifier': { info: { id: ['x'.repeat(20)] } } } }), null);
});

test('the chain cannot be read: 503, and the id stays with that payment', async () => {
  const s = await serve();
  try {
    const payload = await signed(s);
    const { accountInfo } = s.node;
    s.node.accountInfo = async () => { throw Object.assign(new Error('down'), { unavailable: true }); };
    const down = await s.pay(payload);
    assert.deepEqual([down.status, down.headers.get('retry-after'), (await down.json()).error], [503, '30', 'node_unavailable']);
    s.node.accountInfo = accountInfo;
    const other = await buildPayment({ requirements: (await s.required()).accepts[0], sender: buyer.address, nonce: 1n, signer: buyer.signer, now: Date.now() + 3000 });
    assert.equal((await s.pay(other)).status, 409, 'a newly signed payment could be a second one');
    await assert.rejects(s.pay(payload), /fetch failed/, 'the same one settles (and loses its answer, as this route does)');
    assert.equal(s.sent.length, 1);
  } finally { await s.close(); }
});
