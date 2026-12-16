// fizzl-limits for Solana Agent Kit agents: the owner's spending limits, enforced on chain.
//
// fizzl-limits (github.com/Fizzl13/x402-doctor, programs/fizzl-limits) is a Solana program that is a Metaplex Core
// agent's executive. The owner writes a policy on chain: at most so much per payment and per UTC day, in one token,
// only to the sellers the owner listed, and only when the agent's own key asks. Here that key is the Solana Agent Kit
// wallet. The agent pays from its Metaplex agent wallet (the asset signer) through the program's `pay`, so the limits
// are checked by the program, not by this code: a changed config, a bug here or a leaked agent key can't pass them.
// This module builds `pay`, reads the policy so the agent can see what is left, and checks it locally first, so the
// agent gets a clear reason instead of a failed transaction.
//
//   const limits = fizzlLimits({ asset, rpcUrl, network: "devnet" });
//   await limits.pay({ wallet, amount: "0.02", seller });   // wallet: guardSolanaWallet(...) or a KeypairWallet
//   agent.use(fizzlLimitsPlugin(limits));                   // actions AGENT_WALLET_LIMITS, PAY_FROM_AGENT_WALLET
//
// Devnet only for now: the program is not on mainnet until it is audited.
import { createHash } from "node:crypto";
import { z } from "zod";

export const FIZZL_LIMITS_PROGRAM = { devnet: "HJXqJq92JvqqXENBsRVMYw6tv6eLFSoGpdGuRExnRM1Q" };
export const CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
export const AGENT_TOOLS = "TLREGni9ZEyGC3vnPZtqUh95xQ8oPqJSvNjvB7FGK8S";
export const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const SYSTEM = "11111111111111111111111111111111";
const NETWORKS = { devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" };
const RPC = { devnet: "https://api.devnet.solana.com" };

// The program's own refusals: custom error 0x4c10 + n.
export const LIMIT_ERRORS = {
  0x4c11: ["over_payment_limit", "over the per-payment limit"],
  0x4c12: ["over_day_limit", "over the day limit"],
  0x4c13: ["seller_not_allowed", "seller not on the owner's list"],
  0x4c14: ["wrong_token", "not the policy's token"],
  0x4c15: ["not_agent_key", "this wallet is not the policy's agent key"],
  0x4c16: ["not_owner", "not the owner"],
  0x4c17: ["bad_account", "an account does not match the policy"],
  0x4c18: ["bad_data", "bad instruction data"],
  0x4c19: ["policy_closed", "the owner closed the policy"],
};

export class LimitRefused extends Error {
  constructor(code, message, { onChain = false } = {}) { super(message); this.name = "LimitRefused"; this.code = code; this.onChain = onChain; }
}

const POLICY_LEN = 291;
const POLICY_V2_LEN = 198;
const MAX_PROOF = 16;

let web3;
const solana = async () => (web3 ??= await import("@solana/web3.js"));
const pk = (P, a) => (a instanceof P ? a : new P(String(a)));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const day = (ms = Date.now()) => Math.floor(ms / 86_400_000);

/** Parse "0.02" into base units. */
export function toBase(value, decimals) {
  if (typeof value === "bigint") return value;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(value).trim());
  if (!m) throw new TypeError(`not an amount: ${value}`);
  if ((m[2] ?? "").length > decimals) throw new TypeError(`${value} has more than ${decimals} decimals`);
  return BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0") || "0");
}
export function fromBase(base, decimals) {
  const s = BigInt(base).toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return decimals === 0 ? s : frac ? `${s.slice(0, -decimals)}.${frac}` : s.slice(0, -decimals);
}

// Seller list as a Merkle tree (policy v2), exactly as the program folds it: leaf = sha256(0x00 || token account),
// node = sha256(0x01 || lower || higher) with the pair sorted, an odd node carried up unchanged.
const sha = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
export const sellerLeaf = (account) => sha(Buffer.of(0), Buffer.from(account));
export const merkleNode = (a, b) => (Buffer.compare(a, b) <= 0 ? sha(Buffer.of(1), a, b) : sha(Buffer.of(1), b, a));
const up = (level) => { const out = []; for (let i = 0; i < level.length; i += 2) out.push(i + 1 < level.length ? merkleNode(level[i], level[i + 1]) : level[i]); return out; };
/** Root of a list of seller token accounts (32-byte buffers). */
export function sellersRoot(accounts) { let l = accounts.map(sellerLeaf); while (l.length > 1) l = up(l); return l[0] ?? Buffer.alloc(32); }
/** Proof for accounts[index], in the order the program folds it. */
export function sellerProof(accounts, index) {
  let l = accounts.map(sellerLeaf), i = index; const proof = [];
  while (l.length > 1) { if ((i ^ 1) < l.length) proof.push(l[i ^ 1]); l = up(l); i >>= 1; }
  return proof;
}
export function onRoot(root, account, proof) { let h = sellerLeaf(account); for (const p of proof) h = merkleNode(h, p); return Buffer.compare(h, Buffer.from(root)) === 0; }

