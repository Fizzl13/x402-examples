// The x402 "exact" scheme on Concordium (x402-foundation/x402 specs/schemes/exact/scheme_exact_concordium.md, the
// same scheme @x402/concordium implements): the buyer signs a V1 sponsored transfer of CCD or a protocol-level token
// (PLT) to the seller, naming this facilitator as sponsor (extra.feePayer); the facilitator checks it, adds its
// signature as sponsor (paying the fee) and submits it. It never holds the buyer's funds. SPEC.md lists the checks
// this facilitator adds on top of the spec's.
import {
  AccountAddress, AccountTransactionType, CcdAmount, SequenceNumber, Transaction, TransactionExpiry,
} from '@concordium/web-sdk';
import { CborAccountAddress, TokenAmount, TokenId, createTokenUpdatePayload, parseTokenUpdatePayload } from '@concordium/web-sdk/plt';

export const NETWORKS = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': { name: 'Concordium', testnet: false },
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': { name: 'Concordium Testnet', testnet: true },
};
export const CCD_DECIMALS = 6;
const EXPIRY_SLACK_SECONDS = 30;

// One Concordium account has many addresses: its last three bytes are a counter, and every value is an alias of the same
// account. So accounts are counted and compared by this one, never by the address as it was written.
export function accountKey(address) {
  try { return AccountAddress.toBase58(AccountAddress.getAlias(AccountAddress.fromBase58(address), 0)); } catch { return String(address); }
}
export const sameAccount = (a, b) => a === b || accountKey(a) === accountKey(b);

const isCcd = (asset) => typeof asset === 'string' && asset.toUpperCase() === 'CCD';
const bad = (invalidReason, detail) => ({ isValid: false, invalidReason, ...(detail ? { detail } : {}) });

// What a seller asks: checked before anything else, the same on /verify and /settle.
export function checkRequirements(req, sponsor) {
  if (!req || typeof req !== 'object') return 'invalid_payment_requirements';
  if (req.scheme !== 'exact') return 'unsupported_scheme';
  if (!NETWORKS[req.network]) return 'invalid_network';
  if (typeof req.amount !== 'string' || !/^\d+$/.test(req.amount) || BigInt(req.amount) === 0n) return 'invalid_payment_requirements';
  if (typeof req.payTo !== 'string' || !safeAddress(req.payTo)) return 'invalid_payment_requirements';
  if (typeof req.asset !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(req.asset)) return 'invalid_payment_requirements';
  const named = feePayerOf(req);
  if (named !== undefined && named !== sponsor) return 'invalid_payment_requirements';
  if (req.extra?.coSignAbove !== undefined && !/^\d{1,30}$/.test(String(req.extra.coSignAbove))) return 'invalid_payment_requirements';
  return null;
}

// Co-signed payments (extra.coSignAbove, in the asset's smallest unit): a Concordium account can need more than one
// signature for every transaction (its account threshold: credentials that must each sign), with no smart contract.
// An owner who gives an agent such an account (the agent's key plus the owner's) makes every payment from it a
// payment the owner signed too. A seller that wants that above an amount names the amount; a payment above it from an
// account with threshold 1 is refused before anything is signed. The threshold is read from the chain, and the
// signature check already demands that many credentials' signatures.
export function coSignRule(req, amount, info) {
  const above = req?.extra?.coSignAbove;
  const threshold = Number(info?.accountThreshold ?? 1);
  if (above === undefined || BigInt(amount) <= BigInt(above) || threshold >= 2) return null;
  return `above ${above} (smallest units) this seller asks for a co-signed payment: pay from an account that needs 2 or more signatures (Concordium account threshold); this one needs ${threshold}`;
}
// A payTo that is a valid address but no account on this chain (a mainnet account named in a testnet 402): the transfer
// would be rejected on chain, after the sponsor signed for it and paid its fee. Null when it exists; a node that can't be
// asked throws. `node.accountExists(address)` -> true or false.
export async function payToMissing(req, node) {
  if (!node.accountExists || await node.accountExists(req.payTo)) return null;
  return `payTo ${req.payTo} is no account on ${NETWORKS[req.network].name}: a payment to it can't land, so nothing was signed`;
}
// How many signatures a transaction from this account carries: the key thresholds of the first `accountThreshold`
// credentials (by index), as a wallet holding those keys signs. 1 for an ordinary account.
export function signaturesNeeded(info) {
  const creds = Object.entries(info?.accountCredentials ?? {}).sort(([a], [b]) => Number(a) - Number(b)).slice(0, Number(info?.accountThreshold ?? 1));
  const n = creds.reduce((sum, [, c]) => sum + Number(c?.value?.contents?.credentialPublicKeys?.threshold ?? 1), 0);
  return Math.max(1, n);
}
// Every signature adds 100 energy to the fee, and an account can ask for hundreds. The sponsor pays for at most five
// (an agent and its owner with two keys each still fit).
export const MAX_SENDER_SIGNATURES = 5;
export function tooManySignatures(n) {
  return n > MAX_SENDER_SIGNATURES ? `a transaction from this account carries ${n} signatures, and this facilitator sponsors at most ${MAX_SENDER_SIGNATURES}: pay from an account that needs fewer` : null;
}
// Every byte of the transaction adds to the fee too. The most a plain transfer needs is 1,582 energy: a token transfer
// with a 128-character token id, the longest memo the chain takes (256 bytes) and five signatures.
export const MAX_ENERGY = 1600n;
const signaturesIn = (tx) => Math.max(Number(tx.header.numSignatures ?? 1), Object.values(tx.signatures?.sender ?? {}).reduce((n, c) => n + Object.keys(c ?? {}).length, 0));
// What a verified payment's signing says: how many credentials had to sign, of how many the account has.
export const signersOf = (info) => ({ threshold: Number(info?.accountThreshold ?? 1), credentials: Object.keys(info?.accountCredentials ?? {}).length });
// The sponsor the requirements name: extra.feePayer (the spec), or extra.sponsor (this facilitator's first drafts).
export function feePayerOf(req) { return req?.extra?.feePayer ?? req?.extra?.sponsor; }

