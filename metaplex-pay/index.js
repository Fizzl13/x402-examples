// x402-metaplex-pay: a Metaplex Core agent pays x402 APIs from its own wallet.
//
// The agent's wallet is its Core asset signer PDA (seeds ["mpl-core-execute", asset]). A payment is one Core
// ExecuteV1 around one SPL transferChecked from that wallet to the seller's payTo. It is signed by the agent's owner,
// or by an executive the owner delegated execution to (Metaplex agent tools: RegisterExecutiveV1 + DelegateExecutionV1).
// The facilitator named in the 402 (extra.feePayer) pays the network fee and signs last, as in any x402 Solana payment.
//
// Nothing here sends a transaction: the signed payment goes to the seller in the PAYMENT-SIGNATURE header, and the
// seller's facilitator settles it. The facilitator must accept smart-wallet payments (Core ExecuteV1); see README.md.
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction, createKeyPairSignerFromBytes,
  createTransactionMessage, getAddressEncoder, getBase58Encoder, getBase64EncodedWireTransaction,
  getProgramDerivedAddress, partiallySignTransaction, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';

export const VERSION = '0.1.0';

export const CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
export const AGENT_TOOLS = 'TLREGni9ZEyGC3vnPZtqUh95xQ8oPqJSvNjvB7FGK8S';
export const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SYSTEM = '11111111111111111111111111111111';
export const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';

export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const USDC = { [SOLANA_MAINNET]: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', [SOLANA_DEVNET]: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' };
export const RPC = { [SOLANA_MAINNET]: 'https://api.mainnet-beta.solana.com', [SOLANA_DEVNET]: 'https://api.devnet.solana.com' };
// x402 v1 used names instead of CAIP-2 ids.
const V1_NETWORKS = { solana: SOLANA_MAINNET, 'solana-devnet': SOLANA_DEVNET };

const enc = getAddressEncoder();
const te = new TextEncoder();
const { WRITABLE_SIGNER, WRITABLE, READONLY_SIGNER, READONLY } = AccountRole;
const acct = (a, role) => ({ address: address(String(a)), role });

function u32le(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; }
function u64le(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; }
function concat(...parts) { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; }

export class PaymentRefused extends Error {
  constructor(code, message) { super(message); this.name = 'PaymentRefused'; this.code = code; }
}
const refuse = (code, message) => { throw new PaymentRefused(code, message); };

const pda = async (program, seeds) => (await getProgramDerivedAddress({ programAddress: address(program), seeds }))[0];

/** The agent's wallet: Core's asset signer PDA. */
export const agentWallet = (asset) => pda(CORE, [te.encode('mpl-core-execute'), enc.encode(address(String(asset)))]);
/** A classic SPL associated token account. */
export const tokenAccount = (owner, mint) => pda(ATA_PROGRAM, [enc.encode(address(String(owner))), enc.encode(address(TOKEN)), enc.encode(address(String(mint)))]);
/** The executive's profile and its delegation record for one agent (Metaplex agent tools). */
export const executiveProfile = (executive) => pda(AGENT_TOOLS, [te.encode('executive_profile'), enc.encode(address(String(executive)))]);
export const delegateRecord = async (executive, asset) =>
  pda(AGENT_TOOLS, [te.encode('execution_delegate_record'), enc.encode(await executiveProfile(executive)), enc.encode(address(String(asset)))]);

export const computeLimit = (units) => ({ programAddress: address(COMPUTE_BUDGET), accounts: [], data: concat(Uint8Array.of(2), u32le(units)) });
export const computePrice = (micro) => ({ programAddress: address(COMPUTE_BUDGET), accounts: [], data: concat(Uint8Array.of(3), u64le(micro)) });

