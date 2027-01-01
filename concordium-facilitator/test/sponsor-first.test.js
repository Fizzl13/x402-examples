// The sponsor-first flow (src/sponsor-first.js, POST /prepare): the facilitator signs a memo-tagged transfer as
// sponsor, the buyer's wallet signs and sends it, and the seller is paid with { submittedTransaction: { hash, ticket } },
// checked on chain: sponsored by this facilitator, the right transfer, the ticket matching the memo, fresh, used once.
import { createFeeCredit } from '../src/fees.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, CcdAmount, DataBlob, SequenceNumber, Transaction, TransactionExpiry, buildBasicAccountSigner } from '@concordium/web-sdk';
import { CborMemo, TokenAmount, TokenId, parseTokenUpdatePayload } from '@concordium/web-sdk/plt';
import { createApp } from '../src/app.js';
import { transferOf } from '../src/scheme.js';
import { memoFor, memoText, preparePayment, verifySubmitted } from '../src/sponsor-first.js';
import { outcomeOf } from '../src/node.js';
import { cborText } from '../src/memo-line.js';
import { receiptMemo, receiptOf, checkReceipt, canonicalReceipt, refundMemo, checkRefund } from '../src/receipt.js';

const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';
const NOW = Date.UTC(2026, 10, 7, 12, 0, 0);
function account() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const address = AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  return { address, signer: buildBasicAccountSigner(priv), info: { accountAddress: AccountAddress.fromBase58(address), accountThreshold: 1, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: pub } } } } } } } } };
}
const buyer = account(), seller = account(), sponsor = account(), other = account();
const quiet = { info() {}, error() {} };
const req = (over = {}) => ({ scheme: 'exact', network: MAINNET, amount: '50000', asset: 'USDR', payTo: seller.address, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address, decimals: 6 }, ...over });

// A stand-in chain: what the buyer's wallet sends lands, finalized, at time `landedAt`, as the node would report it.
function chain({ landedAt = NOW } = {}) {
  const landed = new Map();
  return {
    landed,
    accountInfo: async (a) => (a === buyer.address ? buyer.info : null),
    nextNonce: async () => 4n,
    balance: async () => 10n ** 9n,
    token: async (id) => (id === 'USDR' ? { decimals: 6, paused: false } : null),
    checkTransfer: async () => null,
    // The wallet: sign the sponsored transaction as sender, "send" it, return its hash.
    async walletSends(json, { sponsorOf = sponsor.address } = {}) {
      const tx = await Transaction.sign(Transaction.signableFromJSON(json), buyer.signer);
      const t = transferOf(tx);
      const memo = tx.payload.memo ? memoText(Buffer.from(tx.payload.memo.data).toString('hex')) : memoText(parseTokenUpdatePayload(tx.payload).operations[0].transfer.memo);
      const hash = randomBytes(32).toString('hex');
      landed.set(hash, { finalized: true, success: true, sender: AccountAddress.toBase58(tx.header.sender), sponsor: sponsorOf, time: landedAt, transfers: [{ ...t, memo }] });
      return { hash, tx };
    },
    outcome: async (hash) => landed.get(hash) ?? null,
  };
}
async function serve(opts) {
  const server = createApp({ network: MAINNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, log: quiet, now: () => NOW, publicUrl: 'https://ccd.example', ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body) => { const res = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: res.status, ...(await res.json()) }; };
  return { base, call, close: () => new Promise((r) => server.close(r)) };
}
const x402 = (r, payload, extensions) => ({ x402Version: 2, paymentPayload: { x402Version: 2, accepted: r, payload, ...(extensions ? { extensions } : {}) }, paymentRequirements: r });

test('prepare, the wallet sends, the seller is paid once with the hash and the ticket', async () => {
  const node = chain();
  const s = await serve({ node, sellers: [seller.address] });
  try {
    assert.equal((await s.call('/supported')).kinds[0].extra.prepare, 'https://ccd.example/prepare');
    const r = req();
    const p = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address });
    assert.equal(p.status, 200, JSON.stringify(p));
    assert.match(p.ticket, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(p.memo, receiptMemo(p.receipt), 'the memo is the receipt\'s hash');
    assert.deepEqual(p.receipt, receiptOf({ network: MAINNET, asset: 'USDR', amount: '50000', payTo: seller.address, resource: null, ticket: p.ticket }));
    const parsed = Transaction.signableFromJSON(p.transaction);
    assert.equal(AccountAddress.toBase58(parsed.header.sponsor.account), sponsor.address);
    assert.ok(await Transaction.verifySignature(parsed, parsed.signatures.sponsor, sponsor.info), 'signed by the sponsor');
    assert.equal(parsed.header.nonce.value, 4n);
    assert.ok(Number(parsed.header.expiry.expiryEpochSeconds) <= NOW / 1000 + 120);
    const { hash } = await node.walletSends(p.transaction);
    const payload = { submittedTransaction: { hash, ticket: p.ticket } };
    const v = await s.call('/verify', x402(r, payload));
    assert.deepEqual([v.isValid, v.payer], [true, buyer.address], JSON.stringify(v));
    const st = await s.call('/settle', x402(r, payload));
    assert.deepEqual([st.success, st.transaction, st.payer], [true, hash, buyer.address], JSON.stringify(st));
    const again = await s.call('/settle', x402(r, payload));
    assert.equal(again.success, false, 'one transaction pays for one request');
    assert.match(again.errorMessage, /already paid/);
    assert.equal((await s.call('/verify', x402(r, payload))).isValid, false);
  } finally { await s.close(); }
});

