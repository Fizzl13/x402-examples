// The facilitator's HTTP API (x402 v2 facilitator routes): GET /supported, POST /verify, POST /settle, GET /health.
// It sponsors only payments to the sellers in `sellers` (when given) and at most `dailyLimit` settlements a day, so a
// stranger can't spend the sponsor's CCD on fees by paying themselves.
import { createJudge, judgePage } from './judge.js';
import { BADGE_CARD_PATH } from './badge-cards.js';
import fs from 'node:fs';
import http from 'node:http';
import { NETWORKS, NODE_UNAVAILABLE, TRY_AGAIN, checkRequirements, coSignRule, paymentKey, settlePayment, signaturesNeeded, verifyPayment, payToMissing, tooManySignatures, accountKey } from './scheme.js';
import { page } from './page.js';
import { siteFile } from './site.js';
import { BUYER_PROOF_EXTENSION, BUYER_PROOF_VERIFIER_UNAVAILABLE, paymentError, BUYER_REQUIREMENTS_EXTENSION, FACTS_HELP, VERIFIER_RETRY_AFTER_SECONDS, PROOF_PATH, askedFacts, buyerProofPage, buyerRequirementsInfo, factsToTell, notShown, requiredBuyerFacts } from './proof.js';
import { AGENT_EXTENSION } from './identity.js';
import { MANDATE_EXTENSION } from './mandate.js';
import { APPROVAL_EXTENSION, authorizationOf } from './approval.js';
import { createUsedSet, preparePayment, submittedOf, verifySubmitted } from './sponsor-first.js';
import { createRefunder } from './refund-send.js';
import { DROPPED_EXTENSIONS, DROPPED_PATH, createDroppedAnswers, paymentIdOf } from './dropped.js';
import { statsPage } from './stats-page.js';
import { explorerAnswer, findTx } from './explorer.js';
import { explorerPage, transactionPage } from './explorer-page.js';
import { chainName } from './stats.js';
import { checkReceipt, checkRefund, receiptProblem } from './receipt.js';
import { clientOf, createRouteLimits, tooMany } from './limits.js';

// Concordium testnet (CAIP-2): /demo/adult-verifier-down and /demo/paid-dropped exist only there.
const TESTNET_NETWORK = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

const MAX_BODY = 64 * 1024;
// Our mandate refusals -> Agent OS Open Protocol v1.0 refusal codes (see withMandate in createApp).
export const AGENT_OS_CODES = { mandate_revoked: 'MANDATE_REVOKED', mandate_over_cap: 'SPEND_CAP_EXCEEDED', mandate_required: 'APPROVAL_REQUIRED', approval_rejected: 'APPROVAL_REQUIRED', approval_terms_mismatch: 'TERMS_DIGEST_MISMATCH', approval_invalid: 'INVALID_DECISION_RECEIPT' };
// The concordium-identity extension's JSON Schema, served at GET /schema/concordium-identity.json.
const IDENTITY_SCHEMA = fs.readFileSync(new URL('../schema/concordium-identity.schema.json', import.meta.url));

// identity (src/identity.js createIdentity) and identityMode: 'off'; 'report' (default: what Concordium says about the
// seller rides along in the verify and settle answers, as extensions["concordium-identity"]); or 'agent' (only sellers
// whose payTo is the wallet of an active, registered agent for that endpoint are sponsored).
// demo: { payTo, card, proof, amount = '1000', asset = 'CCD' } adds a paid demo endpoint (GET /demo/paid, a plain x402 seller
// settled by this facilitator in-process) and its seller's Agent Card (GET /.well-known/agent-card.json, served byte for
// byte so its SHA-256 matches the metadata_hash pinned in the Agent Registry). With buyerProof (src/proof.js
// createBuyerProofCheck) it also serves GET /demo/adult: the same seller, for buyers who prove they are 18 or older.
// buyerProof: sellers whose requirements carry extra.buyerProof (the facts the buyer must prove) are sponsored only when
// the paying account's proof, sent as paymentPayload.extensions["concordium-buyer-proof"], shows them.
// crossBuyerProof (src/proof.js createCrossNetworkBuyerVerifier): POST /buyer-proof/check, for sellers paid on another
// network (Base, Solana, …) that ask their buyer for a Concordium proof (v2, bound to the seller and the paying address).
// It only checks the proof; the payment is the seller's own facilitator's business.
// statement (src/history.js createStatement): GET /statement?account= lists what one paying account (an agent) paid
// through this facilitator, to whom, and who those payees are.
// sponsorFirst (default on): POST /prepare and the submittedTransaction payload (src/sponsor-first.js), for wallets that
// can only sign a transaction the sponsor already signed and then send it themselves. publicUrl names this service in
// /supported (kinds[].extra.prepare); without it the request's host is used.