export function transferCheckedIx({ source, mint, destination, authority, amount, decimals }) {
  return {
    programAddress: address(TOKEN),
    accounts: [acct(source, WRITABLE), acct(mint, READONLY), acct(destination, WRITABLE), acct(authority, READONLY)],
    data: concat(Uint8Array.of(12), u64le(amount), Uint8Array.of(decimals)),
  };
}

// Core ExecuteV1: discriminator 31, then the inner instruction's data (u32 length). Accounts: asset, collection (the
// Core id: none), asset signer, payer, authority, system program, the inner program, then the inner accounts. With an
// executive, the delegation record goes first among the inner accounts: Core checks it and strips it before the CPI,
// so the token program sees a plain transferChecked (as Metaplex's own SDK builds it).
export function executeV1Ix({ asset, wallet, authority, inner, record }) {
  const innerAccounts = record ? [acct(record, READONLY), ...inner.accounts] : inner.accounts;
  return {
    programAddress: address(CORE),
    accounts: [acct(asset, WRITABLE), acct(CORE, READONLY), acct(wallet, READONLY), acct(authority, WRITABLE_SIGNER), acct(authority, READONLY_SIGNER),
      acct(SYSTEM, READONLY), acct(inner.programAddress, READONLY), ...innerAccounts],
    data: concat(Uint8Array.of(31), u32le(inner.data.length), inner.data),
  };
}

const b64decode = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64encode = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
export const decodeHeader = (value) => JSON.parse(new TextDecoder().decode(b64decode(value)));
export const encodeHeader = (obj) => b64encode(te.encode(JSON.stringify(obj)));

/** Network id of an option, in CAIP-2 form (v1 names mapped). */
export const networkOf = (option) => V1_NETWORKS[option?.network] ?? option?.network;

/** Parse "0.05" into atomic units for a token with `decimals` decimals. */
export function toAtomic(value, decimals) {
  if (typeof value === 'bigint') return value;
  const s = String(value).trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`not an amount: ${value}`);
  const frac = (m[2] ?? '').padEnd(decimals, '0');
  if (frac.length > decimals) throw new Error(`${value} has more than ${decimals} decimals`);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt(frac || '0');
}
export const fromAtomic = (atomic, decimals) => {
  const s = BigInt(atomic).toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals), frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
};

/**
 * Pick the option this agent can pay from a 402 body or PAYMENT-REQUIRED header: exact scheme, a Solana network we
 * allow, a facilitator fee payer, and an allowed token (USDC by default). Cheapest first. Returns null if none fits.
 */
export function pickOption(paymentRequired, { networks = [SOLANA_MAINNET], mints } = {}) {
  const accepts = Array.isArray(paymentRequired?.accepts) ? paymentRequired.accepts : [];
  const ok = accepts.filter((o) => {
    const net = networkOf(o);
    if (o?.scheme !== 'exact' || !networks.includes(net) || !o.extra?.feePayer || !o.payTo || !o.asset) return false;
    const allowed = mints?.[net] ?? (mints ? [] : [USDC[net]]);
    return [].concat(allowed).includes(o.asset);
  });
  const amountOf = (o) => BigInt(o.amount ?? o.maxAmountRequired ?? 0);
  ok.sort((a, b) => (amountOf(a) < amountOf(b) ? -1 : amountOf(a) > amountOf(b) ? 1 : 0));
  return ok[0] ?? null;
}

/**
 * Build the unsigned payment: ComputeBudget x2, then Core ExecuteV1 around transferChecked from the agent wallet to
 * payTo. The fee payer is the facilitator from the 402. `authority` is the owner, or the executive when `executive`
 * is true.
 */
