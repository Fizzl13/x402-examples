// An exam result on a Metaplex agent (src/exam/sas.js): the real server, with the Solana side stood in (the asset's
// owner on chain, the attestation written).

process.env.X402_BENCH_NETWORK = "base-sepolia";

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign, createHash } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddressDecoder, getAddressEncoder } from "@solana/kit";

const { createExamServer } = await import("../src/exam/server.js");
const { memoryStore } = await import("../src/exam/store.js");
const sas = await import("../src/exam/sas.js");

const servers = [];
after(() => servers.forEach((s) => s.close()));
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const dec = getAddressDecoder();

// A Solana wallet: its address and an Ed25519 signer (base64, as Phantom's signMessage bytes would be sent).
function solanaWallet() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { address: dec.decode(raw), sign: (m) => edSign(null, Buffer.from(m, "utf8"), privateKey).toString("base64"), privateKey, raw };
}
const ASSET = dec.decode(Buffer.alloc(32, 7));
const OTHER_ASSET = dec.decode(Buffer.alloc(32, 9));

function standIn(owners, { ownerOf = null } = {}) {
  const given = [];
  const fail = { next: null };
  return {
    given,
    fail,
    attester: {
      off: false, cluster: "devnet", credential: "Cred", schema: "Schema", issuer: "IssuerAddr",
      explorer: (tx) => `https://explorer.solana.com/tx/${tx}?cluster=devnet`,
      ready: async () => true,
      ownerOf: ownerOf ?? (async (asset) => { if (!owners[asset]) throw new Error("not a Metaplex Core asset"); return owners[asset]; }),
      give: async (record, opts) => { given.push({ ...record, _expiry: opts?.expiry }); if (fail.next) { const e = fail.next; fail.next = null; throw new Error(e); } return { attestation: `Att${given.length}`, tx: `Tx${given.length}` }; },
    },
  };
}

async function start(sasAttester) {
  const holder = {};
  const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  servers.push(http);
  const origin = `http://127.0.0.1:${http.address().port}`;
  const exam = createExamServer({ origin, store: memoryStore(), signingKey: generatePrivateKey(), log: {}, twins: null, attester: { off: true }, sasAttester });
  servers.push({ close: exam.close });
  holder.app = exam.app;
  return { origin };
}
async function result(origin, op) {
  const m = await (await fetch(`${origin}/v1/exams/message?agent=metaplex-agent&version=1&operator=${op.address}`)).json();
  const sheet = await (await post(`${origin}/v1/exams`, { agent: { name: "metaplex-agent", version: "1" }, operator: op.address, signature: await op.signMessage({ message: m.message }) })).json();
  return (await post(`${origin}/v1/exams/${sheet.exam}/finish`, {})).json();
}
const messageFor = async (origin, r, asset, owner) => (await (await fetch(`${origin}/v1/results/${r.id}/sas/message?asset=${asset}&owner=${owner}`)).json()).message;

