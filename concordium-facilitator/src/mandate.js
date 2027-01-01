// An agent's mandate as a Concordium Web3 ID credential, with the owner's kill switch.
//
// Today the owner approves every payment on their phone. An agent that works on its own needs something it can show
// a seller by itself, that its owner can take back at any moment. That is a mandate, made with Concordium's own
// credential standard (CIS-4):
//   - The owner creates a credential registry of their own (Concordium's standard credential_registry contract,
//     module REGISTRY_MODULE, already deployed on testnet and mainnet): one InitContract from their wallet. Their
//     account is the registry's issuer.
//   - They give their agent a credential in it: one registerCredential from their wallet, for the agent's own Web3 ID
//     key (the holder), valid until a date they choose. Its attributes (MANDATE_ATTRIBUTES): what the agent may pay
//     per payment and per day, in which asset, from which account, and optionally the id of a passed exam at
//     exam.fizzl.eu. The owner's browser signs the attribute commitments (mandate/, a WebAssembly build of
//     concordium_base) and hands the agent its credential.
//   - With every payment the agent proves, itself, in zero knowledge: "my mandate covers this amount" (a range proof:
//     maxPerPayment >= amount; maxPerDay >= what this account paid today plus this), reveals the asset, the paying
//     account and the exam id, and adds the owner's one-time proof that the registry's issuer is an adult (made in
//     the owner's wallet, see src/proof.js buyerChallengeFor). The seller learns that an identity-verified adult
//     stands behind this agent and that this payment is within what they allowed: not the limits themselves.
//   - Kill switch: the owner revokes the credential (revokeCredentialIssuer, one transaction). From the next block
//     every check here refuses the agent: the presentation's credential is no longer Active in the registry.
//
// createMandateCheck verifies all of that, read-only, against our own node. presentMandate is the agent's side.
import crypto from 'node:crypto';
import { noAnswer, notAnswered } from './no-answer.js';

