import test from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import * as L from "../limits.js";

// x402-doctor programs/fizzl-limits/vectors/policy-v1-devnet-2026-12-14.json (the frozen v1 layout).
const VECTOR = Buffer.from("Af4VQrukOTDY3rDwrGndh1/K24QiT8Xk9mlxrAo9Wrh8lonWwPNM2SYAkj0Ax+k6JF+hzvaDFAp4p2KpPKVSvqlAJBeAE70o0Q+1f9shdyS9tvwbi/COj5vnnPQ+qDqmzLriuhXwBrgJPFIv0sO+axdfeUVIhyAkjfIk3kRCLCPzYyBOAAAAAAAAoIYBAAAAAAAAAAAAAAAAAAAAAAAAAAAAApKXE1kBeHcyHGOBE8uZAYNIPCfsk3qBYbW6iaxxRa1ZnicuUC5AM7OA+jXV5iv3QDpMBv6NLEKcMdlQUVFv+vgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "base64");
const PROGRAM = L.FIZZL_LIMITS_PROGRAM.devnet;

test("decodePolicy: the frozen v1 vector", async () => {
  const p = await L.decodePolicy(VECTOR, 20_436);
  assert.equal(p.version, 1);
  assert.equal(p.owner, "2RzagFfY6Yud84woYhra5E3GSqnMDKjxZEeYbbDTt4jF");
  assert.equal(p.asset, "AH4nTvX8RzJYd4TsPgRReKubcrVraM2zUDUzA2XdCHM1");
  assert.equal(p.agentKey, "3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj");
  assert.equal(p.mint, "GG3iTfvbsSeVjTxYPN8mFdmrDe8HEaQtNM1vB51HUFhc");
  assert.equal(p.maxPerPayment, 20_000n);
  assert.equal(p.maxPerDay, 100_000n);
  assert.equal(p.spentToday, 0n);
  assert.deepEqual(p.sellers, ["AsE8t6fG17vmS5frLEshNva8Rr5s7prpZZkEtvjg34mv", "BeN4wtvHDbMvgLpRGrvUUrwmajnXWJjFbAoeCgy9QhJf"]);
  assert.equal(await L.decodePolicy(VECTOR.subarray(0, 290)), null, "wrong size: not a policy");
  const v9 = Buffer.from(VECTOR); v9[0] = 9;
  assert.equal(await L.decodePolicy(v9), null, "unknown version: not a policy");
});

test("spent counts only on its own day", async () => {
  const b = Buffer.from(VECTOR);
  b.writeBigInt64LE(20_436n, 146); b.writeBigUInt64LE(40_000n, 154);
  assert.equal((await L.decodePolicy(b, 20_436)).leftToday, 60_000n);
  assert.equal((await L.decodePolicy(b, 20_437)).spentToday, 0n);
});

test("Merkle: root, proofs, leaf and node can't be swapped", () => {
  const accts = Array.from({ length: 13 }, () => Keypair.generate().publicKey.toBuffer());
  const root = L.sellersRoot(accts);
  for (let i = 0; i < accts.length; i++) assert.ok(L.onRoot(root, accts[i], L.sellerProof(accts, i)), `seller ${i}`);
  const stranger = Keypair.generate().publicKey.toBuffer();
  assert.equal(L.onRoot(root, stranger, L.sellerProof(accts, 3)), false);
  assert.ok(L.sellerProof(accts, 0).length <= 4);
  assert.notDeepEqual(L.sellerLeaf(accts[0]), L.merkleNode(accts[0], accts[1]));
});

test("pay instruction: accounts and data as the program reads them", async () => {
  const asset = Keypair.generate().publicKey, agent = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
  const A = await L.limitAddresses({ program: PROGRAM, asset });
  assert.equal(A.executive.toBase58(), "CK9EbVnhmVdzioKNgxcMkRJeSzBvnSM6XUSQChdvUK1D", "the program's executive PDA");
  const src = await L.tokenAccount(A.agentWallet, mint), dst = await L.tokenAccount(Keypair.generate().publicKey, mint);
  const ix = await L.payInstruction({ addresses: A, agentKey: agent, amount: 20_000n, mint, source: src, destination: dst });
  assert.equal(ix.programId.toBase58(), PROGRAM);
  const keys = ix.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]);
  assert.deepEqual(keys, [
    [A.policy.toBase58(), false, true], [agent.toBase58(), true, true], [A.executive.toBase58(), false, false], [L.CORE, false, false],
    [asset.toBase58(), false, true], [A.agentWallet.toBase58(), false, false], [agent.toBase58(), true, true], [L.SYSTEM, false, false],
    [L.TOKEN, false, false], [A.record.toBase58(), false, false], [src.toBase58(), false, true], [mint.toBase58(), false, false], [dst.toBase58(), false, true],
  ]);
  assert.deepEqual([...ix.data], [4, 0x20, 0x4e, 0, 0, 0, 0, 0, 0]);
  const proof = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
  const v2 = await L.payInstruction({ addresses: A, agentKey: agent, amount: 1n, mint, source: src, destination: dst, proof });
  assert.equal(v2.data.length, 9 + 1 + 64);
  assert.equal(v2.data[9], 2);
  await assert.rejects(L.payInstruction({ addresses: A, agentKey: agent, amount: 1n, mint, source: src, destination: dst, proof: Array(17).fill(Buffer.alloc(32)) }));
});