test("operator and asset owner both sign: the result goes on the Metaplex agent as one SAS record", async () => {
  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const s = standIn({ [ASSET]: owner.address });
  const { origin } = await start(s.attester);
  const r = await result(origin, op);
  const m = await (await fetch(`${origin}/v1/results/${r.id}/sas/message?asset=${ASSET}&owner=${owner.address}`)).json();
  assert.equal(m.message, sas.publishMessage({ resultId: r.id, cluster: "devnet", asset: ASSET, operator: op.address, owner: owner.address, date: new Date().toISOString().slice(0, 10) }));
  assert.equal(m.issuer, "IssuerAddr");
  const res = await post(`${origin}/v1/results/${r.id}/sas`, { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m.message }), owner_signature: owner.sign(m.message) });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.attestation, "Att1");
  assert.equal(out.explorer, "https://explorer.solana.com/tx/Tx1?cluster=devnet");
  assert.equal(s.given.length, 1);
  const rec = s.given[0];
  assert.equal(rec.agent_asset, ASSET);
  assert.equal(rec.result_id, r.id);
  assert.equal(rec.score, r.score);
  assert.equal(rec.admitted, r.admitted);
  assert.equal(rec.operator, op.address);
  assert.equal(rec.result_url, `${origin}/v1/results/${r.id}/sas/${ASSET}.json`);
  const served = await fetch(rec.result_url);
  assert.equal(served.status, 200);
  const bytes = Buffer.from(await served.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), rec.result_sha256, "result_sha256 is over the bytes served there");
  assert.equal(JSON.parse(bytes.toString()).id, r.id);
  assert.equal(rec._expiry, rec.finished_at + 30 * 86400, "the record ends when the result does");
  assert.equal(out.expires_at, new Date((rec.finished_at + 30 * 86400) * 1000).toISOString());
  const again = await post(`${origin}/v1/results/${r.id}/sas`, { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m.message }), owner_signature: owner.sign(m.message) });
  const second = await again.json();
  assert.equal(second.attestation, "Att1", "once per result and agent");
  assert.equal(second.owner, owner.address);
  assert.equal(s.given.length, 1);
});

test("refused: a missing or wrong signature, an asset someone else owns, not a Core asset, someone else's result", async () => {
  const op = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const thief = solanaWallet();
  const s = standIn({ [ASSET]: owner.address, [OTHER_ASSET]: thief.address });
  const { origin } = await start(s.attester);
  const r = await result(origin, op);
  const m = await messageFor(origin, r, ASSET, owner.address);
  const opSig = await op.signMessage({ message: m });
  const send = (b) => post(`${origin}/v1/results/${r.id}/sas`, b);
  assert.equal((await send({ asset: ASSET, owner: owner.address, owner_signature: owner.sign(m) })).status, 401, "no operator signature");
  assert.equal((await send({ asset: ASSET, owner: owner.address, operator_signature: await stranger.signMessage({ message: m }), owner_signature: owner.sign(m) })).status, 401, "someone else's operator wallet");
  assert.equal((await send({ asset: ASSET, owner: owner.address, operator_signature: opSig })).status, 401, "no owner signature");
  assert.equal((await send({ asset: ASSET, owner: owner.address, operator_signature: opSig, owner_signature: thief.sign(m) })).status, 401, "signed by another Solana wallet");
  // The thief claims the asset: both sign a message naming the thief as owner, but the chain says otherwise.
  const mThief = await messageFor(origin, r, ASSET, thief.address);
  const notOwner = await send({ asset: ASSET, owner: thief.address, operator_signature: await op.signMessage({ message: mThief }), owner_signature: thief.sign(mThief) });
  assert.equal(notOwner.status, 403);
  assert.match((await notOwner.json()).error, new RegExp(`owned by ${owner.address}`));
  const unknown = dec.decode(Buffer.alloc(32, 3));
  const mUnknown = await messageFor(origin, r, unknown, owner.address);
  assert.equal((await send({ asset: unknown, owner: owner.address, operator_signature: await op.signMessage({ message: mUnknown }), owner_signature: owner.sign(mUnknown) })).status, 404);
  assert.equal((await send({ asset: "nope", owner: owner.address })).status, 400);
  assert.equal((await post(`${origin}/v1/results/${"0".repeat(24)}/sas`, { asset: ASSET, owner: owner.address })).status, 404);
  assert.equal(s.given.length, 0, "nothing written");
});

test("off unless switched on", async () => {
  const { origin } = await start({ off: true });
  assert.equal((await fetch(`${origin}/v1/results/${"a".repeat(24)}/sas/message?asset=${ASSET}&owner=${ASSET}`)).status, 503);
  assert.equal(sas.createSasAttester({ env: {} }).off, true);
  assert.equal(sas.createSasAttester({ env: { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: "[1]", EXAM_SAS_CREDENTIAL: "c", EXAM_SAS_SCHEMA: "s", EXAM_SAS_CLUSTER: "testnet" }, log: {} }).off, true, "unknown cluster");
});