export async function buildPayment({ option, asset, authority, executive = false, decimals, blockhash, lastValidBlockHeight, computeUnits, microLamports = 1 }) {
  const feePayer = option?.extra?.feePayer;
  if (!feePayer) refuse('no_fee_payer', 'the 402 names no facilitator fee payer (extra.feePayer)');
  const wallet = await agentWallet(asset);
  if (feePayer === String(authority) || feePayer === wallet) refuse('fee_payer_is_us', 'the fee payer in the 402 is our own key or agent wallet');
  if (!Number.isInteger(decimals)) throw new Error('decimals is required');
  const amount = BigInt(option.amount ?? option.maxAmountRequired);
  if (amount <= 0n) refuse('bad_amount', 'the price is zero or negative');
  const mint = option.asset;
  const inner = transferCheckedIx({ source: await tokenAccount(wallet, mint), mint, destination: await tokenAccount(option.payTo, mint), authority: wallet, amount, decimals });
  const record = executive ? await delegateRecord(authority, asset) : null;
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions([
      computeLimit(computeUnits ?? (executive ? 80_000 : 60_000)), computePrice(microLamports),
      executeV1Ix({ asset, wallet, authority, inner, record }),
    ], m),
  );
  return { transaction: compileTransaction(message), wallet, amount, mint, record };
}

/** Sign as the owner or executive (a kit KeyPairSigner); the facilitator's signature stays empty. */
export async function signPayment(transaction, signer) {
  if (!(signer.address in transaction.signatures)) throw new Error(`${signer.address} is not a signer of this payment`);
  return partiallySignTransaction([signer.keyPair], transaction);
}

/** The x402 v2 PAYMENT-SIGNATURE header for a signed payment. */
export function paymentHeader({ option, resource, transaction, x402Version = 2 }) {
  const tx = typeof transaction === 'string' ? transaction : getBase64EncodedWireTransaction(transaction);
  if (x402Version === 1) return encodeHeader({ x402Version: 1, scheme: 'exact', network: option.network, payload: { transaction: tx } });
  return encodeHeader({ x402Version: 2, ...(resource ? { resource } : {}), accepted: option, payload: { transaction: tx } });
}

/**
 * Spending limits in front of the signer: per payment, per UTC day, and optionally a list of sellers (payTo) and
 * hosts. Amounts are in whole tokens ("0.05"). A payment counts when it is signed: the seller's facilitator can
 * settle a signed payment until its blockhash expires, so the day total never undercounts.
 */
export function createLimits({ maxPerPayment = '0.10', maxPerDay = '1.00', sellers, hosts, decimals = 6, store, now = () => Date.now() } = {}) {
  const perPayment = toAtomic(maxPerPayment, decimals), perDay = toAtomic(maxPerDay, decimals);
  const sellerSet = sellers?.length ? new Set(sellers.map(String)) : null;
  const hostSet = hosts?.length ? new Set(hosts.map((h) => h.toLowerCase())) : null;
  const memory = { day: '', spent: '0' };
  const load = () => (store ? store.load() : memory) ?? { day: '', spent: '0' };
  const save = (s) => (store ? store.save(s) : Object.assign(memory, s));
  const today = () => new Date(now()).toISOString().slice(0, 10);
  const spentToday = () => { const s = load(); return s.day === today() ? BigInt(s.spent) : 0n; };
  return {
    maxPerPayment: perPayment, maxPerDay: perDay, decimals,
    spentToday,
    check({ amount, payTo, url }) {
      const a = BigInt(amount);
      if (a > perPayment) return { ok: false, code: 'over_payment_limit', reason: `price ${fromAtomic(a, decimals)} is over the per-payment limit ${fromAtomic(perPayment, decimals)}` };
      if (spentToday() + a > perDay) return { ok: false, code: 'over_day_limit', reason: `price ${fromAtomic(a, decimals)} would pass the day limit ${fromAtomic(perDay, decimals)} (spent ${fromAtomic(spentToday(), decimals)} today)` };
      if (sellerSet && !sellerSet.has(String(payTo))) return { ok: false, code: 'seller_not_allowed', reason: `seller ${payTo} is not on the list` };
      if (hostSet && url) { const h = new URL(url).hostname.toLowerCase(); if (!hostSet.has(h)) return { ok: false, code: 'host_not_allowed', reason: `host ${h} is not on the list` }; }
      return { ok: true };
    },
    record(amount) { save({ day: today(), spent: String(spentToday() + BigInt(amount)) }); },
  };
}

