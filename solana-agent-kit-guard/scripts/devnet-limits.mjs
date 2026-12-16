// Devnet run of limits.js: a Solana Agent Kit agent pays from its Metaplex agent wallet through fizzl-limits, and the
// program enforces the owner's limits.
//
// Setup (once, from the owner's side): the agent's identity (RegisterIdentityV1), the owner's delegation to the
// fizzl-limits executive PDA (DelegateExecutionV1), and a policy: 0.02 per payment, 0.04 a day, two sellers, with the
// Solana Agent Kit wallet as the agent key. Then, as the agent (a real SolanaAgentKit with KeypairWallet):
// pay 0.02 (ok), ask 0.03 (refused here before signing), send 0.03 anyway without the local check (refused by the
// program: 0x4c11), pay 0.02 to the other seller (ok), then 0.01 more (refused by the program: over the day limit).
//
//   DEVNET_DIR=<dir with fee-payer.json, owner.json, state.json from x402 Doctor's scripts/metaplex-devnet/pay.mjs> \
//     node scripts/devnet-limits.mjs
//
// Devnet only (genesis hash checked). Keys are throwaway devnet keys and are never printed.
import fs from "node:fs";
import path from "node:path";
import {
  ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit } from "solana-agent-kit";
import * as L from "../limits.js";

const RPC = process.env.DEVNET_RPC_URL || "https://api.devnet.solana.com";
const dir = process.env.DEVNET_DIR;
if (!dir) throw new Error("set DEVNET_DIR");
const c = new Connection(RPC, "confirmed");
if (!(await c.getGenesisHash()).startsWith("EtWTRABZaYq6iMfeYKouRu166VU2xqa1")) throw new Error("not devnet; refusing to run");

const key = (name, create = false) => {
  const f = path.join(dir, `${name}.json`);
  if (!fs.existsSync(f) && create) fs.writeFileSync(f, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
};
const s = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
const feePayer = key("fee-payer"), owner = key("owner");
const agentKey = key("sak-limits-agent", true);   // the Solana Agent Kit wallet's key = the policy's agent key
const seller2 = key("sak-limits-seller2", true).publicKey;
const asset = new PublicKey(s.asset), mint = new PublicKey(s.mint);
const A = await L.limitAddresses({ program: L.FIZZL_LIMITS_PROGRAM.devnet, asset });
const AGENT_IDENTITY = new PublicKey("1DREGFgysWYxLnRnKQnwrxnJQeSMk2HmGaC6whw2B2p");
const identity = PublicKey.findProgramAddressSync([Buffer.from("agent_identity"), asset.toBuffer()], AGENT_IDENTITY)[0];
const m = (k, isSigner = false, isWritable = false) => ({ pubkey: k, isSigner, isWritable });
const head = (d) => Buffer.from([d, 0, 0, 0, 0, 0, 0, 0]);

async function send(label, ixs, signers) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ...ixs);
  tx.feePayer = feePayer.publicKey;
  const sig = await c.sendTransaction(tx, [feePayer, ...signers.filter((k) => !k.publicKey.equals(feePayer.publicKey))]);
  await c.confirmTransaction(sig, "confirmed");
  console.log(`${label}: ${sig}`);
}
const exists = async (k) => Boolean(await c.getAccountInfo(k));

// --- Owner side, once ---
if (!(await exists(A.profile))) throw new Error("the fizzl-limits executive profile is missing on devnet");
if (!(await exists(identity))) {
  const uri = Buffer.from("https://fizzl.eu/");
  // The asset's update authority is the devnet fee payer (pay.mjs created it); it signs as payer and authority.
  await send("agent identity (RegisterIdentityV1)", [new TransactionInstruction({
    programId: AGENT_IDENTITY,
    keys: [m(identity, false, true), m(asset, false, true), m(AGENT_IDENTITY), m(feePayer.publicKey, true, true), m(feePayer.publicKey, true), m(new PublicKey(L.CORE)), m(SystemProgram.programId)],
    data: Buffer.concat([head(0), Buffer.from(Uint32Array.of(uri.length).buffer), uri]),
  })], []);
}
if (!(await exists(A.record))) {
  await send("owner delegates execution to the fizzl-limits PDA", [new TransactionInstruction({
    programId: new PublicKey(L.AGENT_TOOLS),
    keys: [m(A.profile), m(asset), m(identity), m(A.record, false, true), m(owner.publicKey, true, true), m(owner.publicKey, true), m(SystemProgram.programId)],
    data: head(1),
  })], [owner]);
}
const sellerAtas = [await L.tokenAccount(new PublicKey(s.payTo), mint), await L.tokenAccount(seller2, mint)];
if (!(await exists(sellerAtas[1]))) {
  await send("token account of seller 2", [new TransactionInstruction({
    programId: new PublicKey(L.ATA_PROGRAM),
    keys: [m(feePayer.publicKey, true, true), m(sellerAtas[1], false, true), m(seller2), m(mint), m(SystemProgram.programId), m(new PublicKey(L.TOKEN))],
    data: Buffer.of(1),
  })], []);
}
if ((await c.getBalance(owner.publicKey)) < 0.01 * LAMPORTS_PER_SOL) await send("fund the owner (rent)", [SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: owner.publicKey, lamports: 0.01 * LAMPORTS_PER_SOL })], []);
if ((await c.getBalance(agentKey.publicKey)) < 0.005 * LAMPORTS_PER_SOL) await send("fund the agent key (fees)", [SystemProgram.transfer({ fromPubkey: feePayer.publicKey, toPubkey: agentKey.publicKey, lamports: 0.01 * LAMPORTS_PER_SOL })], []);
const existing = await c.getAccountInfo(A.policy);
const today = Math.floor(Date.now() / 86_400_000);
const fresh = existing && (await L.decodePolicy(existing.data, today));
if (!existing || fresh?.agentKey !== agentKey.publicKey.toBase58() || fresh.spentToday > 0n) {
  if (existing) {
    await send("owner closes the old policy", [new TransactionInstruction({ programId: A.program, keys: [m(A.policy, false, true), m(owner.publicKey, true, true)], data: Buffer.of(3) })], [owner]);
  }
  await send("owner writes the policy: 0.02 a payment, 0.04 a day, 2 sellers, agent key = the SAK wallet", [await L.initPolicyInstruction({
    program: A.program, asset, owner: owner.publicKey, agentKey: agentKey.publicKey, mint, maxPerPayment: 20_000n, maxPerDay: 40_000n, sellers: sellerAtas,
  })], [owner]);
}