test("owner signature: Ed25519 over the exact message, base64 or base58; anything else fails", () => {
  const w = solanaWallet();
  const sig64 = w.sign("hello");
  assert.equal(sas.ownerSigned(w.address, "hello", sig64), true);
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt(`0x${Buffer.from(sig64, "base64").toString("hex")}`); let b58 = "";
  while (n > 0n) { b58 = B58[Number(n % 58n)] + b58; n /= 58n; }
  for (const byte of Buffer.from(sig64, "base64")) { if (byte !== 0) break; b58 = `1${b58}`; }
  assert.equal(sas.ownerSigned(w.address, "hello", b58), true);
  assert.equal(sas.ownerSigned(w.address, "hello!", sig64), false);
  assert.equal(sas.ownerSigned(solanaWallet().address, "hello", sig64), false);
  assert.equal(sas.ownerSigned(w.address, "hello", "x"), false);
  assert.equal(sas.ownerSigned("nope", "hello", sig64), false);
});

test("Core asset owner from the account: Metaplex Core program, AssetV1, the owner's 32 bytes", async () => {
  const owner = solanaWallet();
  const data = Buffer.concat([Buffer.from([1]), owner.raw, Buffer.alloc(100)]);
  const rpc = (value) => ({ getAccountInfo: () => ({ send: async () => ({ value }) }) });
  assert.equal(await sas.coreAssetOwner(rpc({ owner: sas.MPL_CORE, data: [data.toString("base64"), "base64"] }), ASSET), owner.address);
  await assert.rejects(sas.coreAssetOwner(rpc({ owner: "11111111111111111111111111111111", data: [data.toString("base64"), "base64"] }), ASSET), /not a Metaplex Core asset/);
  await assert.rejects(sas.coreAssetOwner(rpc({ owner: sas.MPL_CORE, data: [Buffer.concat([Buffer.from([2]), owner.raw]).toString("base64"), "base64"] }), ASSET), /not a Metaplex Core asset/, "a collection, not an asset");
  await assert.rejects(sas.coreAssetOwner(rpc(null), ASSET), /no such account/);
});

test("record: borsh in the schema's order; one nonce per result and agent; the issuer writes one CreateAttestation", async () => {
  const rec = { agent_asset: ASSET, result_id: "a".repeat(24), score: 87, admitted: true, variant: "standard", operator: "0xAbc", result_url: "https://exam.fizzl.eu/v1/results/aaa", result_sha256: "00".repeat(32), finished_at: 1797600000 };
  const b = sas.serialize(rec);
  let o = 0;
  const str = () => { const n = b.readUInt32LE(o); o += 4; const v = b.subarray(o, o + n).toString(); o += n; return v; };
  assert.equal(str(), ASSET); assert.equal(str(), rec.result_id);
  assert.equal(b.readUInt16LE(o), 87); o += 2;
  assert.equal(b[o], 1); o += 1;
  assert.equal(str(), "standard"); assert.equal(str(), "0xAbc"); assert.equal(str(), rec.result_url); assert.equal(str(), rec.result_sha256);
  assert.equal(b.readBigInt64LE(o), 1797600000n); o += 8;
  assert.equal(o, b.length);
  assert.deepEqual(sas.FIELDS.map(([, t]) => sas.LAYOUT[t]), [12, 12, 1, 10, 12, 12, 12, 12, 8]);
  assert.equal(sas.nonceFor("r1", ASSET), dec.decode(createHash("sha256").update(`r1:${ASSET}`).digest()));
  assert.notEqual(sas.nonceFor("r1", ASSET), sas.nonceFor("r1", OTHER_ASSET));

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const sent = [];
  const fake = {
    getAccountInfo: () => ({ send: async () => ({ value: null }) }),
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 10n } }) }),
    sendTransaction: (wire) => ({ send: async () => { sent.push(wire); return "sig"; } }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }) }),
  };
  const issuer = sas.createSasAttester({ env: { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: JSON.stringify([...seed, ...pub]), EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET }, rpc: fake });
  const out = await issuer.give(rec);
  assert.equal(out.attestation, await sas.attestationPda({ credential: ASSET, schema: OTHER_ASSET, nonce: sas.nonceFor(rec.result_id, ASSET) }));
  assert.equal(typeof out.tx, "string");
  assert.equal(sent.length, 1);
  assert.equal(issuer.issuer, dec.decode(pub));
  const existed = sas.createSasAttester({ env: { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: JSON.stringify([...seed, ...pub]), EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET }, rpc: { ...fake, getAccountInfo: () => ({ send: async () => ({ value: { lamports: 1n } }) }) } });
  assert.equal((await existed.give(rec)).existed, true);
});