test("init_policy: v1 up to four sellers, v2 root above that", async () => {
  const args = { program: PROGRAM, asset: Keypair.generate().publicKey, owner: Keypair.generate().publicKey, agentKey: Keypair.generate().publicKey, mint: Keypair.generate().publicKey, maxPerPayment: 20_000n, maxPerDay: 60_000n };
  const two = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const v1 = await L.initPolicyInstruction({ ...args, sellers: two });
  assert.equal(v1.data[0], 1); assert.equal(v1.data.length, 1 + 16 + 1 + 64);
  const many = Array.from({ length: 9 }, () => Keypair.generate().publicKey);
  const v2 = await L.initPolicyInstruction({ ...args, sellers: many });
  assert.equal(v2.data[0], 5); assert.equal(v2.data.length, 1 + 16 + 32 + 4);
  assert.deepEqual(v2.data.subarray(17, 49), L.sellersRoot(many.map((k) => k.toBuffer())));
  assert.equal(v1.keys[1].isSigner, true);
});

test("program errors map to reasons", () => {
  const e = L.limitErrorOf({ message: "Transaction simulation failed: Error processing Instruction 1: custom program error: 0x4c12" });
  assert.equal(e.code, "over_day_limit"); assert.equal(e.onChain, true);
  assert.equal(L.limitErrorOf({ err: { InstructionError: [1, { Custom: 0x4c13 }] } }).code, "seller_not_allowed");
  assert.equal(L.limitErrorOf({ message: "custom program error: 0x1" }), null, "SPL Token's own error 1 is not ours");
});