// --- Agent side: a real Solana Agent Kit agent ---
const wallet = new KeypairWallet(agentKey, RPC);
const limits = L.fizzlLimits({ asset, connection: c });
const agent = new SolanaAgentKit(wallet, RPC, {}).use(L.fizzlLimitsPlugin(limits));
const act = (name, input = {}) => L.fizzlLimitsPlugin(limits).actions.find((a) => a.name === name).handler(agent, input);
console.log("AGENT_WALLET_LIMITS", JSON.stringify((await act("AGENT_WALLET_LIMITS")).limits));

const ok1 = await act("PAY_FROM_AGENT_WALLET", { amount: "0.02", seller: s.payTo });
console.log(`pay 0.02 to seller 1: ${ok1.status} ${ok1.signature ?? ok1.message}`);
const local = await act("PAY_FROM_AGENT_WALLET", { amount: "0.03", seller: s.payTo });
console.log(`pay 0.03: ${local.status} (${local.code}: ${local.message}), nothing signed`);

// The same 0.03 without the local check: the program itself refuses it.
const raw = await L.payInstruction({ addresses: A, agentKey: agentKey.publicKey, amount: 30_000n, mint, source: await L.tokenAccount(A.agentWallet, mint), destination: sellerAtas[0] });
const tx = new Transaction({ feePayer: agentKey.publicKey, ...(await c.getLatestBlockhash()) }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), raw);
tx.sign(agentKey);
const sim = await c.simulateTransaction(tx);
const onChain = L.limitErrorOf({ err: sim.value.err, logs: sim.value.logs });
console.log(`0.03 sent past the local check: ${onChain ? `refused on chain (${onChain.code})` : `NOT refused: ${JSON.stringify(sim.value.err)}`}`);

const ok2 = await act("PAY_FROM_AGENT_WALLET", { amount: "0.02", seller: seller2.toBase58() });
console.log(`pay 0.02 to seller 2: ${ok2.status} ${ok2.signature ?? ok2.message}`);
const day = await act("PAY_FROM_AGENT_WALLET", { amount: "0.01", seller: s.payTo });
console.log(`pay 0.01 more: ${day.status} (${day.code}: ${day.message})`);
const raw2 = await L.payInstruction({ addresses: A, agentKey: agentKey.publicKey, amount: 10_000n, mint, source: await L.tokenAccount(A.agentWallet, mint), destination: sellerAtas[0] });
const tx2 = new Transaction({ feePayer: agentKey.publicKey, ...(await c.getLatestBlockhash()) }).add(ComputeBudgetProgram.setComputeUnitLimit({ units: 120_000 }), raw2);
tx2.sign(agentKey);
const sim2 = await c.simulateTransaction(tx2);
console.log(`0.01 sent past the local check: ${L.limitErrorOf({ err: sim2.value.err, logs: sim2.value.logs })?.code ?? JSON.stringify(sim2.value.err)}`);
const stranger = Keypair.generate();
const raw3 = await L.payInstruction({ addresses: A, agentKey: stranger.publicKey, payer: agentKey.publicKey, amount: 1n, mint, source: await L.tokenAccount(A.agentWallet, mint), destination: sellerAtas[0] });
const tx3 = new Transaction({ feePayer: agentKey.publicKey, ...(await c.getLatestBlockhash()) }).add(raw3);
tx3.sign(agentKey, stranger);
const sim3 = await c.simulateTransaction(tx3);
console.log(`a stranger's key asks: ${L.limitErrorOf({ err: sim3.value.err, logs: sim3.value.logs })?.code ?? JSON.stringify(sim3.value.err)}`);
const ok = ok1.status === "success" && local.code === "over_payment_limit" && onChain?.code === "over_payment_limit" && ok2.status === "success" && day.code === "over_day_limit";
console.log(ok ? "all as expected" : "UNEXPECTED");
process.exit(ok ? 0 : 1);