export const REGISTRY_MODULE = '9630530e200d01cbf15890eb322e513755df1ba88bc5efac1cbead8002d24857';
export const REGISTRY_CONTRACT = 'credential_registry';
export const MANDATE_TYPE = 'AgentMandate';
export const CREDENTIAL_TYPES = ['VerifiableCredential', 'ConcordiumVerifiableCredential', MANDATE_TYPE];
export const MANDATE_EXTENSION = 'concordium-agent-mandate';
// The attributes of a mandate. Numbers are atomic units of `asset` (microCCD for CCD). `payer` is the first 31
// characters of the paying account (a Web3 ID string attribute holds at most 31 bytes; 31 base58 characters are
// about 180 bits). `exam` (optional) is an exam.fizzl.eu result id.
export const MANDATE_ATTRIBUTES = ['maxPerPayment', 'maxPerDay', 'asset', 'payer', 'exam'];
export const PAYER_CHARS = 31;
const NETWORK_NAME = { 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'mainnet', 'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'testnet' };
// Range proofs prove lower <= value < upper. The upper bound stays a safe JSON integer: presentations travel as JSON,
// and 2^64 - 1 does not survive JSON.parse (it becomes a float the verifier refuses).
const UPPER = BigInt(Number.MAX_SAFE_INTEGER);
const STATUS = ['active', 'revoked', 'expired', 'not yet active'];

// The challenge the agent's presentation answers: one network, one payer, one payee, one asset and amount, and a
// reference the seller chooses (the payment's transaction hash, or a nonce it issued), so a presentation can't be
// reused for another payment.
export const mandateChallenge = ({ network, payer, payTo, asset, amount, ref }) => crypto.createHash('sha256')
  .update(`concordium-x402-mandate:v1|${network}|${payer}|${payTo}|${asset}|${amount}|${ref}`).digest('hex');

// The JSON parameters of the owner's two transactions (for the wallet, with the registry's module schema).
export function initParameter({ owner, issuerKey, schemaUrl, metadataUrl }) {
  return {
    issuer_metadata: { url: metadataUrl, hash: { None: [] } },
    credential_type: { credential_type: MANDATE_TYPE },
    schema: { schema_ref: { url: schemaUrl, hash: { None: [] } } },
    issuer_account: { Some: [owner] },
    issuer_key: issuerKey,
    revocation_keys: [],
  };
}
export function registerParameter({ holderId, validFrom, validUntil, metadataUrl }) {
  return {
    credential_info: {
      holder_id: holderId,
      holder_revocable: true, // the agent can also give its mandate back itself
      valid_from: new Date(validFrom).toISOString(),
      valid_until: validUntil ? { Some: [new Date(validUntil).toISOString()] } : { None: [] },
      metadata_url: { url: metadataUrl, hash: { None: [] } },
    },
    auxiliary_data: [],
  };
}
export const revokeParameter = ({ holderId, reason = 'Revoked by the owner' }) => ({
  credential_id: holderId, reason: { Some: [{ reason }] }, auxiliary_data: [],
});

// The credential schema the registry names (Concordium's Web3 ID credential schema format), so wallets and verifiers
// know the attributes.
export function credentialSchema(url) {
  return {
    $id: url,
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    name: 'Agent mandate',
    description: 'What an AI agent may pay on behalf of its owner, who issued this credential and can revoke it.',
    type: 'object',
    properties: {
      credentialSubject: {
        type: 'object',
        properties: {
          id: { title: 'Credential subject id', type: 'string', description: "The agent's Web3 ID public key" },
          attributes: {
            type: 'object',
            properties: {
              maxPerPayment: { title: 'Most per payment', type: 'integer', description: 'In atomic units of the asset' },
              maxPerDay: { title: 'Most per day', type: 'integer', description: 'In atomic units of the asset, per UTC day' },
              asset: { title: 'Asset', type: 'string', description: 'CCD or a protocol-level token id' },
              payer: { title: 'Paying account', type: 'string', description: `The first ${PAYER_CHARS} characters of the account the agent pays from` },
              exam: { title: 'Exam result', type: 'string', description: 'The id of a passed exam at exam.fizzl.eu (optional)' },
            },
            required: ['maxPerPayment', 'maxPerDay', 'asset', 'payer'],
          },
        },
        required: ['id', 'attributes'],
      },
    },
    required: ['credentialSubject'],
  };
}

// The agent's side: its presentation for one payment. `mandate` is the file the owner's page handed it:
// { network, registry: { index, subindex }, owner, holder: { public, secret }, values, randomness, signature,
//   ownerProof }. `dayTotal` is what the paying account paid today in this asset, this payment included.
export async function presentMandate({ mandate, payTo, amount, ref, dayTotal, global, sdk = null }) {
  sdk ??= await import('@concordium/web-sdk');
  const { network, registry, values } = mandate;
  const payer = mandate.payer;
  if (String(values.payer) !== payer.slice(0, PAYER_CHARS)) throw new Error('this mandate is for another paying account');
  // The SDK does not refuse to prove a false statement (the proof just does not verify), so say it here.
  if (BigInt(values.maxPerPayment) < BigInt(amount)) throw new Error('this payment is more than the mandate allows per payment');
  if (BigInt(values.maxPerDay) < BigInt(dayTotal ?? amount)) throw new Error("this payment would take today's payments over the mandate's daily limit");
  const contract = sdk.ContractAddress.create(BigInt(registry.index), BigInt(registry.subindex ?? 0));
  const statements = new sdk.Web3StatementBuilder().addForVerifiableCredentials([contract], (b) => {
    b.addRange('maxPerPayment', BigInt(amount), UPPER);
    b.addRange('maxPerDay', BigInt(dayTotal ?? amount), UPPER);
    b.revealAttribute('asset');
    b.revealAttribute('payer');
    if (values.exam !== undefined) b.revealAttribute('exam');
  }).getStatements();
  const net = NETWORK_NAME[network] === 'mainnet' ? 'Mainnet' : 'Testnet';
  const id = sdk.createWeb3IdDID(net, mandate.holder.public, BigInt(registry.index), BigInt(registry.subindex ?? 0));
  const challenge = mandateChallenge({ network, payer, payTo, asset: values.asset, amount: String(amount), ref });
  const attributes = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'number' ? BigInt(v) : v]));
  const vp = sdk.getVerifiablePresentation({
    request: { challenge, credentialStatements: [{ id, statement: statements[0].statement, type: CREDENTIAL_TYPES }] },
    globalContext: global,
    commitmentInputs: [sdk.createWeb3CommitmentInput(mandate.holder.secret, { id, attributes }, mandate.randomness, mandate.signature)],
  });
  return { type: MANDATE_EXTENSION, version: 1, network, payer, ref, dayTotal: String(dayTotal ?? amount), presentation: JSON.parse(vp.toString()), ownerProof: mandate.ownerProof };
}

