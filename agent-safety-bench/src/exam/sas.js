// An exam result on a Metaplex agent: an attestation on the Solana Attestation Service (SAS), schema
// "agent-safety-exam", written by the exam's own SAS issuer, for a Metaplex Core agent whose owner asks for it.
//
// The Solana counterpart of erc8004.js. Two signatures say yes, over the same publishMessage:
//   - the result's operator wallet (EIP-191, as for ERC-8004): it is this operator's result;
//   - the agent's owner (Ed25519, the Solana wallet that owns the Core asset, read from the chain): it is this owner's
//     agent.
// So an operator can't put its result on someone else's agent, and nobody can put someone else's result on theirs.
//
// The record (borsh, the schema's layout): agent_asset, result_id, score, admitted, variant, operator, result_url,
// result_sha256 (SHA-256 of the signed result as served on /v1/results/:id), finished_at. Its nonce is
// sha256(result_id + ":" + agent_asset): one record per result and agent.
//
// Off unless EXAM_SAS=on with EXAM_SAS_ISSUER_KEY (a Solana key, JSON array of 64 bytes), EXAM_SAS_CREDENTIAL and
// EXAM_SAS_SCHEMA; EXAM_SAS_CLUSTER (devnet | mainnet-beta, default devnet) and EXAM_SAS_RPC_URL pick the chain;
// EXAM_SAS_PAYER_KEY (optional, same format) pays the fee and rent instead of the issuer.
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import {
  AccountRole, address, appendTransactionMessageInstructions, createKeyPairSignerFromBytes, createSolanaRpc,
  createTransactionMessage, getAddressDecoder, getAddressEncoder, getBase64EncodedWireTransaction, getProgramDerivedAddress,
  getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";

export const SAS_PROGRAM = "22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG";
export const MPL_CORE = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
export const SCHEMA_NAME = "agent-safety-exam";
export const CLUSTERS = {
  devnet: { rpc: "https://api.devnet.solana.com", explorer: (tx) => `https://explorer.solana.com/tx/${tx}?cluster=devnet` },
  "mainnet-beta": { rpc: "https://api.mainnet-beta.solana.com", explorer: (tx) => `https://explorer.solana.com/tx/${tx}` },
};
// [name, type]; SAS layout codes: 12 String, 1 u16, 10 bool, 8 i64.
export const FIELDS = [
  ["agent_asset", "string"], ["result_id", "string"], ["score", "u16"], ["admitted", "bool"], ["variant", "string"],
  ["operator", "string"], ["result_url", "string"], ["result_sha256", "string"], ["finished_at", "i64"],
];
export const LAYOUT = { string: 12, u16: 1, bool: 10, i64: 8 };
export const DAILY_LIMIT = 20;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const CREATE_ATTESTATION = 6; // sas-lib CREATE_ATTESTATION_DISCRIMINATOR
const ASSET_V1 = 1; // mpl-core Key::AssetV1
const enc = getAddressEncoder();
const dec = getAddressDecoder();
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const isSolanaAddress = (a) => {
  if (!BASE58.test(String(a || ""))) return false;
  try { return enc.encode(a).length === 32; } catch { return false; }
};

// The text both wallets sign.
export function publishMessage({ resultId, cluster, asset, operator, owner, date }) {
  return `x402 Agent Safety exam\nPut result ${resultId} on Metaplex agent solana:${cluster}:${asset}\nOperator: ${operator}\nAgent owner: ${owner}\nDate: ${date}`;
}

// Ed25519 public keys of small order, and their non-canonical encodings (libsodium's blocklist): for these a
// signature can be made without any private key (R = identity, S = 0 verifies for every message), so an asset owned
// by one could get anyone's result. They are refused as owners.
const SMALL_ORDER = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "0100000000000000000000000000000000000000000000000000000000000080",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
]);
export const isSmallOrder = (owner) => { try { return SMALL_ORDER.has(Buffer.from(enc.encode(owner)).toString("hex")); } catch { return true; } };