test('a transaction this facilitator sent itself pays for one request too: it can not come back as a submitted one, or be refunded', async () => {
  const r = req({ asset: 'CCD', extra: { feePayer: sponsor.address } }), ticket = 'a-ticket-the-buyer-chose-itself';
  // The buyer signs the spec's transaction, with the memo of a ticket in it.
  const signed = async (nonce) => {
    const tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(50000n), toAddress: AccountAddress.fromBase58(seller.address) }, new DataBlob(cborText(memoFor(ticket))))
      .addMetadata({ sender: AccountAddress.fromBase58(buyer.address), nonce: SequenceNumber.create(nonce), expiry: TransactionExpiry.fromEpochSeconds(BigInt(clock.t / 1000 + 100)) })
      .addSponsor(AccountAddress.fromBase58(sponsor.address)).build();
    return JSON.parse(JSON.stringify(Transaction.toJSON(await Transaction.sign(tx, buyer.signer)), (_, v) => (typeof v === 'bigint' ? Number(v) : v)));
  };
  const node = chain(), clock = { t: NOW - 600_000 };
  let sent = null, reply, final, slow, done;
  Object.assign(node, {
    async send(tx) {
      const hash = sent = randomBytes(32).toString('hex');
      node.landed.set(hash, { finalized: true, success: true, sender: buyer.address, sponsor: sponsor.address, time: clock.t, transfers: [{ ...transferOf(tx), memo: memoText(Buffer.from(tx.payload.memo.data).toString('hex')) }] });
      await reply;
      return hash;
    },
    waitFinal: async (hash) => { await final; if (slow) node.landed.get(hash).time = clock.t += 200_000; return { success: true }; },
  });
  const secret = 'refund-secret-0123456789abcdef';
  const refund = { account: seller.address, signer: seller.signer, secret, maxMicro: 10n ** 9n, perDay: 10 };
  const s = await serve({ node, now: () => clock.t, sellers: [seller.address], refund });
  clock.t = NOW;
  const settle = async (nonce) => s.call('/settle', x402(r, { signedTransaction: await signed(nonce) }));
  // Until the node has it; a /settle that ended before that says why.
  const onChain = async (first) => { while (!sent) await Promise.race([new Promise((ok) => setTimeout(ok, 2)), first.then((a) => assert.ok(sent, JSON.stringify(a)))]); };
  const later = () => new Promise((ok) => { done = ok; });
  const back = async (hash) => (await fetch(`${s.base}/refund/send`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` }, body: JSON.stringify({ paymentRequirements: r, paymentPayload: { x402Version: 2, accepted: r, payload: { submittedTransaction: { hash, ticket } } } }) })).json();
  try {
    for (const when of ['while it is not known to be final yet', 'after it paid', 'after it took minutes to land']) {
      sent = done = null;
      final = when.startsWith('while') ? later() : null;
      slow = when.endsWith('land');
      const first = settle(4n);
      await (done ? onChain(first) : first);
      if (when.endsWith('land')) clock.t += 100_000; // longer ago than a hash is kept, but it landed not long ago
      const submitted = { submittedTransaction: { hash: sent, ticket } };
      assert.equal((await verifySubmitted({ requirements: r, payload: submitted, sponsor: sponsor.address, node, now: clock.t })).isValid, true, 'on chain it is a good one');
      assert.match((await s.call('/verify', x402(r, submitted))).invalidMessage ?? '', /already paid/, when);
      const again = await s.call('/settle', x402(r, submitted));
      assert.deepEqual([again.success, /already paid/.test(again.errorMessage)], [false, true], when);
      const sentBack = await back(sent);
      assert.deepEqual([sentBack.refunded, /already paid/.test(sentBack.error)], [false, true], when);
      done?.();
      assert.deepEqual([(await first).success, (await first).transaction], [true, sent], when);
    }
    final = slow = null;
    const pays = async (hash) => (await s.call('/settle', x402(r, { submittedTransaction: { hash, ticket } }))).success, refunds = async (hash) => (await back(hash)).refunded;
    // The node's answer takes long, and the transaction is used in the meantime: that one counts, also without an outcome.
    for (const [use, lost] of [[pays, false], [refunds, false], [pays, true]]) {
      sent = null;
      reply = later();
      const first = settle(4n);
      await onChain(first);
      const used = use(sent);
      await (use === pays ? used : new Promise((ok) => setTimeout(ok, 50))); // the refund goes to the same node
      const hash = sent;
      if (lost) { final = Promise.reject(new Error('not final yet')); final.catch(() => {}); }
      done();
      const said = await first;
      assert.deepEqual([await used, said.status, said.success ?? false, /already paid/.test(said.errorMessage)], [true, lost ? 500 : 200, false, !lost]);
      final = null;
      if (use === pays) assert.equal(await pays(hash), false);
    }
    // No outcome in time: the request got no answer, so the transaction can still pay for one, or be refunded.
    reply = null;
    for (const use of [pays, refunds]) {
      sent = null;
      final = Promise.reject(new Error('not final yet'));
      final.catch(() => {});
      assert.equal((await settle(4n)).status, 500);
      final = null;
      const hash = sent;
      assert.deepEqual([await use(hash), await pays(hash)], [true, false]);
    }
  } finally { done?.(); await s.close(); }
});

test('the public hash alone buys nothing: a wrong ticket, another sponsor, another amount or seller, an old one', async () => {
  const node = chain();
  const r = req();
  const p = await preparePayment({ requirements: r, sender: buyer.address, sponsor: sponsor.address, sponsorSigner: sponsor.signer, nonce: 4n, token: { decimals: 6 }, now: NOW });
  const { hash } = await node.walletSends(p.transaction);
  const check = (payload, over = {}) => verifySubmitted({ requirements: over.r ?? r, payload, sponsor: sponsor.address, node, now: over.now ?? NOW });
  assert.equal((await check({ submittedTransaction: { hash, ticket: p.ticket } })).isValid, true);
  const why = async (payload, over) => { const v = await check(payload, over); assert.equal(v.isValid, false); return `${v.invalidReason}: ${v.detail ?? ''}`; };
  assert.match(await why({ submittedTransaction: { hash, ticket: 'x'.repeat(32) } }), /ticket does not match/);
  assert.match(await why({ submittedTransaction: { hash } }), /needs the transaction hash and the ticket/);
  assert.match(await why({ submittedTransaction: { hash: 'ab'.repeat(32), ticket: p.ticket } }), /does not know/);
  assert.match(await why({ submittedTransaction: { hash, ticket: p.ticket } }, { r: req({ amount: '60000' }) }), /amount_mismatch/);
  assert.match(await why({ submittedTransaction: { hash, ticket: p.ticket } }, { r: req({ payTo: other.address }) }), /recipient_mismatch/);
  assert.match(await why({ submittedTransaction: { hash, ticket: p.ticket } }, { r: req({ asset: 'EURR' }) }), /asset_mismatch/);
  assert.match(await why({ submittedTransaction: { hash, ticket: p.ticket } }, { now: NOW + 11 * 60_000 }), /too old/);
  assert.equal((await check({ submittedTransaction: { hash, ticket: p.ticket } }, { now: NOW + 170_000 })).isValid, true, 'under three minutes');
  assert.match(await why({ submittedTransaction: { hash, ticket: p.ticket } }, { now: NOW + 190_000 }), /too old/);
  const restarted = await verifySubmitted({ requirements: r, payload: { submittedTransaction: { hash, ticket: p.ticket } }, sponsor: sponsor.address, node, now: NOW, notBefore: NOW + 1 });
  assert.match(restarted.detail, /landed before this facilitator started/, 'a restart forgets the used set, so older ones are refused');
  const foreign = await node.walletSends(p.transaction, { sponsorOf: other.address });
  assert.match(await why({ submittedTransaction: { hash: foreign.hash, ticket: p.ticket } }), /not sponsored by this facilitator/);
  node.landed.set(hash, { ...node.landed.get(hash), success: false });
  assert.match(await why({ submittedTransaction: { hash, ticket: p.ticket } }), /rejected on chain/);
});

test('/prepare refuses what /settle would: other sellers, a missing buyer proof, unknown senders, and limits asks per nonce', async () => {
  const node = chain();
  const asked = [];
  const buyerProof = async (file, payer, required) => { asked.push([payer, required]); return file ? { status: 'verified', facts: required } : { status: 'missing', reason: 'no proof sent', required }; };
  const s = await serve({ node, sellers: [seller.address], buyerProof });
  try {
    assert.equal((await s.call('/prepare', { paymentRequirements: req({ payTo: other.address }), sender: buyer.address })).error, 'seller_not_sponsored');
    assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: other.address })).error, 'invalid_sender');
    assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: 'nope' })).status, 400);
    assert.equal((await s.call('/prepare', { paymentRequirements: req({ asset: 'NOPE' }), sender: buyer.address })).error, 'invalid_exact_asset_mismatch');
    const adult = req({ extra: { feePayer: sponsor.address, decimals: 6, buyerProof: ['adult'] } });
    const no = await s.call('/prepare', { paymentRequirements: adult, sender: buyer.address });
    assert.deepEqual([no.status, no.error], [403, 'buyer_proof_required']);
    const yes = await s.call('/prepare', { paymentRequirements: adult, sender: buyer.address, extensions: { 'concordium-buyer-proof': { proof: true } } });
    assert.equal(yes.status, 200);
    assert.deepEqual(asked.at(-1), [buyer.address, ['adult']]);
    for (let i = 0; i < 4; i++) assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address })).status, 200);
    assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address })).error, 'too_many_prepares');
  } finally { await s.close(); }
});

test('/prepare with a verifier that cannot finish: 503 buyer_proof_verifier_unavailable + Retry-After, nothing signed (x402#4767)', async () => {
  const adult = req({ extra: { feePayer: sponsor.address, decimals: 6, buyerProof: ['adult'] } });
  for (const buyerProof of [async () => ({ status: 'unavailable', reason: 'the Concordium node did not answer' }), async () => { throw new Error('socket hang up'); }]) {
    const s = await serve({ node: chain(), sellers: [seller.address], buyerProof });
    try {
      const res = await fetch(`${s.base}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ paymentRequirements: adult, sender: buyer.address, extensions: { 'concordium-buyer-proof': { proof: true } } }) });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('retry-after'), '30');
      const body = await res.json();
      assert.equal(body.error, 'buyer_proof_verifier_unavailable');
      assert.equal(body.transaction, undefined, 'no signed transaction handed out');
    } finally { await s.close(); }
  }
});

