// A passed exam.fizzl.eu exam as a Concordium Web3 ID credential, issued by Fizzl, signed for each agent by Frits
// himself (Frits, 24 Nov 2026 "Akkoord", built 17 Dec 2026 "Ja, bouw de exam-credential").
//
// Today a seller who wants to know whether an agent passed the exam asks exam.fizzl.eu. With this credential the agent
// shows it itself, in zero knowledge, and the seller checks it against the chain only:
//   - Fizzl has one credential registry per network: Concordium's standard credential_registry (the same module as
//     the mandates, src/mandate.js REGISTRY_MODULE), made once from Frits's wallet. His account is its issuer: only he
//     can register and revoke credentials in it. Its address is pinned here (EXAM_REGISTRY_TESTNET / _MAINNET), so a
//     look-alike registry with the same credential type is refused.
//   - An agent that passed asks for a credential for its own Web3 ID key (an ed25519 key it keeps), with its exam's
//     operator signing that request: the operator who sat the exam (EVM personal_sign or a Concordium account's
//     signMessage), so nobody can claim someone else's result for their own key.
//   - Frits gets a Telegram message, opens the issuer page (exam-credential/page.html), and with one approval in his
//     wallet registers the credential (registerCredential). His browser holds the registry's issuer key and signs the
//     attribute commitments (mandate/'s WebAssembly issuer). No key with funds is on any server.
//   - The agent picks its credential up with the pickup token it got when it asked, and from then on proves "passed
//     exam <id> with a score of at least N" to any seller. Revoked or expired (30 days, as the exam result) on chain =
//     refused from the next block.
//
// Attributes (EXAM_ATTRIBUTES): exam (the result id, 24 hex) and score (0 to 100).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { REGISTRY_MODULE, REGISTRY_CONTRACT, registryWithNode, verifyMandateWithNode } from './mandate.js';

export const EXAM_TYPE = 'FizzlExamCredential';
export const EXAM_CREDENTIAL_TYPES = ['VerifiableCredential', 'ConcordiumVerifiableCredential', EXAM_TYPE];
export const EXAM_PRESENTATION = 'fizzl-exam-credential';
export const EXAM_FILE = 'fizzl-exam-credential-file';
export const EXAM_ATTRIBUTES = ['exam', 'score'];
export const NETWORK_ID = { mainnet: 'ccd:9dd9ca4d19e9393877d2c44b70f89acb', testnet: 'ccd:4221332d34e1694168c2a0c0b3fd0f27' };
const NETWORK_NAME = Object.fromEntries(Object.entries(NETWORK_ID).map(([k, v]) => [v, k]));
const STATUS = ['active', 'revoked', 'expired', 'not yet active'];
const EXAM_ID = /^[0-9a-f]{24}$/;
const HEX32 = /^[0-9a-f]{64}$/;
const CCD_ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// What the exam's operator signs to ask for a credential for one holder key. Plain text, so a wallet shows it.
export const requestMessage = ({ net, exam, holderId }) =>
  `Fizzl exam credential\nnetwork: Concordium ${net}\nexam: ${exam}\nholder key: ${holderId}\nI sat this exam and ask Fizzl for a credential for this key.`;

// The challenge a seller's presentation answers: its own reference (a nonce it issued, or the payment's hash).
export const examChallenge = ({ network, ref }) => crypto.createHash('sha256').update(`fizzl-exam-credential:v1|${network}|${ref}`).digest('hex');