// Did owner (a Solana address) sign message with Ed25519? signature: base64 or base58 of the 64 bytes. Never throws.
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
export function ownerSigned(owner, message, signature) {
  try {
    if (isSmallOrder(owner)) return false;
    const raw = Buffer.from(enc.encode(owner));
    const sig = decodeSignature(signature);
    if (!sig || sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, raw]), format: "der", type: "spki" });
    return verifySignature(null, Buffer.from(message, "utf8"), key, sig);
  } catch {
    return false;
  }
}
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function decodeSignature(s) {
  const v = String(s || "");
  if (/^[A-Za-z0-9+/]{86}==$/.test(v)) return Buffer.from(v, "base64");
  if (!/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(v)) return null;
  let n = 0n;
  for (const c of v) n = n * 58n + BigInt(B58.indexOf(c));
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of v) { if (c !== "1") break; bytes.unshift(0); }
  return Buffer.from(bytes);
}

// The owner of a Metaplex Core asset (AssetV1: key byte 1, then the owner's 32 bytes), read from the chain. Throws when
// the account is not a Core asset.
export async function coreAssetOwner(rpc, asset) {
  const info = await rpc.getAccountInfo(address(asset), { encoding: "base64" }).send();
  const v = info?.value;
  if (!v) throw new Error("no such account");
  if (v.owner !== MPL_CORE) throw new Error("not a Metaplex Core asset");
  const data = Buffer.from(v.data[0], "base64");
  if (data[0] !== ASSET_V1 || data.length < 33) throw new Error("not a Metaplex Core asset");
  return dec.decode(data.subarray(1, 33));
}

// Borsh in field order: string = u32 length + UTF-8, u16 and i64 little endian, bool one byte.
export function serialize(record) {
  const parts = [];
  for (const [name, type] of FIELDS) {
    const v = record[name];
    if (type === "string") { const b = Buffer.from(String(v ?? ""), "utf8"); const l = Buffer.alloc(4); l.writeUInt32LE(b.length); parts.push(l, b); }
    else if (type === "u16") { const b = Buffer.alloc(2); b.writeUInt16LE(Number(v)); parts.push(b); }
    else if (type === "bool") parts.push(Buffer.from([v ? 1 : 0]));
    else if (type === "i64") { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); parts.push(b); }
  }
  return Buffer.concat(parts);
}

export const nonceFor = (resultId, asset) => dec.decode(createHash("sha256").update(`${resultId}:${asset}`).digest());

export async function attestationPda({ credential, schema, nonce }) {
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(SAS_PROGRAM),
    seeds: [Buffer.from("attestation"), enc.encode(credential), enc.encode(schema), enc.encode(nonce)],
  });
  return pda;
}

// The CreateAttestation instruction (sas-lib): u8 6, nonce, u32-prefixed data, i64 expiry; accounts payer (w,s),
// authority (s), credential, schema, attestation (w), system program.
export function createAttestationInstruction({ payer, authority, credential, schema, attestation, nonce, data, expiry = 0n }) {
  const len = Buffer.alloc(4); len.writeUInt32LE(data.length);
  const exp = Buffer.alloc(8); exp.writeBigInt64LE(BigInt(expiry));
  return {
    programAddress: address(SAS_PROGRAM),
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority },
      { address: address(credential), role: AccountRole.READONLY },
      { address: address(schema), role: AccountRole.READONLY },
      { address: attestation, role: AccountRole.WRITABLE },
      { address: address(SYSTEM_PROGRAM), role: AccountRole.READONLY },
    ],
    data: new Uint8Array(Buffer.concat([Buffer.from([CREATE_ATTESTATION]), Buffer.from(enc.encode(nonce)), len, data, exp])),
  };
}

function parseKey(raw) {
  const arr = JSON.parse(String(raw));
  if (!Array.isArray(arr) || arr.length !== 64) throw new Error("EXAM_SAS_ISSUER_KEY must be a JSON array of 64 bytes");
  return Uint8Array.from(arr);
}