// A fake chain: one v1 policy for the agent, a 6-decimal mint.
async function world({ agent = Keypair.generate(), spent = 0n, version = 1, listSize = 50 } = {}) {
  const asset = Keypair.generate().publicKey, owner = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
  const sellerOwners = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const sellerAtas = await Promise.all(sellerOwners.map((o) => L.tokenAccount(o, mint)));
  const A = await L.limitAddresses({ program: PROGRAM, asset });
  const today = BigInt(Math.floor(Date.now() / 86_400_000));
  const b = Buffer.alloc(version === 1 ? 291 : 198);
  b[0] = version; b[1] = 255;
  [owner, asset, agent.publicKey, mint].forEach((k, i) => k.toBuffer().copy(b, 2 + i * 32));
  b.writeBigUInt64LE(20_000n, 130); b.writeBigUInt64LE(60_000n, 138); b.writeBigInt64LE(today, 146); b.writeBigUInt64LE(spent, 154);
  const list = Array.from({ length: listSize }, () => Keypair.generate().publicKey.toBuffer());
  list[7] = sellerAtas[0].toBuffer(); list[33] = sellerAtas[1].toBuffer();
  if (version === 1) { b[162] = 2; sellerAtas.forEach((k, i) => k.toBuffer().copy(b, 163 + i * 32)); }
  else { L.sellersRoot(list).copy(b, 162); b.writeUInt32LE(list.length, 194); }
  const mintData = Buffer.alloc(82); mintData[44] = 6;
  const sent = [];
  let failWith = null;
  const connection = {
    async getAccountInfo(k) {
      if (k.equals(A.policy)) return { owner: new PublicKey(PROGRAM), data: b };
      if (k.equals(mint)) return { owner: new PublicKey(L.TOKEN), data: mintData };
      return null;
    },
    async getLatestBlockhash() { return { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 100 }; },
    async sendRawTransaction(raw) { if (failWith) throw failWith; sent.push(raw); return "5sig"; },
    async confirmTransaction() { return { value: { err: null } }; },
  };
  const wallet = { publicKey: agent.publicKey, async signTransaction(tx) { if (tx instanceof VersionedTransaction) tx.sign([agent]); else tx.partialSign(agent); return tx; } };
  return { asset, owner, mint, agent, wallet, sellerOwners, sellerAtas, list, A, connection, sent, fail: (e) => { failWith = e; } };
}

test("pay: checks the policy first, then signs and sends one pay instruction", async () => {
  const w = await world();
  const limits = L.fizzlLimits({ asset: w.asset, connection: w.connection });
  const r = await limits.pay({ wallet: w.wallet, amount: "0.02", seller: w.sellerOwners[1] });
  assert.equal(r.signature, "5sig");
  assert.equal(r.amount, "0.02");
  assert.equal(r.to, w.sellerAtas[1].toBase58());
  const tx = Transaction.from(w.sent[0]);
  assert.ok(tx.verifySignatures(), "signed by the agent key");
  const ix = tx.instructions.find((i) => i.programId.toBase58() === PROGRAM);
  assert.deepEqual([...ix.data], [4, 0x20, 0x4e, 0, 0, 0, 0, 0, 0]);
  assert.equal(ix.keys[12].pubkey.toBase58(), w.sellerAtas[1].toBase58());
});

test("refused before signing: over a limit, unlisted seller, someone else's key, nothing left today", async () => {
  const w = await world({ spent: 50_000n });
  const limits = L.fizzlLimits({ asset: w.asset, connection: w.connection });
  const code = async (args) => { try { await limits.pay({ wallet: w.wallet, ...args }); return "paid"; } catch (e) { return e.code; } };
  assert.equal(await code({ amount: "0.03", seller: w.sellerOwners[0] }), "over_payment_limit");
  assert.equal(await code({ amount: "0.02", seller: w.sellerOwners[0] }), "over_day_limit", "0.05 of 0.06 spent");
  assert.equal(await code({ amount: "0.01", seller: Keypair.generate().publicKey }), "seller_not_allowed");
  assert.equal(await code({ amount: "0", seller: w.sellerOwners[0] }), "bad_amount");
  const other = { ...w.wallet, publicKey: Keypair.generate().publicKey };
  await assert.rejects(limits.pay({ wallet: other, amount: "0.01", seller: w.sellerOwners[0] }), (e) => e.code === "not_agent_key");
  assert.equal(w.sent.length, 0);
});

test("a refusal by the program comes back as LimitRefused", async () => {
  const w = await world();
  w.fail(Object.assign(new Error("Transaction simulation failed: custom program error: 0x4c12"), { logs: ["Program log: fizzl-limits: over the day limit"] }));
  const limits = L.fizzlLimits({ asset: w.asset, connection: w.connection });
  await assert.rejects(limits.pay({ wallet: w.wallet, amount: "0.01", seller: w.sellerOwners[0] }), (e) => e instanceof L.LimitRefused && e.code === "over_day_limit" && e.onChain);
});