// EIP-191 personal_sign: does `signature` (65 bytes hex) over `message` come from `address`?
export function evmSigner(message, signature) {
  const sig = String(signature ?? '').replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{130}$/.test(sig)) return null;
  const bytes = Buffer.from(sig, 'hex');
  let v = bytes[64];
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) return null;
  const text = Buffer.from(message, 'utf8');
  const hash = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${text.length}`, 'utf8'), text]));
  try {
    const pub = secp256k1.Signature.fromCompact(bytes.subarray(0, 64)).addRecoveryBit(v).recoverPublicKey(hash).toRawBytes(false);
    return `0x${Buffer.from(keccak_256(pub.subarray(1))).subarray(-20).toString('hex')}`;
  } catch {
    return null;
  }
}

// The operator's signature check: an EVM address (personal_sign) or a Concordium account (its keys on chain, as the
// Concordium wallets sign a message). ccdVerify(account, message, signature) -> boolean, for the latter.
export async function operatorSigned({ operator, message, signature, ccdVerify }) {
  const op = String(operator ?? '');
  if (EVM_ADDRESS.test(op)) {
    const who = evmSigner(message, typeof signature === 'string' ? signature : '');
    return Boolean(who) && who.toLowerCase() === op.toLowerCase();
  }
  if (CCD_ACCOUNT.test(op)) return Boolean(ccdVerify) && (await ccdVerify(op, message, signature).catch(() => false)) === true;
  return false;
}

// A Concordium account's message signature, checked against its keys on the given node (read-only).
export function createCcdMessageVerify(nodeOf) {
  return async (account, message, signature) => {
    const sdk = await import('@concordium/web-sdk');
    let sig = signature;
    if (typeof sig === 'string') { try { sig = JSON.parse(sig); } catch { return false; } }
    if (sig && typeof sig === 'object' && sig.signature && typeof sig.signature === 'object') sig = sig.signature;
    if (!sig || typeof sig !== 'object') return false;
    for (const node of nodeOf()) {
      let info;
      try { info = await node.grpc.getAccountInfo(sdk.AccountAddress.fromBase58(account)); } catch { continue; }
      if (info) return Boolean(await sdk.verifyMessageSignature(message, sig, info).catch(() => false));
    }
    return false;
  };
}

// exam.fizzl.eu's public result: { id, operator, score, admitted, current, valid_until, agent }.
export function createExamResults({ fetchImpl = globalThis.fetch, base = 'https://exam.fizzl.eu' } = {}) {
  return async (id) => {
    const r = await fetchImpl(`${base}/v1/results/${id}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`the exam server answered ${r.status}`);
    return r.json();
  };
}

// The registry's credential for a holder key, read from our node: { status, validUntil, issuerKey }.
export async function credentialWithNode(node, { index, subindex }, holderId) {
  const sdk = await import('@concordium/web-sdk');
  const c = await sdk.CIS4Contract.create(node.grpc, sdk.ContractAddress.create(BigInt(index), BigInt(subindex)));
  const [status, issuerKey] = await Promise.all([c.credentialStatus(holderId), c.issuer()]);
  let validUntil = null;
  if (status === 0 || status === 2) {
    const entry = await c.credentialEntry(holderId).catch(() => null);
    const until = entry?.credentialInfo?.validUntil;
    if (until !== undefined && until !== null) validUntil = sdk.Timestamp.toDate(until).toISOString();
  }
  return { status: STATUS[status] ?? 'unknown', issuerKey, validUntil };
}

// The issuer's signature over the values, for the holder key, in this registry (the SDK's own check).
export async function issuerSignatureValid({ global, signature, values, randomness, holderId, issuerKey, registry }) {
  const sdk = await import('@concordium/web-sdk');
  try {
    return sdk.verifyWeb3IdCredentialSignature({
      globalContext: global,
      signature,
      values: { exam: String(values.exam), score: BigInt(values.score) },
      randomness,
      holder: holderId,
      issuerPublicKey: issuerKey,
      issuerContract: sdk.ContractAddress.create(BigInt(registry.index), BigInt(registry.subindex)),
    });
  } catch {
    return false;
  }
}

// The credential schema the registry names (Concordium's Web3 ID schema format).
export function credentialSchema(url) {
  return {
    $id: url,
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    name: 'Fizzl exam',
    description: 'This AI agent passed the payment safety exam at exam.fizzl.eu (Agent Benchmark Exam). Issued by Fizzl.',
    type: 'object',
    properties: {
      credentialSubject: {
        type: 'object',
        properties: {
          id: { title: 'Credential subject id', type: 'string', description: "The agent's Web3 ID public key" },
          attributes: {
            type: 'object',
            properties: {
              exam: { title: 'Exam result', type: 'string', description: 'The result id at exam.fizzl.eu/r/<id>' },
              score: { title: 'Score', type: 'integer', description: 'The exam score, 0 to 100' },
            },
            required: ['exam', 'score'],
          },
        },
        required: ['id', 'attributes'],
      },
    },
    required: ['credentialSubject'],
  };
}

