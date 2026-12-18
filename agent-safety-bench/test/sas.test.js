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
    getBlockHeight: () => ({ send: async () => 5n }),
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
  const rpcWith = (status, height = 11n) => ({
    getAccountInfo: () => ({ send: async () => ({ value: null }) }),
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 10n } }) }),
    sendTransaction: () => ({ send: async () => "sig" }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [status] }) }),
    getBlockHeight: () => ({ send: async () => height }),
  });
  const env = { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: key, EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET };
  const rec = { agent_asset: ASSET, result_id: "b".repeat(24), score: 1, admitted: false, variant: "standard", operator: "0x1", result_url: "u", result_sha256: "h", finished_at: 1 };
  await assert.rejects(sas.createSasAttester({ env, rpc: rpcWith(null) }).give(rec, { pollMs: 10 }), /expired without being confirmed/);
  await assert.rejects(sas.createSasAttester({ env, rpc: rpcWith({ err: { InstructionError: [0, "Custom"] } }) }).give(rec, { pollMs: 10 }), /failed/);
  await assert.rejects(sas.createSasAttester({ env, rpc: rpcWith(null, 5n) }).give(rec, { maxMs: 50, pollMs: 10 }), /may still land/);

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

test("not confirmed is only said once the blockhash expired: a transaction that lands late is a record, not a failure", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = JSON.stringify([...privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32), ...publicKey.export({ format: "der", type: "spki" }).subarray(-32)]);
  const env = { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: key, EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET };
  const rec = { agent_asset: ASSET, result_id: "c".repeat(24), score: 1, admitted: false, variant: "standard", operator: "0x1", result_url: "u", result_sha256: "h", finished_at: 1 };
  // Not seen for a while (height still under lastValidBlockHeight), then confirmed: kept as written.
  let polls = 0;
  const late = {
    getAccountInfo: () => ({ send: async () => ({ value: null }) }),
    getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }) }),
    sendTransaction: () => ({ send: async () => "sig" }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [++polls > 8 ? { confirmationStatus: "confirmed", err: null } : null] }) }),
    getBlockHeight: () => ({ send: async () => BigInt(90 + polls) }),
  };
  const out = await sas.createSasAttester({ env, rpc: late }).give(rec, { pollMs: 1 });
  assert.equal(typeof out.tx, "string");
  assert.ok(polls > 8);
  // Confirmed in the same moment the height passes: the last look keeps it.
  let looks = 0;
  const edge = { ...late, getSignatureStatuses: () => ({ send: async () => ({ value: [++looks > 1 ? { confirmationStatus: "confirmed", err: null } : null] }) }), getBlockHeight: () => ({ send: async () => 101n }) };
  assert.equal(typeof (await sas.createSasAttester({ env, rpc: edge }).give(rec, { pollMs: 1 })).tx, "string");
});

test("after a failed send, two retries at once: one sends, the other waits", async () => {
  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const s = standIn({ [ASSET]: owner.address });
  // A give that takes a moment, so the two retries overlap.
  const give = s.attester.give;
  s.attester.give = async (record, opts) => { await new Promise((r) => setTimeout(r, 50)); return give(record, opts); };
  const { origin } = await start(s.attester);
  const r = await result(origin, op);
  const m = await messageFor(origin, r, ASSET, owner.address);
  const body = { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) };
  s.fail.next = "the transaction sig expired without being confirmed; ask again";
  assert.equal((await post(`${origin}/v1/results/${r.id}/sas`, body)).status, 502);
  const [a, b] = await Promise.all([post(`${origin}/v1/results/${r.id}/sas`, body), post(`${origin}/v1/results/${r.id}/sas`, body)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(s.given.length, 2, "the failed send and one retry, not two");
  assert.equal((await fetch(`${origin}/v1/results/${r.id}/sas/${ASSET}.json`)).status, 200, "the record's result_url answers");
  const again = await post(`${origin}/v1/results/${r.id}/sas`, body);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).attestation, "Att2");
});

