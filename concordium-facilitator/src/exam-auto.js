// Automatic exam credentials, with an emergency brake (Frits, 17 Dec 2026: "A, automatisch met noodrem").
//
// A dedicated Concordium account, the "exam issuer", is the issuer of its own credential registry and its key lives on
// this server (EXAM_AUTO_ACCOUNT_<NET> / EXAM_AUTO_ACCOUNT_KEY_<NET>, set by Frits). After the same checks as before
// (a current pass at exam.fizzl.eu, signed for the agent's key by the exam's operator), the server signs the attribute
// commitments and sends registerCredential itself; at most EXAM_AUTO_PER_DAY a day (default 10). Frits gets a Telegram
// message for every one, with a link to revoke it.
//
// The brakes, from the lightest:
//   1. Revoke one credential from the message's link: this server sends revokeCredentialIssuer with the issuer account.
//   2. Frits's own revocation key, made in his browser and written into the registry when it is created
//      (revocation_keys): it revokes any credential with revokeCredentialOther, sent from his own wallet. It works even
//      when this server, or the issuer account's key, is in someone else's hands.
//   3. Drop the registry from EXAM_REGISTRY_<NET> / EXAM_AUTO_REGISTRY_<NET>: the seller check pins the registries it
//      accepts, so every credential from it is refused at once, and a new registry takes over.
//
// The registry's issuer key (it signs the commitments) is derived from the account key: sha256("fizzl exam issuer
// v1:" || account key), so Frits sets one secret, not two.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { REGISTRY_CONTRACT, REGISTRY_MODULE } from './mandate.js';
import { NETWORK_ID } from './exam-credential.js';

const ENERGY = 3000; // registerCredential ~1,950, revoke ~1,600 measured on mainnet (16 Nov 2026)

let wasm = null;
async function issuerWasm() {
  if (!wasm) {
    wasm = await import('../mandate/mandate_issuer.js');
    wasm.initSync({ module: readFileSync(new URL('../mandate/mandate_issuer_bg.wasm', import.meta.url)) });
  }
  return wasm;
}

// The registry's ed25519 issuer key pair, derived from the account's signing key.
export async function issuerKeyOf(accountKeyHex) {
  const seed = crypto.createHash('sha256').update('fizzl exam issuer v1:').update(Buffer.from(accountKeyHex, 'hex')).digest();
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const pub = crypto.createPublicKey(crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { secret: seed.toString('hex'), public: pub.toString('hex') };
}

// One network's automatic issuer: { account, issuerKey (public), registry | null, issue(item), revoke(item, reason),
// revokeOther: { prepare(holderId, revocationKey) } }. node: the network's node (src/node.js); schemaOf() -> the
// registry module's embedded schema ({ buffer, version }); globalOf() -> the chain's cryptographic parameters.
export async function createAutoIssuer({ net, account, accountKey, registry = null, node, schemaOf = null, globalOf = null, now = () => Date.now(), log = console }) {
  const sdk = await import('@concordium/web-sdk');
  let schemaP = null, globalP = null;
  schemaOf ??= () => (schemaP ??= node.grpc.getModuleSource(sdk.ModuleReference.fromHexString(REGISTRY_MODULE)).then((src) => sdk.getEmbeddedModuleSchema(src)).catch((err) => { schemaP = null; throw err; }));
  globalOf ??= () => (globalP ??= node.grpc.getCryptographicParameters().catch((err) => { globalP = null; throw err; }));
  if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(String(account))) throw new Error(`EXAM_AUTO_ACCOUNT_${net.toUpperCase()}: a Concordium account address`);
  if (!/^[0-9a-fA-F]{64}$/.test(String(accountKey))) throw new Error(`EXAM_AUTO_ACCOUNT_KEY_${net.toUpperCase()}: the account's signing key, 64 hex`);
  const signer = sdk.buildBasicAccountSigner(accountKey.toLowerCase());
  const issuer = await issuerKeyOf(accountKey.toLowerCase());
  const contractName = sdk.ContractName.fromString(REGISTRY_CONTRACT);
  // One transaction at a time from the issuer account, so two requests never take the same nonce.
  let queue = Promise.resolve();
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  async function update(entrypoint, param) {
    const schema = await schemaOf();
    const tx = sdk.Transaction.updateContract({
      amount: sdk.CcdAmount.zero(),
      address: sdk.ContractAddress.create(BigInt(registry.index), BigInt(registry.subindex)),
      receiveName: sdk.ReceiveName.fromString(`${REGISTRY_CONTRACT}.${entrypoint}`),
      message: sdk.serializeUpdateContractParameters(contractName, sdk.EntrypointName.fromString(entrypoint), param, schema.buffer, schema.version),
    }, sdk.Energy.create(ENERGY))
      .addMetadata({ sender: sdk.AccountAddress.fromBase58(account), nonce: sdk.SequenceNumber.create(BigInt(await node.nextNonce(account))), expiry: sdk.TransactionExpiry.fromEpochSeconds(BigInt(Math.floor(now() / 1000) + 300)) })
      .build();
    const hash = await node.send(sdk.Transaction.finalize(await sdk.Transaction.sign(tx, signer)));
    const out = await node.waitFinal(hash);
    if (!out.success) throw Object.assign(new Error(`${entrypoint} was rejected on chain: ${out.reason}`), { tx: hash });
    return hash;
  }

  return {
    net,
    account,
    issuerKey: issuer.public,
    registry,
    // The credential for a request: commitments signed here, registered by the issuer account. -> the pickup's fields.
    issue: (item) => serial(async () => {
      if (!registry) throw new Error(`EXAM_AUTO_REGISTRY_${net.toUpperCase()} is not set`);
      const values = { exam: item.exam, score: item.score };
      const w = await issuerWasm();
      const signed = JSON.parse(w.signCredential(JSON.stringify({ global: await globalOf(), holderId: item.holderId, issuer: registry, issuerKey: issuer.secret, values })));
      const tx = await update('registerCredential', {
        credential_info: {
          holder_id: item.holderId,
          holder_revocable: true,
          valid_from: new Date(now() - 60_000).toISOString(),
          valid_until: { Some: [new Date(item.validUntil).toISOString()] },
          metadata_url: { url: item.schemaUrl, hash: { None: [] } },
        },
        auxiliary_data: [],
      });
      log.info?.(`[exam-credential] ${net}: issued ${item.id} (exam ${item.exam}) in tx ${tx}`);
      return { tx, values, randomness: signed.randomness, signature: signed.signature, validUntil: new Date(item.validUntil).toISOString() };
    }),
    revoke: (item, reason = 'Revoked by Fizzl') => serial(() => update('revokeCredentialIssuer', { credential_id: item.holderId, reason: { Some: [{ reason: String(reason).slice(0, 120) }] }, auxiliary_data: [] })),
  };
}