test('a CCD transfer with memo works the same way', async () => {
  const node = chain();
  const r = req({ asset: 'CCD', amount: '1000', extra: { feePayer: sponsor.address } });
  const p = await preparePayment({ requirements: r, sender: buyer.address, sponsor: sponsor.address, sponsorSigner: sponsor.signer, nonce: 4n, now: NOW });
  const { hash, tx } = await node.walletSends(p.transaction);
  assert.equal(tx.payload.type, 22, 'TransferWithMemo');
  assert.equal((await verifySubmitted({ requirements: r, payload: { submittedTransaction: { hash, ticket: p.ticket } }, sponsor: sponsor.address, node, now: NOW })).isValid, true);
});

test('outcomeOf: a finalized summary as the checks read it (CCD with memo, a PLT transfer, a failed one)', () => {
  const memo = memoFor('t'.repeat(32));
  const time = new Date(NOW);
  const ccd = outcomeOf({ type: 'accountTransaction', sender: AccountAddress.fromBase58(buyer.address), sponsor: { sponsor: AccountAddress.fromBase58(sponsor.address), cost: CcdAmount.fromMicroCcd(1n) }, transactionType: 'transferWithMemo', transfer: { amount: CcdAmount.fromMicroCcd(1000n), to: AccountAddress.fromBase58(seller.address) }, memo: { memo: Buffer.from(CborMemo.toCBOR(CborMemo.fromString(memo))).toString('hex') } }, time);
  assert.deepEqual(ccd, { finalized: true, sender: buyer.address, sponsor: sponsor.address, time: NOW, success: true, transfers: [{ asset: 'CCD', to: seller.address, amount: 1000n, decimals: 6, memo }] });
  const plt = outcomeOf({ type: 'accountTransaction', sender: AccountAddress.fromBase58(buyer.address), sponsor: { sponsor: AccountAddress.fromBase58(sponsor.address) }, transactionType: 'tokenUpdate', events: [{ tag: 'TokenTransfer', tokenId: TokenId.fromString('USDR'), from: { address: AccountAddress.fromBase58(buyer.address) }, to: { address: AccountAddress.fromBase58(seller.address) }, amount: TokenAmount.create(50000n, 6), memo: CborMemo.fromString(memo) }] }, time);
  assert.deepEqual(plt.transfers, [{ asset: 'USDR', to: seller.address, amount: 50000n, decimals: 6, memo }]);
  const mixed = outcomeOf({ type: 'accountTransaction', sender: AccountAddress.fromBase58(buyer.address), transactionType: 'tokenUpdate', events: [{ tag: 'TokenTransfer', tokenId: TokenId.fromString('USDR'), to: { address: AccountAddress.fromBase58(seller.address) }, amount: TokenAmount.create(1n, 6) }, { tag: 'TokenMint' }] }, time);
  assert.deepEqual(mixed.transfers, [], 'anything besides transfers is not a plain payment');
  assert.equal(outcomeOf({ type: 'accountTransaction', sender: AccountAddress.fromBase58(buyer.address), transactionType: 'failed' }, time).success, false);
});