/** Decode a policy account (v1: 291 bytes, v2: 198 bytes). Returns null for anything else (fail closed). */
export async function decodePolicy(data, today = day()) {
  const { PublicKey } = await solana();
  const b = Buffer.from(data);
  const v2 = b.length === POLICY_V2_LEN && b[0] === 2;
  if (!(b.length === POLICY_LEN && b[0] === 1) && !v2) return null;
  const key = (at) => new PublicKey(b.subarray(at, at + 32)).toBase58();
  const spentDay = Number(b.readBigInt64LE(146));
  const spent = spentDay === today ? b.readBigUInt64LE(154) : 0n;
  const p = {
    version: v2 ? 2 : 1, owner: key(2), asset: key(34), agentKey: key(66), mint: key(98),
    maxPerPayment: b.readBigUInt64LE(130), maxPerDay: b.readBigUInt64LE(138), spentToday: spent,
  };
  if (v2) { p.sellersRoot = b.subarray(162, 194).toString("hex"); p.sellerTotal = b.readUInt32LE(194); }
  else p.sellers = Array.from({ length: Math.min(b[162], 4) }, (_, i) => key(163 + i * 32));
  p.leftToday = p.maxPerDay > spent ? p.maxPerDay - spent : 0n;
  return p;
}

/** All the addresses a payment needs, from the program and the agent's asset. */
export async function limitAddresses({ program, asset }) {
  const { PublicKey } = await solana();
  const prog = pk(PublicKey, program), a = pk(PublicKey, asset);
  const find = (seeds, id) => PublicKey.findProgramAddressSync(seeds, pk(PublicKey, id))[0];
  const executive = find([Buffer.from("executive")], prog);
  const profile = find([Buffer.from("executive_profile"), executive.toBuffer()], AGENT_TOOLS);
  return {
    program: prog, asset: a, executive, profile,
    policy: find([Buffer.from("policy"), a.toBuffer()], prog),
    record: find([Buffer.from("execution_delegate_record"), profile.toBuffer(), a.toBuffer()], AGENT_TOOLS),
    agentWallet: find([Buffer.from("mpl-core-execute"), a.toBuffer()], CORE),
  };
}
export async function tokenAccount(owner, mint, tokenProgram = TOKEN) {
  const { PublicKey } = await solana();
  return PublicKey.findProgramAddressSync([pk(PublicKey, owner).toBuffer(), pk(PublicKey, tokenProgram).toBuffer(), pk(PublicKey, mint).toBuffer()], new PublicKey(ATA_PROGRAM))[0];
}

/**
 * The program's `pay` (instruction 4): the agent key signs; `payer` pays Core's small execute fee (the agent key in an
 * x402 payment, so the facilitator's fee payer appears in no instruction). `proof` only for a v2 policy.
 */
export async function payInstruction({ addresses: A, agentKey, payer = agentKey, amount, mint, source, destination, tokenProgram = TOKEN, proof }) {
  const { PublicKey, TransactionInstruction } = await solana();
  const m = (k, isSigner = false, isWritable = false) => ({ pubkey: pk(PublicKey, k), isSigner, isWritable });
  if (proof && proof.length > MAX_PROOF) throw new RangeError(`a proof has at most ${MAX_PROOF} steps`);
  const data = proof ? Buffer.concat([Buffer.of(4), u64(amount), Buffer.of(proof.length), ...proof.map((p) => Buffer.from(p))]) : Buffer.concat([Buffer.of(4), u64(amount)]);
  const sameKey = String(payer) === String(agentKey);
  return new TransactionInstruction({
    programId: A.program,
    keys: [
      m(A.policy, false, true), m(agentKey, true, sameKey), m(A.executive), m(CORE), m(A.asset, false, true),
      m(A.agentWallet), m(payer, true, true), m(SYSTEM), m(tokenProgram), m(A.record),
      m(source, false, true), m(mint), m(destination, false, true),
    ],
    data,
  });
}