test("a claim left by a send that never finished is taken over by one request only", async () => {
  let t = Date.parse("2026-12-18T12:00:00Z");
  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const s = standIn({ [ASSET]: owner.address });
  const store = memoryStore();
  const holder = {};
  const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  servers.push(http);
  const origin = `http://127.0.0.1:${http.address().port}`;
  const exam = createExamServer({ origin, store, now: () => t, signingKey: generatePrivateKey(), log: {}, twins: null, attester: { off: true }, sasAttester: s.attester });
  servers.push({ close: exam.close });
  holder.app = exam.app;
  const r = await result(origin, op);
  const m = await messageFor(origin, r, ASSET, owner.address);
  const body = { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) };
  // A send that crashed: its claim stays, no record, no failure.
  const sendKey = `sas:devnet:${r.id}:${ASSET}:sending`;
  await store.set(sendKey, { at: new Date(t).toISOString(), id: "crashed" });
  assert.equal((await post(`${origin}/v1/results/${r.id}/sas`, body)).status, 409, "a fresh claim is respected");
  t += 6 * 60 * 1000;
  // Both requests read the stale claim before either writes (the race the take-over key closes).
  const get = store.get;
  let readers = 0;
  let open;
  const bothRead = new Promise((r2) => { open = r2; });
  store.get = async (key) => {
    const v = await get(key);
    if (key === sendKey && v?.id === "crashed") { if (++readers === 2) open(); await bothRead; }
    return v;
  };
  const [a, b] = await Promise.all([post(`${origin}/v1/results/${r.id}/sas`, body), post(`${origin}/v1/results/${r.id}/sas`, body)]);
  store.get = get;
  assert.equal(readers, 2, "both saw the stale claim");
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(s.given.length, 1);
});

test("a crash right after taking a claim over doesn't block the pair for good; a failure from before claim ids frees only its own claim", async () => {
  let t = Date.parse("2026-12-18T12:00:00Z");
  {
    const op = privateKeyToAccount(generatePrivateKey());
    const owner = solanaWallet();
    const s = standIn({ [ASSET]: owner.address });
    const store = memoryStore();
    const holder = {};
    const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
    await new Promise((r) => http.listen(0, "127.0.0.1", r));
    servers.push(http);
    const origin = `http://127.0.0.1:${http.address().port}`;
    const exam = createExamServer({ origin, store, now: () => t, signingKey: generatePrivateKey(), log: {}, twins: null, attester: { off: true }, sasAttester: s.attester });
    servers.push({ close: exam.close });
    holder.app = exam.app;
    const r = await result(origin, op);
    const m = await messageFor(origin, r, ASSET, owner.address);
    const body = { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) };
    const key = `sas:devnet:${r.id}:${ASSET}`;
    // Crashed between the take-over key and writing the new claim: claim X stays, taken:X is set.
    await store.set(`${key}:sending`, { at: new Date(t).toISOString(), id: "X" });
    await store.set(key, { failed: "boom", at: new Date(t).toISOString(), claim: "X" });
    // (the server sets it for SAS_SENDING_MS; here for 100 ms, standing in for those 5 minutes)
    await store.setOnce(`${key}:sending:taken:X`, { at: new Date(t).toISOString() }, 100);
    assert.equal((await post(`${origin}/v1/results/${r.id}/sas`, body)).status, 409);
    await new Promise((res) => setTimeout(res, 150));
    t += 6 * 60 * 1000;
    assert.equal((await post(`${origin}/v1/results/${r.id}/sas`, body)).status, 200, "the take-over key forgot itself: the stale claim is taken over");
    assert.equal(s.given.length, 1);

    // A failed record written before claims had ids, while a new-format send is going on: no second send.
    const op2 = privateKeyToAccount(generatePrivateKey());
    const r2 = await result(origin, op2);
    const m2 = await messageFor(origin, r2, ASSET, owner.address);
    const body2 = { asset: ASSET, owner: owner.address, operator_signature: await op2.signMessage({ message: m2 }), owner_signature: owner.sign(m2) };
    const key2 = `sas:devnet:${r2.id}:${ASSET}`;
    await store.set(key2, { failed: "old", at: new Date(t).toISOString() });
    await store.set(`${key2}:sending`, { at: new Date(t).toISOString(), id: "live" });
    assert.equal((await post(`${origin}/v1/results/${r2.id}/sas`, body2)).status, 409, "a live claim is not taken over on an old failure");
    await store.set(`${key2}:sending`, { at: new Date(t).toISOString() });
    assert.equal((await post(`${origin}/v1/results/${r2.id}/sas`, body2)).status, 200, "the old failure frees the old claim");
  }
});