test('the demo seller names /prepare, so a browser wallet can pay it sponsor first', async () => {
  const node = chain();
  const TESTNET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const server = createApp({ network: TESTNET, sponsor: sponsor.address, sponsorSigner: sponsor.signer, node, log: quiet, publicUrl: 'https://ccd.example', demo: { payTo: seller.address, card: Buffer.from('{}') }, buyerProof: async () => ({ status: 'missing', reason: 'none' }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (const path of ['/demo/paid', '/demo/adult']) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
      const required = JSON.parse(Buffer.from(res.headers.get('payment-required'), 'base64').toString());
      assert.equal(required.accepts[0].extra.prepare, 'https://ccd.example/prepare', path);
    }
  } finally { await new Promise((r) => server.close(r)); }
});

test('/prepare: at most buyerDailyLimit new transactions per buyer account a day', async () => {
  let n = 4n;
  const node = { ...chain(), nextNonce: async () => n };
  const s = await serve({ node, buyerDailyLimit: 1 });
  try {
    assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address })).status, 200);
    assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address })).status, 200, 'the same nonce again is not a new transaction');
    n = 5n;
    const no = await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address });
    assert.deepEqual([no.status, no.error], [429, 'buyer_daily_limit']);
  } finally { await s.close(); }
});

const RESOURCE = 'https://seller.example/api/report?id=7';
test('the receipt: the memo commits to what was bought; with it and the hash anyone can prove the payment', async () => {
  const node = chain();
  const s = await serve({ node, sellers: [seller.address] });
  try {
    const r = req();
    const p = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address, resource: RESOURCE });
    assert.equal(p.receipt.resource, RESOURCE);
    assert.equal(p.memo, receiptMemo(p.receipt));
    assert.equal(p.payload.submittedTransaction.resource, RESOURCE);
    assert.equal(p.memo.length, 6 + 64, 'x402r: + a hash: the chain shows nothing of what was bought');
    assert.ok(!p.memo.includes('seller.example'));
    const { hash } = await node.walletSends(p.transaction);
    // The seller is paid with the resource in the x402 payload (as the wallet sends it) or in submittedTransaction.
    const viaPayload = { ...x402(r, { submittedTransaction: { hash, ticket: p.ticket } }), paymentPayload: { x402Version: 2, accepted: r, resource: { url: RESOURCE }, payload: { submittedTransaction: { hash, ticket: p.ticket } } } };
    assert.equal((await s.call('/verify', viaPayload)).isValid, true);
    assert.equal((await s.call('/verify', x402(r, { submittedTransaction: { hash, ticket: p.ticket, resource: RESOURCE } }))).isValid, true);
    assert.equal((await s.call('/verify', x402(r, { submittedTransaction: { hash, ticket: p.ticket, resource: 'https://seller.example/other' } }))).isValid, false, 'another resource is another receipt');

    // Proving it later: the receipt and the hash, checked against the chain.
    const ok = await s.call('/receipt', { receipt: p.receipt, tx: hash });
    assert.deepEqual([ok.status, ok.valid, ok.payer, ok.resource, ok.amount, ok.asset], [200, true, buyer.address, RESOURCE, '50000', 'USDR'], JSON.stringify(ok));
    const why = async (receipt, tx = hash) => (await s.call('/receipt', { receipt, tx }));
    assert.match((await why({ ...p.receipt, resource: 'https://seller.example/api/report?id=8' })).reason, /memo is not this receipt/, 'a changed receipt');
    assert.match((await why({ ...p.receipt, amount: '5000' })).reason, /another amount/);
    assert.match((await why({ ...p.receipt, payTo: other.address })).reason, /another account/);
    assert.match((await why(p.receipt, 'ab'.repeat(32))).reason, /does not know/);
    assert.equal((await why({ ...p.receipt, network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27' })).status, 400);
    assert.match((await why({ ...p.receipt, kind: 'x' })).reason, /not an x402-concordium-receipt/);
  } finally { await s.close(); }
});

test('a refund: from the account paid back to the account that paid, read against the chain (POST /refund)', async () => {
  const node = chain();
  const s = await serve({ node, sellers: [seller.address] });
  try {
    const r = req();
    const p = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address, resource: RESOURCE });
    const { hash } = await node.walletSends(p.transaction);
    const back = 'ef'.repeat(32);
    const refund = (over = {}, t = {}) => node.landed.set(back, { finalized: true, success: true, sender: seller.address, sponsor: sponsor.address, time: NOW + 3600e3, transfers: [{ asset: 'USDR', to: buyer.address, amount: 50000n, memo: refundMemo(p.receipt), ...t }], ...over });
    refund();
    const ok = await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: back });
    assert.deepEqual([ok.status, ok.valid, ok.matchedBy, ok.amount, ok.payer], [200, true, 'memo', '50000', buyer.address], JSON.stringify(ok));
    assert.equal(refundMemo(p.receipt).slice('x402refund:'.length), p.memo.slice('x402r:'.length), 'the same fingerprint as the payment memo');
    refund({}, { memo: null });
    assert.equal((await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: back })).matchedBy, 'amount');
    refund({}, { amount: 40000n });
    assert.match((await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: back })).reason, /less than was paid/);
    refund({ sender: other.address });
    assert.match((await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: back })).reason, /not sent by the account that was paid/);
    refund({}, { to: other.address });
    assert.match((await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: back })).reason, /another account than the one that paid/);
    refund({}, { memo: refundMemo({ ...p.receipt, ticket: 'z'.repeat(32) }) });
    assert.match((await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: back })).reason, /another purchase/);
    assert.match((await s.call('/refund', { receipt: { ...p.receipt, amount: '1' }, tx: hash, refund_tx: back })).reason, /the payment does not hold/);
    assert.equal((await s.call('/refund', { receipt: p.receipt, tx: hash, refund_tx: hash })).status, 400);
    assert.equal((await s.call('/refund', { receipt: p.receipt, tx: hash })).status, 400);
    // the same check as x402 Doctor's (lib/concordium-refund.js): this vector is in its tests too
    const v = receiptOf({ network: MAINNET, asset: 'CCD', amount: 1000, payTo: seller.address, resource: 'https://x.example/a', ticket: 'abcdefghijklmnop1234' });
    assert.equal(refundMemo(v), receiptMemo(v).replace('x402r:', 'x402refund:'));
    assert.equal(checkRefund(v, buyer.address, { finalized: true, success: true, sender: seller.address, transfers: [{ asset: 'CCD', to: buyer.address, amount: 1000n, memo: null }] }).matchedBy, 'amount');
    assert.match(checkRefund(v, buyer.address, { finalized: true, success: true, sender: seller.address, transfers: [{ asset: 'CCD', to: buyer.address, amount: 1000000000n, memo: null }] }).reason, /more than twice what was paid/, 'a top-up of far more is not this refund');
  } finally { await s.close(); }
});