// The emergency brake's second step, prepared for Frits's browser: revokeCredentialOther needs a signature by one of
// the registry's revocation keys over "WEB3ID:REVOKE" + the revocation data (CIS-4). This returns the bytes to sign and
// the parameter for his wallet (its signature still to fill in); his browser signs with his revocation key and sends it.
// The serialization is CIS-4's (credential_registry's RevocationDataOther, every integer little-endian, as
// concordium-std writes it), so the contract checks the signature over exactly these bytes.
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
export function revocationDataOther({ holderId, registry, nonce, expiresAt, revocationKey, reason }) {
  const ep = Buffer.from('revokeCredentialOther', 'ascii');
  const len = Buffer.alloc(2); len.writeUInt16LE(ep.length);
  const why = reason ? Buffer.concat([Buffer.from([1, Buffer.byteLength(reason)]), Buffer.from(reason, 'utf8')]) : Buffer.from([0]);
  return Buffer.concat([
    Buffer.from(holderId, 'hex'), u64(registry.index), u64(registry.subindex), len, ep, u64(nonce),
    u64(new Date(expiresAt).getTime()), Buffer.from(revocationKey, 'hex'), why,
  ]);
}
export async function prepareRevokeOther({ grpc, registry, holderId, revocationKey, reason = 'Revoked by Fizzl (emergency)', now = () => Date.now(), keysOf = null }) {
  if (!/^[0-9a-f]{64}$/.test(String(holderId)) || !/^[0-9a-f]{64}$/i.test(String(revocationKey))) throw Object.assign(new Error('holderId and revocationKey: 64 hex each'), { status: 400 });
  const key = revocationKey.toLowerCase();
  const keys = keysOf ? await keysOf() : await (async () => {
    const sdk = await import('@concordium/web-sdk');
    const c = await sdk.CIS4Contract.create(grpc, sdk.ContractAddress.create(BigInt(registry.index), BigInt(registry.subindex)));
    return c.revocationKeys();
  })();
  const mine = keys.find((k) => String(k.key).toLowerCase() === key);
  if (!mine) throw Object.assign(new Error("that key is not one of the registry's revocation keys"), { status: 403 });
  const why = String(reason).slice(0, 100);
  const expiresAt = new Date(now() + 10 * 60_000).toISOString();
  const data = revocationDataOther({ holderId, registry, nonce: mine.nonce, expiresAt, revocationKey: key, reason: why });
  return {
    digest: Buffer.concat([Buffer.from('WEB3ID:REVOKE', 'utf8'), data]).toString('hex'),
    param: {
      signature: null,
      data: {
        credential_id: holderId,
        signing_data: { contract_address: { index: registry.index, subindex: registry.subindex }, entry_point: 'revokeCredentialOther', nonce: Number(mine.nonce), timestamp: expiresAt },
        revocation_key: key,
        reason: { Some: [{ reason: why }] },
      },
    },
  };
}

// EXAM_AUTO_* -> { testnet?: { account, accountKey, registry }, mainnet?: … }
export function autoConfigFromEnv(env, parseRegistry) {
  const out = {};
  for (const n of ['testnet', 'mainnet']) {
    const N = n.toUpperCase();
    const account = env[`EXAM_AUTO_ACCOUNT_${N}`]?.trim();
    const accountKey = env[`EXAM_AUTO_ACCOUNT_KEY_${N}`]?.trim();
    if (account && accountKey) out[n] = { account, accountKey, registry: parseRegistry(env[`EXAM_AUTO_REGISTRY_${N}`]) };
  }
  return out;
}

export { REGISTRY_MODULE, NETWORK_ID };
