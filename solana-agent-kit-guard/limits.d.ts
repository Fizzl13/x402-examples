import type { PublicKey, TransactionInstruction, Connection } from "@solana/web3.js";

export declare const FIZZL_LIMITS_PROGRAM: { devnet: string };
export declare const CORE: string;
export declare const AGENT_TOOLS: string;
export declare const TOKEN: string;
export declare const TOKEN_2022: string;
export declare const ATA_PROGRAM: string;
export declare const SYSTEM: string;
export declare const LIMIT_ERRORS: Record<number, [string, string]>;

export type LimitCode =
  | "over_payment_limit" | "over_day_limit" | "seller_not_allowed" | "wrong_token" | "not_agent_key" | "not_owner"
  | "bad_account" | "bad_data" | "policy_closed" | "no_policy" | "bad_amount" | "no_payable_option" | "fee_payer_is_us";

/** A payment that was not made. `onChain` is true when the fizzl-limits program itself refused it. */
export declare class LimitRefused extends Error {
  code: LimitCode;
  onChain: boolean;
}

export interface Policy {
  version: 1 | 2;
  owner: string;
  asset: string;
  agentKey: string;
  mint: string;
  maxPerPayment: bigint;
  maxPerDay: bigint;
  spentToday: bigint;
  leftToday: bigint;
  /** v1: up to four seller token accounts. */
  sellers?: string[];
  /** v2: Merkle root (hex) and how many sellers sit under it. */
  sellersRoot?: string;
  sellerTotal?: number;
  tokenProgram?: string | null;
  decimals?: number | null;
  policyAddress?: string;
  agentWallet?: string;
  program?: string;
}

export declare function toBase(value: string | bigint, decimals: number): bigint;
export declare function fromBase(base: bigint | string, decimals: number): string;
export declare function sellerLeaf(account: Uint8Array): Buffer;
export declare function merkleNode(a: Uint8Array, b: Uint8Array): Buffer;
export declare function sellersRoot(accounts: Uint8Array[]): Buffer;
export declare function sellerProof(accounts: Uint8Array[], index: number): Buffer[];
export declare function onRoot(root: Uint8Array, account: Uint8Array, proof: Uint8Array[]): boolean;
export declare function decodePolicy(data: Uint8Array, today?: number): Promise<Policy | null>;

export interface LimitAddresses { program: PublicKey; asset: PublicKey; executive: PublicKey; profile: PublicKey; policy: PublicKey; record: PublicKey; agentWallet: PublicKey }
export declare function limitAddresses(args: { program: string | PublicKey; asset: string | PublicKey }): Promise<LimitAddresses>;
export declare function tokenAccount(owner: string | PublicKey, mint: string | PublicKey, tokenProgram?: string): Promise<PublicKey>;
export declare function payInstruction(args: {
  addresses: LimitAddresses; agentKey: string | PublicKey; payer?: string | PublicKey; amount: bigint;
  mint: string | PublicKey; source: string | PublicKey; destination: string | PublicKey; tokenProgram?: string; proof?: Uint8Array[];
}): Promise<TransactionInstruction>;
export declare function initPolicyInstruction(args: {
  program: string | PublicKey; asset: string | PublicKey; owner: string | PublicKey; agentKey: string | PublicKey; mint: string | PublicKey;
  maxPerPayment: bigint; maxPerDay: bigint; sellers: (string | PublicKey)[];
}): Promise<TransactionInstruction>;
export declare function limitErrorOf(err: unknown): LimitRefused | null;

/** A Solana Agent Kit wallet: guardSolanaWallet(...) or KeypairWallet. Its key is the policy's agent key. */
export interface AgentWallet { publicKey: PublicKey; signTransaction<T>(tx: T): Promise<T> }

export interface FizzlLimits {
  asset: string;
  program: string;
  network: string;
  addresses(): Promise<LimitAddresses>;
  readPolicy(): Promise<Policy | null>;
  check(args: { amount: string; seller: string; agentKey?: string | PublicKey }): Promise<{ ok: true; policy: Policy; amount: bigint; destination: PublicKey } | { ok: false; code: LimitCode; reason: string }>;
  /** Pay from the agent wallet through the program. Throws LimitRefused. */
  pay(args: { wallet: AgentWallet; amount: string; seller: string }): Promise<{ signature: string; amount: string; from: string; to: string }>;
  /** An x402 PAYMENT-SIGNATURE value for an exact option, settled by a facilitator that allows the program. */
  x402Payment(args: { wallet: AgentWallet; option: Record<string, any>; resource?: unknown }): Promise<string>;
}
export declare function fizzlLimits(opts: {
  asset: string | PublicKey; network?: "devnet"; program?: string; rpcUrl?: string; connection?: Connection;
  /** v2 policies: the seller token accounts the owner's root was made from, in order. */
  sellers?: string[]; computeUnits?: number;
}): FizzlLimits;

/** Solana Agent Kit plugin: actions AGENT_WALLET_LIMITS and PAY_FROM_AGENT_WALLET. */
export declare function fizzlLimitsPlugin(limits: FizzlLimits): { name: string; methods: Record<string, (...args: any[]) => any>; actions: any[]; initialize(): void };