// The signed transaction in an x402 payload: payload.signedTransaction, the JSON object @x402/concordium sends
// (Transaction.toJSON with bigints as numbers), or payload.transaction, the JSON string of the first drafts.
export function signedTransactionOf(payload) {
  if (payload?.signedTransaction && typeof payload.signedTransaction === 'object') return Transaction.signableFromJSON(payload.signedTransaction);
  if (typeof payload?.transaction === 'string') {
    try { return Transaction.signableFromJSON(JSON.parse(payload.transaction)); } catch { return Transaction.signableFromJSON(Transaction.fromJSONString(payload.transaction)); }
  }
  throw new Error('missing_signed_transaction');
}
// A stable key for one payment, whichever form it came in (to settle it at most once at a time).
export function paymentKey(payload) {
  try { return JSON.stringify(jsonSafe(Transaction.toJSON(signedTransactionOf(payload)))); } catch { return String(payload?.transaction ?? ''); }
}
const jsonSafe = (v) => (typeof v === 'bigint' ? (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER) ? v.toString() : Number(v))
  : Array.isArray(v) ? v.map(jsonSafe) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonSafe(x)])) : v);
function safeAddress(s) { try { AccountAddress.fromBase58(s); return true; } catch { return false; } }

// The buyer's side: build and sign the sponsorable transfer the requirements ask for. `token` (for a PLT) is
// { decimals }. `signatures`: how many signatures the sender adds (signaturesNeeded of its account; 2 for an agent
// key plus an owner key). Returns the x402 payload { signedTransaction }: the sender-signed transaction as the spec's
// JSON object.
export async function buildPayment({ requirements: req, sender, nonce, signer, token = null, signatures = 1, now = Date.now() }) {
  const sponsor = feePayerOf(req);
  if (!sponsor) throw new Error('requirements.extra.feePayer is missing: the facilitator sponsoring the fee');
  const expiry = TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now / 1000) + Math.min(Number(req.maxTimeoutSeconds) || 120, 600)));
  const to = AccountAddress.fromBase58(req.payTo);
  let tx;
  if (isCcd(req.asset)) {
    tx = Transaction.transfer({ amount: CcdAmount.fromMicroCcd(BigInt(req.amount)), toAddress: to });
  } else {
    const decimals = token?.decimals ?? req.extra?.decimals;
    if (!Number.isInteger(decimals)) throw new Error(`the decimals of ${req.asset} are needed (token.decimals or extra.decimals)`);
    const op = { transfer: { amount: TokenAmount.create(BigInt(req.amount), decimals), recipient: CborAccountAddress.fromAccountAddress(to) } };
    tx = Transaction.tokenUpdate(createTokenUpdatePayload(TokenId.fromString(req.asset), op));
  }
  let withSender = tx.addMetadata({ sender: AccountAddress.fromBase58(sender), nonce: SequenceNumber.create(BigInt(nonce)), expiry });
  if (Number(signatures) > 1) withSender = withSender.addMultiSig(BigInt(signatures));
  const signable = withSender.addSponsor(AccountAddress.fromBase58(sponsor)).build();
  const signed = await Transaction.sign(signable, signer);
  return { signedTransaction: jsonSafe(Transaction.toJSON(signed)) };
}

