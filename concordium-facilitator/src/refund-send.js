// Refunds sent by this facilitator (30 Nov 2026, Frits: "Apart terugstort-account"): a seller that took a sponsor-first
// CCD payment and then could not deliver (Fizzl Pay, buy.fizzl.eu/v1/pay, when the API it pays fails after its checks)
// asks here to send the CCD back. With the sponsor-first flow the buyer's wallet sends the transfer before the seller
// answers, so the seller holds the money when delivery fails; this sends it back at once instead of by hand.
//
//   POST /refund/send   authorization: Bearer <REFUND_SECRET>
//   { paymentRequirements, paymentPayload: { payload: { submittedTransaction: { hash, ticket, resource } } }, reason }
//
// Only for payments to REFUND_ACCOUNT, an account kept for this whose key (REFUND_KEY) lives on this server alone: the
// seller's main account keeps its key offline. The payment is checked on chain exactly as for /settle (sponsored by
// this facilitator, one transfer of that amount to that account, the ticket's memo, recent, after this process
// started), then marked used, so it can never also pay for a request, and refunded at most once: the full amount,
// from REFUND_ACCOUNT to the account that paid, with the memo "x402refund:" + the receipt's SHA-256 (src/receipt.js,
// what x402 Doctor's refund check reads), the fee sponsored. Limits: at most REFUND_MAX_CCD per refund (default 50)
// and REFUND_PER_DAY refunds a UTC day (default 10).
import { timingSafeEqual, createHash } from 'node:crypto';
import { AccountAddress, CcdAmount, DataBlob, SequenceNumber, Transaction, TransactionExpiry, buildBasicAccountSigner } from '@concordium/web-sdk';
import { submittedOf, verifySubmitted } from './sponsor-first.js';
import { receiptOf, refundMemo } from './receipt.js';
import { cborText, refundLine } from './memo-line.js';

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const NET_NAME = { 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'mainnet', 'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'testnet' };
// One readable CBOR text line with the refund's fingerprint in it (src/memo-line.js).
const ccdMemo = (text) => new DataBlob(cborText(refundLine(text)));
const digest = (s) => createHash('sha256').update(String(s)).digest();

// The refund settings from the environment, or null (off) when any is missing or malformed.
export function refundConfig(env) {
  const account = String(env.REFUND_ACCOUNT ?? '').trim();
  const key = String(env.REFUND_KEY ?? '').trim();
  const secret = String(env.REFUND_SECRET ?? '').trim();
  if (!ACCOUNT_RE.test(account) || !/^[0-9a-fA-F]{64}$/.test(key) || secret.length < 24) return null;
  const maxCcd = Number(env.REFUND_MAX_CCD ?? 50);
  const perDay = Number(env.REFUND_PER_DAY ?? 10);
  return { account, signer: buildBasicAccountSigner(key), secret, maxMicro: BigInt(Math.round((maxCcd > 0 ? maxCcd : 50) * 1e6)), perDay: perDay > 0 ? Math.floor(perDay) : 10 };
}

// used: the facilitator's set of submitted transactions that already paid (has/add); sponsorSigner signs the fee.
export function createRefunder({ config, network, sponsor, sponsorSigner, node, used, notBefore = 0, now = () => Date.now(), log = console }) {
  const refunded = new Map(); // payment hash -> { refund_tx, at }
  let day = '', today = 0;
  const countToday = () => { const d = new Date(now()).toISOString().slice(0, 10); if (d !== day) { day = d; today = 0; } return today; };
  const authorized = (req) => {
    const h = String(req.headers?.authorization ?? '');
    const given = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    return given.length > 0 && timingSafeEqual(digest(given), digest(config.secret));
  };

  // Returns { status, body }.
  async function send(req, body) {
    if (!authorized(req)) return { status: 401, body: { refunded: false, error: 'unauthorized' } };
    const requirements = body?.paymentRequirements;
    const payload = body?.paymentPayload?.payload ?? body?.paymentPayload;
    const s = submittedOf(payload);
    if (!requirements || !s) return { status: 400, body: { refunded: false, error: 'give paymentRequirements and the submittedTransaction payload' } };
    if (requirements.network !== network) return { status: 400, body: { refunded: false, error: `this facilitator is on ${network}` } };
    if (String(requirements.asset).toUpperCase() !== 'CCD') return { status: 400, body: { refunded: false, error: 'only CCD payments are refunded here' } };
    if (requirements.payTo !== config.account) return { status: 400, body: { refunded: false, error: 'only payments to the refund account are refunded here' } };
    let amount;
    try { amount = BigInt(String(requirements.amount)); } catch { return { status: 400, body: { refunded: false, error: 'amount: whole microCCD' } }; }
    if (!(amount > 0n) || amount > config.maxMicro) return { status: 400, body: { refunded: false, error: `at most ${Number(config.maxMicro) / 1e6} CCD is refunded here` } };
    const prior = refunded.get(s.hash);
    if (prior) return { status: 200, body: { refunded: true, already: true, refund_tx: prior.refund_tx, payment_tx: s.hash } };
    if (countToday() >= config.perDay) return { status: 429, body: { refunded: false, error: `at most ${config.perDay} refunds a day; this one is refunded by hand` } };
    const resource = typeof body?.resource === 'string' ? body.resource : null;
    const v = await verifySubmitted({ requirements, payload, sponsor, node, now: now(), used: (h) => used.has(h), notBefore, resource });
    if (!v.isValid) return { status: 409, body: { refunded: false, error: v.detail || v.invalidReason, payment_tx: s.hash } };
    // From here the payment can't also pay for a request, and isn't refunded twice, whatever happens next.
    used.add(s.hash);
    refunded.set(s.hash, { refund_tx: null, at: now() });
    today += 1;
    const receipt = receiptOf({ network: requirements.network, asset: requirements.asset, amount: requirements.amount, payTo: requirements.payTo, resource: s.resource ?? resource, ticket: s.ticket });
    const memo = refundMemo(receipt);
    try {
      const nonce = await node.nextNonce(config.account);
      const expiry = TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now() / 1000) + 300));
      const signable = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(amount), toAddress: AccountAddress.fromBase58(v.payer) }, ccdMemo(memo))
        .addMetadata({ sender: AccountAddress.fromBase58(config.account), nonce: SequenceNumber.create(BigInt(nonce)), expiry })
        .addSponsor(AccountAddress.fromBase58(sponsor))
        .build();
      const signed = await Transaction.sign(signable, config.signer);
      const sponsored = await Transaction.sponsor(signed, sponsorSigner);
      const hash = await node.send(Transaction.finalize(sponsored));
      refunded.set(s.hash, { refund_tx: hash, at: now() });
      const outcome = await node.waitFinal(hash);
      if (!outcome?.success) {
        log.error?.(`[refund] ${s.hash} -> ${hash} failed on chain: ${outcome?.reason ?? 'unknown'}`);
        return { status: 502, body: { refunded: false, error: `the refund transaction failed on chain (${outcome?.reason ?? 'unknown'}); it is refunded by hand`, refund_tx: hash, payment_tx: s.hash } };
      }
      const net = NET_NAME[network] ?? 'mainnet';
      log.info?.(`[refund] ${s.hash} -> ${hash} ${Number(amount) / 1e6} CCD to ${v.payer} (${String(body?.reason ?? '').slice(0, 120)})`);
      return { status: 200, body: { refunded: true, refund_tx: hash, payment_tx: s.hash, to: v.payer, amount: String(amount), asset: 'CCD', memo, receipt, explorer: `https://ccdexplorer.io/${net}/transaction/${hash}` } };
    } catch (err) {
      log.error?.(`[refund] ${s.hash} could not be sent: ${err?.message || err}`);
      return { status: 502, body: { refunded: false, error: `the refund could not be sent (${String(err?.message || err).slice(0, 200)}); it is refunded by hand`, payment_tx: s.hash } };
    }
  }
  return { send, refunded };
}