// Requests and issued credentials, in memory, and in `file` (a JSON file on a mounted volume) when given, so a deploy
// doesn't lose a credential Frits issued before the agent picked it up. Only hashes of the tokens are kept.
export function createExamCredentialStore({ file = null, now = () => Date.now(), log = console } = {}) {
  const items = new Map();
  if (file) {
    try {
      for (const r of JSON.parse(fs.readFileSync(file, 'utf8')).requests ?? []) if (r?.id) items.set(r.id, r);
    } catch (err) {
      if (err?.code !== 'ENOENT') log.warn?.(`[exam-credential] ${file} not read: ${err.message}`);
    }
  }
  const save = () => {
    if (!file) return;
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ requests: [...items.values()] }));
      fs.renameSync(`${file}.tmp`, file);
    } catch (err) { log.warn?.(`[exam-credential] ${file} not written: ${err.message}`); }
  };
  // Pending requests go after 14 days; issued and declined ones once the credential would have expired, plus a week.
  const prune = () => {
    const t = now();
    let changed = false;
    for (const [id, r] of items) {
      const end = r.status === 'pending' ? Date.parse(r.created) + 14 * 864e5 : Math.max(Date.parse(r.validUntil) || 0, Date.parse(r.created) + 864e5) + 7 * 864e5;
      if (t > end) { items.delete(id); changed = true; }
    }
    if (changed) save();
  };
  return {
    get: (id) => { prune(); return items.get(id) ?? null; },
    list: () => { prune(); return [...items.values()]; },
    put: (r) => { items.set(r.id, r); save(); return r; },
  };
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const sameHash = (token, hash) => {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(token) || !HEX32.test(String(hash))) return false;
  return crypto.timingSafeEqual(Buffer.from(sha(token), 'hex'), Buffer.from(hash, 'hex'));
};
const token = () => crypto.randomBytes(24).toString('base64url');
const fail = (status, message) => Object.assign(new Error(message), { status });

// Parse "index,subindex" (EXAM_REGISTRY_TESTNET / _MAINNET).
export function parseRegistry(value) {
  const m = /^\s*(\d{1,12})\s*(?:,\s*(\d{1,6}))?\s*$/.exec(String(value ?? ''));
  return m ? { index: Number(m[1]), subindex: Number(m[2] ?? 0) } : null;
}