/**
 * The owner's `init_policy` (1, up to 4 sellers) or `init_policy_v2` (5, any number under a Merkle root), for owners
 * who set up a policy from code. `sellers` are seller token accounts. The owner signs and pays the rent.
 */
export async function initPolicyInstruction({ program, asset, owner, agentKey, mint, maxPerPayment, maxPerDay, sellers }) {
  const { PublicKey, TransactionInstruction } = await solana();
  const A = await limitAddresses({ program, asset });
  const accounts = sellers.map((s) => pk(PublicKey, s).toBuffer());
  const data = accounts.length <= 4
    ? Buffer.concat([Buffer.of(1), u64(maxPerPayment), u64(maxPerDay), Buffer.of(accounts.length), ...accounts])
    : Buffer.concat([Buffer.of(5), u64(maxPerPayment), u64(maxPerDay), sellersRoot(accounts), u32(accounts.length)]);
  const m = (k, isSigner = false, isWritable = false) => ({ pubkey: pk(PublicKey, k), isSigner, isWritable });
  return new TransactionInstruction({
    programId: A.program,
    keys: [m(A.policy, false, true), m(owner, true, true), m(A.asset), m(agentKey), m(mint), m(SYSTEM)],
    data,
  });
}

/** The program's refusal in a failed send or simulation, if it is one. */
export function limitErrorOf(err) {
  const text = `${err?.message ?? ""} ${JSON.stringify(err?.transactionError ?? err?.err ?? "")} ${(err?.logs ?? err?.transactionLogs ?? []).join(" ")}`;
  const m = /custom program error: (0x[0-9a-f]+)/i.exec(text) ?? /"Custom":(\d+)/.exec(text);
  if (!m) return null;
  const code = m[1].startsWith("0x") ? parseInt(m[1], 16) : Number(m[1]);
  return LIMIT_ERRORS[code] ? new LimitRefused(LIMIT_ERRORS[code][0], `refused on chain by fizzl-limits: ${LIMIT_ERRORS[code][1]}`, { onChain: true }) : null;
}

/**
 * fizzl-limits for one Metaplex agent. `sellers` (owner addresses or token accounts) is needed only for a v2 policy,
 * to build the proof: the owner gives the agent the list the root was made from.
 */