// What the transfer in a parsed transaction pays: { asset, amount (atomic bigint), to (base58) }, or null when the
// payload is anything but exactly one plain transfer.
export function transferOf(tx) {
  const p = tx.payload;
  if (p.type === AccountTransactionType.Transfer || p.type === AccountTransactionType.TransferWithMemo) {
    return { asset: 'CCD', amount: BigInt(p.amount.microCcdAmount), to: AccountAddress.toBase58(p.toAddress), decimals: CCD_DECIMALS };
  }
  if (p.type === AccountTransactionType.TokenUpdate) {
    let ops;
    try { ops = parseTokenUpdatePayload(p).operations; } catch { return null; }
    if (ops.length !== 1 || !ops[0] || typeof ops[0] !== 'object' || !('transfer' in ops[0])) return null;
    const t = ops[0].transfer;
    let to;
    try { to = AccountAddress.toBase58(t.recipient.address); } catch { return null; }
    return { asset: p.tokenId.value, amount: BigInt(t.amount.value), decimals: Number(t.amount.decimals), to };
  }
  return null;
}

// Facilitator: is this payment good for these requirements? `node` reads the chain:
//   accountInfo(address) -> the SDK AccountInfo (credentials, threshold) or null
//   accountExists(address) -> true or false; throws when the node can't be asked
//   nextNonce(address) -> bigint
//   balance(address, asset) -> bigint in the asset's smallest unit (CCD: at disposal), or null if unknown
//   token(asset) -> { decimals, paused? } for a PLT, or null if it doesn't exist
//   checkTransfer(asset, from, to, amount, decimals) -> null, or why the token refuses it (allow/deny list, paused)
// A node that could not be asked is node_unavailable: this request signed and sent nothing, and the payment may be good.
export const NODE_UNAVAILABLE = 'node_unavailable';
// Reasons that say nothing about the payment: something it is checked against could not be read. A seller answers them with
// 503 and Retry-After, not with a 402, which asks for another payment.
export const TRY_AGAIN = new Set([NODE_UNAVAILABLE, 'buyer_proof_verifier_unavailable', 'mandate_unchecked', 'fee_credit_not_read']);
export async function verifyPayment(args) {
  try { return await checkPayment(args); } catch (err) {
    if (!err?.unavailable) throw err;
    return bad(NODE_UNAVAILABLE, NODE_UNAVAILABLE_HELP);
  }
}
export const NODE_UNAVAILABLE_HELP = "the Concordium node did not answer just now, so this request signed and sent nothing: send this same payment again in a minute. If an earlier request with it got no answer, it may have paid: look on the chain before you sign a new one";
async function checkPayment({ requirements: req, payload, sponsor, node, now = Date.now() }) {
  const r = checkRequirements(req, sponsor);
  if (r) return bad(r);
  let tx;
  try { tx = signedTransactionOf(payload); } catch { return bad('invalid_payload', 'the transaction does not parse'); }
  if (tx.version !== 1 || !tx.header.sponsor) return bad('invalid_payload', 'not a sponsored (v1) transaction');
  if (AccountAddress.toBase58(tx.header.sponsor.account) !== sponsor || tx.header.sponsor.numSignatures !== 1n) return bad('invalid_payload', 'the sponsor is not this facilitator');
  if (Object.keys(tx.signatures?.sponsor ?? {}).length) return bad('invalid_payload', 'the sponsor signature is already filled in: leave it empty, this facilitator adds it');
  const signed = tooManySignatures(signaturesIn(tx));
  if (signed) return bad('invalid_payload', signed);
  const payer = AccountAddress.toBase58(tx.header.sender);
  const pay = transferOf(tx);
  if (!pay) return bad('invalid_payload', 'the transaction is not exactly one transfer');
  if (pay.to !== req.payTo) return bad('invalid_exact_recipient_mismatch', 'the transfer goes to another account than payTo');
  if (isCcd(req.asset) ? pay.asset !== 'CCD' : pay.asset !== req.asset) return bad('invalid_exact_asset_mismatch');
  if (pay.amount !== BigInt(req.amount)) return bad('invalid_exact_amount_mismatch');
  if (sameAccount(payer, req.payTo) || sameAccount(payer, sponsor)) return bad('invalid_payload', 'the sender is the seller or the sponsor');
  // Expiry: in the future, and no further than the seller allowed.
  const exp = Number(tx.header.expiry.expiryEpochSeconds), nowS = Math.floor(now / 1000);
  if (exp <= nowS) return bad('invalid_exact_expired');
  if (exp > nowS + (Number(req.maxTimeoutSeconds) || 120) + EXPIRY_SLACK_SECONDS) return bad('invalid_payload', 'the expiry is too far away');
  // Energy: exactly what this payload needs, so the sponsor never pays for more than the transfer.
  const base = (tx.payload.type === AccountTransactionType.TokenUpdate ? Transaction.tokenUpdate(tx.payload) : Transaction.transfer(tx.payload)).header.executionEnergyAmount;
  if (tx.header.executionEnergyAmount?.value !== base.value) return bad('invalid_payload', 'the energy is not what this transfer needs');
  const cost = Transaction.getEnergyCost(tx);
  if (cost.value > MAX_ENERGY) return bad('invalid_payload', `the transaction needs ${cost.value} energy, and a transfer needs at most ${MAX_ENERGY}: leave out what isn't the transfer or a memo of at most 256 bytes`);
  // On chain: the signature, the nonce, the balance, and for a PLT that it may move.
  const info = await node.accountInfo(payer);
  if (!info) return bad('invalid_payload', 'the sender account does not exist');
  let sigOk = false;
  try { sigOk = await Transaction.verifySignature(tx, tx.signatures.sender, info); } catch { sigOk = false; }
  if (!sigOk) return bad('invalid_exact_signature');
  const coSign = coSignRule(req, pay.amount, info);
  if (coSign) return bad('invalid_payload', coSign);
  const missing = await payToMissing(req, node);
  if (missing) return bad('invalid_payment_requirements', missing);
  const next = await node.nextNonce(payer);
  if (tx.header.nonce.value !== BigInt(next)) return bad('invalid_payload', `the nonce is not the sender's next one (${next})`);
  if (!isCcd(req.asset)) {
    const token = await node.token(req.asset);
    if (!token) return bad('invalid_exact_asset_mismatch', 'no such token');
    if (token.decimals !== pay.decimals) return bad('invalid_exact_amount_mismatch', `the token has ${token.decimals} decimals`);
    if (token.paused) return bad('invalid_payload', 'the token is paused');
    const refused = node.checkTransfer ? await node.checkTransfer(req.asset, payer, req.payTo, pay.amount, pay.decimals) : null;
    if (refused) {
      // Which side the token's list refuses: the seller's payTo (the seller's to fix, GET /payto) or the buyer.
      const side = refused.includes(req.payTo) ? `the seller's payTo may not receive ${req.asset}` : refused.includes(payer) ? `the buyer's account may not send ${req.asset}` : null;
      return bad('invalid_payload', `the token does not allow this transfer (allow or deny list)${side ? `: ${side}` : `: ${refused}`}`);
    }
  }
  const balance = await node.balance(payer, isCcd(req.asset) ? 'CCD' : req.asset);
  if (balance !== null && balance < pay.amount) return bad('insufficient_funds');
  return { isValid: true, payer, tx, energy: cost, signers: signersOf(info) };
}