// The issuing side: requests from agents, the issued credentials Frits's page reports back, pickups.
//   registries: { testnet?: {index, subindex}, mainnet?: … } (Fizzl's own, pinned)
//   results(id) -> exam.fizzl.eu's result; ccdVerify: a Concordium account's message signature
//   credentialOf(net, registry, holderId) -> { status, validUntil, issuerKey }; globalOf(net) -> crypto parameters
//   notify({ title, text }): to Frits (Telegram); reviewUrl(net, id, reviewToken) -> the link in it, or null
// autos: { testnet?: autoIssuer, mainnet?: … } (src/exam-auto.js): on that network the server issues each request
// itself from its own registry, at most autoPerDay a day, and Frits can revoke from the message's link.
export function createExamCredentials({ registries = {}, autos = {}, autoPerDay = 10, schemaUrl = 'https://checkout.fizzl.eu/exam-credential/schema.json', store = createExamCredentialStore(), results = createExamResults(), ccdVerify = null, credentialOf, globalOf, notify = async () => {}, reviewUrl = () => null, now = () => Date.now(), maxPending = 100, log = console }) {
  const net = (n) => { if (!NETWORK_ID[n]) throw fail(400, 'net: testnet or mainnet'); return n; };
  const pub = (r) => ({
    id: r.id, net: r.net, status: r.status, exam: r.exam, score: r.score, agent: r.agent, operator: r.operator,
    holderId: r.holderId, validUntil: r.validUntil, created: r.created,
    ...(r.issued ? { issued: { registry: r.issued.registry, tx: r.issued.tx, at: r.issued.at } } : {}),
    ...(r.declined ? { declined: r.declined } : {}),
    ...(r.auto ? { auto: true } : {}),
    ...(r.revoked ? { revoked: { at: r.revoked.at, tx: r.revoked.tx } } : {}),
    ...(r.failed ? { failed: { at: r.failed.at, reason: r.failed.reason } } : {}),
  });

  async function request(body) {
    const n = net(String(body?.net ?? 'testnet'));
    const auto = autos[n]?.registry ? autos[n] : null;
    const registry = auto ? auto.registry : registries[n];
    if (!registry) throw fail(503, `exam credentials are not open on Concordium ${n} yet`);
    const exam = String(body?.exam ?? '').toLowerCase();
    const holderId = String(body?.holderId ?? '').toLowerCase();
    if (!EXAM_ID.test(exam)) throw fail(400, 'exam: the result id from exam.fizzl.eu (24 hex)');
    if (!HEX32.test(holderId)) throw fail(400, "holderId: the agent's own ed25519 public key (64 hex)");
    const r = await results(exam).catch((err) => { throw fail(502, `exam.fizzl.eu could not be asked: ${err.message}`); });
    if (!r) throw fail(404, 'no such exam result');
    if (r.withdrawn) throw fail(409, 'this result was withdrawn');
    if (r.admitted !== true || r.current !== true) throw fail(409, `this result is not a current pass (admitted ${Boolean(r.admitted)}, valid until ${r.valid_until ?? 'unknown'})`);
    const message = requestMessage({ net: n, exam, holderId });
    if (!(await operatorSigned({ operator: r.operator, message, signature: body?.signature, ccdVerify }))) {
      throw fail(403, `the request must be signed by the exam's operator ${r.operator}: sign the text of GET /exam-credential/message?net=${n}&exam=${exam}&holderId=${holderId}`);
    }
    const open = store.list().filter((x) => x.net === n && x.status !== 'declined' && x.status !== 'failed');
    if (open.some((x) => x.exam === exam)) throw fail(409, 'there is already a request for this exam result: pick it up, or ask again once it is declined');
    if (open.filter((x) => x.status === 'pending').length >= maxPending) throw fail(429, 'too many requests wait for review: try again later');
    const today = new Date(now()).toISOString().slice(0, 10);
    if (auto && store.list().filter((x) => x.net === n && x.auto && String(x.created).slice(0, 10) === today).length >= autoPerDay) {
      throw fail(429, `Fizzl issues at most ${autoPerDay} exam credentials a day on ${n}: ask again tomorrow`);
    }
    const pickup = token(), review = token();
    const item = store.put({
      id: crypto.randomBytes(8).toString('hex'), net: n, status: 'pending', exam, holderId,
      score: Math.max(0, Math.min(100, Math.round(Number(r.score) || 0))), agent: String(r.agent?.name ?? '').slice(0, 80),
      operator: r.operator, validUntil: r.valid_until, created: new Date(now()).toISOString(),
      pickupHash: sha(pickup), reviewHash: sha(review), registry, ...(auto ? { auto: true, status: 'issuing' } : {}),
    });
    const link = reviewUrl(n, item.id, review);
    if (auto) {
      // Issued here, in the background: the agent polls its pickup ("issuing", then "issued").
      auto.issue({ ...item, schemaUrl }).then((out) => {
        const cur = store.get(item.id) ?? item;
        cur.status = 'issued';
        cur.issued = { registry, tx: out.tx, at: new Date(now()).toISOString(), values: out.values, randomness: out.randomness, signature: out.signature, validUntil: out.validUntil, auto: true };
        store.put(cur);
        return notify({
          title: `Exam-credential automatisch uitgegeven (${n})`,
          text: [`${cur.agent || 'Een agent'} haalde het examen met ${cur.score} en kreeg een credential.`, `Uitslag: https://exam.fizzl.eu/r/${exam}`, `Operator: ${r.operator}`, link ? `Klopt het niet? Intrekken: ${link}` : 'Intrekken: open /exam-credential op de facilitator.'].join('\n'),
        });
      }).catch((err) => {
        const cur = store.get(item.id) ?? item;
        cur.status = 'failed';
        cur.failed = { at: new Date(now()).toISOString(), reason: String(err?.message || err).slice(0, 200), tx: err?.tx ?? null };
        store.put(cur);
        log.warn?.(`[exam-credential] ${n}: issuing ${item.id} failed: ${cur.failed.reason}`);
        return notify({ title: `Exam-credential mislukt (${n})`, text: `Automatisch uitgeven voor ${cur.agent || 'een agent'} (examen ${exam}) mislukte: ${cur.failed.reason}` });
      }).catch(() => {});
      return { request: item.id, pickup, status: 'issuing', network: NETWORK_ID[n], registry };
    }
    await notify({
      title: `Exam-credential aangevraagd (${n})`,
      text: [`${item.agent || 'Een agent'} haalde het examen met ${item.score}.`, `Uitslag: https://exam.fizzl.eu/r/${exam}`, `Operator: ${r.operator}`, link ? `Uitgeven of weigeren: ${link}` : 'Open /exam-credential op de facilitator om uit te geven of te weigeren.'].join('\n'),
    }).catch(() => {});
    return { request: item.id, pickup, status: 'pending', network: NETWORK_ID[n], registry };
  }

  // Frits's page, after his registerCredential is final: the values, randomness and signature for the agent. Checked
  // against the chain (the credential for this holder is active in our registry) and the issuer's key there.
  async function issued(body) {
    const item = store.get(String(body?.id ?? ''));
    if (!item) throw fail(404, 'no such request');
    if (item.status === 'issued') return pub(item);
    if (item.status !== 'pending') throw fail(409, `this request is ${item.status}`);
    const values = body?.values ?? {};
    if (String(values.exam) !== item.exam || Number(values.score) !== item.score || Object.keys(values).length !== 2) throw fail(400, 'values: the exam and score of this request');
    const randomness = body?.randomness ?? {};
    if (!randomness || typeof randomness !== 'object' || Object.keys(randomness).sort().join() !== 'exam,score' || !Object.values(randomness).every((v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v))) throw fail(400, 'randomness: one per attribute');
    const signature = String(body?.signature ?? '');
    if (!/^[0-9a-f]{128}$/.test(signature)) throw fail(400, 'signature: the issuer signature (128 hex)');
    const tx = String(body?.tx ?? '');
    if (tx && !HEX32.test(tx)) throw fail(400, 'tx: a transaction hash');
    const onChain = await credentialOf(item.net, item.registry, item.holderId).catch((err) => { throw fail(502, `the registry could not be read: ${err.message}`); });
    if (onChain.status !== 'active') throw fail(409, `the credential is ${onChain.status} in registry <${item.registry.index},${item.registry.subindex}>: register it first`);
    if (onChain.validUntil && item.validUntil && Date.parse(onChain.validUntil) > Date.parse(item.validUntil) + 864e5) throw fail(409, 'the credential is valid longer than the exam result');
    const global = await globalOf(item.net);
    if (!(await issuerSignatureValid({ global, signature, values: { exam: item.exam, score: item.score }, randomness, holderId: item.holderId, issuerKey: onChain.issuerKey, registry: item.registry }))) {
      throw fail(400, "the signature is not the registry issuer key's over these values");
    }
    item.status = 'issued';
    item.issued = { registry: item.registry, tx: tx || null, at: new Date(now()).toISOString(), values: { exam: item.exam, score: item.score }, randomness, signature, validUntil: onChain.validUntil ?? item.validUntil };
    store.put(item);
    return pub(item);
  }

  function decline(body) {
    const item = store.get(String(body?.id ?? ''));
    if (!item) throw fail(404, 'no such request');
    if (!sameHash(body?.review, item.reviewHash)) throw fail(403, 'the review link from the message is needed to decline');
    if (item.status !== 'pending') throw fail(409, `this request is ${item.status}`);
    item.status = 'declined';
    item.declined = { at: new Date(now()).toISOString(), reason: String(body?.reason ?? '').slice(0, 200) || null };
    store.put(item);
    return pub(item);
  }

  // The first brake: Frits revokes an automatically issued credential from his message's link (the review token); the
  // issuer account sends revokeCredentialIssuer.
  async function revoke(body) {
    const item = store.get(String(body?.id ?? ''));
    if (!item) throw fail(404, 'no such request');
    if (!sameHash(body?.review, item.reviewHash)) throw fail(403, 'the link from the message is needed to revoke here');
    if (item.status === 'revoked') return pub(item);
    if (item.status !== 'issued') throw fail(409, `this request is ${item.status}`);
    const auto = autos[item.net];
    if (!item.auto || !auto || auto.registry?.index !== item.registry.index || auto.registry?.subindex !== item.registry.subindex) {
      throw fail(409, 'Frits issued this one himself: revoke it with his wallet on the issuer page');
    }
    const tx = await auto.revoke(item, body?.reason || 'Revoked by Fizzl').catch((err) => { throw fail(502, `the revocation failed: ${err.message}`); });
    item.status = 'revoked';
    item.revoked = { at: new Date(now()).toISOString(), tx, reason: String(body?.reason ?? '').slice(0, 200) || null };
    store.put(item);
    return pub(item);
  }

  // The agent's pickup: its credential file once issued (without its own secret key, which it never sent).
  function pickup(id, tok) {
    const item = store.get(String(id));
    if (!item || !sameHash(tok, item.pickupHash)) throw fail(404, 'no such request, or not this pickup token');
    if (item.status !== 'issued') return { status: item.status, ...(item.declined ? { declined: item.declined } : {}), ...(item.failed ? { reason: item.failed.reason } : {}), ...(item.revoked ? { revoked: item.revoked } : {}) };
    const i = item.issued;
    return {
      status: 'issued',
      credential: { type: EXAM_FILE, version: 1, network: NETWORK_ID[item.net], registry: i.registry, holderId: item.holderId, values: i.values, randomness: i.randomness, signature: i.signature, validUntil: i.validUntil, tx: i.tx },
    };
  }

  return {
    registries,
    message: ({ net: n, exam, holderId }) => requestMessage({ net: net(n), exam: String(exam).toLowerCase(), holderId: String(holderId).toLowerCase() }),
    autos,
    request, issued, decline, revoke, pickup,
    get: (id) => { const r = store.get(String(id)); return r ? pub(r) : null; },
    pending: () => store.list().filter((r) => r.status === 'pending').map(pub),
  };
}

