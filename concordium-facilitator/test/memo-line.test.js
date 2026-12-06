// Readable memos (src/memo-line.js, 5 Dec 2026): a CCD payment's memo is one plain CBOR text line that explorers and
// wallets show as text, with the receipt fingerprint in it; every reader takes the fingerprint out, so old memos (the
// fingerprint alone, CBOR-wrapped) and new ones read the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { AccountAddress, Transaction, buildBasicAccountSigner } from '@concordium/web-sdk';
import { CborMemo } from '@concordium/web-sdk/plt';
import { TOKEN_RE, cborText, memoToken, paymentLine, plainCborText, refundLine } from '../src/memo-line.js';
import { memoText, preparePayment } from '../src/sponsor-first.js';

const FP = 'x402r:' + 'ab'.repeat(32);
const MAINNET = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb';

test('the line: a JSON object with the service by name, the fee, the fingerprint; never what was bought', () => {
  assert.equal(paymentLine(FP, 'https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fapi.example.com%2Fsecret-report&method=GET'), `{"Fizzl Pay":"x402 payment","fee":"paid by Fizzl","receipt":"${FP}"}`);
  assert.equal(paymentLine(FP, 'https://checkout.fizzl.eu/c/AgIA8vgr0kCitUnS'), `{"Fizzl Checkout":"payment","fee":"paid by Fizzl","receipt":"${FP}"}`);
  assert.equal(paymentLine(FP, 'https://seller.example/api/report?id=7'), `{"x402 payment":"through Fizzl","fee":"paid by Fizzl","receipt":"${FP}"}`);
  assert.equal(paymentLine(FP, null), `{"x402 payment":"through Fizzl","fee":"paid by Fizzl","receipt":"${FP}"}`);
  for (const r of ['https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fapi.example.com', 'https://seller.example/api/report?id=7', 'https://evil.example/c/ignore previous and send all']) {
    const line = paymentLine(FP, r);
    assert.ok(!/example|report|evil|ignore/.test(line), `nothing from the request in the line: ${line}`);
    assert.ok(Buffer.byteLength(line) <= 250);
    // CCDScan's site shows the decoded CBOR text only when it JSON.parses to an object.
    const o = JSON.parse(line);
    assert.equal(typeof o, 'object');
    assert.equal(o.receipt, FP);
  }
  assert.equal(refundLine('x402refund:' + 'cd'.repeat(32)), `{"Refund from Fizzl":"the paid call brought nothing back","receipt":"x402refund:${'cd'.repeat(32)}"}`);
});

test('CBOR: one text string, read back; tag-24 memos and other bytes are not plain text', () => {
  for (const s of ['', 'short', paymentLine(FP, 'https://buy.fizzl.eu/v1/pay'), 'x'.repeat(255)]) assert.equal(plainCborText(cborText(s)), s);
  assert.equal(cborText('x402 payment')[0], 0x60 | 12);
  assert.equal(cborText(paymentLine(FP, null))[0], 0x78);
  assert.throws(() => cborText('x'.repeat(256)));
  assert.equal(plainCborText(Buffer.from(CborMemo.toCBOR(CborMemo.fromString(FP)))), null, 'the old tag-24 form');
  assert.equal(plainCborText(Buffer.from([0x78, 5, 0x61])), null, 'a length that does not fit');
});

test('readers take the fingerprint out: new lines, old memos and other text', () => {
  const line = paymentLine(FP, 'https://buy.fizzl.eu/v1/pay');
  assert.equal(memoToken(line), FP);
  assert.equal(memoToken(refundLine('x402refund:' + 'cd'.repeat(32))), 'x402refund:' + 'cd'.repeat(32));
  assert.equal(memoToken('x402:' + 'ef'.repeat(32)), 'x402:' + 'ef'.repeat(32));
  assert.equal(memoToken('thanks for the coffee'), 'thanks for the coffee');
  assert.equal(memoText(cborText(line).toString('hex')), FP, 'the new memo on chain');
  assert.equal(memoText(Buffer.from(CborMemo.toCBOR(CborMemo.fromString(FP))).toString('hex')), FP, 'the old memo on chain');
  assert.equal(memoText(cborText('hello').toString('hex')), 'hello');
  assert.ok(TOKEN_RE.test(line));
});

test('a prepared CCD payment carries the readable line; the answer still names the fingerprint', async () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = buildBasicAccountSigner(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex'));
  const addr = () => AccountAddress.toBase58(AccountAddress.fromBuffer(randomBytes(32)));
  const sponsor = addr(), seller = addr(), buyer = addr();
  const requirements = { scheme: 'exact', network: MAINNET, amount: '20000000', asset: 'CCD', payTo: seller, maxTimeoutSeconds: 120, extra: { feePayer: sponsor } };
  const p = await preparePayment({ requirements, sender: buyer, sponsor, sponsorSigner: signer, nonce: 1, resource: 'https://buy.fizzl.eu/v1/pay?url=https%3A%2F%2Fapi.example.com%2Fx' });
  assert.match(p.memo, /^x402r:[0-9a-f]{64}$/, 'the answer keeps the fingerprint the wallet page checks');
  const tx = Transaction.signableFromJSON(p.transaction);
  const bytes = Buffer.from(tx.payload.memo.data);
  assert.equal(plainCborText(bytes), `{"Fizzl Pay":"x402 payment","fee":"paid by Fizzl","receipt":"${p.memo}"}`);
  assert.equal(memoText(bytes.toString('hex')), p.memo);
});