test('the buyer\'s badge rides along: checked once the payment holds, never a reason to refuse', async () => {
  const node = chain();
  const asked = [];
  const identity = {
    check: async () => ({ outcome: 'identity-backed' }),
    buyerAgent: async (file, payer) => { asked.push({ file, payer }); return { tokenAddress: file.tokenAddress, tokenId: '5133', card: 'https://wallet.example/a/card.json', outcome: payer === buyer.address ? 'owner' : 'mismatch' }; },
  };
  const s = await serve({ node, sellers: [seller.address], identity, identityMode: 'report' });
  try {
    const r = req();
    const p = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address, resource: RESOURCE });
    const { hash } = await node.walletSends(p.transaction);
    const ext = { 'concordium-agent': { tokenAddress: 'Mf22oVsbu3vf4Jb1cga49', tokenId: '5133', network: MAINNET } };
    const v = await s.call('/verify', x402(r, { submittedTransaction: { hash, ticket: p.ticket, resource: RESOURCE } }, ext));
    assert.equal(v.isValid, true);
    assert.deepEqual(v.extensions['concordium-agent'], { tokenAddress: 'Mf22oVsbu3vf4Jb1cga49', tokenId: '5133', card: 'https://wallet.example/a/card.json', outcome: 'owner' });
    assert.equal(asked[0].payer, buyer.address, 'held against the account that signed the transfer');
    const st = await s.call('/settle', x402(r, { submittedTransaction: { hash, ticket: p.ticket, resource: RESOURCE } }, ext));
    assert.equal(st.success, true);
    assert.equal(st.extensions['concordium-agent'].outcome, 'owner');
    // without the extension nothing is asked
    const p2 = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address, resource: RESOURCE });
    const sent2 = await node.walletSends(p2.transaction);
    const n = asked.length;
    const v2 = await s.call('/verify', x402(r, { submittedTransaction: { hash: sent2.hash, ticket: p2.ticket, resource: RESOURCE } }));
    assert.equal(v2.isValid, true);
    assert.equal(v2.extensions?.['concordium-agent'], undefined);
    assert.equal(asked.length, n);
    assert.ok((await s.call('/supported')).extensions.includes('concordium-agent'));
  } finally { await s.close(); }
});