// The agent's side: a presentation of its credential for one seller's reference. `credential` is the pickup's file,
// `holderSecret` the agent's own ed25519 secret key (hex). Proves the exam id (revealed) and score >= minScore.
export async function presentExamCredential({ credential, holderSecret, ref, minScore = 0, global, sdk = null }) {
  sdk ??= await import('@concordium/web-sdk');
  const { network, registry, values } = credential;
  if (Number(values.score) < Number(minScore)) throw new Error(`the credential's score ${values.score} is below ${minScore}`);
  const contract = sdk.ContractAddress.create(BigInt(registry.index), BigInt(registry.subindex ?? 0));
  const statements = new sdk.Web3StatementBuilder().addForVerifiableCredentials([contract], (b) => {
    b.revealAttribute('exam');
    b.addRange('score', BigInt(minScore), 101n);
  }).getStatements();
  const id = sdk.createWeb3IdDID(NETWORK_NAME[network] === 'mainnet' ? 'Mainnet' : 'Testnet', credential.holderId, BigInt(registry.index), BigInt(registry.subindex ?? 0));
  const vp = sdk.getVerifiablePresentation({
    request: { challenge: examChallenge({ network, ref }), credentialStatements: [{ id, statement: statements[0].statement, type: EXAM_CREDENTIAL_TYPES }] },
    globalContext: global,
    commitmentInputs: [sdk.createWeb3CommitmentInput(holderSecret, { id, attributes: { exam: String(values.exam), score: BigInt(values.score) } }, credential.randomness, credential.signature)],
  });
  return { type: EXAM_PRESENTATION, version: 1, network, ref, presentation: JSON.parse(vp.toString()) };
}