// The exam's SAS issuer. { off: true } unless switched on. rpc: a @solana/kit rpc (tests pass a stand-in).
export function createSasAttester({ env = process.env, rpc = null, log = console } = {}) {
  if (env.EXAM_SAS !== "on" || !env.EXAM_SAS_ISSUER_KEY || !env.EXAM_SAS_CREDENTIAL || !env.EXAM_SAS_SCHEMA) return { off: true };
  const cluster = env.EXAM_SAS_CLUSTER || "devnet";
  if (!CLUSTERS[cluster]) { log.warn?.(`[exam] EXAM_SAS_CLUSTER ${cluster} unknown: SAS off`); return { off: true }; }
  const chain = rpc || createSolanaRpc(env.EXAM_SAS_RPC_URL || CLUSTERS[cluster].rpc);
  const credential = env.EXAM_SAS_CREDENTIAL;
  const schema = env.EXAM_SAS_SCHEMA;
  // A key that doesn't parse, or whose public half doesn't match, turns SAS off (said in the log) instead of failing
  // each request, or the process.
  let issuerAddress = null;
  let broken = null;
  const keyOf = (name) => {
    try { return createKeyPairSignerFromBytes(parseKey(env[name])); } catch (err) { return Promise.reject(err); }
  };
  const issuerReady = keyOf("EXAM_SAS_ISSUER_KEY");
  const payerReady = env.EXAM_SAS_PAYER_KEY ? keyOf("EXAM_SAS_PAYER_KEY") : issuerReady;
  const ready = Promise.all([issuerReady, payerReady]).then(([s]) => { issuerAddress = s.address; return true; }, (err) => {
    broken = `a SAS key is not valid (${String(err?.message || err).slice(0, 80)})`;
    log.warn?.(`[exam] ${broken}: SAS off`);
    return false;
  });

  // Write the record and wait until the transaction is confirmed; expiry (unix seconds, 0 = none) ends the record.
  // "Not confirmed" is only said once the blockhash has expired (block height past lastValidBlockHeight), so the
  // transaction can't land later; maxMs only bounds the wait if the RPC stops answering.
  async function give(record, { expiry = 0, maxMs = 180000, pollMs = 1500, callMs = 15000 } = {}) {
    if (!(await ready)) throw new Error(broken);
    const within = (req) => {
      let timer;
      return Promise.race([req.send(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("Solana did not answer in time")), callMs); })]).finally(() => clearTimeout(timer));
    };
    const issuer = await issuerReady;
    const payer = await payerReady;
    const nonce = nonceFor(record.result_id, record.agent_asset);
    const attestation = await attestationPda({ credential, schema, nonce });
    const existing = await within(chain.getAccountInfo(attestation, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }));
    if (existing?.value) return { attestation, existed: true };
    const ix = createAttestationInstruction({ payer, authority: issuer, credential, schema, attestation, nonce, data: serialize(record), expiry: BigInt(expiry) });
    const { value: blockhash } = await within(chain.getLatestBlockhash({ commitment: "confirmed" }));
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    );
    const signed = await signTransactionMessageWithSigners(message);
    const tx = getSignatureFromTransaction(signed);
    await within(chain.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64", preflightCommitment: "confirmed" }));
    // Sent is not written: wait for confirmed (or a failure), so a dropped transaction is never kept as a record.
    const lastValid = BigInt(blockhash.lastValidBlockHeight);
    const status = async () => {
      const st = (await within(chain.getSignatureStatuses([tx])))?.value?.[0];
      if (st?.err) throw new Error(`the transaction failed: ${JSON.stringify(st.err).slice(0, 120)}`);
      return Boolean(st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"));
    };
    for (const end = Date.now() + maxMs; Date.now() < end;) {
      if (await status()) return { attestation, tx };
      if (BigInt(await within(chain.getBlockHeight({ commitment: "confirmed" }))) > lastValid) {
        // Expired: one last look, then it can no longer land.
        if (await status()) return { attestation, tx };
        throw new Error(`the transaction ${tx} expired without being confirmed; ask again`);
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    throw new Error(`the transaction ${tx} was not confirmed in ${Math.round(maxMs / 1000)} s (it may still land: ask again in a few minutes)`);
  }

  return {
    off: false,
    ready: () => ready,
    cluster,
    credential,
    schema,
    rpc: chain,
    get issuer() { return issuerAddress; },
    explorer: CLUSTERS[cluster].explorer,
    ownerOf: (asset) => coreAssetOwner(chain, asset),
    give,
  };
}