test("v2 policy: pays with a proof from the owner's list, and needs that list", async () => {
  const w = await world({ version: 2 });
  const without = L.fizzlLimits({ asset: w.asset, connection: w.connection });
  await assert.rejects(without.pay({ wallet: w.wallet, amount: "0.01", seller: w.sellerOwners[1] }), (e) => e.code === "seller_not_allowed");
  const wrongList = L.fizzlLimits({ asset: w.asset, connection: w.connection, sellers: [...w.list.slice(1), w.list[0]].map((b) => new PublicKey(b).toBase58()) });
  await assert.rejects(wrongList.pay({ wallet: w.wallet, amount: "0.01", seller: w.sellerOwners[1] }), (e) => e.code === "seller_not_allowed", "a list in another order doesn't fold to the root");
  const limits = L.fizzlLimits({ asset: w.asset, connection: w.connection, sellers: w.list.map((b) => new PublicKey(b).toBase58()) });
  await limits.pay({ wallet: w.wallet, amount: "0.01", seller: w.sellerOwners[1] });
  const ix = Transaction.from(w.sent[0]).instructions.find((i) => i.programId.toBase58() === PROGRAM);
  const n = ix.data[9];
  assert.equal(ix.data.length, 10 + n * 32);
  const proof = Array.from({ length: n }, (_, i) => ix.data.subarray(10 + i * 32, 42 + i * 32));
  assert.ok(L.onRoot(L.sellersRoot(w.list), w.sellerAtas[1].toBuffer(), proof), "the proof in the instruction folds to the owner's root");
  assert.equal(w.sent.length, 1);
});

test("plugin: two actions; the pay action returns errors instead of throwing", async () => {
  const w = await world();
  const plugin = L.fizzlLimitsPlugin(L.fizzlLimits({ asset: w.asset, connection: w.connection }));
  assert.deepEqual(plugin.actions.map((a) => a.name), ["AGENT_WALLET_LIMITS", "PAY_FROM_AGENT_WALLET"]);
  const view = await plugin.actions[0].handler({ wallet: w.wallet });
  assert.equal(view.limits.per_payment, "0.02");
  assert.equal(view.limits.left_today, "0.06");
  const bad = await plugin.actions[1].handler({ wallet: w.wallet }, { amount: "0.5", seller: w.sellerOwners[0].toBase58() });
  assert.equal(bad.status, "error"); assert.equal(bad.code, "over_payment_limit"); assert.equal(bad.paid, false);
  const ok = await plugin.actions[1].handler({ wallet: w.wallet }, { amount: "0.01", seller: w.sellerOwners[0].toBase58() });
  assert.equal(ok.status, "success");
});

test("x402 payment: facilitator is fee payer, agent key signs the pay instruction", async () => {
  const w = await world();
  const limits = L.fizzlLimits({ asset: w.asset, connection: w.connection });
  const feePayer = Keypair.generate().publicKey.toBase58();
  const option = { scheme: "exact", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: w.mint.toBase58(), amount: "20000", payTo: w.sellerOwners[0].toBase58(), extra: { feePayer } };
  const header = await limits.x402Payment({ wallet: w.wallet, option });
  const payload = JSON.parse(Buffer.from(header, "base64").toString());
  const tx = VersionedTransaction.deserialize(Buffer.from(payload.payload.transaction, "base64"));
  assert.equal(tx.message.staticAccountKeys[0].toBase58(), feePayer);
  assert.equal(tx.signatures.length, 2);
  assert.ok(tx.signatures[0].every((x) => x === 0), "the facilitator signs last");
  assert.ok(tx.signatures[1].some((x) => x !== 0));
  await assert.rejects(limits.x402Payment({ wallet: w.wallet, option: { ...option, amount: "30000" } }), (e) => e.code === "over_payment_limit");
  await assert.rejects(limits.x402Payment({ wallet: w.wallet, option: { ...option, extra: { feePayer: w.agent.publicKey.toBase58() } } }), (e) => e.code === "fee_payer_is_us");
});