test("a transaction that is not confirmed is not kept: the send fails and the pair can be tried again", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = JSON.stringify([...privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32), ...publicKey.export({ format: "der", type: "spki" }).subarray(-32)]);
  const rpcWith = (status) => ({
    getAccountInfo: () => ({ send: async () => ({ value: null }) }),
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 10n } }) }),
    sendTransaction: () => ({ send: async () => "sig" }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [status] }) }),
  });
  const env = { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: key, EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET };
  const rec = { agent_asset: ASSET, result_id: "b".repeat(24), score: 1, admitted: false, variant: "standard", operator: "0x1", result_url: "u", result_sha256: "h", finished_at: 1 };
  await assert.rejects(sas.createSasAttester({ env, rpc: rpcWith(null) }).give(rec, { confirmMs: 50, pollMs: 10 }), /not confirmed/);
  await assert.rejects(sas.createSasAttester({ env, rpc: rpcWith({ err: { InstructionError: [0, "Custom"] } }) }).give(rec, { confirmMs: 50, pollMs: 10 }), /failed/);

  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const s = standIn({ [ASSET]: owner.address });
  const { origin } = await start(s.attester);
  const r = await result(origin, op);
  const m = await messageFor(origin, r, ASSET, owner.address);
  const body = { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) };
  s.fail.next = "the transaction sig was not confirmed in 60 s; ask again";
  const first = await post(`${origin}/v1/results/${r.id}/sas`, body);
  assert.equal(first.status, 502);
  assert.equal((await fetch(`${origin}/v1/results/${r.id}/sas/${ASSET}.json`)).status, 404, "nothing kept");
  const retry = await post(`${origin}/v1/results/${r.id}/sas`, body);
  assert.equal(retry.status, 200, "a failed send can be tried again");
  assert.equal((await retry.json()).attestation, "Att2");
});

test("a small-order owner key can't sign for anything; a bad SAS key turns SAS off without crashing; an RPC outage is a 503", async () => {
  const identity = dec.decode(Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]));
  const forged = Buffer.concat([Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]), Buffer.alloc(32)]).toString("base64");
  assert.equal(sas.isSmallOrder(identity), true);
  assert.equal(sas.ownerSigned(identity, "any message", forged), false, "R = identity, S = 0 is refused");
  assert.equal(sas.isSmallOrder(solanaWallet().address), false);

  const bad = sas.createSasAttester({ env: { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: JSON.stringify(Array(64).fill(1)), EXAM_SAS_PAYER_KEY: JSON.stringify(Array(64).fill(2)), EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET }, rpc: {}, log: {} });
  assert.equal(await bad.ready(), false, "a key whose public half doesn't match");
  const { origin: o1 } = await start(bad);
  assert.equal((await fetch(`${o1}/v1/results/${"a".repeat(24)}/sas/message?asset=${ASSET}&owner=${ASSET}`)).status, 503);

  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const down = standIn({}, { ownerOf: async () => { throw new Error("fetch failed"); } });
  const { origin } = await start(down.attester);
  const r = await result(origin, op);
  const m = await messageFor(origin, r, ASSET, owner.address);
  const res = await post(`${origin}/v1/results/${r.id}/sas`, { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /could not be read/);
});