async function rpcCall(rpcUrl, fetchImpl, method, params) {
  const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!r.ok) throw new Error(`RPC ${method}: HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
  return j.result;
}

/** Read what a payment needs from the chain: mint program + decimals, both token accounts, a blockhash. */
export async function readChain({ rpcUrl, fetchImpl = fetch, mint, source, destination }) {
  const [accounts, latest] = await Promise.all([
    rpcCall(rpcUrl, fetchImpl, 'getMultipleAccounts', [[mint, source, destination].map(String), { encoding: 'base64', commitment: 'confirmed' }]),
    rpcCall(rpcUrl, fetchImpl, 'getLatestBlockhash', [{ commitment: 'confirmed' }]),
  ]);
  const [m, s, d] = accounts.value;
  const data = (a) => (a ? b64decode(a.data[0]) : null);
  const md = data(m), sd = data(s);
  return {
    mintProgram: m?.owner ?? null,
    decimals: md && md.length >= 45 ? md[44] : null,
    balance: sd && sd.length >= 72 ? new DataView(sd.buffer, sd.byteOffset).getBigUint64(64, true) : null,
    destinationExists: Boolean(d),
    blockhash: latest.value.blockhash, lastValidBlockHeight: latest.value.lastValidBlockHeight,
  };
}

/** A kit KeyPairSigner from a Solana keypair file's contents (a JSON array of 64 bytes) or a base58 secret key. */
export async function signerFromSecret(secret) {
  const bytes = Array.isArray(secret) || secret instanceof Uint8Array ? Uint8Array.from(secret)
    : String(secret).trim().startsWith('[') ? Uint8Array.from(JSON.parse(secret)) : Uint8Array.from(getBase58Encoder().encode(String(secret).trim()));
  if (bytes.length !== 64) throw new Error('a Solana secret key has 64 bytes');
  return createKeyPairSignerFromBytes(bytes);
}

/**
 * A payer for one Metaplex Core agent. `signer` is the owner's or the executive's kit KeyPairSigner.
 *   payer.pay(paymentRequired, url) -> { header, option, amount, wallet }   (throws PaymentRefused)
 */
export function createMetaplexPayer({ asset, signer, executive = false, networks = [SOLANA_MAINNET], mints, rpcUrl, limits = createLimits(), beforePay, fetchImpl = fetch }) {
  if (!asset) throw new Error('asset (the agent\'s Core asset address) is required');
  if (!signer?.address || !signer?.keyPair) throw new Error('signer must be a kit KeyPairSigner (owner or executive)');
  const rpcFor = (net) => (typeof rpcUrl === 'string' ? rpcUrl : rpcUrl?.[net]) ?? RPC[net];
  let busy = Promise.resolve();
  const payer = {
    asset: String(asset), signer: signer.address, executive, limits,
    wallet: () => agentWallet(asset),
    async balance(network = networks[0], mint = USDC[network]) {
      const wallet = await agentWallet(asset);
      const chain = await readChain({ rpcUrl: rpcFor(network), fetchImpl, mint, source: await tokenAccount(wallet, mint), destination: wallet });
      return { wallet, mint, network, atomic: chain.balance ?? 0n, decimals: chain.decimals, amount: chain.decimals == null ? null : fromAtomic(chain.balance ?? 0n, chain.decimals) };
    },
    quote(paymentRequired) {
      const option = pickOption(paymentRequired, { networks, mints });
      return option ? { option, amount: BigInt(option.amount ?? option.maxAmountRequired) } : null;
    },
    // One payment at a time, so two parallel 402s can't both pass the day limit.
    pay(paymentRequired, url) {
      const run = busy.then(() => payOnce(paymentRequired, url));
      busy = run.catch(() => {});
      return run;
    },
  };
  async function payOnce(paymentRequired, url) {
      const option = pickOption(paymentRequired, { networks, mints });
      if (!option) refuse('no_payable_option', `no exact Solana option in ${networks.join(', ')} with a facilitator fee payer and an allowed token`);
      const amount = BigInt(option.amount ?? option.maxAmountRequired);
      const verdict = limits.check({ amount, payTo: option.payTo, url });
      if (!verdict.ok) refuse(verdict.code, verdict.reason);
      if (beforePay) {
        const go = await beforePay({ option, url, amount });
        if (go !== true) refuse('before_pay_refused', typeof go === 'string' ? go : 'beforePay said no');
      }
      const network = networkOf(option);
      const wallet = await agentWallet(asset);
      const chain = await readChain({ rpcUrl: rpcFor(network), fetchImpl, mint: option.asset, source: await tokenAccount(wallet, option.asset), destination: await tokenAccount(option.payTo, option.asset) });
      if (chain.mintProgram !== TOKEN) refuse('token_program', chain.mintProgram === TOKEN_2022 ? 'Token-2022 is not supported yet: classic SPL tokens only' : `mint ${option.asset} not found on ${network}`);
      if (chain.balance == null) refuse('no_wallet_account', `the agent wallet ${wallet} has no account for ${option.asset}: fund it first`);
      if (chain.balance < amount) refuse('insufficient_funds', `the agent wallet ${wallet} holds ${fromAtomic(chain.balance, chain.decimals)}, the price is ${fromAtomic(amount, chain.decimals)}`);
      if (!chain.destinationExists) refuse('no_seller_account', `the seller ${option.payTo} has no token account for ${option.asset}`);
      const built = await buildPayment({ option, asset, authority: signer.address, executive, decimals: chain.decimals, blockhash: chain.blockhash, lastValidBlockHeight: chain.lastValidBlockHeight });
      const signed = await signPayment(built.transaction, signer);
      limits.record(amount);
      const resource = paymentRequired.resource ?? (url ? { url: String(url) } : undefined);
      return { header: paymentHeader({ option, resource, transaction: signed, x402Version: paymentRequired.x402Version === 1 ? 1 : 2 }), option, amount, wallet, network };
  }
  return payer;
}

/** Read the 402: the PAYMENT-REQUIRED header (v2), else the JSON body (v1). */
export async function readPaymentRequired(response) {
  const h = response.headers.get('payment-required');
  if (h) return decodeHeader(h);
  try { return await response.clone().json(); } catch { return null; }
}

/**
 * fetch that pays a 402 from the agent wallet once, within the limits, and retries. The paid response carries
 * `payment` ({ amount, payTo, network, wallet, settlement }) where `settlement` is the decoded PAYMENT-RESPONSE.
 */
export function wrapFetch(fetchImpl, payer) {
  return async function paidFetch(input, init = {}) {
    const url = typeof Request !== 'undefined' && input instanceof Request ? input.url : String(input);
    const first = await fetchImpl(input, init);
    if (first.status !== 402) return first;
    const required = await readPaymentRequired(first);
    if (!required) throw new PaymentRefused('no_payment_required', 'the 402 has no payment requirements');
    const paid = await payer.pay(required, url);
    const headers = new Headers(init.headers);
    headers.set(required.x402Version === 1 ? 'x-payment' : 'payment-signature', paid.header);
    const second = await fetchImpl(input, { ...init, headers });
    const pr = second.headers.get('payment-response') ?? second.headers.get('x-payment-response');
    let settlement = null; try { settlement = pr ? decodeHeader(pr) : null; } catch { settlement = null; }
    Object.defineProperty(second, 'payment', { value: { amount: paid.amount, payTo: paid.option.payTo, network: paid.network, wallet: paid.wallet, settlement }, enumerable: false });
    return second;
  };
}