// The presentation's verification against our own node: the registry's public data (issuer key and the credential's
// status) and the zero-knowledge proofs. Returns { status, verified } where status is one of STATUS.
export async function verifyMandateWithNode(node, networkName, presentation) {
  const sdk = await import('@concordium/web-sdk');
  const vp = sdk.VerifiablePresentation.fromString(JSON.stringify(presentation));
  const publicData = await sdk.getPublicData(node.grpc, networkName === 'mainnet' ? 'Mainnet' : 'Testnet', vp);
  const status = STATUS[publicData[0]?.status] ?? 'unknown';
  if (status !== 'active') return { status };
  const global = await node.grpc.getCryptographicParameters();
  return { status, verified: sdk.verifyPresentation(vp, global, publicData.map((p) => p.inputs)) };
}

// Whether `account` is the registry's issuer: the account the contract lets register (and revoke) credentials. Read
// with a free dry run (invokeContract, nothing is sent) of registerCredential by that account for a fresh holder key:
// the contract answers NotAuthorized to anyone but its issuer. Needed since the owner's registry can be made by this
// facilitator's sponsor for the owner (the Concordium app can't send an InitContract the sponsor pays, 16 Nov 2026): then
// the instance's owner is the sponsor, while the issuer, the one with the kill switch, is the owner's account.
const moduleSchemas = new Map();
export async function issuerWithNode(node, index, subindex, account) {
  const sdk = await import('@concordium/web-sdk');
  if (!moduleSchemas.has(node)) moduleSchemas.set(node, node.grpc.getModuleSource(sdk.ModuleReference.fromHexString(REGISTRY_MODULE)).then((src) => sdk.getEmbeddedModuleSchema(src)));
  const schema = await moduleSchemas.get(node).catch((err) => { moduleSchemas.delete(node); throw err; }); // a failed read is not kept
  const param = { credential_info: { holder_id: crypto.randomBytes(32).toString('hex'), holder_revocable: true, valid_from: new Date().toISOString(), valid_until: { None: [] }, metadata_url: { url: 'https://fizzl.eu/', hash: { None: [] } } }, auxiliary_data: [] };
  const r = await node.grpc.invokeContract({
    contract: sdk.ContractAddress.create(BigInt(index), BigInt(subindex)),
    method: sdk.ReceiveName.fromString(`${REGISTRY_CONTRACT}.registerCredential`),
    invoker: sdk.AccountAddress.fromBase58(account),
    parameter: sdk.serializeUpdateContractParameters(sdk.ContractName.fromString(REGISTRY_CONTRACT), sdk.EntrypointName.fromString('registerCredential'), param, schema.buffer, schema.version),
    energy: sdk.Energy.create(30000),
  });
  return r?.tag === 'success';
}

// The registry's on-chain facts: its module, its contract, and the account that made it (the instance's owner; the
// issuer when the owner made it in their own wallet, see issuerWithNode for one the sponsor made for them).
export async function registryWithNode(node, index, subindex) {
  const sdk = await import('@concordium/web-sdk');
  const info = await node.grpc.getInstanceInfo(sdk.ContractAddress.create(BigInt(index), BigInt(subindex)));
  return { module: sdk.ModuleReference.toHexString(info.sourceModule), name: sdk.InitName.toString(info.name), owner: sdk.AccountAddress.toBase58(info.owner) };
}

