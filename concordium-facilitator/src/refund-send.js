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
// what x402 Doctor's refund check reads), the fee sponsored. Asked again, it answers what became of that one refund:
// "refunded: true" only when it is final on chain, and "pending: true" while it may still arrive (sent and not final yet,
// or the node's answer to the sending was lost): then nobody should refund it by hand before looking that transaction up, after its
// expiry (five minutes): from then on it can no longer land, and asked again it is "never reached the chain". Payments that
// landed in the first two minutes of this process are refunded by hand: the one before may still have been running, with
// its own list of refunds.
// Limits: at most REFUND_MAX_CCD per refund (default 50) and REFUND_PER_DAY refunds a UTC day (default 10).
import { timingSafeEqual, createHash } from 'node:crypto';
import { AccountAddress, CcdAmount, DataBlob, SequenceNumber, Transaction, TransactionExpiry, buildBasicAccountSigner } from '@concordium/web-sdk';
import { submittedOf, verifySubmitted } from './sponsor-first.js';
import { NODE_UNAVAILABLE } from './scheme.js';
import { receiptOf, refundMemo } from './receipt.js';
import { cborText, refundLine } from './memo-line.js';

const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const NET_NAME = { 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'mainnet', 'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'testnet' };
// One readable CBOR text line with the refund's fingerprint in it (src/memo-line.js).
const ccdMemo = (text) => new DataBlob(cborText(refundLine(text)));
// The hash the chain knows a transaction by: SHA-256 over the whole block item, its kind byte included (the SDK's
// getAccountTransactionHash leaves that byte out).
export const blockItemHash = (tx) => createHash('sha256').update(Transaction.serializeBlockItem(tx)).digest('hex');
// How long the process before this one may go on after a deploy.
const OVERLAP_MS = 120_000;
// The node looked at the transaction and did not take it (a used nonce, too little CCD, a bad signature).
const refusedByNode = (err) => ['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 3, 9].includes(err?.code);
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

// used: the facilitator's set of transactions that already paid for a request (has/add); sponsorSigner signs the fee.
export function createRefunder({ config, network, sponsor, sponsorSigner, node, used, notBefore = 0, now = () => Date.now(), log = console }) {
  // payment hash -> its one refund: { answer: promise of { status, body }; tx, once it may be on chain; done, the body when
  // it is final; expires, the ms after which it can't land any more; over, when it failed for good }
  const refunded = new Map();
  // One refund at a time asks for the next nonce and is sent, or two would take the same one.
  let line = Promise.resolve();
  const inLine = (fn) => { const turn = line.then(fn); line = turn.catch(() => {}); return turn; };
  let day = '', today = 0;
  const countToday = () => { const d = new Date(now()).toISOString().slice(0, 10); if (d !== day) { day = d; today = 0; } return today; };
  const authorized = (req) => {
    const h = String(req.headers?.authorization ?? '');
    const given = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    return given.length > 0 && timingSafeEqual(digest(given), digest(config.secret));
  };

  const tooMany = () => ({ status: 429, body: { refunded: false, error: `at most ${config.perDay} refunds a day; this one is refunded by hand` } });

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
    if (prior) return again(prior);
    if (countToday() >= config.perDay) return tooMany();
    const resource = typeof body?.resource === 'string' ? body.resource : null;
    const v = await verifySubmitted({ requirements, payload, sponsor, node, now: now(), used: (h) => used.has(h), notBefore: notBefore + OVERLAP_MS, resource });
    // Other requests may have got here while this one was looking at the chain: for this payment, or the day's last.
    if (refunded.has(s.hash)) return again(refunded.get(s.hash));
    // verifySubmitted's words are for a buyer who pays; here the payment is to be sent back.
    if (v.invalidReason === NODE_UNAVAILABLE) return { status: 503, body: { refunded: false, error: 'the Concordium node did not answer just now, so nothing was sent back', payment_tx: s.hash } };
    if (!v.isValid) return { status: 409, body: { refunded: false, error: v.detail || v.invalidReason, payment_tx: s.hash } };
    if (used.has(s.hash)) return { status: 409, body: { refunded: false, error: 'this transaction already paid for a request', payment_tx: s.hash } };
    if (countToday() >= config.perDay) return tooMany();
    // From here the payment can't also pay for a request, and isn't refunded twice, whatever happens next.
    used.add(s.hash);
    today += 1;
    const one = { tx: null, done: null, expires: 0, over: false };
    refunded.set(s.hash, one);
    one.answer = sendBack(one, { requirements, amount, payer: v.payer, s, resource, reason: body?.reason });
    return one.answer;
  }

  // The same payment asked again: no second refund, but what became of the first. One that was sent and did not come out
  // as refunded (say the node was gone before it was final, or while it was sent) is looked up on chain once more.
  async function again(one) {
    const first = await one.answer;
    if (one.tx && !one.over && !first.body.refunded) {
      const outcome = await node.outcome(one.tx, { waitMs: 5000 }).catch(() => undefined); // null: the chain doesn't know it
      if (outcome === null && now() > one.expires + 60_000) one.answer = Promise.resolve(neverLanded(one, first.body.payment_tx));
      if (outcome?.finalized) one.answer = Promise.resolve(outcome.success ? { status: 200, body: one.done } : failedOnChain(one, outcome.reason, first.body.payment_tx));
    }
    const { status, body } = await one.answer;
    return { status, body: { ...body, already: true } };
  }

  function neverLanded(one, payment_tx) {
    one.over = true;
    return { status: 502, body: { refunded: false, error: `the refund never reached the chain (${one.tx} has expired); it is refunded by hand`, refund_tx: one.tx, payment_tx } };
  }
  function failedOnChain(one, reason, payment_tx) {
    one.over = true;
    return { status: 502, body: { refunded: false, error: `the refund transaction failed on chain (${reason ?? 'unknown'}); it is refunded by hand`, refund_tx: one.tx, payment_tx } };
  }

  // Sends the refund and waits for it to be final. Never throws.
  async function sendBack(one, { requirements, amount, payer, s, resource, reason }) {
    const receipt = receiptOf({ network: requirements.network, asset: requirements.asset, amount: requirements.amount, payTo: requirements.payTo, resource: s.resource ?? resource, ticket: s.ticket });
    const memo = refundMemo(receipt);
    const net = NET_NAME[network] ?? 'mainnet';
    const nowAt = (hash) => {
      one.tx = hash;
      one.done = { refunded: true, refund_tx: hash, payment_tx: s.hash, to: payer, amount: String(amount), asset: 'CCD', memo, receipt, explorer: `https://ccdexplorer.io/${net}/transaction/${hash}` };
    };
    let accepted = false;
    try {
      const hash = await inLine(async () => {
        const nonce = await node.nextNonce(config.account);
        const until = Math.floor(now() / 1000) + 300;
        const expiry = TransactionExpiry.fromEpochSeconds(BigInt(until));
        one.expires = until * 1000;
        const signable = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(amount), toAddress: AccountAddress.fromBase58(payer) }, ccdMemo(memo))
          .addMetadata({ sender: AccountAddress.fromBase58(config.account), nonce: SequenceNumber.create(BigInt(nonce)), expiry })
          .addSponsor(AccountAddress.fromBase58(sponsor))
          .build();
        const signed = await Transaction.sign(signable, config.signer);
        const final = Transaction.finalize(await Transaction.sponsor(signed, sponsorSigner));
        // Its hash is known before it is sent: when the node's answer is lost, the refund can still be looked up.
        nowAt(blockItemHash(final));
        const sent = await node.send(final);
        if (sent !== one.tx) { log.error?.(`[refund] the node calls it ${sent}, not ${one.tx}`); nowAt(sent); }
        return sent;
      });
      accepted = true;
      const outcome = await node.waitFinal(hash);
      if (!outcome?.success) {
        log.error?.(`[refund] ${s.hash} -> ${hash} failed on chain: ${outcome?.reason ?? 'unknown'}`);
        return failedOnChain(one, outcome?.reason, s.hash);
      }
      log.info?.(`[refund] ${s.hash} -> ${hash} ${Number(amount) / 1e6} CCD to ${payer} (${String(reason ?? '').slice(0, 120)})`);
      return { status: 200, body: one.done };
    } catch (err) {
      const why = String(err?.message || err).slice(0, 200);
      if (one.tx && !accepted && !refusedByNode(err)) {
        log.error?.(`[refund] ${s.hash} -> ${one.tx} may have been sent: ${why}`);
        return { status: 502, body: { refunded: false, pending: true, error: `the refund may have been sent, the node's answer was lost (${why}); it can land until ${new Date(one.expires).toISOString()}: look up ${one.tx} after that, before refunding it by hand`, refund_tx: one.tx, payment_tx: s.hash } };
      }
      if (accepted) {
        log.error?.(`[refund] ${s.hash} -> ${one.tx} sent, but not seen final: ${why}`);
        return { status: 502, body: { refunded: false, pending: true, error: `the refund was sent (${one.tx}), but it is not confirmed yet (${why}); if the CCD do not arrive, it is refunded by hand`, refund_tx: one.tx, payment_tx: s.hash } };
      }
      log.error?.(`[refund] ${s.hash} could not be sent: ${why}`);
      return { status: 502, body: { refunded: false, error: `the refund could not be sent (${why}); it is refunded by hand`, ...(one.tx ? { refund_tx: one.tx } : {}), payment_tx: s.hash } };
    }
  }
  return { send, refunded };
}