export function createApp({ network, sponsor, sponsorSigner, node, sellers = null, dailyLimit = 500, history = null, explorer = null, statement = null, identity = null, identityMode = 'report', buyerProof = null, crossBuyerProof = null, demo = null, sponsorFirst = true, publicUrl = null, buyerDailyLimit = null, mandate = null, dayTotal = null, approval = null, feeCredit = null, payToCheck = null, judge: judgeKey = null, badgeCards = null, refund = null, operator = null, stats = null, delivery = null, limits = createRouteLimits(), now = () => Date.now(), log = console } = {}) {
  if (!NETWORKS[network]) throw new Error(`unknown network ${network}`);
  const allowed = sellers && sellers.length ? new Set(sellers.map(accountKey)) : null;
  const listed = (payTo) => Boolean(allowed && allowed.has(accountKey(payTo)));
  const settling = new Set(); // transaction JSONs being settled right now: the same one is not submitted twice at once
  let day = '', settled = 0;
  const used = createUsedSet({ now }); // transactions that already paid for a request, whoever sent them (in memory)
  const droppedAnswers = createDroppedAnswers({ now }); // /demo/paid-dropped (src/dropped.js)
  // What the pages' menu shows (src/site.js); withMandatePage and withCheckout switch theirs on (server.fizzlSite).
  const site = { net: chainName(network) ?? 'mainnet', stats: Boolean(stats), transactions: Boolean(explorer), judge: false, mandate: false, checkout: false };
  const startedAt = now(); // ...so one that landed before this start may have paid already: refused
  // POST /refund/send (src/refund-send.js): a seller paid into REFUND_ACCOUNT that could not deliver sends the CCD back.
  const refunder = refund ? createRefunder({ config: refund, network, sponsor, sponsorSigner, node, used, notBefore: startedAt, now, log }) : null;
  const prepares = new Map(); // `${account}:${nonce}` -> how often /prepare signed for it today
  const tickets = new Set(); // tickets agents chose for mandate payments today: each pays once
  // Owner approvals used at /prepare, by payload_digest -> when: each approves one payment, also across the day's
  // ticket reset (kept for as long as an approval counts, src/approval.js APPROVAL_MAX_AGE_MS, plus slack).
  const approvalsUsed = new Map();
  const approvalKey = (f) => (f?.type === APPROVAL_EXTENSION ? String(f.approval?.receipt?.payload_digest ?? '') : null);
  const MAX_PREPARES_PER_NONCE = 5;
  // GET /supported's optional `operator` block (Ronni, Agent OS, 8 Dec 2026: so a wallet can show who runs a third-party
  // facilitator, its terms, its transaction log and its sponsorship limits without hardcoding them). Clients that don't
  // know it ignore it. Only limits this service really enforces are named:
  //   daily              sponsored settlements a UTC day (DAILY_LIMIT)
  //   perBuyerDaily      sponsored payments per buyer account a day (BUYER_DAILY_LIMIT), when set
  //   perSellerDailyFree with FEE_CREDIT=on: sponsored payments a day free per seller not on SELLERS; after that the
  //                      seller pays the fees from CCD deposited with the sponsor (feesUrl shows a seller's balance)
  function operatorBlock(base) {
    const at = (p) => (base ? `${base}${p}` : undefined);
    return {
      ...operator,
      ...(explorer && base ? { transactionsUrl: at('/transactions'), transactionsJsonUrl: at('/transactions.json') } : {}),
      sponsorshipCaps: {
        daily: dailyLimit,
        ...(buyerDailyLimit ? { perBuyerDaily: buyerDailyLimit } : {}),
        ...(feeCredit && Number.isFinite(feeCredit.freePerDay) ? { perSellerDailyFree: feeCredit.freePerDay, ...(base ? { feesUrl: at('/fees?payTo=') } : {}) } : {}),
      },
    };
  }

  // Read-only GETs (the Agent Card, /supported, /health, /identity, /payments, the schema) may be read from any page, e.g. a
  // registry's pin page fetching the card to hash it; POST /verify and /settle don't need it and don't get it.
  const OPEN = { 'access-control-allow-origin': '*' };
  // /demo/adult-verifier-down's buyer-proof check: with no proof it answers like the real one ("missing"); with one, the
  // Concordium node "does not answer", so the proof is neither valid nor invalid.
  const verifierUnreachable = async (file, payer, required) => (file
    ? { status: 'unavailable', reason: 'the Concordium node did not answer (simulated: this testnet route never reaches it); it is checked again on the next request', required }
    : buyerProof(file, payer, required));
  const json = (res, status, body, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('not JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
  // The x402 body: { paymentPayload: { payload, accepted?, extensions? }, paymentRequirements }.
  function parts(body) {
    const requirements = body?.paymentRequirements ?? body?.paymentPayload?.accepted;
    const payload = body?.paymentPayload?.payload;
    const resourceUrl = body?.paymentPayload?.resource?.url ?? (typeof requirements?.resource === 'string' ? requirements.resource : null);
    const buyerFile = body?.paymentPayload?.extensions?.[BUYER_PROOF_EXTENSION] ?? null;
    const agentFile = body?.paymentPayload?.extensions?.[AGENT_EXTENSION] ?? null;
    const mandateFile = authorizationOf(body?.paymentPayload?.extensions);
    return { requirements, payload, resourceUrl, buyerFile, agentFile, mandateFile };
  }
  // The buying agent (src/identity.js buyerAgent), when the buyer's wallet sent its badge and identity checks are on.
  // Without a badge from the wallet, the agents the paying account owns (src/identity.js payerAgents, Concordium's own
  // account check), so a seller learns who pays from any wallet, not only ours.
  async function buyingAgent(agentFile, payer) {
    if (!identity || identityMode === 'off' || !payer) return null;
    try {
      if (agentFile && identity.buyerAgent) return await identity.buyerAgent(agentFile, payer);
      return identity.payerAgents ? await identity.payerAgents(payer) : null;
    } catch { return null; }
  }
  const withAgent = (body, a) => (a ? { ...body, extensions: { ...(body.extensions || {}), [AGENT_EXTENSION]: a } } : body);

  // An agent's mandate (src/mandate.js, extensions["concordium-agent-mandate"]): an agent paying on its own shows that
  // its owner, an identity-verified adult, gave it a mandate in Concordium's credential registry that covers this
  // payment and today's total, and that the owner has not revoked it. Checked whenever a payment carries one (a revoked
  // mandate is refused everywhere), required when the seller asks extra.mandate: true, and enough for a seller's
  // extra.buyerProof when the owner's proven facts cover it. A mandate payment is bound to its /prepare ticket, which
  // the agent chooses (its presentation answers a challenge with that ticket in it, and the transaction's memo commits
  // to it), and is checked at /prepare and again when it is settled, so a revocation in between counts.
  // Returns null (none given, none asked) or { refused, result }.
  // The owner's facts in it are the ones to tell this seller (src/proof.js factsToTell).
  const unread = (result) => ({ refused: { reason: NODE_UNAVAILABLE, message: `${result.reason}. Send the same request again in a minute; if your wallet already sent the payment, don't pay a second time` }, result: null });
  async function mandateCheck(requirements, payer, mandateFile, ticket, exclude = null) {
    const asked = requiredBuyerFacts(requirements); // null: can't be read, so nothing is told and the payment is refused
    const forSeller = (r) => (r.facts ? { ...r, facts: asked ? factsToTell(r.facts, asked) : [] } : r);
    const required = requirements?.extra?.mandate === true;
    if (!mandateFile) return required ? { refused: { reason: 'mandate_required', message: `this seller sells only to agents with a mandate from their owner (paymentPayload.extensions["${MANDATE_EXTENSION}"])${approval ? ` or their owner's approval of this payment (extensions["${APPROVAL_EXTENSION}"])` : ''}` }, result: null } : null;
    if (mandateFile.type === APPROVAL_EXTENSION) {
      if (!approval) return { refused: { reason: 'approval_unsupported', message: 'this facilitator does not check owner approvals' }, result: null };
      if (!ticket) return { refused: { reason: 'invalid_payload', message: 'an approved payment goes through /prepare with a ticket of the agent\'s own, the one the approval\'s terms name' }, result: null };
      const result = await approval(mandateFile.approval, { payer, payTo: requirements.payTo, asset: requirements.asset, amount: String(requirements.amount), ref: ticket })
        .catch((err) => ({ status: 'invalid', reason: `could not be checked (${err?.message || err})` }));
      if (result.status === 'verified') return { refused: null, result: forSeller(result) };
      if (result.status === 'unavailable') return unread(result);
      const reason = { not_approved: 'approval_rejected', mismatch: 'approval_terms_mismatch', stale: 'approval_stale' }[result.status] ?? 'approval_invalid';
      return { refused: { reason, message: `the owner's approval does not hold: ${result.reason}` }, result: null };
    }
    if (!mandate || !dayTotal) return { refused: { reason: 'mandate_unsupported', message: 'this facilitator does not check agent mandates' }, result: null };
    if (!ticket) return { refused: { reason: 'invalid_payload', message: 'a mandate payment goes through /prepare with a ticket of the agent\'s own, the one its presentation answers' }, result: null };
    const ccd = String(requirements.asset).toUpperCase() === 'CCD';
    const decimals = ccd ? 6 : (await node.token(requirements.asset).catch(() => null))?.decimals;
    let spent;
    try { spent = await dayTotal(payer, requirements.asset, { exclude, decimals: decimals ?? 6 }); } catch (err) {
      return { refused: { reason: 'mandate_unchecked', message: `today's payments of the paying account could not be read (${err?.message || err})` }, result: null };
    }
    const total = String(spent + BigInt(requirements.amount));
    const result = await mandate(mandateFile, { payer, payTo: requirements.payTo, asset: requirements.asset, amount: String(requirements.amount), ref: ticket, dayTotal: total })
      .catch((err) => ({ status: 'invalid', reason: `could not be checked (${err?.message || err})` }));
    if (result.status === 'verified') return { refused: null, result: { ...forSeller(result), day_total: total } };
    if (result.status === 'unavailable') return unread(result);
    const reason = { revoked: 'mandate_revoked', expired: 'mandate_expired', over_cap: 'mandate_over_cap' }[result.status] ?? 'mandate_invalid';
    return { refused: { reason, message: `the agent's mandate does not hold: ${result.reason}` }, result };
  }
  // Next to our own reason, the matching refusal code of Agent OS Open Protocol v1.0 (spec/v1/decision-receipt-v1.md,
  // section 4; Agent OS v3.0.0, 9 Dec 2026) as reasonCode, so an agent runtime that speaks it knows why without parsing
  // our words. Only where the meaning is the same; other refusals carry no reasonCode.
  const withMandate = (body, m) => {
    const code = AGENT_OS_CODES[m?.refused?.reason];
    const out = code ? { ...body, reasonCode: code } : body;
    return m?.result ? { ...out, extensions: { ...(out.extensions || {}), [m.result.via === 'approval' ? APPROVAL_EXTENSION : MANDATE_EXTENSION]: m.result } } : out;
  };
  const ticketOk = (t) => typeof t === 'string' && /^[A-Za-z0-9_-]{22,64}$/.test(t);
  // The buyer proof a seller asks for (extra.buyerProof): null when it asks none; otherwise { refused, result }, where
  // refused is null when the paying account's proof shows every fact asked, else { reason, message }.
  // proofCheck: the buyer-proof check to use (default: this facilitator's own; /demo/adult-verifier-down passes one whose
  // node never answers).
  async function buyerCheck(requirements, payer, buyerFile, mandated = null, proofCheck = buyerProof) {
    const required = requiredBuyerFacts(requirements);
    if (required && !required.length) return null;
    if (!required) return { refused: { reason: 'invalid_payment_requirements', message: `extra.buyerProof must list facts: ${FACTS_HELP}` }, result: null };
    // An agent with a verified mandate: its owner proved these facts, for the registry that issued the mandate.
    if (!buyerFile && mandated?.status === 'verified' && !notShown(mandated.facts, required).length) {
      return { refused: null, result: { status: 'verified', via: mandated.via === 'approval' ? 'approval' : 'mandate', account: payer, owner: mandated.owner, facts: factsToTell(mandated.facts, required), required } };
    }
    if (!proofCheck) return { refused: { reason: 'buyer_proof_unsupported', message: 'this facilitator does not check buyer proofs' }, result: null };
    // A check that threw did not finish: like a node that did not answer, that is neither a valid nor an invalid proof.
    const result = await proofCheck(buyerFile, payer, required).catch((err) => ({ status: 'unavailable', reason: `could not be checked right now (${err?.message || err})`, required }));
    if (result.status === 'verified') return { refused: null, result };
    const reason = result.status === 'missing' ? 'buyer_proof_required' : result.status === 'unavailable' ? BUYER_PROOF_VERIFIER_UNAVAILABLE : 'buyer_proof_invalid';
    return { refused: { reason, message: `this seller sells only to buyers who prove ${required.join(', ')}: ${result.reason}` }, result };
  }
  const withBuyer = (body, b) => (b?.result ? { ...body, extensions: { ...(body.extensions || {}), [BUYER_PROOF_EXTENSION]: b.result } } : body);
  // What Concordium says about the seller, when identity checks are on; null when off or not available.
  async function sellerIdentity(requirements, resourceUrl) {
    if (!identity || identityMode === 'off' || typeof requirements?.payTo !== 'string') return null;
    try { return await identity.check({ resourceUrl, payTo: requirements.payTo }); } catch { return null; }
  }
  const identityRefusal = (id) => {
    if (identityMode === 'agent' && id?.outcome !== 'verified-agent') return `this facilitator sponsors only sellers whose payTo is the wallet of a registered Concordium agent for this endpoint (${id?.agent?.reason || id?.outcome || 'not read'})`;
    if (identityMode === 'proof' && id?.proof?.status !== 'verified') return `this facilitator sponsors only sellers that prove who stands behind their payTo (a zero-knowledge proof at ${PROOF_PATH}: ${id?.proof?.reason || 'none served'})`;
    return null;
  };
  const withIdentity = (body, id) => (id ? { ...body, extensions: { ...(body.extensions || {}), 'concordium-identity': id } } : body);
  // buyerDailyLimit: sponsored transactions per paying account a day (null: no limit), so one buyer can't use up the
  // daily limit for everyone.
  const perBuyer = new Map(); // account -> sponsored transactions today
  const buyerFull = (account) => buyerDailyLimit != null && (perBuyer.get(accountKey(account)) ?? 0) >= buyerDailyLimit;
  function settledToday() {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (today !== day) { day = today; settled = 0; prepares.clear(); perBuyer.clear(); tickets.clear(); }
    return settled;
  }
  // A seller on the list is sponsored. Any other seller only with fee credit (src/fees.js), when that is on: a free
  // payment left today, or CCD it deposited with the sponsor that covers one more fee.
  // The limit refusals say in words what the reason code says ("daily limit", "cap", "prepay"), so a wallet that reads
  // the message rather than our codes knows a sponsorship cap was hit, not a broken payment (Agent OS v2.4.0's
  // evaluateFacilitatorCapFallback looks for those words; 8 Dec 2026).
  const FEE_CREDIT_HELP = (reached = true) => `${reached ? 'free daily sponsorship cap reached for this seller: ' : ''}${feeCredit.freePerDay} sponsored payments a day are free for a seller not on this facilitator's list; after that the seller prepays the fees: send CCD from the payTo account to the sponsor ${sponsor} as a deposit, and each fee is taken from it. GET /fees?payTo= shows the balance and what it must be for the next payment (needed_ccd).`;
  const DAILY_LIMIT_HELP = () => `this facilitator's daily limit of ${dailyLimit} sponsored payments (its sponsorship cap) is reached; it resets at 00:00 UTC`;
  const BUYER_LIMIT_HELP = () => `daily limit per buyer reached: this facilitator sponsors at most ${buyerDailyLimit} payments per buyer account a day (its sponsorship cap); it resets at 00:00 UTC`;
  const feeCharged = (payTo) => feeCredit && !listed(payTo);
  // `prepared`: a sponsor-first payment (/prepare checked the seller's fee credit and the sponsor already paid its fee).
  // Its fee is decided: checking the credit again would count the payment against itself (its own fee is on chain by
  // now) and refuse a transaction that already moved the buyer's money (3 Dec 2026: Fizzl Pay's third payment of the day).
  // `buyer`: who asks /prepare. An account that holds one of the seller's payments may ask again for the same one.
  async function refusedSeller(requirements, { prepared = false, buyer = null } = {}) {
    if (requirements?.network !== network) return 'invalid_network';
    if (!feeCharged(requirements?.payTo)) return allowed && !listed(requirements?.payTo) ? 'seller_not_sponsored' : null;
    if (prepared) return null;
    const s = await feeCredit.standing(String(requirements?.payTo ?? '')).catch(() => null);
    if (!s) return 'fee_credit_not_read';
    return s.ok || (buyer && feeCredit.holds?.(requirements.payTo, buyer)) ? null : 'seller_fee_credit_needed';
  }
  // One payment from the seller's fee credit (src/fees.js): { release }, or { refused, message } when it has none.
  async function takeCredit(payTo, hold) {
    const credit = feeCharged(payTo) ? await feeCredit.take(payTo, hold).catch(() => null) : { ok: true, release() {} };
    if (credit?.ok) return credit;
    const refused = credit ? 'seller_fee_credit_needed' : 'fee_credit_not_read';
    return { refused, message: refusalMessage(refused) };
  }
  // The day's limit and the buyer's. Check and count right after each other, with nothing to wait for in between, so
  // payments at the same moment can't pass a limit together. countPayment returns how to take it back.
  const limitReached = (payer) => (settledToday() >= dailyLimit ? { refused: 'facilitator_daily_limit', message: DAILY_LIMIT_HELP() }
    : buyerFull(payer) ? { refused: 'buyer_daily_limit', message: BUYER_LIMIT_HELP() } : null);
  function countPayment(payer) {
    const account = accountKey(payer), on = day;
    settled += 1;
    perBuyer.set(account, (perBuyer.get(account) ?? 0) + 1);
    return () => { if (day === on) { settled -= 1; perBuyer.set(account, perBuyer.get(account) - 1); } };
  }
  // Both for one transaction that is settled here: { release }, which gives it back when nothing was sent after all.
  async function takeSlot(payTo, payer) {
    const credit = await takeCredit(payTo);
    if (credit.refused) return credit;
    const full = limitReached(payer);
    if (full) { credit.release(); return full; }
    const uncount = countPayment(payer);
    return { release() { credit.release(); uncount(); } };
  }
  const refusalMessage = (reason) => (reason === 'seller_fee_credit_needed' ? FEE_CREDIT_HELP() : reason === 'fee_credit_not_read' ? 'the sponsor\'s history could not be read from the chain just now; try again' : null);

  // Settle one payment for a seller: daily limit, the identity policy, the buyer proof it asks for, at most one
  // settlement of it at a time.
  async function settleOne(requirements, payload, resourceUrl, buyerFile = null, agentFile = null, mandateFile = null, { proofCheck = buyerProof } = {}) {
    if (sponsorFirst && submittedOf(payload)) return settleSubmitted(requirements, payload, resourceUrl, buyerFile, agentFile, mandateFile);
    if (mandateFile || requirements?.extra?.mandate === true) return { success: false, errorReason: 'invalid_payload', errorMessage: 'a mandate payment goes through /prepare (sponsor first), bound to its ticket', network, transaction: '' };
    if (settledToday() >= dailyLimit) return { success: false, errorReason: 'facilitator_daily_limit', errorMessage: DAILY_LIMIT_HELP(), network, transaction: '' };
    const id = await sellerIdentity(requirements, resourceUrl);
    const no = identityRefusal(id);
    if (no) return withIdentity({ success: false, errorReason: 'seller_identity_not_verified', errorMessage: no, network, transaction: '' }, id);
    const key = paymentKey(payload);
    if (settling.has(key)) return { success: false, errorReason: 'already_settling', network, transaction: '' };
    settling.add(key);
    try {
      let buyer = null, slot = null;
      const check = async (v) => {
        settledToday();
        if (buyerFull(v.payer)) return { errorReason: 'buyer_daily_limit', detail: BUYER_LIMIT_HELP() };
        buyer = await buyerCheck(requirements, v.payer, buyerFile, null, proofCheck);
        if (buyer?.refused) return { errorReason: buyer.refused.reason, detail: buyer.refused.message };
        const s = await takeSlot(requirements.payTo, v.payer);
        if (s.refused) return { errorReason: s.refused, detail: s.message };
        slot = s;
        return null;
      };
      // One transaction, one request: what is sent here can't also pay as a submitted transaction (settleSubmitted) or be
      // sent back (src/refund-send.js). Said when the node answers and again when it is final, as a hash is kept from then on.
      // `before`: one of those two was first. No outcome: this request gets no answer, so it hasn't paid for one.
      let sent = '', before = false;
      const s = await settlePayment({ requirements, payload, sponsor, sponsorSigner, node, now: now(), check, onSent: (hash) => { sent = hash; before = used.has(hash); used.add(hash); } })
        .catch((err) => { if (sent && !before) used.delete(sent); if (!sent) slot?.release(); throw err; });
      if (s.transaction) used.add(s.transaction); // a submitted transaction cost the sponsor a fee, settled or not: its slot stays taken
      log.info?.(`[settle] ${s.success ? 'ok' : s.errorReason} ${s.transaction || ''} payer=${s.payer ?? '-'}`);
      if (before) return { success: false, errorReason: 'invalid_payload', errorMessage: 'this transaction already paid for a request', network, transaction: s.transaction, payer: s.payer };
      const agent = s.success ? await buyingAgent(agentFile, s.payer) : null;
      return withAgent(withBuyer(withIdentity(s.detail ? { ...s, errorMessage: String(s.detail), detail: undefined } : s, id), buyer), agent);
    } finally { settling.delete(key); }
  }

  // The judge's run (src/judge.js): testnet, with the demo seller and a testnet buyer key of this service's own.
  const judge = judgeKey && demo && identity ? createJudge({ network, node, identity, buyer: judgeKey.buyer, signer: judgeKey.signer, sponsor, demo, settle: (r, p, url) => settleOne(r, p, url), now, ...(judgeKey.fetchImpl ? { fetchImpl: judgeKey.fetchImpl } : {}) }) : null;
  site.judge = Boolean(judge);

  // The sponsor-first payload: the buyer's wallet already sent the transaction /prepare signed. Nothing is submitted
  // here; the transaction is checked on chain and used for at most one request.
  async function settleSubmitted(requirements, payload, resourceUrl, buyerFile, agentFile = null, mandateFile = null) {
    const v = await verifySubmitted({ requirements, payload, sponsor, node, now: now(), used: (h) => used.has(h), notBefore: startedAt, resource: resourceUrl });
    if (!v.isValid) return { success: false, errorReason: v.invalidReason, ...(v.detail ? { errorMessage: v.detail } : {}), network, transaction: '' };
    const id = await sellerIdentity(requirements, resourceUrl);
    const m = await mandateCheck(requirements, v.payer, mandateFile, submittedOf(payload)?.ticket, v.hash);
    if (m?.refused) return withMandate(withIdentity({ success: false, errorReason: m.refused.reason, errorMessage: m.refused.message, network, transaction: v.hash, payer: v.payer }, id), m);
    const buyer = await buyerCheck(requirements, v.payer, buyerFile, m?.result);
    if (buyer?.refused) return withMandate(withBuyer(withIdentity({ success: false, errorReason: buyer.refused.reason, errorMessage: buyer.refused.message, network, transaction: v.hash, payer: v.payer }, id), buyer), m);
    if (used.has(v.hash)) return { success: false, errorReason: 'invalid_payload', errorMessage: 'this transaction already paid for a request', network, transaction: v.hash };
    used.add(v.hash);
    log.info?.(`[settle] ok (sponsor-first${m ? ', mandate' : ''}) ${v.hash} payer=${v.payer}`);
    return withMandate(withAgent(withBuyer(withIdentity({ success: true, network, transaction: v.hash, payer: v.payer, ...(v.signers?.threshold >= 2 ? { coSigned: v.signers } : {}) }, id), buyer), await buyingAgent(agentFile, v.payer)), m);
  }

  // POST /prepare: the transfer the requirements ask for, from body.sender, signed by this facilitator as sponsor.
  async function prepare(body) {
    const requirements = body?.paymentRequirements;
    const sender = typeof body?.sender === 'string' ? body.sender.trim() : '';
    const no = (status, error, message) => ({ status, body: { error, ...(message ? { message } : {}) } });
    if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(sender)) return no(400, 'invalid_sender', 'give sender: the Concordium account that will sign and send the transaction');
    const refused = (await refusedSeller(requirements, { buyer: sender })) || checkRequirements(requirements, sponsor);
    if (refused) return no(400, refused, refusalMessage(refused) ?? undefined);
    const info = await node.accountInfo(sender);
    if (!info) return no(400, 'invalid_sender', 'the sender account does not exist');
    const signed = tooManySignatures(signaturesNeeded(info));
    if (signed) return no(400, 'invalid_payload', signed);
    const missing = await payToMissing(requirements, node);
    if (missing) return no(400, 'invalid_payment_requirements', missing);
    const coSign = coSignRule(requirements, requirements.amount, info);
    if (coSign) return no(400, 'invalid_payload', coSign);
    const id = await sellerIdentity(requirements, typeof body?.resource === 'string' ? body.resource : null);
    const notVerified = identityRefusal(id);
    if (notVerified) return { status: 403, body: withIdentity({ error: 'seller_identity_not_verified', message: notVerified }, id) };
    const mandateFile = authorizationOf(body?.extensions);
    const ticket = mandateFile ? body?.ticket : undefined;
    if (mandateFile && !ticketOk(ticket)) return no(400, 'invalid_payload', 'with a mandate or an approval, send ticket: 22 to 64 characters (A-Z a-z 0-9 _ -) of your own, the one your mandate presentation or approval terms name');
    if (mandateFile && tickets.has(ticket)) return no(400, 'invalid_payload', 'that ticket was used before: choose a new one for every payment');
    for (const [k, t] of approvalsUsed) if (now() - t > 30 * 60 * 1000) approvalsUsed.delete(k);
    if (approvalKey(mandateFile) && approvalsUsed.has(approvalKey(mandateFile))) return no(400, 'invalid_payload', 'that approval was used before: the owner approves each payment once');
    const m = await mandateCheck(requirements, sender, mandateFile, ticket);
    if (m?.refused?.reason === NODE_UNAVAILABLE) return { status: 503, headers: { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS) }, body: { error: NODE_UNAVAILABLE, message: m.refused.message } };
    if (m?.refused) return { status: 403, body: withMandate({ error: m.refused.reason, message: m.refused.message }, m) };
    const buyer = await buyerCheck(requirements, sender, body?.extensions?.[BUYER_PROOF_EXTENSION] ?? null, m?.result);
    if (buyer?.refused) {
      const down = buyer.refused.reason === BUYER_PROOF_VERIFIER_UNAVAILABLE; // 503 + Retry-After, nothing signed (x402#4767)
      return { status: down ? 503 : 403, ...(down ? { headers: { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS) } } : {}), body: withMandate(withBuyer({ error: buyer.refused.reason, message: buyer.refused.message }, buyer), m) };
    }
    const ccd = String(requirements.asset).toUpperCase() === 'CCD';
    const token = ccd ? null : await node.token(requirements.asset);
    if (!ccd && !token) return no(400, 'invalid_exact_asset_mismatch', 'no such token');
    const balance = await node.balance(sender, ccd ? 'CCD' : requirements.asset).catch((err) => { if (err?.unavailable) throw err; return null; });
    if (balance !== null && balance < BigInt(requirements.amount)) return no(400, 'insufficient_funds');
    if (!ccd && node.checkTransfer) {
      const r = await node.checkTransfer(requirements.asset, sender, requirements.payTo, BigInt(requirements.amount), token.decimals);
      if (r) return no(400, 'invalid_payload', `the token does not allow this transfer (allow or deny list): ${r}`);
    }
    const nonce = await node.nextNonce(sender);
    const key = `${accountKey(sender)}:${nonce}`;
    const TOO_MANY = { refused: 'too_many_prepares', message: 'send or drop the transaction already prepared for this account first' };
    settledToday();
    const full = (prepares.get(key) ?? 0) >= MAX_PREPARES_PER_NONCE ? TOO_MANY : prepares.has(key) ? null : limitReached(sender);
    if (full) return no(429, full.refused, full.message);
    let p;
    const resource = typeof body?.resource === 'string' ? body.resource : null;
    try { p = await preparePayment({ requirements, sender, sponsor, sponsorSigner, nonce, token, signatures: signaturesNeeded(info), now: now(), resource, ...(ticket ? { ticket } : {}) }); } catch (err) { return no(400, err.reason || 'invalid_payment_requirements', err.message); }
    // Counted before it leaves here: once the wallet sends it, it costs the sponsor a fee. Of all that is prepared for this
    // nonce only one can land, so together they are one payment for the day and for the buyer, and one for each seller
    // that is asked for, until the last one expires (and 90 s for it to show in the history).
    const credit = await takeCredit(requirements.payTo, { key, until: p.expiry * 1000 + 90_000 });
    if (credit.refused) return no(400, credit.refused, credit.message);
    settledToday();
    const asked = prepares.get(key) ?? 0;
    const late = asked >= MAX_PREPARES_PER_NONCE ? TOO_MANY : asked ? null : limitReached(sender);
    if (late) { credit.release(); return no(429, late.refused, late.message); }
    if (!asked) countPayment(sender);
    prepares.set(key, asked + 1);
    if (ticket) tickets.add(ticket);
    if (approvalKey(mandateFile)) approvalsUsed.set(approvalKey(mandateFile), now());
    log.info?.(`[prepare] ${sender} nonce=${nonce} to=${requirements.payTo} ${requirements.amount} ${requirements.asset}`);
    return { status: 200, body: withMandate(withBuyer(withIdentity({ transaction: p.transaction, ticket: p.ticket, expiry: p.expiry, memo: p.memo, receipt: p.receipt, payload: { submittedTransaction: { hash: '<the hash your wallet returns>', ticket: p.ticket, ...(p.receipt.resource ? { resource: p.receipt.resource } : {}) } } }, id), buyer), m) };
  }

  // A receipt against the chain (src/receipt.js): did this transaction pay exactly what the receipt says? Free,
  // read-only; anyone holding a receipt and its transaction can ask (or check the same against any node).
  async function receiptCheck(body) {
    const receipt = body?.receipt;
    const tx = String(body?.tx ?? body?.transaction ?? '').toLowerCase();
    const problem = receiptProblem(receipt);
    if (problem) return { status: 400, body: { valid: false, reason: problem } };
    if (!/^[0-9a-f]{64}$/.test(tx)) return { status: 400, body: { valid: false, reason: 'give tx: the transaction hash' } };
    if (receipt.network !== network) return { status: 400, body: { valid: false, reason: `this facilitator reads ${network}, the receipt is for ${receipt.network}` } };
    let o;
    try { o = await node.outcome(tx); } catch (err) { return { status: 503, body: { valid: false, reason: `the chain could not be read (${err?.message || err})` } }; }
    const r = checkReceipt(receipt, o);
    return { status: 200, body: { ...r, tx, network, ...(r.valid ? { time: r.time ? new Date(r.time).toISOString() : null, payTo: receipt.payTo, asset: receipt.asset, amount: receipt.amount, resource: receipt.resource } : {}) } };
  }

  // A refund against the chain (src/receipt.js checkRefund): did refund_tx send the payment tx made with this receipt
  // back to the account that paid? Free, read-only; x402 Doctor asks here for token refunds, which its wallet proxy
  // can't read.
  async function refundCheck(body) {
    const receipt = body?.receipt;
    const tx = String(body?.tx ?? '').toLowerCase();
    const refundTx = String(body?.refund_tx ?? '').toLowerCase();
    const problem = receiptProblem(receipt);
    if (problem) return { status: 400, body: { valid: false, reason: problem } };
    if (!/^[0-9a-f]{64}$/.test(tx) || !/^[0-9a-f]{64}$/.test(refundTx)) return { status: 400, body: { valid: false, reason: 'give tx (the payment) and refund_tx (the refund): transaction hashes' } };
    if (tx === refundTx) return { status: 400, body: { valid: false, reason: 'the refund is the payment itself' } };
    if (receipt.network !== network) return { status: 400, body: { valid: false, reason: `this facilitator reads ${network}, the receipt is for ${receipt.network}` } };
    let paid, back;
    try { [paid, back] = await Promise.all([node.outcome(tx), node.outcome(refundTx)]); } catch (err) { return { status: 503, body: { valid: false, reason: `the chain could not be read (${err?.message || err})` } }; }
    const p = checkReceipt(receipt, paid);
    if (!p.valid) return { status: 200, body: { valid: false, reason: `the payment does not hold: ${p.reason}`, tx, refund_tx: refundTx, network } };
    const r = checkRefund(receipt, p.payer, back);
    return { status: 200, body: { ...r, ...(r.valid && r.time ? { time: new Date(r.time).toISOString() } : {}), payer: p.payer, tx, refund_tx: refundTx, network } };
  }

  // settleOne is also offered to routes mounted in front of this server (checkout/routes.js: a pay link settles through it).
  // All headers of a request together. Node stops at 16 KB (431), and a payment with post-quantum signatures can be larger.
  const server = http.createServer({ maxHeaderSize: 64 * 1024 }, async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    // Per-client limits on the routes that make this service work (src/limits.js); null turns them off.
    const wait = limits ? limits(req, /^\/transactions\/[^/]+$/.test(path) ? '/transactions/:tx' : /^\/delivery\/[^/]+$/.test(path) ? '/delivery/:tx' : path) : null;
    if (wait) return tooMany(res, wait, req);
    try {
      if (req.method === 'GET' && path.startsWith('/site/')) {
        const f = siteFile(path, new URL(req.url, 'http://x').searchParams.get('v'));
        if (!f) return json(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': f.type, 'cache-control': f.cache });
        return res.end(f.body);
      }
      // The overview also at /facilitator, for a host whose root is another page (checkout.fizzl.eu shows Checkout).
      if (req.method === 'GET' && (path === '/' || path === '/facilitator')) {
        const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
        const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
        const onChain = history ? await history.get().catch(() => null) : null;
        const html = page({ network, sponsor, settledToday: settledToday(), dailyLimit, sellersOnly: !!allowed, base: host ? `${proto}://${host}` : '', history: onChain, identityMode: identity ? identityMode : 'off', demo: Boolean(demo), buyerProof: Boolean(buyerProof), statement: Boolean(statement), feeCredit: feeCredit ? { freePerDay: feeCredit.freePerDay } : null, operator: operator ? operatorBlock((publicUrl || (host ? `${proto}://${host}` : '')).replace(/\/+$/, '')) : null, site });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
      }
      if (req.method === 'GET' && path === '/health') {
        const onChain = history ? await history.get().catch(() => null) : null;
        return json(res, 200, { ok: true, network, sponsor, settled_today: settledToday(), daily_limit: dailyLimit, ...(onChain ? { sponsored: onChain.sponsored, sponsored_today: onChain.sponsored_today, fees_ccd: onChain.fees_ccd } : {}) }, OPEN);
      }
      // What Concordium says about a seller, before it goes live: /identity?url=<paid endpoint>&payTo=<account>.
      if (req.method === 'GET' && path === '/identity') {
        const q = new URL(req.url, 'http://x').searchParams;
        const payTo = q.get('payTo') || '';
        if (!identity || !/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(payTo)) return json(res, 400, { error: 'give payTo (a Concordium account) and url (the paid endpoint)' });
        const id = await identity.check({ resourceUrl: q.get('url') || null, payTo }).catch(() => null);
        return json(res, id ? 200 : 503, id ?? { error: 'could not read' }, OPEN);
      }
      if (req.method === 'GET' && path === '/schema/concordium-identity.json') {
        res.writeHead(200, { 'content-type': 'application/schema+json', 'cache-control': 'public, max-age=300', ...OPEN });
        return res.end(IDENTITY_SCHEMA);
      }
      if (feeCredit && req.method === 'GET' && path === '/fees') {
        const payTo = new URL(req.url, 'http://x').searchParams.get('payTo')?.trim() ?? '';
        if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(payTo)) return json(res, 400, { error: 'give payTo: the seller\'s Concordium account' }, OPEN);
        if (listed(payTo)) return json(res, 200, { payTo, listed: true, ok: true, note: 'on this facilitator\'s list: sponsored without fee credit' }, OPEN);
        const s = await feeCredit.standing(payTo).catch(() => null);
        if (!s) return json(res, 503, { error: 'the sponsor\'s history could not be read from the chain just now' }, OPEN);
        return json(res, 200, { ...s, listed: false, sponsor, how: FEE_CREDIT_HELP(!s.ok) }, OPEN);
      }
      // Can this payTo be paid in each token here (allow and deny lists, paused)? src/payto.js.
      if (payToCheck && req.method === 'GET' && path === '/payto') {
        const account = new URL(req.url, 'http://x').searchParams.get('payTo')?.trim() ?? '';
        if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(account)) return json(res, 400, { error: 'give payTo: the seller\'s Concordium account' }, OPEN);
        const out = await payToCheck(account).catch(() => undefined);
        if (out === undefined) return json(res, 503, { error: 'the chain could not be read just now' }, OPEN);
        if (out === null) return json(res, 404, { error: 'no such account on this network' }, OPEN);
        return json(res, 200, { network, ...out }, OPEN);
      }
      // The public numbers (src/stats.js): JSON for a program, the page (src/stats-page.js) for a browser.
      // The page fetches /stats.json: one URL per kind, so a browser's cache never hands the page back as the JSON
      // (30 Nov 2026: Safari did, as /stats served both); /stats itself varies on Accept for that reason.
      if (stats && req.method === 'GET' && (path === '/stats' || path === '/stats/' || path === '/stats.json')) {
        const accept = String(req.headers.accept || '');
        if (path !== '/stats.json' && /text\/html/.test(accept) && !/application\/json/.test(accept.split(',')[0])) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', vary: 'Accept' });
          return res.end(statsPage(chainName(network), site));
        }
        const s = await stats.get().catch(() => null);
        return json(res, s ? 200 : 503, s ?? { error: 'the chain could not be read just now' }, { ...OPEN, vary: 'Accept' });
      }
      // Every sponsored transaction with a search (src/explorer.js): the page for a browser, the JSON for a program.
      if (explorer && req.method === 'GET' && (path === '/transactions' || path === '/transactions/' || path === '/transactions.json')) {
        const params = new URL(req.url, 'http://x').searchParams;
        const q = (params.get('q') || '').slice(0, 100);
        const data = await explorer.get().catch(() => null);
        const ans = data ? explorerAnswer(data, { q, page: params.get('page') || 1, outside: params.get('who') === 'outside' }) : null;
        if (path === '/transactions.json') {
          if (!ans) return json(res, 503, { error: 'the chain could not be read just now' }, OPEN);
          // The same page also as `transactions`, in the field names other feeds use (txHash, payTo, timestamp, url),
          // so a wallet that reconciles a payment against a facilitator's feed (Agent OS's FacilitatorRegistry, 8 Dec
          // 2026) finds it here without knowing our names. `items` stays as it was.
          const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
          const base = (publicUrl || (host ? `${req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https'}://${host}` : '')).replace(/\/+$/, '');
          // delivery (src/delivery.js): where the proof of what was delivered for that payment is, for payments into a
          // seller whose answers are recorded (Fizzl Pay); absent for all others.
          const transactions = ans.items.map((r) => ({ txHash: r.tx, payTo: r.to, payer: r.from, timestamp: r.time, network, asset: r.asset, amount: r.amount, ok: r.ok, kind: r.kind, memo: r.memo, receipt: r.receipt, ...(base ? { url: `${base}/transactions/${r.tx}` } : {}), ...(base && delivery?.recorded(r) ? { delivery: `${base}/delivery/${r.tx}` } : {}) }));
          return json(res, 200, { ...ans, transactions }, OPEN);
        }
        res.writeHead(ans ? 200 : 503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(explorerPage(ans ?? { network, sponsor, q }, { site, ...(ans ? {} : { error: 'The chain could not be read just now. Try again in a minute.' }) }));
      }
      // One transaction (src/explorer-page.js transactionPage): its memo, receipt fingerprint and the payee's identity.
      if (explorer && req.method === 'GET' && /^\/transactions\/[^/]+$/.test(path)) {
        const hash = decodeURIComponent(path.slice('/transactions/'.length)).toLowerCase().slice(0, 80);
        const data = await explorer.get().catch(() => null);
        if (!data) {
          res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
          return res.end(explorerPage({ network, sponsor, q: '' }, { site, error: 'The chain could not be read just now. Try again in a minute.' }));
        }
        const row = findTx(data, hash);
        const id = row?.to && identity ? await Promise.race([identity.check({ resourceUrl: null, payTo: row.to }), new Promise((r) => setTimeout(() => r(null), 8000))]).catch(() => null) : undefined;
        res.writeHead(row ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(transactionPage(network, row, { site, identity: id, notFound: row ? null : hash }));
      }
      // What was delivered for one payment (src/delivery.js): Fizzl Pay's proof, for a payment this facilitator settled.
      if (delivery && req.method === 'GET' && /^\/delivery\/[^/]+$/.test(path)) {
        const out = await delivery.get(path.slice('/delivery/'.length).slice(0, 80)); // a hash needs no decoding
        return json(res, out.status, out.body, OPEN);
      }
      if (req.method === 'GET' && path === '/payments') {
        const onChain = history ? await history.get().catch(() => null) : null;
        return json(res, onChain ? 200 : 503, onChain ?? { error: 'payment history unavailable' }, OPEN);
      }
      // An agent's statement: what the paying account sent through this facilitator, read from the chain.
      if (req.method === 'GET' && path === '/statement') {
        const account = new URL(req.url, 'http://x').searchParams.get('account') || '';
        if (!statement || !/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(account)) return json(res, 400, { error: 'give account: the Concordium account an agent pays from' }, OPEN);
        const s = await statement(account).catch(() => null);
        return json(res, s ? 200 : 503, s ?? { error: 'could not read the account history' }, OPEN);
      }
      if (req.method === 'GET' && path === '/supported') {
        const extensions = [...(identity && identityMode !== 'off' ? ['concordium-identity', AGENT_EXTENSION] : []), ...(buyerProof ? [BUYER_PROOF_EXTENSION] : []), ...(mandate ? [MANDATE_EXTENSION] : []), ...(approval ? [APPROVAL_EXTENSION] : [])];
        const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
        const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
        const base = (publicUrl || (host ? `${proto}://${host}` : '')).replace(/\/+$/, '');
        const extra = { feePayer: sponsor, ...(sponsorFirst && base ? { prepare: `${base}/prepare` } : {}) };
        return json(res, 200, { kinds: [{ x402Version: 2, scheme: 'exact', network, extra }], extensions, signers: { [network]: [sponsor] }, ...(operator ? { operator: operatorBlock(base) } : {}), ...(delivery ? { delivery: delivery.info(base) } : {}) }, OPEN);
      }
      if (req.method === 'POST' && path === '/receipt') {
        const out = await receiptCheck(await readBody(req));
        return json(res, out.status, out.body, OPEN);
      }
      if (refunder && req.method === 'POST' && path === '/refund/send') {
        const out = await refunder.send(req, await readBody(req));
        return json(res, out.status, out.body);
      }
      if (req.method === 'POST' && path === '/refund') {
        const out = await refundCheck(await readBody(req));
        return json(res, out.status, out.body, OPEN);
      }
      if (crossBuyerProof && req.method === 'POST' && path === '/buyer-proof/check') {
        const b = await readBody(req);
        const facts = askedFacts(b?.facts ?? []);
        if (!facts) return json(res, 400, { error: `facts: a list of ${FACTS_HELP}` }, OPEN);
        if (b?.binding !== undefined && b.binding !== 'payer-key' && b.binding !== 'origin+payer') return json(res, 400, { error: "binding: 'payer-key' (CIS-8: the facts' holder controls the paying address) or 'origin+payer'" }, OPEN);
        const r = await crossBuyerProof(b?.origin, b?.proof ?? null, b?.payer, facts, b?.binding === 'payer-key' ? { needBinding: 'payer-key' } : {}).catch((err) => ({ status: 'invalid', reason: `could not be checked (${err?.message || err})` }));
        return json(res, 200, { ...r, network }, OPEN);
      }
      if (sponsorFirst && req.method === 'POST' && path === '/prepare') {
        // The node didn't answer one of its questions: nothing was signed, and the same request can work in a minute.
        const out = await prepare(await readBody(req)).catch((err) => {
          if (!err?.unavailable) throw err;
          log.warn?.(`[prepare] ${err.message}`);
          return { status: 503, headers: { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS) }, body: { error: NODE_UNAVAILABLE, message: 'the Concordium node did not answer just now; nothing was signed: try again in a minute' } };
        });
        return json(res, out.status, out.body, out.headers);
      }
      if (req.method === 'POST' && (path === '/verify' || path === '/settle')) {
        const { requirements, payload, resourceUrl, buyerFile, agentFile, mandateFile } = parts(await readBody(req));
        const refused = await refusedSeller(requirements, { prepared: sponsorFirst && Boolean(submittedOf(payload)) });
        if (path === '/verify') {
          if (refused) return json(res, 200, { isValid: false, invalidReason: refused, ...(refusalMessage(refused) ? { invalidMessage: refusalMessage(refused) } : {}) });
          const v = sponsorFirst && submittedOf(payload)
            ? await verifySubmitted({ requirements, payload, sponsor, node, now: now(), used: (h) => used.has(h), notBefore: startedAt, resource: resourceUrl })
            : await verifyPayment({ requirements, payload, sponsor, node, now: now() });
          if (!v.isValid) return json(res, 200, { isValid: false, invalidReason: v.invalidReason, ...(v.detail ? { invalidMessage: v.detail } : {}) });
          const id = await sellerIdentity(requirements, resourceUrl);
          const no = identityRefusal(id);
          if (no) return json(res, 200, withIdentity({ isValid: false, invalidReason: 'seller_identity_not_verified', invalidMessage: no }, id));
          if ((mandateFile || requirements?.extra?.mandate === true) && !(sponsorFirst && submittedOf(payload))) return json(res, 200, { isValid: false, invalidReason: 'invalid_payload', invalidMessage: 'a mandate payment goes through /prepare (sponsor first), bound to its ticket' });
          const m = await mandateCheck(requirements, v.payer, mandateFile, submittedOf(payload)?.ticket, v.hash);
          if (m?.refused) return json(res, 200, withMandate(withIdentity({ isValid: false, invalidReason: m.refused.reason, invalidMessage: m.refused.message, payer: v.payer }, id), m));
          const buyer = await buyerCheck(requirements, v.payer, buyerFile, m?.result);
          if (buyer?.refused) return json(res, 200, withMandate(withBuyer(withIdentity({ isValid: false, invalidReason: buyer.refused.reason, invalidMessage: buyer.refused.message, payer: v.payer }, id), buyer), m));
          return json(res, 200, withMandate(withAgent(withBuyer(withIdentity({ isValid: true, payer: v.payer, ...(v.signers?.threshold >= 2 ? { coSigned: v.signers } : {}) }, id), buyer), await buyingAgent(agentFile, v.payer)), m));
        }
        if (refused) return json(res, 200, { success: false, errorReason: refused, ...(refusalMessage(refused) ? { errorMessage: refusalMessage(refused) } : {}), network: requirements?.network ?? network, transaction: '' });
        return json(res, 200, await settleOne(requirements, payload, resourceUrl, buyerFile, agentFile, mandateFile));
      }
      // The testnet own-badge cards of 26 Nov (src/badge-cards.js): exactly the bytes whose hash is on chain.
      const cardId = badgeCards && req.method === 'GET' ? BADGE_CARD_PATH.exec(path)?.[1] : null;
      if (cardId && badgeCards.has(cardId)) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache', 'x-robots-tag': 'noindex', ...OPEN });
        return res.end(badgeCards.get(cardId));
      }
      if (demo?.proof && req.method === 'GET' && path === PROOF_PATH) {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...OPEN });
        return res.end(demo.proof);
      }
      if (demo && req.method === 'GET' && path === '/.well-known/agent-card.json') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...OPEN });
        return res.end(demo.card);
      }
      if (judge && req.method === 'GET' && path === '/judge') {
        const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
        const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
        const last = await judge.lastRun((publicUrl || `${proto}://${host}`).replace(/\/+$/, '')).catch(() => null);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(judgePage(last, site));
      }
      if (judge && req.method === 'POST' && path === '/judge/run') {
        const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
        const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
        const visitor = clientOf(req); // the address our host's proxy saw, not one the client wrote (src/limits.js)
        const r = await judge.run((publicUrl || `${proto}://${host}`).replace(/\/+$/, ''), visitor);
        return json(res, r.ok || r.steps ? 200 : 429, r);
      }
      // /demo/borrowed: a seller that shows the demo agent's badge but asks to be paid at another account. It exists
      // only to be refused (the judge's run, and anyone checking it with x402 Doctor): it never takes a payment.
      if (judge && req.method === 'GET' && path === '/demo/borrowed') {
        const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
        const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
        const resource = { url: `${proto}://${host}${path}`, description: 'Demo: a seller showing a borrowed Verified by Concordium badge (its payTo is not the agent\'s wallet). It takes no payments.', mimeType: 'application/json' };
        const requirements = { scheme: 'exact', network, amount: demo.amount ?? '1000', asset: demo.asset ?? 'CCD', payTo: judge.borrowedPayTo, maxTimeoutSeconds: 120, extra: { feePayer: sponsor } };
        const paid = req.headers['payment-signature'] || req.headers['x-payment'];
        const body = { x402Version: 2, error: paid ? 'this demo seller only exists to be refused; it takes no payments' : 'payment required', resource, accepts: [requirements] };
        res.writeHead(402, { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(body)).toString('base64'), 'cache-control': 'no-store' });
        return res.end(JSON.stringify(body));
      }
      // /demo/adult: the same seller, selling only to buyers who prove they are 18 or older (extra.buyerProof).
      // /demo/adult-verifier-down (testnet only): its twin whose buyer-proof verifier cannot reach the Concordium node, so a
      // valid proof with a signed payment gets 503 buyer_proof_verifier_unavailable + Retry-After and nothing is signed or
      // sent (x402#4767; for the joint outage check with Agent OS, 17 Dec 2026). It offers no /prepare: in the sponsor-first
      // flow the buyer's wallet sends the transfer itself, which this route could not stop.
      const verifierDown = path === '/demo/adult-verifier-down' && Boolean(buyerProof) && network === TESTNET_NETWORK;
      // /demo/paid-dropped (testnet only): /demo/paid, but the answer is lost on purpose after settling (src/dropped.js).
      const dropped = path === DROPPED_PATH && network === TESTNET_NETWORK;
      const adult = (path === '/demo/adult' && Boolean(buyerProof)) || verifierDown;
      if (demo && req.method === 'GET' && (path === '/demo/paid' || adult || dropped)) {
        const host = String(req.headers.host ?? '').replace(/[^A-Za-z0-9.:-]/g, '');
        const proto = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
        const resource = { url: `${proto}://${host}${path}`, description: verifierDown ? 'Test route (Concordium testnet only): the same adults-only seller as /demo/adult, but its buyer-proof verifier cannot reach the Concordium node, so a paid request gets 503 buyer_proof_verifier_unavailable with Retry-After and nothing is settled (x402#4767)' : dropped ? 'Test route (Concordium testnet only): settles your payment, then drops the connection before the answer, on purpose. Send the same request again, 2 seconds later or more, with the same payment and payment-identifier: you get the answer, and nothing is settled twice' : adult ? 'Demo: a paid answer on Concordium testnet for adults only: the buyer proves, with zero knowledge, that an adult stands behind the paying account' : 'Demo: a paid answer on Concordium testnet, settled by this facilitator', mimeType: 'application/json' };
        const requirements = { scheme: 'exact', network, amount: demo.amount ?? '1000', asset: demo.asset ?? 'CCD', payTo: demo.payTo, maxTimeoutSeconds: 120, extra: { feePayer: sponsor, ...(sponsorFirst && !verifierDown ? { prepare: `${(publicUrl || `${proto}://${host}`).replace(/\/+$/, '')}/prepare` } : {}), ...(adult ? { buyerProof: ['adult'] } : {}) } };
        // What a buyer needs to know to pay /demo/adult: the facts, the challenge its proof is made for, and where to make it.
        const extensions = adult ? {
          // What the seller requires, apart from how it is proved: the facts, and the proofs it accepts for them.
          [BUYER_REQUIREMENTS_EXTENSION]: { info: buyerRequirementsInfo({ facts: ['adult'], network, make: buyerProofPage(network) }) },
          [BUYER_PROOF_EXTENSION]: { info: { facts: ['adult'], challenge: 'sha256("concordium-x402-buyer-proof:v1|<network>|<the account you pay from>")', make: buyerProofPage(network) } },
          // An agent paying on its own may show its owner's mandate instead (src/mandate.js), through /prepare with a ticket of its own.
          ...(mandate && !verifierDown ? { [MANDATE_EXTENSION]: { info: { instead_of: BUYER_PROOF_EXTENSION, challenge: 'sha256("concordium-x402-mandate:v1|<network>|<the account you pay from>|<payTo>|<asset>|<amount>|<your /prepare ticket>")', prepare: 'POST /prepare with { paymentRequirements, sender, ticket, extensions: { "concordium-agent-mandate": … } }' } } } : {}),
          // Or its owner's approval of this one payment, an Agent OS DecisionReceipt v1 (src/approval.js).
          ...(approval && !verifierDown ? { [APPROVAL_EXTENSION]: { info: { instead_of: BUYER_PROOF_EXTENSION, receipt: 'Agent OS Open Protocol v1.0 DecisionReceipt, signer.scheme concordium-account (the owner), decision approved, agent_id = the account you pay from', terms: '{ mode: "structured-terms", title: "x402 payment", category: "payment", terms: { network, payer, payTo, asset, amount, ticket } }', prepare: 'POST /prepare with { paymentRequirements, sender, ticket, extensions: { "agent-os-decision-receipt": { receipt, ownerProof } } }' } } } : {}),
        } : dropped ? DROPPED_EXTENSIONS : undefined;
        const required = (error) => {
          const body = { x402Version: 2, error, resource, accepts: [requirements], ...(extensions ? { extensions } : {}) };
          res.writeHead(402, { 'content-type': 'application/json', 'payment-required': Buffer.from(JSON.stringify(body)).toString('base64'), 'cache-control': 'no-store' });
          return res.end(JSON.stringify(body));
        };
        // Something could not be read (TRY_AGAIN, src/scheme.js): not a 402, which would ask the buyer for another payment.
        const tryAgain = (s) => json(res, 503, { x402Version: 2, error: s.errorReason, ...(s.errorMessage ? { message: s.errorMessage } : {}) }, { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS) });
        const header = req.headers['payment-signature'] || req.headers['x-payment'];
        if (!header) return required('payment required');
        let paymentPayload;
        try { paymentPayload = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')); } catch { return required('the payment header is not base64 JSON'); }
        if (verifierDown && submittedOf(paymentPayload?.payload)) return json(res, 400, { error: 'invalid_payload', message: 'this test route takes only the classic payment (the facilitator submits it after its checks); it offers no /prepare' });
        if (dropped) {
          const id = paymentIdOf(paymentPayload);
          if (!id) return json(res, 400, { error: 'payment_identifier_required', message: 'this test route needs extensions["payment-identifier"].info.id in the payment (16 to 128 characters of A-Z a-z 0-9 _ -, random): it is how your retry gets the lost answer. Nothing was settled; the same payment can be sent again with an id.' });
          // Which payment this is, however its JSON is written.
          const submitted = submittedOf(paymentPayload?.payload);
          const paid = submitted ? [submitted.hash, submitted.ticket] : paymentKey(paymentPayload?.payload);
          const { conflict, answer, drop } = await droppedAnswers.take(id, paid, async () => {
            const s = await settleOne(requirements, paymentPayload?.payload, resource.url);
            if (!s.success) return TRY_AGAIN.has(s.errorReason) ? { status: 503, unsure: true, s } : { status: 402, error: paymentError(s) };
            return { status: 200, receipt: Buffer.from(JSON.stringify(s)).toString('base64'), body: JSON.stringify({ paid: true, recovered: true, message: 'Paid on Concordium. The first answer to this payment was dropped on purpose; this is that answer, and nothing was settled again.', transaction: s.transaction, payer: s.payer, identity: s.extensions?.['concordium-identity'] ?? null }) };
          });
          if (conflict) return json(res, 409, { error: 'payment_identifier_conflict', message: 'this payment-identifier already belongs to another payment. For the answer to that purchase, send that same payment again (do not sign a new one); for another purchase, use a new id. This request settled nothing.' + (submitted ? ' The transaction you sent is on chain already: send it with a new id within 3 minutes of its landing, or it can no longer pay for anything here.' : ' Its payment can still be sent with a new id, as long as it has not expired and its nonce is still the next one.') });
          if (answer.status === 503) return tryAgain(answer.s);
          if (answer.status !== 200) return required(answer.error);
          if (drop) { log.info?.('[demo] paid-dropped: settled, connection dropped on purpose'); return req.socket.destroy(); }
          res.writeHead(200, { 'content-type': 'application/json', 'payment-response': answer.receipt, 'cache-control': 'no-store' });
          return res.end(answer.body);
        }
        const s = await settleOne(requirements, paymentPayload?.payload, resource.url, paymentPayload?.extensions?.[BUYER_PROOF_EXTENSION] ?? null, null, authorizationOf(paymentPayload?.extensions), verifierDown ? { proofCheck: verifierUnreachable } : {});
        // The verifier could not finish (x402#4767): 503 with Retry-After, not a 402; settleOne settled nothing.
        if (!s.success && s.errorReason === BUYER_PROOF_VERIFIER_UNAVAILABLE) {
          // The body is exactly { x402Version, error } (x402#4767); the reason's detail goes to the log only.
          if (s.errorMessage) log.warn?.(`[facilitator] ${s.errorReason}: ${s.errorMessage}`);
          return json(res, 503, { x402Version: 2, error: s.errorReason }, { 'retry-after': String(VERIFIER_RETRY_AFTER_SECONDS) });
        }
        if (TRY_AGAIN.has(s.errorReason)) return tryAgain(s);
        if (!s.success) return required(paymentError(s));
        res.writeHead(200, { 'content-type': 'application/json', 'payment-response': Buffer.from(JSON.stringify(s)).toString('base64'), 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ paid: true, message: adult ? 'Paid on Concordium by a buyer who proved an adult stands behind the paying account; this facilitator sponsored the fee.' : 'Paid on Concordium: the buyer signed, this facilitator sponsored the fee.', transaction: s.transaction, payer: s.payer, identity: s.extensions?.['concordium-identity'] ?? null, ...(adult ? { buyer: s.extensions?.[BUYER_PROOF_EXTENSION] ?? null } : {}), ...(s.extensions?.[MANDATE_EXTENSION] ? { mandate: s.extensions[MANDATE_EXTENSION] } : {}) }));
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (err?.status) return json(res, err.status, { error: err.message });
      log.error?.(`[facilitator] ${err?.message}`);
      return json(res, 500, { error: 'facilitator error' });
    }
  });
  server.settleOne = settleOne;
  server.fizzlSite = site;
  return server;
}