export function fizzlLimits({ asset, network = "devnet", program = FIZZL_LIMITS_PROGRAM[network], rpcUrl = RPC[network], connection, sellers, computeUnits = 120_000 } = {}) {
  if (!asset) throw new TypeError("fizzlLimits: asset (the agent's Metaplex Core asset) is required");
  if (!program) throw new TypeError(`fizzlLimits: no fizzl-limits program on ${network} (pass program)`);
  let addresses, conn;
  const addrs = async () => (addresses ??= await limitAddresses({ program, asset }));
  const connOf = async () => (conn ??= connection ?? new (await solana()).Connection(rpcUrl, "confirmed"));

  async function readPolicy() {
    const A = await addrs();
    const info = await (await connOf()).getAccountInfo(A.policy);
    if (!info) return null;
    if (!info.owner.equals(A.program)) throw new LimitRefused("bad_account", "the policy account is not owned by the fizzl-limits program");
    const p = await decodePolicy(info.data);
    if (!p) throw new LimitRefused("bad_account", "not a fizzl-limits policy (unknown layout)");
    const mintInfo = await (await connOf()).getAccountInfo(new (await solana()).PublicKey(p.mint));
    p.tokenProgram = mintInfo?.owner?.toBase58() ?? null;
    p.decimals = mintInfo?.data?.length >= 45 ? mintInfo.data[44] : null;
    return { ...p, policyAddress: A.policy.toBase58(), agentWallet: A.agentWallet.toBase58(), program: A.program.toBase58() };
  }

  // The v2 seller list: the token accounts the owner's root was made from, in that order.
  const v2List = async () => { const { PublicKey } = await solana(); return (sellers ?? []).map((x) => pk(PublicKey, x).toBuffer()); };

  // Resolve a seller (owner address or token account) to a token account on the owner's list, or null.
  async function sellerAccount(p, seller) {
    const { PublicKey } = await solana();
    const given = pk(PublicKey, seller);
    const candidates = [given, await tokenAccount(given, p.mint, p.tokenProgram)];
    const listed = p.version === 1 ? p.sellers.map((x) => new PublicKey(x).toBuffer()) : await v2List();
    return candidates.find((c) => listed.some((b) => b.equals(c.toBuffer()))) ?? null;
  }

  /** Check a payment against the policy without sending anything: { ok, code, reason, ... }. */
  async function check({ amount, seller, agentKey }) {
    const p = await readPolicy();
    if (!p) return { ok: false, code: "no_policy", reason: "this agent has no fizzl-limits policy (or the owner closed it)" };
    if (p.tokenProgram !== TOKEN && p.tokenProgram !== TOKEN_2022) return { ok: false, code: "wrong_token", reason: "the policy's token is not an SPL token" };
    const base = toBase(amount, p.decimals);
    if (base <= 0n) return { ok: false, code: "bad_amount", reason: "the amount must be above zero" };
    if (agentKey && String(agentKey) !== p.agentKey) return { ok: false, code: "not_agent_key", reason: `this wallet (${agentKey}) is not the policy's agent key (${p.agentKey})` };
    if (base > p.maxPerPayment) return { ok: false, code: "over_payment_limit", reason: `${amount} is over the per-payment limit ${fromBase(p.maxPerPayment, p.decimals)}` };
    if (base > p.leftToday) return { ok: false, code: "over_day_limit", reason: `${amount} is over what is left today (${fromBase(p.leftToday, p.decimals)} of ${fromBase(p.maxPerDay, p.decimals)})` };
    if (p.version === 2 && !sellers?.length) return { ok: false, code: "seller_not_allowed", reason: "a v2 policy needs the owner's seller list (sellers: the token accounts the root was made from) to build the proof" };
    const destination = await sellerAccount(p, seller);
    if (!destination) return { ok: false, code: "seller_not_allowed", reason: `seller ${seller} is not on the owner's list` };
    return { ok: true, policy: p, amount: base, destination };
  }

  async function buildPay({ agentKey, payer, amount, seller }) {
    const c = await check({ amount, seller, agentKey });
    if (!c.ok) throw new LimitRefused(c.code, c.reason);
    const p = c.policy, A = await addrs();
    let proof;
    if (p.version === 2) {
      const list = await v2List();
      proof = sellerProof(list, list.findIndex((b) => b.equals(c.destination.toBuffer())));
      if (!onRoot(Buffer.from(p.sellersRoot, "hex"), c.destination.toBuffer(), proof)) throw new LimitRefused("seller_not_allowed", "the seller list does not match the owner's root");
    }
    const ix = await payInstruction({
      addresses: A, agentKey, payer, amount: c.amount, mint: p.mint, tokenProgram: p.tokenProgram,
      source: await tokenAccount(A.agentWallet, p.mint, p.tokenProgram), destination: c.destination, proof,
    });
    return { ix, amount: c.amount, policy: p, destination: c.destination };
  }

  return {
    asset: String(asset), program: String(program), network,
    addresses: addrs,
    readPolicy,
    check,
    /**
     * Pay `amount` (in whole tokens, e.g. "0.02") from the agent wallet to `seller`, through the program. `wallet` is
     * the Solana Agent Kit wallet (guarded or not) whose key is the policy's agent key; it signs and pays the fee.
     */
    async pay({ wallet, amount, seller }) {
      const { ComputeBudgetProgram, Transaction } = await solana();
      const me = wallet.publicKey;
      const { ix, amount: base, policy, destination } = await buildPay({ agentKey: me, payer: me, amount, seller });
      const c = await connOf();
      const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: me, blockhash, lastValidBlockHeight })
        .add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), ix);
      const signed = await wallet.signTransaction(tx);
      let signature;
      try {
        signature = await c.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
        const res = await c.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
        if (res.value.err) throw Object.assign(new Error("transaction failed"), { err: res.value.err });
      } catch (err) {
        throw limitErrorOf(err) ?? err;
      }
      return { signature, amount: fromBase(base, policy.decimals), from: (await addrs()).agentWallet.toBase58(), to: destination.toBase58() };
    },
    /**
     * An x402 payment through the program: the facilitator in the 402 (extra.feePayer) pays the network fee and
     * settles; the agent key signs and pays Core's execute fee. The facilitator must allow the fizzl-limits program as
     * a smart-wallet program (Fizzl's facilitator: SOLANA_FACILITATOR_EXTRA_PROGRAMS). Returns the PAYMENT-SIGNATURE value.
     */
    async x402Payment({ wallet, option, resource }) {
      const { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } = await solana();
      if (option?.scheme !== "exact" || option.network !== NETWORKS[network] || !option.extra?.feePayer) throw new LimitRefused("no_payable_option", `not an exact ${network} option with a facilitator fee payer`);
      const me = wallet.publicKey;
      if (option.extra.feePayer === me.toBase58()) throw new LimitRefused("fee_payer_is_us", "the fee payer in the 402 is this wallet");
      const p = await readPolicy();
      if (!p || option.asset !== p.mint) throw new LimitRefused("wrong_token", "the 402 asks for another token than the policy's");
      const { ix } = await buildPay({ agentKey: me, payer: me, amount: fromBase(BigInt(option.amount), p.decimals), seller: option.payTo });
      const { blockhash } = await (await connOf()).getLatestBlockhash("confirmed");
      const msg = new TransactionMessage({
        payerKey: new PublicKey(option.extra.feePayer), recentBlockhash: blockhash,
        instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }), ix],
      }).compileToV0Message();
      const signed = await wallet.signTransaction(new VersionedTransaction(msg));
      const transaction = Buffer.from(signed.serialize()).toString("base64");
      return Buffer.from(JSON.stringify({ x402Version: 2, ...(resource ? { resource } : {}), accepted: option, payload: { transaction } })).toString("base64");
    },
  };
}

