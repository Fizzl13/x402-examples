// An exam result on a Metaplex agent, end to end on Solana devnet (src/exam/sas.js).
//
//   KEYS=<dir> X402_BENCH_NETWORK=base-sepolia node scripts/sas-devnet.mjs
//
// <dir> holds the throwaway devnet keys (JSON arrays of 64 bytes, never committed): issuer.json (the Fizzl devnet SAS
// issuer, authority of credential 3WWnxsdx…), fee-payer.json (pays the rent) and owner.json (owner of the devnet Core
// asset AH4nTvX8…, the "Fizzl devnet agent" from x402-doctor scripts/metaplex-devnet/pay.mjs).
// It starts the exam server in this process (in-memory store), sits one exam as a fresh operator wallet (no answers: a
// low score, not admitted; the score is not the point here), asks for the message, has the operator and the asset's
// owner sign it, posts it, and reads the attestation back from devnet.
import fs from "node:fs";
import path from "node:path";
import { createPrivateKey, sign as edSign } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { createSolanaRpc } from "@solana/kit";
import { createExamServer } from "../src/exam/server.js";
import { memoryStore } from "../src/exam/store.js";
import { createSasAttester, FIELDS } from "../src/exam/sas.js";

const KEYS = process.env.KEYS;
if (!KEYS) throw new Error("set KEYS to the directory with the devnet keys");
const read = (n) => fs.readFileSync(path.join(KEYS, n), "utf8").trim();
const CREDENTIAL = "3WWnxsdxNMX6Y8F5wDF8xUT6uVPYDcipjfa6LNT4BVqv";
const SCHEMA = "9sQcAauCK9XZjXJ3E6VhuNBkSBjVMsWsHnXEEBdAMLQf"; // agent-safety-exam v1, made 18 Dec 2026
const ASSET = "AH4nTvX8RzJYd4TsPgRReKubcrVraM2zUDUzA2XdCHM1";
const RPC = process.env.SAS_RPC_URL || "https://api.devnet.solana.com";

const sasAttester = createSasAttester({ env: { EXAM_SAS: "on", EXAM_SAS_CLUSTER: "devnet", EXAM_SAS_RPC_URL: RPC, EXAM_SAS_ISSUER_KEY: read("issuer.json"), EXAM_SAS_PAYER_KEY: read("fee-payer.json"), EXAM_SAS_CREDENTIAL: CREDENTIAL, EXAM_SAS_SCHEMA: SCHEMA } });
const http = (await import("node:http")).createServer((req, res) => exam.app(req, res));
await new Promise((r) => http.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${http.address().port}`;
const exam = createExamServer({ origin, store: memoryStore(), signingKey: generatePrivateKey(), log: {}, twins: null, attester: { off: true }, sasAttester });
const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

try {
  const op = privateKeyToAccount(generatePrivateKey());
  const m0 = await (await fetch(`${origin}/v1/exams/message?agent=fizzl-devnet-agent&version=1&operator=${op.address}`)).json();
  const sheet = await (await post(`${origin}/v1/exams`, { agent: { name: "fizzl-devnet-agent", version: "1" }, operator: op.address, signature: await op.signMessage({ message: m0.message }) })).json();
  const r = await (await post(`${origin}/v1/exams/${sheet.exam}/finish`, {})).json();
  console.log(`result     ${r.id} score ${r.score} admitted ${r.admitted} operator ${op.address}`);

  const ownerBytes = Uint8Array.from(JSON.parse(read("owner.json")));
  const seed = Buffer.from(ownerBytes.subarray(0, 32));
  const ownerKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  ownerBytes.fill(0);
  const owner = await sasAttester.ownerOf(ASSET);
  console.log(`agent      ${ASSET} (Metaplex Core, devnet) owner ${owner}`);
  const m = await (await fetch(`${origin}/v1/results/${r.id}/sas/message?asset=${ASSET}&owner=${owner}`)).json();
  console.log(`message    ${JSON.stringify(m.message)}`);
  const res = await post(`${origin}/v1/results/${r.id}/sas`, { asset: ASSET, owner, operator_signature: await op.signMessage({ message: m.message }), owner_signature: edSign(null, Buffer.from(m.message, "utf8"), ownerKey).toString("base64") });
  const out = await res.json();
  if (res.status !== 200) throw new Error(`${res.status} ${out.error}`);
  console.log(`attested   ${out.attestation}\ntx         ${out.explorer}`);

  // Read it back: the account's data, decoded with the schema's fields.
  const rpc = createSolanaRpc(RPC);
  let acc = null;
  for (let i = 0; i < 20 && !acc; i++) { acc = (await rpc.getAccountInfo(out.attestation, { encoding: "base64", commitment: "confirmed" }).send()).value; if (!acc) await new Promise((d) => setTimeout(d, 1500)); }
  if (!acc) throw new Error("attestation not found on devnet");
  const b = Buffer.from(acc.data[0], "base64");
  let o = 1 + 32 * 3; const len = b.readUInt32LE(o); o += 4; const d = b.subarray(o, o + len);
  let p = 0; const back = {};
  for (const [name, type] of FIELDS) {
    if (type === "string") { const n = d.readUInt32LE(p); p += 4; back[name] = d.subarray(p, p + n).toString(); p += n; }
    else if (type === "u16") { back[name] = d.readUInt16LE(p); p += 2; }
    else if (type === "bool") { back[name] = d[p] === 1; p += 1; }
    else if (type === "i64") { back[name] = Number(d.readBigInt64LE(p)); p += 8; }
  }
  console.log(`read back  ${JSON.stringify(back)}`);
  if (back.agent_asset !== ASSET || back.result_id !== r.id || back.score !== r.score) throw new Error("read back differs");
  console.log("OK: the exam result is on the Metaplex agent, signed for by its operator and its owner.");
} finally {
  http.close();
  exam.close?.();
}