test("a repeat for a record that is there is answered from it, also in the result's last minutes", async () => {
  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const s = standIn({ [ASSET]: owner.address });
  let t = Date.parse("2026-12-18T12:00:00Z");
  const holder = {};
  const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  servers.push(http);
  const origin = `http://127.0.0.1:${http.address().port}`;
  const exam = createExamServer({ origin, store: memoryStore(), now: () => t, signingKey: generatePrivateKey(), log: {}, twins: null, attester: { off: true }, sasAttester: s.attester });
  servers.push({ close: exam.close });
  holder.app = exam.app;
  const r = await result(origin, op);
  const sign = async () => {
    const m = await messageFor(origin, r, ASSET, owner.address);
    return { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) };
  };
  assert.equal((await post(`${origin}/v1/results/${r.id}/sas`, await sign())).status, 200);
  t = Date.parse(r.finished_at) + 30 * 86400 * 1000 - 5 * 60 * 1000;
  const again = await post(`${origin}/v1/results/${r.id}/sas`, await sign());
  assert.equal(again.status, 200);
  assert.equal(s.given.length, 1);
});

test("give(): an RPC call that hangs fails in time instead of outlasting the send claim", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = JSON.stringify([...privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32), ...publicKey.export({ format: "der", type: "spki" }).subarray(-32)]);
  const env = { EXAM_SAS: "on", EXAM_SAS_ISSUER_KEY: key, EXAM_SAS_CREDENTIAL: ASSET, EXAM_SAS_SCHEMA: OTHER_ASSET };
  const rec = { agent_asset: ASSET, result_id: "d".repeat(24), score: 1, admitted: false, variant: "standard", operator: "0x1", result_url: "u", result_sha256: "h", finished_at: 1 };
  const hang = { getAccountInfo: () => ({ send: () => new Promise(() => {}) }) };
  await assert.rejects(sas.createSasAttester({ env, rpc: hang }).give(rec, { callMs: 30 }), /did not answer in time/);
});

test("a result whose record would end within minutes is refused", async () => {
  const op = privateKeyToAccount(generatePrivateKey());
  const owner = solanaWallet();
  const s = standIn({ [ASSET]: owner.address });
  let t = Date.parse("2026-12-18T12:00:00Z");
  const holder = {};
  const http = (await import("node:http")).createServer((req, res) => holder.app(req, res));
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  servers.push(http);
  const origin = `http://127.0.0.1:${http.address().port}`;
  const exam = createExamServer({ origin, store: memoryStore(), now: () => t, signingKey: generatePrivateKey(), log: {}, twins: null, attester: { off: true }, sasAttester: s.attester });
  servers.push({ close: exam.close });
  holder.app = exam.app;
  const r = await result(origin, op);
  t = Date.parse(r.finished_at) + 30 * 86400 * 1000 - 5 * 60 * 1000;
  const m = await messageFor(origin, r, ASSET, owner.address);
  const body = { asset: ASSET, owner: owner.address, operator_signature: await op.signMessage({ message: m }), owner_signature: owner.sign(m) };
  const res = await post(`${origin}/v1/results/${r.id}/sas`, body);
  assert.equal(res.status, 409);
  assert.equal(s.given.length, 0);
});