test('receipts: one canonical form; transactions prepared before receipts still pay', async () => {
  const a = receiptOf({ network: MAINNET, asset: 'CCD', amount: 1000, payTo: seller.address, resource: RESOURCE, ticket: 't'.repeat(32) });
  const b = JSON.parse(JSON.stringify({ ticket: a.ticket, resource: a.resource, payTo: a.payTo, amount: a.amount, asset: a.asset, network: a.network, v: 1, kind: a.kind }));
  assert.equal(canonicalReceipt(a), canonicalReceipt(b), 'key order does not matter');
  assert.equal(receiptMemo(a), receiptMemo(b));
  assert.equal(checkReceipt(a, { finalized: true, success: true, sender: buyer.address, sponsor: sponsor.address, time: NOW, transfers: [{ asset: 'CCD', to: seller.address, amount: 1000n, memo: receiptMemo(a) }] }).valid, true);
  // An old memo ("x402:" + sha256(ticket)) on a transaction prepared just before an upgrade.
  const r = req();
  const ticket = 'u'.repeat(32);
  const node = { outcome: async () => ({ finalized: true, success: true, sender: buyer.address, sponsor: sponsor.address, time: NOW, transfers: [{ asset: 'USDR', to: seller.address, amount: 50000n, memo: memoFor(ticket) }] }) };
  assert.equal((await verifySubmitted({ requirements: r, payload: { submittedTransaction: { hash: 'cd'.repeat(32), ticket } }, sponsor: sponsor.address, node, now: NOW })).isValid, true);
});