// A seller's check of an agent's exam credential, read-only: from Fizzl's pinned registry, active now, presented for
// this `ref`, score at least `minScore`. -> { status: 'verified', exam, scoreAtLeast, holder, registry } or
// { status: 'invalid' | 'revoked' | 'expired' | 'low_score', reason }.
export function createExamCredentialCheck({ network, registry = null, registries = registry ? [registry] : [], node = null, verify = (vp) => verifyMandateWithNode(node, NETWORK_NAME[network], vp), instance = (i, s) => registryWithNode(node, i, s) }) {
  const networkName = NETWORK_NAME[network];
  if (!networkName) throw new Error(`unknown network ${network}`);
  return async function examOf(file, { ref, minScore = 0 }) {
    const bad = (reason, status = 'invalid') => ({ status, reason });
    if (!registries.length) return bad(`Fizzl's exam registry on ${networkName} is not set here`);
    if (file?.type !== EXAM_PRESENTATION || file.version !== 1) return bad('not an exam credential presentation');
    if (file.network !== network) return bad('the credential is for another network');
    const vp = file.presentation;
    const challenge = examChallenge({ network, ref });
    if (String(vp?.presentationContext || '').toLowerCase() !== challenge) return bad('the credential was not presented for this reference');
    const creds = vp.verifiableCredential || [];
    if (creds.length !== 1) return bad('expected one credential');
    const cred = creds[0];
    if (!(cred.type || []).includes(EXAM_TYPE)) return bad('the credential is not a Fizzl exam credential');
    const m = /^did:ccd:(mainnet|testnet):sci:(\d+):(\d+)\/issuer$/.exec(String(cred.issuer || ''));
    if (!m || m[1] !== networkName) return bad('the credential is not from a registry on this network');
    const reg0 = registries.find((r) => r.index === Number(m[2]) && r.subindex === Number(m[3]));
    if (!reg0) return bad(`the credential is not from Fizzl's exam registries (${registries.map((r) => `<${r.index},${r.subindex}>`).join(', ')})`);
    let reg;
    try { reg = await instance(reg0.index, reg0.subindex); } catch { return bad('the registry could not be read'); }
    if (reg.module !== REGISTRY_MODULE || reg.name !== `init_${REGISTRY_CONTRACT}`) return bad("the registry is not Concordium's standard credential registry");
    let out;
    try { out = await verify(vp); } catch (err) { return bad(`the proof does not verify (${String(err?.message || err).slice(0, 120)})`); }
    if (out.status === 'revoked') return bad('Fizzl revoked this credential', 'revoked');
    if (out.status === 'expired') return bad('this credential has expired', 'expired');
    if (out.status !== 'active') return bad(`the credential is ${out.status}`);
    const verified = out.verified;
    if (String(verified?.challenge || '').toLowerCase() !== challenge) return bad('verified for another reference');
    const statements = verified.credentialStatements?.[0]?.statement || [];
    const proofs = cred.credentialSubject?.proof?.proofValue || [];
    let exam = null, scoreAtLeast = null;
    statements.forEach((s, i) => {
      if (s.type === 'RevealAttribute' && s.attributeTag === 'exam') exam = proofs[i]?.attribute ?? null;
      if (s.type === 'AttributeInRange' && s.attributeTag === 'score') scoreAtLeast = Number(String(s.lower).split('.')[0]);
    });
    if (!exam) return bad('the presentation does not reveal the exam id');
    if (scoreAtLeast === null) return bad('the presentation proves no score');
    if (scoreAtLeast < Number(minScore)) return bad(`the presentation proves a score of at least ${scoreAtLeast}, not ${minScore}`, 'low_score');
    return { status: 'verified', exam, scoreAtLeast, holder: String(cred.credentialSubject?.id || '').split(':pkc:')[1] ?? null, registry: reg0 };
  };
}