const json = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

/** A Solana Agent Kit plugin for one agent's fizzl-limits policy: agent.use(fizzlLimitsPlugin(limits)). */
export function fizzlLimitsPlugin(limits) {
  const view = (p) => p && {
    version: p.version, agent_wallet: p.agentWallet, agent_key: p.agentKey, token: p.mint,
    per_payment: fromBase(p.maxPerPayment, p.decimals), per_day: fromBase(p.maxPerDay, p.decimals),
    spent_today: fromBase(p.spentToday, p.decimals), left_today: fromBase(p.leftToday, p.decimals),
    sellers: p.sellers ?? `${p.sellerTotal} under a Merkle root`, policy: p.policyAddress, program: p.program,
  };
  return {
    name: "fizzl-limits",
    methods: {
      getAgentWalletLimits: async () => view(await limits.readPolicy()),
      payFromAgentWallet: async (agent, { amount, seller }) => limits.pay({ wallet: agent.wallet, amount, seller }),
    },
    actions: [
      {
        name: "AGENT_WALLET_LIMITS",
        similes: ["agent wallet limits", "on-chain budget", "how much can the agent wallet spend"],
        description: "Show the owner's on-chain spending limits for this agent's Metaplex wallet (fizzl-limits): per payment, per day, spent and left today, and the sellers it may pay. The program enforces them; check before a payment.",
        examples: [[{ input: {}, output: { status: "success", limits: { per_payment: "0.02", per_day: "0.06", left_today: "0.04" } }, explanation: "See what is left today" }]],
        schema: z.object({}),
        handler: async () => {
          const p = await limits.readPolicy();
          return p ? { status: "success", limits: json(view(p)) } : { status: "error", message: "This agent has no fizzl-limits policy (or the owner closed it)." };
        },
      },
      {
        name: "PAY_FROM_AGENT_WALLET",
        similes: ["pay a seller from the agent wallet", "pay within the on-chain limits"],
        description: "Pay a seller in the policy's token from this agent's Metaplex wallet, through fizzl-limits: the program refuses anything over the owner's per-payment or day limit, or to a seller not on the owner's list. Amount in whole tokens, e.g. \"0.02\".",
        examples: [[{ input: { amount: "0.02", seller: "<seller address>" }, output: { status: "success", signature: "…" }, explanation: "Pay 0.02 to a listed seller" }]],
        schema: z.object({ amount: z.string().regex(/^\d+(\.\d+)?$/).describe("Amount in whole tokens"), seller: z.string().min(32).max(44).describe("The seller's address or token account") }),
        handler: async (agent, input) => {
          try {
            const r = await limits.pay({ wallet: agent.wallet, amount: input.amount, seller: input.seller });
            return { status: "success", ...r };
          } catch (err) {
            return { status: "error", code: err.code ?? "failed", message: err.message, paid: false };
          }
        },
      },
    ],
    initialize() {},
  };
}