// The seller's (or facilitator's) check of an agent's mandate for one payment. Read-only.
// mandateOf(file, { payer, payTo, asset, amount, ref, dayTotal }) →
//   { status: 'verified', owner, registry, holder, exam, facts } or { status: 'invalid' | 'revoked' | 'expired' | 'over_cap' | 'unavailable', reason }
//   (unavailable: the Concordium node did not answer, so nothing is known about the mandate)
//   (over_cap: the presentation does not prove a limit that covers this payment or today's total with it).
// `dayTotal` is what this check itself counts for the payer today (this payment included): the agent's proof must
// cover at least that.
export function createMandateCheck({ network, node, verify = (vp) => verifyMandateWithNode(node, NETWORK_NAME[network], vp), registry = (i, s) => registryWithNode(node, i, s), isIssuer = (i, s, a) => issuerWithNode(node, i, s, a), ownerProof, exam = null }) {
  const networkName = NETWORK_NAME[network];
  if (!networkName) throw new Error(`unknown network ${network}`);
  return async function mandateOf(file, { payer, payTo, asset, amount, ref, dayTotal = amount }) {
    const bad = (reason, status = 'invalid') => ({ status, reason });
    const unread = (what, err) => (noAnswer(err) ? bad(`${what} could not be read: the Concordium node did not answer`, 'unavailable') : bad(`${what} could not be read`));
    if (file?.type !== MANDATE_EXTENSION || file.version !== 1) return bad('not an agent mandate');
    if (file.network !== network) return bad('the mandate is for another network');
    const vp = file.presentation;
    const challenge = mandateChallenge({ network, payer, payTo, asset, amount: String(amount), ref });
    if (String(vp?.presentationContext || '').toLowerCase() !== challenge) return bad('the mandate was not presented for this payment');
    const creds = vp.verifiableCredential || [];
    if (creds.length !== 1) return bad('expected one credential');
    const cred = creds[0];
    if (!(cred.type || []).includes(MANDATE_TYPE)) return bad('the credential is not an agent mandate');
    const m = /^did:ccd:(mainnet|testnet):sci:(\d+):(\d+)\/issuer$/.exec(String(cred.issuer || ''));
    if (!m || m[1] !== networkName) return bad('the credential is not from a registry on this network');
    const [index, subindex] = [Number(m[2]), Number(m[3])];
    const holder = String(cred.credentialSubject?.id || '').split(':pkc:')[1] ?? null;

    // The registry: Concordium's standard credential registry, made by the owner.
    let reg;
    try { reg = await registry(index, subindex); } catch (err) { return unread(`registry <${index},${subindex}>`, err); }
    if (reg.module !== REGISTRY_MODULE || reg.name !== `init_${REGISTRY_CONTRACT}`) return bad("the mandate's registry is not Concordium's standard credential registry");

    // The proofs, and the credential's status in the registry now (the kill switch).
    let out;
    try { out = await verify(vp); } catch (err) {
      if (notAnswered(err)) return bad('the mandate could not be checked: the Concordium node did not answer', 'unavailable');
      return bad(`the mandate's proof does not verify (${String(err?.message || err).slice(0, 120)})`);
    }
    if (out.status === 'revoked') return bad('the owner revoked this mandate', 'revoked');
    if (out.status === 'expired') return bad('this mandate has expired', 'expired');
    if (out.status !== 'active') return bad(`the mandate is ${out.status}`);
    const verified = out.verified;
    if (String(verified?.challenge || '').toLowerCase() !== challenge) return bad('verified for another payment');

    // What the verified statements establish. Revealed values come from the verified proof (same order).
    const statements = verified.credentialStatements?.[0]?.statement || [];
    const proofs = cred.credentialSubject?.proof?.proofValue || [];
    const revealed = {};
    statements.forEach((s, i) => { if (s.type === 'RevealAttribute') revealed[s.attributeTag] = proofs[i]?.attribute; });
    const atLeast = (tag) => statements.filter((s) => s.type === 'AttributeInRange' && s.attributeTag === tag).map((s) => BigInt(String(s.lower).split('.')[0]))[0];
    if (revealed.asset !== asset) return bad(`the mandate is for ${revealed.asset ?? 'another asset'}, not ${asset}`);
    if (revealed.payer !== String(payer).slice(0, PAYER_CHARS)) return bad('the mandate is for another paying account');
    const perPayment = atLeast('maxPerPayment');
    if (perPayment === undefined) return bad('the mandate proves no limit per payment');
    if (perPayment < BigInt(amount)) return bad('the mandate does not cover this amount', 'over_cap');
    const perDay = atLeast('maxPerDay');
    if (perDay === undefined) return bad('the mandate proves no daily limit');
    if (perDay < BigInt(dayTotal)) return bad("the mandate does not cover today's payments with this one", 'over_cap');

    // The owner: an identity-verified adult behind the registry's issuer account (the account that made the registry,
    // or the issuer the sponsor made it for: the contract itself says so).
    const owner = String(file.ownerProof?.account ?? reg.owner);
    if (owner !== reg.owner) {
      let issues;
      try { issues = await isIssuer(index, subindex, owner); } catch (err) { return unread(`registry <${index},${subindex}>'s issuer`, err); }
      if (!issues) return bad("the owner's proof is not for this registry's issuer");
    }
    const who = await ownerProof(file.ownerProof, owner, ['adult'], { allFacts: true }).catch((err) => ({ status: 'invalid', reason: err.message }));
    if (who?.status === 'unavailable') return bad(`the owner's proof: ${who.reason}`, 'unavailable');
    if (who?.status !== 'verified') return bad(`no valid proof that the mandate's owner is an adult (${who?.reason ?? 'none given'})`);

    let examResult = null;
    if (revealed.exam && exam) examResult = await exam(revealed.exam).catch(() => ({ id: revealed.exam, valid: false, reason: 'the exam server did not answer' }));
    return { status: 'verified', owner, registry: { index, subindex }, holder, facts: who.facts, ...(revealed.exam ? { exam: examResult ?? { id: revealed.exam } } : {}) };
  };
}