test('fee credit: a prepared payment is settled even when it used the seller\'s last free payment of the day', async () => {
  // The seller is not on the list; /prepare sees one free payment left. Once the transaction lands, the chain shows it,
  // so the credit now reads "none left": the payment must still settle (its fee was decided at /prepare).
  let freeLeft = 1;
  const feeCredit = { freePerDay: 3, standing: async (payTo) => ({ payTo, ok: freeLeft > 0 }), take: async () => ({ ok: freeLeft > 0, release() {} }) };
  const node = chain();
  const s = await serve({ node, sellers: [other.address], feeCredit });
  try {
    const r = req();
    const p = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address });
    assert.equal(p.status, 200, JSON.stringify(p));
    const { hash } = await node.walletSends(p.transaction);
    freeLeft = 0; // the chain now counts this payment
    const payload = { submittedTransaction: { hash, ticket: p.ticket } };
    assert.equal((await s.call('/verify', x402(r, payload))).isValid, true);
    const st = await s.call('/settle', x402(r, payload));
    assert.deepEqual([st.success, st.transaction], [true, hash], JSON.stringify(st));
    // A new payment to the same seller is refused at /prepare, before anything is signed.
    const next = await s.call('/prepare', { paymentRequirements: r, sender: buyer.address });
    assert.equal(next.error, 'seller_fee_credit_needed');
  } finally { await s.close(); }
});

test('a token (PLT) payment carries the same readable line as a CCD one, and still verifies', async () => {
  const node = chain();
  const r = req();
  const resource = 'https://checkout.fizzl.eu/c/demo';
  const p = await preparePayment({ requirements: r, sender: buyer.address, sponsor: sponsor.address, sponsorSigner: sponsor.signer, nonce: 4n, token: { decimals: 6 }, now: NOW, resource });
  const tx = Transaction.signableFromJSON(p.transaction);
  const text = String(CborMemo.parse(parseTokenUpdatePayload(tx.payload).operations[0].transfer.memo));
  assert.deepEqual(JSON.parse(text), { 'Fizzl Checkout': 'payment', fee: 'paid by Fizzl', receipt: p.memo });
  assert.equal(memoText(parseTokenUpdatePayload(tx.payload).operations[0].transfer.memo), p.memo);
  const { hash } = await node.walletSends(p.transaction);
  const v = await verifySubmitted({ requirements: r, payload: { submittedTransaction: { hash, ticket: p.ticket, resource } }, sponsor: sponsor.address, node, now: NOW });
  assert.equal(v.isValid, true);
});

test('/prepare refuses a payTo that is no account on this chain and counts nothing for it', async () => {
  const node = { ...chain(), accountExists: async (a) => a === seller.address };
  const s = await serve({ node, dailyLimit: 1 });
  try {
    const no = await s.call('/prepare', { paymentRequirements: req({ payTo: other.address }), sender: buyer.address });
    assert.deepEqual([no.status, no.error, no.transaction], [400, 'invalid_payment_requirements', undefined]);
    assert.match(no.message, /no account on Concordium/);
    assert.equal((await s.call('/health')).settled_today, 0);
    assert.equal((await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address })).status, 200, 'the one payment of the day is still there');
  } finally { await s.close(); }
});

test('/prepare refuses an account that needs more than five signatures', async () => {
  const many = { ...buyer.info, accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 6, keys: {} } } } } } };
  const s = await serve({ node: { ...chain(), accountInfo: async () => many } });
  try {
    const no = await s.call('/prepare', { paymentRequirements: req(), sender: buyer.address });
    assert.deepEqual([no.status, no.error, no.transaction], [400, 'invalid_payload', undefined]);
    assert.match(no.message, /6 signatures/);
    assert.equal((await s.call('/health')).settled_today, 0);
  } finally { await s.close(); }
});