// Facilitator: verify, sign as sponsor, submit, and wait for the outcome. `sponsorSigner` signs for `sponsor`;
// `node.send(signedTx)` returns the transaction hash, `node.waitFinal(hash)` the outcome { success, reason }.
// `check(v)` (optional) runs once the payment verifies and before anything is signed: it returns null to go ahead, or
// { errorReason, detail, ... } to refuse (e.g. the buyer proof a seller asks for). `onSent(hash)` (optional) hears the
// transaction as soon as the node answers: it can be read on chain before that, and well before this knows it is final.
export async function settlePayment({ requirements, payload, sponsor, sponsorSigner, node, now = Date.now(), check = null, onSent = null }) {
  const v = await verifyPayment({ requirements, payload, sponsor, node, now });
  if (!v.isValid) return { success: false, errorReason: v.invalidReason, ...(v.detail ? { detail: v.detail } : {}), network: requirements?.network, transaction: '' };
  const refused = check ? await check(v) : null;
  if (refused) return { success: false, ...refused, network: requirements.network, transaction: '', payer: v.payer };
  const sponsored = await Transaction.sponsor(v.tx, sponsorSigner);
  const hash = await node.send(Transaction.finalize(sponsored));
  onSent?.(hash);
  const outcome = await node.waitFinal(hash);
  if (!outcome?.success) return { success: false, errorReason: 'transaction_failed', detail: outcome?.reason ?? null, network: requirements.network, transaction: hash, payer: v.payer };
  return { success: true, network: requirements.network, transaction: hash, payer: v.payer, ...(v.signers?.threshold >= 2 ? { coSigned: v.signers } : {}) };
}
