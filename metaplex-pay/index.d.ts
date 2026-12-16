import type { KeyPairSigner, Transaction } from '@solana/kit';

export declare const VERSION: string;
export declare const CORE: string;
export declare const AGENT_TOOLS: string;
export declare const TOKEN: string;
export declare const TOKEN_2022: string;
export declare const ATA_PROGRAM: string;
export declare const SYSTEM: string;
export declare const COMPUTE_BUDGET: string;
export declare const SOLANA_MAINNET: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export declare const SOLANA_DEVNET: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
/** USDC mint per network. */
export declare const USDC: Record<string, string>;
/** Default public RPC per network. */
export declare const RPC: Record<string, string>;

/** One x402 payment option (an entry of `accepts`). */
export interface PaymentOption {
  scheme: string;
  network: string;
  asset: string;
  amount?: string;
  /** x402 v1 */
  maxAmountRequired?: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: { feePayer?: string; [k: string]: unknown };
  [k: string]: unknown;
}
export interface PaymentRequired {
  x402Version: number;
  accepts: PaymentOption[];
  resource?: unknown;
  error?: string;
  [k: string]: unknown;
}

export type RefusalCode =
  | 'no_payable_option' | 'no_fee_payer' | 'fee_payer_is_us' | 'bad_amount'
  | 'over_payment_limit' | 'over_day_limit' | 'seller_not_allowed' | 'host_not_allowed' | 'before_pay_refused'
  | 'token_program' | 'no_wallet_account' | 'insufficient_funds' | 'no_seller_account' | 'no_payment_required';

/** Thrown when a payment is not made. Nothing was signed unless the code says otherwise (none does). */
export declare class PaymentRefused extends Error {
  code: RefusalCode;
  constructor(code: RefusalCode, message: string);
}

/** The agent's wallet: the Core asset signer PDA. */
export declare function agentWallet(asset: string): Promise<string>;
/** Classic SPL associated token account. */
export declare function tokenAccount(owner: string, mint: string): Promise<string>;
export declare function executiveProfile(executive: string): Promise<string>;
/** The execution delegation record for an executive and an agent (Metaplex agent tools). */
export declare function delegateRecord(executive: string, asset: string): Promise<string>;

export declare function decodeHeader(value: string): any;
export declare function encodeHeader(obj: unknown): string;
export declare function networkOf(option: PaymentOption): string;
export declare function toAtomic(value: string | number | bigint, decimals: number): bigint;
export declare function fromAtomic(atomic: bigint | string | number, decimals: number): string;

export interface PickOptions {
  /** CAIP-2 networks the agent pays on (default: Solana mainnet). */
  networks?: string[];
  /** Allowed mints per network (default: USDC). */
  mints?: Record<string, string | string[]>;
}
export declare function pickOption(paymentRequired: PaymentRequired | null | undefined, opts?: PickOptions): PaymentOption | null;

export interface BuiltPayment { transaction: Transaction; wallet: string; amount: bigint; mint: string; record: string | null }
export declare function buildPayment(args: {
  option: PaymentOption; asset: string; authority: string; executive?: boolean; decimals: number;
  blockhash: string; lastValidBlockHeight: number | bigint; computeUnits?: number; microLamports?: number;
}): Promise<BuiltPayment>;
export declare function signPayment(transaction: Transaction, signer: KeyPairSigner): Promise<Transaction>;
export declare function paymentHeader(args: { option: PaymentOption; resource?: unknown; transaction: Transaction | string; x402Version?: number }): string;

export interface LimitStore { load(): { day: string; spent: string } | null; save(state: { day: string; spent: string }): void }
export interface Limits {
  maxPerPayment: bigint;
  maxPerDay: bigint;
  decimals: number;
  spentToday(): bigint;
  check(args: { amount: bigint | string; payTo: string; url?: string }): { ok: true } | { ok: false; code: RefusalCode; reason: string };
  record(amount: bigint | string): void;
}
/** Limits in whole tokens (USDC): per payment (default 0.10), per UTC day (default 1.00), optional sellers and hosts. */
export declare function createLimits(opts?: {
  maxPerPayment?: string; maxPerDay?: string; sellers?: string[]; hosts?: string[]; decimals?: number; store?: LimitStore; now?: () => number;
}): Limits;

export declare function readChain(args: { rpcUrl: string; fetchImpl?: typeof fetch; mint: string; source: string; destination: string }): Promise<{
  mintProgram: string | null; decimals: number | null; balance: bigint | null; destinationExists: boolean; blockhash: string; lastValidBlockHeight: number;
}>;
/** A kit KeyPairSigner from a keypair file's contents (JSON array of 64 bytes), a byte array, or a base58 secret key. */
export declare function signerFromSecret(secret: string | number[] | Uint8Array): Promise<KeyPairSigner>;

export interface PaidPayment { header: string; option: PaymentOption; amount: bigint; wallet: string; network: string }
export interface MetaplexPayer {
  asset: string;
  signer: string;
  executive: boolean;
  limits: Limits;
  wallet(): Promise<string>;
  balance(network?: string, mint?: string): Promise<{ wallet: string; mint: string; network: string; atomic: bigint; decimals: number | null; amount: string | null }>;
  quote(paymentRequired: PaymentRequired): { option: PaymentOption; amount: bigint } | null;
  /** Checks the limits, reads the chain, builds and signs the payment. Throws PaymentRefused. */
  pay(paymentRequired: PaymentRequired, url?: string): Promise<PaidPayment>;
}
export declare function createMetaplexPayer(opts: {
  /** The agent's Core asset address. */
  asset: string;
  /** The owner's key, or the executive's when `executive` is true. */
  signer: KeyPairSigner;
  executive?: boolean;
  networks?: string[];
  mints?: Record<string, string | string[]>;
  rpcUrl?: string | Record<string, string>;
  limits?: Limits;
  /** Last word before signing (e.g. an x402 Doctor preflight). Return true to pay, or a reason string to refuse. */
  beforePay?: (args: { option: PaymentOption; url?: string; amount: bigint }) => Promise<true | string | false> | true | string | false;
  fetchImpl?: typeof fetch;
}): MetaplexPayer;

export declare function readPaymentRequired(response: Response): Promise<PaymentRequired | null>;

export interface PaidResponse extends Response {
  payment?: { amount: bigint; payTo: string; network: string; wallet: string; settlement: { success?: boolean; transaction?: string; [k: string]: unknown } | null };
}
/** fetch that pays one 402 from the agent wallet, within the limits, and retries. */
export declare function wrapFetch(fetchImpl: typeof fetch, payer: MetaplexPayer): (input: string | URL | Request, init?: RequestInit) => Promise<PaidResponse>;