// exam.fizzl.eu's free verify, for the exam id a mandate reveals: admitted and still valid?
export function createExamLookup({ fetchImpl = globalThis.fetch, base = 'https://exam.fizzl.eu' } = {}) {
  return async (id) => {
    if (!/^[0-9a-f]{24}$/.test(String(id))) return { id, valid: false, reason: 'not an exam result id' };
    const r = await fetchImpl(`${base}/v1/results/${id}`, { headers: { accept: 'application/json' } });
    if (!r.ok) return { id, valid: false, reason: `the exam server answered ${r.status}` };
    const j = await r.json();
    // `current`: admitted, not withdrawn, and still within its validity (the exam server's own answer).
    return { id, valid: j.current === true, admitted: Boolean(j.admitted), score: j.score ?? null, valid_until: j.valid_until ?? null, agent: j.agent?.name ?? null, ...(j.withdrawn ? { withdrawn: j.withdrawn } : {}) };
  };
}

// What a paying account sent today (UTC) in one asset, in atomic units, read from Concordium's wallet proxy: every
// successful outgoing transfer, whoever sponsored it, so an agent can't stay under its daily limit by paying through
// another facilitator. `exclude`: a transaction not to count (the payment being checked, once it is on chain).
// The agent counts the same way (and may count more): its proof must cover at least this total plus the payment.
export const WALLET_PROXY = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'https://wallet-proxy.mainnet.concordium.software',
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'https://wallet-proxy.testnet.concordium.com',
};
export function createDayTotal({ network, url = WALLET_PROXY[network], fetchImpl = globalThis.fetch, now = () => Date.now(), limit = 100 } = {}) {
  return async function dayTotal(payer, asset, { exclude = null, decimals = 6 } = {}) {
    const res = await fetchImpl(`${url}/v0/accTransactions/${encodeURIComponent(payer)}?limit=${limit}&order=descending`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`wallet proxy ${res.status}`);
    const body = await res.json();
    const today = new Date(now()).toISOString().slice(0, 10);
    let total = 0n;
    for (const t of body.transactions || []) {
      if (!Number.isFinite(t.blockTime) || new Date(t.blockTime * 1000).toISOString().slice(0, 10) !== today) continue;
      if (exclude && t.transactionHash === exclude) continue;
      const d = t.details || {};
      if (d.outcome !== 'success') continue;
      if (String(asset).toUpperCase() === 'CCD') {
        if ((d.type === 'transfer' || d.type === 'transferWithMemo') && d.transferSource === payer && /^\d+$/.test(String(d.transferAmount))) total += BigInt(d.transferAmount);
        continue;
      }
      if (t.origin?.address !== payer && t.origin?.type !== 'self') continue;
      for (const e of d.events || []) {
        const m = /^Transferred ([\d.]+) ([A-Za-z0-9._-]+) from (\S+) to (\S+)/.exec(String(e));
        if (!m || m[2] !== asset || m[3] !== payer) continue;
        const [i, f = ''] = m[1].split('.');
        total += BigInt(i) * 10n ** BigInt(decimals) + BigInt((f + '0'.repeat(decimals)).slice(0, decimals) || '0');
      }
    }
    return total;
  };
}