test('/prepare: one nonce is one payment for the day, and one for each seller it is asked for', async () => {
  const third = account();
  let t = NOW;
  const credit = createFeeCredit({ network: req().network, sponsor: sponsor.address, freePerDay: 1, now: () => t, fetch: async () => ({ ok: true, json: async () => ({ transactions: [] }) }) });
  const node = { ...chain(), accountInfo: async (a) => ({ ...buyer.info, accountAddress: AccountAddress.fromBase58(a) }) };
  const s = await serve({ node, sellers: [other.address], feeCredit: credit, now: () => t });
  const ask = async (sender, payTo = seller.address) => { const x = await s.call('/prepare', { paymentRequirements: { ...req(), payTo }, sender }); return x.error ?? x.status; };
  const today = async () => (await s.call('/health')).settled_today;
  try {
    assert.deepEqual(await Promise.all([ask(buyer.address), ask(buyer.address)]), [200, 200]);
    assert.equal(await ask(buyer.address), 200, 'asked again with the last free payment in hand');
    assert.equal(await today(), 1);
    assert.equal(await ask(account().address), 'seller_fee_credit_needed');
    // A payment prepared for a listed seller first is no way around the credit of another one.
    const [a, b] = [account().address, account().address];
    assert.deepEqual([await ask(a, other.address), await ask(b, other.address)], [200, 200]);
    assert.deepEqual([await ask(a, third.address), await ask(b, third.address)], [200, 'seller_fee_credit_needed']);
    assert.equal(await today(), 3);
    // Expired and prepared anew: a new payment.
    t += 10 * 60_000;
    assert.equal(await ask(account().address), 200);
    assert.equal(await ask(buyer.address), 'seller_fee_credit_needed');
    // An alias of the seller is the seller: it shares its credit, and can't be the buyer.
    const alias = AccountAddress.toBase58(AccountAddress.getAlias(AccountAddress.fromBase58(seller.address), 5));
    assert.equal(await ask(account().address, alias), 'seller_fee_credit_needed');
    t += 10 * 60_000;
    assert.equal(await ask(alias), 'invalid_payload');
    assert.equal(await ask(AccountAddress.toBase58(AccountAddress.getAlias(AccountAddress.fromBase58(other.address), 5)), other.address), 'invalid_payload');
  } finally { await s.close(); }
});

test('/prepare: buyers at the same moment can not pass the day limit, and a refusal takes no credit', async () => {
  let taken = 0;
  const feeCredit = { freePerDay: 9, standing: async (payTo) => ({ payTo, ok: true }), take: async () => { taken += 1; await new Promise((r) => setTimeout(r, 20)); return { ok: true, release() { taken -= 1; } }; } };
  const node = { ...chain(), accountInfo: async (a) => ({ ...buyer.info, accountAddress: AccountAddress.fromBase58(a) }) };
  const s = await serve({ node, sellers: [other.address], feeCredit, dailyLimit: 2 });
  try {
    const out = await Promise.all(Array.from({ length: 5 }, () => s.call('/prepare', { paymentRequirements: req(), sender: account().address })));
    assert.deepEqual(out.map((x) => x.error ?? x.status).sort(), [200, 200, ...Array(3).fill('facilitator_daily_limit')]);
    assert.deepEqual([taken, (await s.call('/health')).settled_today], [2, 2]);
  } finally { await s.close(); }
});

const silent = async () => { throw Object.assign(new Error('the Concordium node could not be asked: 14 UNAVAILABLE'), { unavailable: true }); };
for (const ask of ['accountInfo', 'accountExists', 'token', 'checkTransfer', 'balance', 'nextNonce']) {
  test(`/prepare when the node doesn't answer ${ask}: 503 with Retry-After, nothing signed, and it works afterwards`, async () => {
    const node = { ...chain(), accountExists: async () => true };
    const answers = node[ask];
    node[ask] = silent;
    const s = await serve({ node, sellers: [seller.address], dailyLimit: 1 });
    const ready = { paymentRequirements: req(), sender: buyer.address };
    try {
      const res = await fetch(`${s.base}/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ready) });
      assert.equal(res.status, 503);
      assert.equal(res.headers.get('retry-after'), '30');
      const j = await res.json();
      assert.equal(j.error, 'node_unavailable');
      assert.equal(j.transaction, undefined);
      node[ask] = answers;
      assert.equal((await s.call('/prepare', ready)).status, 200, 'the day limit of one is still free');
    } finally { await s.close(); }
  });
}

test('a payment that is on chain while the node is silent: try the same one again, and it is taken once', async () => {
  const node = chain();
  const s = await serve({ node, sellers: [seller.address] });
  try {
    const r = req();
    const p = (await s.call('/prepare', { paymentRequirements: r, sender: buyer.address }));
    const { hash } = await node.walletSends(p.transaction);
    const b = x402(r, { submittedTransaction: { hash, ticket: p.ticket } });
    const { outcome } = node;
    node.outcome = async () => { throw new Error('14 UNAVAILABLE: no connection'); };
    for (const path of ['/verify', '/settle']) {
      const json = await s.call(path, b);
      assert.equal(json.invalidReason ?? json.errorReason, 'node_unavailable');
      assert.match(json.invalidMessage ?? json.errorMessage, /don't pay a second time/);
    }
    node.outcome = outcome;
    assert.equal((await s.call('/settle', b)).success, true);
    assert.equal((await s.call('/settle', b)).success, false);
  } finally { await s.close(); }
});
