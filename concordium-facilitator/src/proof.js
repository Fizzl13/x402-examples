// A seller's zero-knowledge proof about the person behind its payTo (made with x402 Doctor's
// /concordium-proof.html, served by the seller at /.well-known/concordium-proof.json). The owner's Concordium wallet
// proves facts about the identity a regulated identity provider verified ("18 or older", "lives in the EU") without
// revealing them, for a challenge that ties the proof to one network, one site and one payTo:
//   sha256("concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>")
// Before this facilitator sponsors a payment it checks, read-only:
//   1. the file is for this network, this site and this payTo, and the presentation was made for that challenge;
//   2. the zero-knowledge proofs verify against the chain (the credential's commitments and the global parameters,
//      read from our own node: @concordium/web-sdk getPublicData + verifyPresentation);
//   3. the credential that proved it is one of the payTo account's own credentials (so a proof from another account
//      can't be reused);
//   4. which facts the verified statements establish (adult, eu-residence, eu-nationality, id-document-valid,
//      outside-embargo).
// Result: { status: 'verified', facts, issuer, credential, created } or { status: 'invalid' | 'unavailable', reason } (or null when
// the seller serves no proof).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { keccak_256 } from '@noble/hashes/sha3';
import bs58 from 'bs58';
import { isTransient, retryTransient } from './node.js';

export const PROOF_PATH = '/.well-known/concordium-proof.json';
const NETWORK_NAME = { 'ccd:9dd9ca4d19e9393877d2c44b70f89acb': 'mainnet', 'ccd:4221332d34e1694168c2a0c0b3fd0f27': 'testnet' };
const EU = new Set(['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']);
// outside-embargo: neither a national nor a resident of a country under a comprehensive US embargo (OFAC: Cuba, Iran,
// North Korea): two non-membership statements, each set covering all three (a longer set still counts).
export const EMBARGOED = ['CU', 'IR', 'KP'];

export const challengeFor = (network, origin, payTo) => crypto.createHash('sha256').update(`concordium-x402-seller-proof:v1|${network}|${origin}|${payTo}`).digest('hex');

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const shiftDays = (yyyymmdd, days) => ymd(new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8) + days)));
// A(day): the exclusive dob upper bound that means "18 or older on day" (Concordium ranges are lower <= value < upper):
// the day after `day`, its year minus 18, month and day kept. The same value as the SDK's addMinimumAge(18). It can read
// YYYY0229 in a year without 29 February; bounds compare as YYYYMMDD strings, so that is fine. (Subtracting the years
// first with Date rolls 29 February over to 1 March and admits someone a day early.)
export const adultBound = (day) => { const next = shiftDays(day, 1); return `${String(+next.slice(0, 4) - 18).padStart(4, '0')}${next.slice(4)}`; };
const COUNTRIES = new Set((
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY '
  + 'BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK '
  + 'FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR '
  + 'IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK '
  + 'ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM '
  + 'PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF '
  + 'TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' '));
// A seller's own list of countries the buyer must live in, extra.buyerProof: ["adult", { residenceIn: ["AT", "CZ"] }].
// Inside this facilitator, and in its answers, it is one fact in one spelling: "residence-in:AT,CZ" (sorted, no doubles).
const RESIDENCE_IN = 'residence-in:';
const MAX_COUNTRIES = 100;
// The codes of a list, sorted and without doubles, or null when it is no list of 1 to MAX_COUNTRIES countries.
const countryCodes = (list) => {
  if (!Array.isArray(list) || !list.length || list.length > MAX_COUNTRIES || !list.every((c) => typeof c === 'string' && /^[A-Za-z]{2}$/.test(c))) return null;
  const codes = [...new Set(list.map((c) => c.toUpperCase()))].sort();
  return codes.every((c) => COUNTRIES.has(c)) ? codes : null;
};
const residenceFact = (list) => { const codes = countryCodes(list); return codes && `${RESIDENCE_IN}${codes.join(',')}`; };
const isResidence = (f) => String(f).startsWith(RESIDENCE_IN);
// countryOfResidence is optional in a Concordium identity (nationality is mandatory, idDocIssuer optional), so not
// everyone can prove where they live. A seller that also accepts another tie to its countries names which ones:
//   { countryIn: ["AT", "CZ"], by: ["countryOfResidence", "nationality", "idDocIssuer"] }
// Shown by a proof about any one of them. It says less than residenceIn: with nationality in `by`, a national of one of
// the countries who lives elsewhere passes, and nothing in the proof tells. So `by` is always the seller's own choice,
// and residenceIn keeps its meaning. One spelling here: "country-in:AT,CZ;by=countryOfResidence,nationality".
const COUNTRY_IN = 'country-in:';
const COUNTRY_BY = ['countryOfResidence', 'nationality', 'idDocIssuer'];
const countryFact = (list, by) => {
  const codes = countryCodes(list);
  if (!codes || !Array.isArray(by) || !by.length || !by.every((a) => COUNTRY_BY.includes(a))) return null;
  return `${COUNTRY_IN}${codes.join(',')};by=${COUNTRY_BY.filter((a) => by.includes(a)).join(',')}`;
};
const isCountry = (f) => String(f).startsWith(COUNTRY_IN);
const countryParts = (f) => { const [list, by = '', ...rest] = String(f).slice(COUNTRY_IN.length).split(';by='); return { codes: list.split(','), by: rest.length ? [] : by.split(',') }; };
// What a proof shows about each of the three: "residence-in:", "nationality-in:" or "document-issuer-in:" and its list.
const SHOWN_AS = { countryOfResidence: RESIDENCE_IN, nationality: 'nationality-in:', idDocIssuer: 'document-issuer-in:' };
const EU_FACT = Object.assign(Object.create(null), { countryOfResidence: 'eu-residence', nationality: 'eu-nationality' });
// The list a fact proves about `attribute`, or null when it says nothing about it.
const provenSet = (f, attribute) => (String(f).startsWith(SHOWN_AS[attribute]) ? String(f).slice(SHOWN_AS[attribute].length).split(',') : f === EU_FACT[attribute] ? [...EU] : null);
const shows = (facts, attribute, codes) => { const allowed = new Set(codes); return (facts || []).some((g) => provenSet(g, attribute)?.every((c) => allowed.has(c))); };
// A fact that names countries: told only to a seller that asked for it, and never answered from a remembered proof.
const isList = (f) => isCountry(f) || Object.values(SHOWN_AS).some((p) => String(f).startsWith(p));
// The asked facts that proven facts don't show. Living in one of a list is also shown by a proof for a shorter list
// (every country on it is on the asked one), such as the EU for a list with all of the EU on it.
export function notShown(facts, required) {
  return required.filter((f) => {
    if ((facts || []).includes(f)) return false;
    if (isResidence(f)) return !shows(facts, 'countryOfResidence', provenSet(f, 'countryOfResidence'));
    if (isCountry(f)) { const { codes, by } = countryParts(f); return !by.some((a) => shows(facts, a, codes)); }
    return true;
  });
}
// The facts to tell the seller: a proven list of countries only as the list this seller asked for. A shorter one (made
// for another seller), or "lives in the EU" to a seller with a longer list, would say more about where the buyer lives
// than was asked. For countryIn also what showed it, over the seller's own list: "nationality-in:AT,CZ".
export const factsToTell = (facts, required) => {
  const asked = required.filter((f) => isList(f) && !notShown(facts, [f]).length);
  const via = asked.filter(isCountry).flatMap((f) => { const { codes, by } = countryParts(f); return by.filter((a) => shows(facts, a, codes)).map((a) => `${SHOWN_AS[a]}${codes.join(',')}`); });
  // "In the EU" about something this seller asks a list about, unless it asked for that too.
  const about = new Set(required.flatMap((f) => (isResidence(f) ? ['countryOfResidence'] : isCountry(f) ? countryParts(f).by : [])));
  const hidden = new Set([...about].map((a) => EU_FACT[a]).filter((f) => f && !required.includes(f)));
  return [...new Set([...(facts || []).filter((f) => !isList(f) && !hidden.has(f)), ...asked, ...via])].sort();
};
const sameSet = (set, want) => Array.isArray(set) && set.length === want.length && want.every((c) => set.map((x) => String(x).toUpperCase()).includes(c));
// The facts a set of verified account-credential statements establishes, as of `now` (its UTC day D).
// strict (buyer proofs, x402#4767 concordium-buyer-proof "Facts"): the parameters are fixed so a statement reveals
// nothing beyond its fact: dob in [18000101, U) with A(D - 31 days) <= U <= A(D); idDocExpiresAt in [L, 99991231) with
// D <= L <= D + 31 days; the residence/nationality set exactly the 27 EU member states; the embargo sets exactly CU, IR, KP.
// Any other set of countries is a fact of its own, for a seller with its own list: "residence-in:<that set>",
// "nationality-in:<that set>" or "document-issuer-in:<that set>".
// Not strict (a seller's own proof, served for its badge for as long as it holds): any older dob bound, any subset of
// the EU, any set that covers the embargo list.
export function factsOf(statements, now = Date.now(), { strict = false } = {}) {
  const facts = new Set();
  const day = ymd(new Date(now));
  const maxUpper = adultBound(day);
  const minUpper = adultBound(shiftDays(day, -31));
  const maxLower = shiftDays(day, 31);
  const isDate = (v) => /^\d{8}$/.test(String(v));
  for (const s of statements || []) {
    if (s?.type === 'AttributeInRange' && s.attributeTag === 'dob' && isDate(s.upper) && String(s.upper) <= maxUpper
      && (!strict || (String(s.lower) === '18000101' && String(s.upper) >= minUpper))) facts.add('adult');
    if (s?.type === 'AttributeInSet' && EU_FACT[s.attributeTag] && Array.isArray(s.set) && s.set.length
      && (strict ? sameSet(s.set, [...EU]) : s.set.every((c) => EU.has(String(c).toUpperCase())))) {
      facts.add(EU_FACT[s.attributeTag]);
    } else if (strict && s?.type === 'AttributeInSet' && COUNTRY_BY.includes(s.attributeTag) && countryCodes(s.set)) facts.add(`${SHOWN_AS[s.attributeTag]}${countryCodes(s.set).join(',')}`);
    // The document was valid on the day the proof was made (its lower bound); still valid today if that is today or later.
    if (s?.type === 'AttributeInRange' && s.attributeTag === 'idDocExpiresAt' && isDate(s.lower) && String(s.lower) >= day
      && (!strict || (String(s.upper) === '99991231' && String(s.lower) <= maxLower))) facts.add('id-document-valid');
  }
  const outside = (tag) => (statements || []).some((s) => s?.type === 'AttributeNotInSet' && s.attributeTag === tag && Array.isArray(s.set)
    && (strict ? sameSet(s.set, EMBARGOED) : EMBARGOED.every((c) => s.set.map((x) => String(x).toUpperCase()).includes(c))));
  if (outside('nationality') && outside('countryOfResidence')) facts.add('outside-embargo');
  return [...facts].sort();
}

// The presentation's verification with the SDK against our own node (node.grpc). Returns the verified request
// ({ challenge, credentialStatements }) or throws.
export async function verifyWithNode(node, networkName, presentation) {
  const sdk = await import('@concordium/web-sdk');
  const vp = sdk.VerifiablePresentation.fromString(JSON.stringify(presentation));
  const net = networkName === 'mainnet' ? 'Mainnet' : 'Testnet';
  const publicData = await retryTransient(() => sdk.getPublicData(node.grpc, net, vp));
  if (publicData.some((p) => p.status !== 0)) throw new Error('the credential is not active'); // CIS4 CredentialStatus.Active
  const global = await retryTransient(() => node.grpc.getCryptographicParameters());
  return sdk.verifyPresentation(vp, global, publicData.map((p) => p.inputs));
}

const credIdsOf = (info) => Object.values(info?.accountCredentials || {})
  .map((c) => c?.value?.contents ?? c?.contents)
  .map((c) => String(c?.credId ?? c?.regId ?? '').toLowerCase())
  .filter(Boolean);

// The checks both proofs share, once the challenge is known: the presentation was made for it, holds one account
// credential, verifies (zero-knowledge proofs against the chain), that credential is one of `account`'s own, and the
// facts come from the verified statements only. Returns the verified result, { status: 'invalid', reason }, or
// { status: 'unavailable', reason } when the node did not answer.
// The node didn't answer (a gRPC deadline, a timeout, a dropped connection): the proof was not checked, so it is
// neither valid nor invalid. Reported as 'unavailable' (and never cached), so nobody reads it as a bad proof; it still
// counts as not verified wherever a verified proof is required.
const notAnswered = (err) => isTransient(err) || err?.code === 4 || err?.code === 'DEADLINE_EXCEEDED' || /deadline exceeded|timed? ?out|ETIMEDOUT/i.test(String(err?.message ?? err ?? ''));
const unavailable = (what, err) => ({ status: 'unavailable', reason: `${what} could not be checked right now: the Concordium node did not answer (${String(err?.message || err).slice(0, 120)}); it is checked again on the next request` });

async function checkPresentation({ vp, challenge, account, node, verify, now, whose, strict = false }) {
  if (String(vp?.presentationContext || '').toLowerCase() !== challenge) return { status: 'invalid', reason: `the presentation was not made for this ${whose}` };
  const creds = vp.verifiableCredential || [];
  if (creds.length !== 1 || !String(creds[0]?.credentialSubject?.id || '').includes(':cred:')) return { status: 'invalid', reason: 'expected one account credential' };
  let verified;
  try { verified = await verify(vp); } catch (err) {
    if (notAnswered(err)) return unavailable('the zero-knowledge proof', err);
    return { status: 'invalid', reason: `the zero-knowledge proof does not verify (${String(err?.message || err).slice(0, 120)})` };
  }
  if (String(verified?.challenge || '').toLowerCase() !== challenge) return { status: 'invalid', reason: 'verified for another challenge' };
  const credential = String(creds[0].credentialSubject.id).split(':cred:')[1].toLowerCase();
  // account null: the payer is not on Concordium (a cross-network buyer proof), so there is no account to own the credential.
  if (account !== null) {
    let info = null;
    try { info = await node.accountInfo(account); } catch (err) { if (notAnswered(err)) return unavailable(`the ${whose === 'paying account' ? 'paying' : 'payTo'} account`, err); }
    if (!info) return { status: 'invalid', reason: `the ${whose === 'paying account' ? 'paying' : 'payTo'} account could not be read` };
    if (!credIdsOf(info).includes(credential)) {
      // Name the account the proof did come from, so a person with several accounts in one wallet knows what to pick.
      const other = node.accountOfCredential ? await node.accountOfCredential(credential).catch(() => null) : null;
      const which = whose === 'paying account' ? 'paying' : 'payTo';
      return { status: 'invalid', reason: `the proof comes from a credential that is not the ${which} account's${other ? ` (it is account ${other.slice(0, 4)}…${other.slice(-4)}'s: make the proof with ${account.slice(0, 4)}…${account.slice(-4)}, the account that ${which === 'paying' ? 'pays' : 'is paid'})` : ''}`, ...(other ? { credentialAccount: other } : {}) };
    }
  }
  const statements = (verified.credentialStatements || []).flatMap((c) => c?.statement || []);
  const facts = factsOf(statements, now(), { strict });
  const issuer = String(creds[0].issuer || '').split(':idp:')[1];
  return { status: 'verified', facts, issuer: issuer !== undefined ? Number(issuer) : null, credential, created: vp.proof?.created ?? null };
}

export function createProofCheck({ network, node, get, verify = (vp) => verifyWithNode(node, NETWORK_NAME[network], vp), now = () => Date.now() }) {
  const networkName = NETWORK_NAME[network];
  return async function proofOf(origin, payTo) {
    let text;
    try { text = await get(`${origin}${PROOF_PATH}`); } catch { return null; } // no proof served
    let file;
    try { file = JSON.parse(text); } catch { return { status: 'invalid', reason: 'the proof file is not JSON' }; }
    if (file?.type !== 'concordium-x402-seller-proof' || file.version !== 1) return { status: 'invalid', reason: 'not a concordium-x402-seller-proof v1 file' };
    if (file.network !== networkName) return { status: 'invalid', reason: `the proof is for ${file.network}, not ${networkName}` };
    if (String(file.origin).toLowerCase() !== origin.toLowerCase()) return { status: 'invalid', reason: `the proof is tied to ${file.origin}, not ${origin}` };
    if (file.payTo !== payTo) return { status: 'invalid', reason: 'the proof is tied to another payTo' };
    const r = await checkPresentation({ vp: file.presentation, challenge: challengeFor(networkName, origin.toLowerCase(), payTo), account: payTo, node, verify, now, whose: 'site and payTo' });
    return r.status === 'verified' ? { ...r, created: r.created ?? file.created ?? null } : r;
  };
}

// --- The buyer's side ------------------------------------------------------------------------------------------------
// A seller can ask who stands behind the agent paying it: extra.buyerProof in its payment requirements lists the facts
// it needs (e.g. ["adult"] for an age-restricted service, ["eu-residence"] for an EU-only one). The agent's owner makes
// the proof once in their own wallet (x402 Doctor's /concordium-proof.html?role=buyer), for the challenge
//   sha256("concordium-x402-buyer-proof:v1|<network>|<account>")
// tied to the account the agent pays from, and the agent sends the file with its payments as
// paymentPayload.extensions["concordium-buyer-proof"]. It is no secret: from any other account it is worthless, because
// the credential that proved it must be one of the paying account's own, and the payment itself is signed by that
// account. Before sponsoring, the facilitator checks it the same way as the seller's proof, and that it proves every
// fact asked for.
export const BUYER_PROOF_EXTENSION = 'concordium-buyer-proof';
// The neutral, network-independent statement of what a seller requires of its buyer (x402 v2 keeps `extra` for
// scheme-specific keys and puts optional functionality beyond payment in the top-level `extensions` of
// PaymentRequired, §5.1.2). It names the facts and the ways of proving them a seller accepts, apart from how each
// proof is bound; concordium-buyer-proof (bound to the paying account) is one such way. Suggested on
// x402-foundation/x402#4182 (23 Nov 2026).
export const BUYER_REQUIREMENTS_EXTENSION = 'buyer-requirements';
// verifier: who checks the proof before settlement (required since x402#4767 at fa99345). Here it is always this
// facilitator: it checks the proof against the chain before it signs or sends anything.
export const buyerRequirementsInfo = ({ facts, network, make, crossNetwork = null }) => ({
  facts,
  covers: 'every entry in accepts',
  accepted: [
    ...(network ? [{ proof: BUYER_PROOF_EXTENSION, binding: 'payer-account', verifier: 'facilitator', networks: [network], make }] : []),
    // crossNetwork: { networks, origin, make, check } for buyers paying on other chains (createCrossNetworkBuyerCheck).
    ...(crossNetwork ? [{ proof: BUYER_PROOF_EXTENSION, version: 2, binding: 'origin+payer', verifier: 'facilitator', ...crossNetwork }] : []),
    // The same v2 proof, naming the payer's key bound with CIS-8: the facts' holder controls the paying address.
    ...(crossNetwork ? [{ proof: BUYER_PROOF_EXTENSION, version: 2, binding: 'payer-key', via: 'CIS-8', verifier: 'facilitator', ...crossNetwork }] : []),
  ],
});
// x402#4767: the verifier could not finish its checks (the Concordium node did not answer), so the proof is neither valid
// nor invalid. A server answers it with 503 and Retry-After and settles nothing; the client keeps its proof and retries.
export const BUYER_PROOF_VERIFIER_UNAVAILABLE = 'buyer_proof_verifier_unavailable';
// x402#4767 (buyer-requirements, "Error reasons"): for these three the client reads the code from `error`, so a
// server puts the code there exactly; any other reason keeps its message after a colon.
export const BUYER_PROOF_REASONS = new Set(['buyer_proof_required', 'buyer_proof_invalid', BUYER_PROOF_VERIFIER_UNAVAILABLE]);
export const paymentError = (s) => (BUYER_PROOF_REASONS.has(s?.errorReason) ? s.errorReason : `${s?.errorReason}${s?.errorMessage ? `: ${s.errorMessage}` : ''}`);
export const VERIFIER_RETRY_AFTER_SECONDS = 30;
export const FACTS = ['adult', 'eu-residence', 'eu-nationality', 'id-document-valid', 'outside-embargo'];
export const buyerChallengeFor = (network, account) => crypto.createHash('sha256').update(`concordium-x402-buyer-proof:v1|${network}|${account}`).digest('hex');

// The page where a buyer makes its proof. It makes a testnet proof unless its link says mainnet, and a proof counts on its
// own network only.
export const buyerProofPage = (network) => `https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer${NETWORK_NAME[network] === 'mainnet' ? '&network=mainnet' : ''}`;
// The same, with the seller's lists of countries filled in.
export const makeProofAt = (required, base) => {
  const f = required.find(isResidence), g = required.find(isCountry);
  const { codes, by } = g ? countryParts(g) : {};
  return `${base}${f ? `&residence=${provenSet(f, 'countryOfResidence').join(',')}` : ''}${g ? `&country=${codes.join(',')}&by=${by.join(',')}` : ''}`;
};
export const FACTS_HELP = `${FACTS.join(', ')}, or { "residenceIn": ["AT", "CZ"] } with 1 to ${MAX_COUNTRIES} two-letter country codes (ISO 3166-1: GB, not UK), once, and not next to eu-residence or outside-embargo (a wallet proves one thing about the country of residence), or { "countryIn": ["AT", "CZ"], "by": ["countryOfResidence", "nationality", "idDocIssuer"] }, once, with in "by" what may show it (one or more of these three, and at least one that no other fact here is about)`;
// What the other facts take: a wallet proves one thing about each attribute.
const TAKES = { 'eu-residence': ['countryOfResidence'], 'eu-nationality': ['nationality'], 'outside-embargo': ['countryOfResidence', 'nationality'] };
// A list of asked facts in this facilitator's own spelling (sorted, no doubles), or null when one of them is unknown or
// they can't be proven together.
export function askedFacts(list) {
  if (!Array.isArray(list)) return null;
  const facts = list.map((f) => {
    if (typeof f === 'string') {
      if (isCountry(f)) { const { codes, by } = countryParts(f); return countryFact(codes, by); }
      return FACTS.includes(f) ? f : isResidence(f) ? residenceFact(provenSet(f, 'countryOfResidence')) : null;
    }
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    const keys = Object.keys(f).sort().join();
    return keys === 'residenceIn' ? residenceFact(f.residenceIn) : keys === 'by,countryIn' ? countryFact(f.countryIn, f.by) : null;
  });
  if (facts.includes(null)) return null;
  const asked = [...new Set(facts)].sort();
  const lists = asked.filter(isResidence).length, countries = asked.filter(isCountry);
  if (lists > 1 || (lists && (asked.includes('eu-residence') || asked.includes('outside-embargo')))) return null;
  const taken = new Set(asked.flatMap((f) => (isResidence(f) ? ['countryOfResidence'] : TAKES[f] ?? [])));
  if (countries.length > 1 || countries.some((f) => countryParts(f).by.every((a) => taken.has(a)))) return null;
  return asked;
}

// The facts a seller's requirements ask the buyer to prove: [] when none, null when extra.buyerProof is malformed. An
// object with anything next to facts is malformed too: a requirement that would be skipped is refused instead.
export function requiredBuyerFacts(requirements) {
  const want = requirements?.extra?.buyerProof;
  if (want === undefined || want === null) return [];
  const list = Array.isArray(want) ? want : typeof want === 'object' && Object.keys(want).join() === 'facts' ? want.facts : null;
  return list?.length ? askedFacts(list) : null;
}

// A buyer's proof, remembered for the paying account when the buyer asks (file.remember === true), so the next
// purchase from that account needs only the payment approved, on any device and with any seller using this
// facilitator. What is kept: the account and its proof file (the zero-knowledge presentation: the facts proven, the
// credential id and its issuer; no name or birthday, and a country only as the list the proof was made for). For `days`
// from when it was first given, and checked against the chain again whenever it is used, so an expired or revoked
// credential stops it. A proof bound to the
// paying account was already worthless from any other account; only that account's key can sign the payment it
// covers. path: a JSON file to keep it across restarts (a mounted volume); without one it lasts until the process does.
export function createProofMemory({ path = null, days = 30, max = 5000, now = () => Date.now(), fsImpl = fs } = {}) {
  const life = days * 24 * 3600 * 1000;
  const map = new Map(); // account -> { at, key, file }
  if (path) {
    try {
      const saved = JSON.parse(fsImpl.readFileSync(path, 'utf8'));
      for (const [a, v] of Object.entries(saved?.accounts ?? {})) if (v?.file && now() - Number(v.at) < life) map.set(a, v);
    } catch { /* none yet, or unreadable: start empty */ }
  }
  let timer = null;
  const save = () => {
    if (!path || timer) return;
    timer = setTimeout(() => {
      timer = null;
      const tmp = `${path}.tmp`;
      try {
        fsImpl.writeFileSync(tmp, JSON.stringify({ version: 1, accounts: Object.fromEntries(map) }));
        fsImpl.renameSync(tmp, path);
      } catch (err) { console.error('[proof-memory] could not save:', err?.message || err); }
    }, 1000);
    timer.unref?.();
  };
  const keyOf = (file) => crypto.createHash('sha256').update(JSON.stringify(file?.presentation ?? null)).digest('hex');
  return {
    days,
    get(account) {
      const v = map.get(account);
      if (!v) return null;
      if (now() - v.at >= life) { map.delete(account); save(); return null; }
      return { file: v.file, at: v.at, until: v.at + life };
    },
    // The same proof given again keeps its first date: 30 days from the proof, not from the last purchase.
    set(account, file) {
      const key = keyOf(file);
      const old = map.get(account);
      if (old?.key === key) return;
      map.delete(account);
      if (map.size >= max) map.delete(map.keys().next().value);
      map.set(account, { at: now(), key, file });
      save();
    },
    forget(account) { if (map.delete(account)) save(); },
    get size() { return map.size; },
  };
}

const notShownReason = (absent, told, make) => `the proof does not show ${absent.join(', ')}${told ? ` (it shows ${told.join(', ') || 'nothing asked'})` : ''}${absent.some(isList) ? `; make one for this list at ${make}` : ''}`;

// buyerProofOf(file, payer, required) -> { status: 'verified', account, facts, issuer, credential, created } or
// { status: 'missing' | 'invalid' | 'unavailable', reason }, with `required`. Verified answers are kept for ttlMs (the same file from the
// same account is checked against the chain once, not on every payment). memory (createProofMemory): with no file, the
// account's remembered proof is used (via: 'remembered'); a remembered proof that no longer holds is forgotten. Never for
// a seller's own list of countries: there the buyer sends the proof itself with every payment, so where somebody lives is
// only told to whom they show it.
// allFacts: the facts as proven, for a check that passes them on to factsToTell itself (an owner's mandate or approval).
export function createBuyerProofCheck({ network, node, verify = (vp) => verifyWithNode(node, NETWORK_NAME[network], vp), now = () => Date.now(), ttlMs = 10 * 60 * 1000, max = 500, memory = null }) {
  const networkName = NETWORK_NAME[network];
  const makeAt = (required) => makeProofAt(required, buyerProofPage(network));
  const cache = new Map(); // payer|sha256(presentation) -> { at, result }
  return async function buyerProofOf(given, payer, required = [], { allFacts = false } = {}) {
    const out = (r) => ({ ...r, required });
    const missing = () => out({ status: 'missing', reason: `send a buyer proof (paymentPayload.extensions["${BUYER_PROOF_EXTENSION}"]) made at ${makeAt(required)}` });
    const kept = !given && memory && !required.some(isList) ? memory.get(payer) : null;
    const file = given ?? kept?.file ?? null;
    if (!file) return missing();
    if (kept && notShown(Array.isArray(kept.file.proves) ? kept.file.proves.map(String) : [], required).length) return missing(); // asks more than it proved
    if (typeof file !== 'object' || file.type !== 'concordium-x402-buyer-proof' || file.version !== 1) return out({ status: 'invalid', reason: 'not a concordium-x402-buyer-proof v1 file' });
    if (file.network !== networkName) return out({ status: 'invalid', reason: `the proof is for ${file.network}, not ${networkName}` });
    if (file.account !== payer) return out({ status: 'invalid', reason: 'the proof is for another account than the one paying' });
    const key = `${payer}|${crypto.createHash('sha256').update(JSON.stringify(file.presentation ?? null)).digest('hex')}`;
    const hit = cache.get(key);
    let r = hit && now() - hit.at < ttlMs ? hit.result : null;
    if (!r) {
      r = await checkPresentation({ vp: file.presentation, challenge: buyerChallengeFor(networkName, payer), account: payer, node, verify, now, whose: 'paying account', strict: true });
      if (r.status === 'verified') {
        if (cache.size >= max) cache.delete(cache.keys().next().value);
        cache.set(key, { at: now(), result: r });
      }
    }
    if (r.status === 'unavailable') return out(r); // not checked: a remembered proof is kept, nothing is concluded
    if (r.status !== 'verified') {
      if (kept) { memory.forget(payer); return missing(); } // no longer holds (credential expired or revoked): ask anew
      return out(r);
    }
    const absent = notShown(r.facts, required);
    // A refusal goes to the seller as it is: with allFacts it doesn't say what else the proof shows.
    if (absent.length) {
      const told = allFacts ? null : factsToTell(r.facts, required);
      return out({ status: 'invalid', reason: notShownReason(absent, told, makeAt(required)), ...(told ? { facts: told } : {}) });
    }
    const told = allFacts ? r.facts : factsToTell(r.facts, required);
    if (memory && given) {
      if (given.remember === true) memory.set(payer, given);
      else if (given.remember === false) memory.forget(payer);
    }
    const remembered = memory && payer ? memory.get(payer) : null;
    return out({
      status: 'verified', account: payer, facts: told, issuer: r.issuer, credential: r.credential, created: r.created ?? file.created ?? null,
      ...(kept ? { via: 'remembered' } : {}),
      ...(remembered && (kept || given?.remember === true) ? { remembered_until: new Date(remembered.until).toISOString() } : {}),
    });
  };
}

// --- A buyer paying on another network ------------------------------------------------------------------------------
// Most agents pay on Base, Solana or another chain, not on Concordium. Their owner can still prove, with Concordium, a
// fact a seller asks for (that an adult stands behind the agent), with a v2 proof made for the challenge
//   sha256("concordium-x402-buyer-proof:v2|<concordium network>|<seller origin>|<payer network>|<payer address>")
// tied to one seller (its origin) and to the address the agent pays from on its own network (CAIP-2 network id, EVM
// addresses lowercased). The seller checks it before it serves, next to the payment on the payer's chain. What it shows,
// and what it does not:
// - the facts come from a verified, active Concordium identity credential, revealed to no one but as facts;
// - it is worthless to another seller (origin) and from another address (the payment from that address is signed by
//   its owner on its own chain), so a copied file buys nothing;
// - unlike v1 there is no Concordium account to own the credential: it shows that the credential's holder vouched for
//   this address, not that they control it, unless the file also names the payer's key (below);
// - it is not unlinkable: the credential id is in the presentation, so sellers comparing files can link them.
export const buyerChallengeV2For = (network, origin, payerNetwork, payerAddress) => crypto.createHash('sha256')
  .update(`concordium-x402-buyer-proof:v2|${network}|${normalOrigin(origin)}|${payerNetwork}|${normalPayer(payerNetwork, payerAddress)}`).digest('hex');
export const normalOrigin = (origin) => { try { return new URL(String(origin)).origin.toLowerCase(); } catch { return null; } };
// EVM addresses are case-insensitive (checksums are only a spelling); Solana and most others are case-sensitive.
export const normalPayer = (payerNetwork, address) => (String(payerNetwork).startsWith('eip155:') ? String(address).toLowerCase() : String(address));
const CAIP2 = /^(?:[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}|algorand:[A-Za-z0-9+/]{43}=)$/; // x402's Algorand id: the genesis hash

// Binding payer-key: control, not only a vouch. Concordium's CIS-8 External Key Registry binds a key on another chain
// (an Ethereum or Base key, a Solana key) to a Concordium account; the registration is signed with that key, so only
// its holder can make it. When the proof file names the payer's key (payer.key: { namespace, key_type,
// public_key_hex }), the check also asks: is that the key of the paying address, does the CIS-8 registry hold an active
// binding of it, and is the credential that proved the facts one of the bound account's own? Then the person behind
// the facts controls the paying address: binding 'payer-key'. Otherwise the proof still counts as 'origin+payer'.

// The address a CIS-8 key stands for on the payer's own chain: EVM (eip155) from an uncompressed secp256k1 key,
// Solana, Algorand and Stellar from an ed25519 key (on those three the address is the key). null for anything else.
export function keyAddress(payerNetwork, key) {
  const hex = String(key?.public_key_hex ?? '').replace(/^0x/, '').toLowerCase();
  const type = String(key?.key_type ?? '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex)) return null;
  if (String(payerNetwork).startsWith('eip155:') && type === 'secp256k1-uncompressed') {
    const raw = hex.length === 130 && hex.startsWith('04') ? hex.slice(2) : hex;
    if (raw.length !== 128) return null;
    return `0x${Buffer.from(keccak_256(Buffer.from(raw, 'hex'))).subarray(-20).toString('hex')}`;
  }
  if (String(payerNetwork).startsWith('solana:') && type === 'ed25519' && hex.length === 64) return bs58.encode(Buffer.from(hex, 'hex'));
  if (String(payerNetwork).startsWith('algorand:') && type === 'ed25519' && hex.length === 64) {
    const key = Buffer.from(hex, 'hex');
    return base32(Buffer.concat([key, crypto.createHash('sha512-256').update(key).digest().subarray(28, 32)]));
  }
  if (String(payerNetwork).startsWith('stellar:') && type === 'ed25519' && hex.length === 64) {
    const body = Buffer.concat([Buffer.from([6 << 3]), Buffer.from(hex, 'hex')]); // version byte G (an account)
    const crc = crc16xmodem(body);
    return base32(Buffer.concat([body, Buffer.from([crc & 255, crc >> 8])]));
  }
  return null;
}
// RFC 4648 base32 without padding (Algorand addresses, Stellar StrKeys), and Stellar's CRC16-XModem checksum.
function base32(bytes) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, acc = 0, out = '';
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += A[(acc >> bits) & 31]; }
  }
  return bits ? out + A[(acc << (5 - bits)) & 31] : out;
}
function crc16xmodem(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

// The registry keeps an uncompressed secp256k1 key with its 04 prefix (65 bytes); 64 bytes without it are refused.
const registryKeyHex = (key) => {
  const hex = String(key.public_key_hex).replace(/^0x/, '').toLowerCase();
  return String(key.key_type).toLowerCase() === 'secp256k1-uncompressed' && hex.length === 128 ? `04${hex}` : hex;
};

// owner_of_key on Concordium's Agent Registry service (agent-registry-mcp.concordium.com, the read API of the CIS-8
// registry): the active Registration of a key, or null. Returns { owner, status } or null; throws when unreadable.
export function registryOwnerOfKey({ url = process.env.CONCORDIUM_REGISTRY_MCP || 'https://agent-registry-mcp.concordium.com/mcp', fetchImpl = globalThis.fetch } = {}) {
  return async function ownerOfKey(key, networkName) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'owner_of_key', arguments: { external_key: { namespace: key.namespace, key_type: key.key_type, public_key_hex: registryKeyHex(key) }, network: networkName } } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`registry HTTP ${res.status}`);
    let text = await res.text();
    if (/^\s*(event|data):/.test(text)) text = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
    const body = JSON.parse(text);
    if (body.error || body.result?.isError) throw new Error(body.error?.message || 'registry error');
    const out = (body.result?.content || []).map((c) => c.text || '').join('');
    const reg = out && out !== 'null' ? JSON.parse(out) : null;
    if (!reg) return null;
    return { owner: reg.owner_account || reg.owner || reg.account || null, status: reg.status ?? 'Active' };
  };
}

// crossBuyerProofOf(file, payer = { network, address }, required) -> { status: 'verified', payer, facts, issuer,
// credential, created, binding, account? } or { status: 'missing' | 'invalid', reason }, with `required`, for the
// seller at `origin`. binding: 'payer-key' (the facts' holder controls the paying address, via CIS-8) or
// 'origin+payer' (vouched for it). A seller that accepts only control passes needBinding 'payer-key'.
export function createCrossNetworkBuyerCheck({ network, origin, node, verify = (vp) => verifyWithNode(node, NETWORK_NAME[network], vp), ownerOfKey = registryOwnerOfKey(), now = () => Date.now(), ttlMs = 10 * 60 * 1000, max = 500 }) {
  const networkName = NETWORK_NAME[network];
  const site = normalOrigin(origin);
  if (!networkName || !site) throw new Error('give the Concordium network and the seller origin');
  const cache = new Map();
  // The binding a verified proof earns: 'payer-key' when the file names the paying address's key, the CIS-8 registry
  // holds it for a Concordium account, and the credential is that account's; else 'origin+payer', with why not.
  async function bindingOf(file, payer, address, credential) {
    const key = file.payer?.key;
    if (!key) return { binding: 'origin+payer' };
    if (keyAddress(payer.network, key) !== address) return { binding: 'origin+payer', key: { status: 'invalid', reason: 'the key in the proof is not the key of the paying address' } };
    let reg;
    try { reg = await ownerOfKey(key, networkName); } catch (err) { return { binding: 'origin+payer', key: { status: 'not-read', reason: `the CIS-8 registry could not be read (${String(err?.message || err).slice(0, 80)})` } }; }
    if (!reg || reg.status !== 'Active' || !reg.owner) return { binding: 'origin+payer', key: { status: 'not-bound', reason: 'the CIS-8 registry holds no active binding of this key' } };
    const info = await node.accountInfo(reg.owner).catch(() => null);
    if (!info) return { binding: 'origin+payer', key: { status: 'not-read', reason: 'the bound Concordium account could not be read' } };
    if (!credIdsOf(info).includes(credential)) return { binding: 'origin+payer', key: { status: 'other-account', reason: 'the key is bound to a Concordium account whose credentials did not make this proof' } };
    return { binding: 'payer-key', account: reg.owner, key: { status: 'bound', namespace: key.namespace, key_type: key.key_type } };
  }
  return async function crossBuyerProofOf(file, payer, required = [], { needBinding = null } = {}) {
    const out = (r) => ({ ...r, required, ...(needBinding ? { needBinding } : {}) });
    if (!payer || !CAIP2.test(String(payer.network)) || !payer.address) return out({ status: 'invalid', reason: 'give the payer: { network (CAIP-2), address }' });
    if (!file) return out({ status: 'missing', reason: `send a buyer proof (v2, for ${site} and the address you pay from) made at ${makeProofAt(required, `${buyerProofPage(network)}&pay=other`)}` });
    if (typeof file !== 'object' || file.type !== 'concordium-x402-buyer-proof' || file.version !== 2) return out({ status: 'invalid', reason: 'not a concordium-x402-buyer-proof v2 file' });
    if (file.network !== networkName) return out({ status: 'invalid', reason: `the proof is for ${file.network}, not ${networkName}` });
    if (normalOrigin(file.origin) !== site) return out({ status: 'invalid', reason: `the proof is for another seller (${normalOrigin(file.origin) ?? 'none'}), not ${site}` });
    const address = normalPayer(payer.network, payer.address);
    if (file.payer?.network !== payer.network || normalPayer(payer.network, file.payer?.address) !== address) return out({ status: 'invalid', reason: 'the proof is for another network or address than the one paying' });
    const key = `${payer.network}|${address}|${crypto.createHash('sha256').update(JSON.stringify(file.presentation ?? null)).digest('hex')}`;
    const hit = cache.get(key);
    let r = hit && now() - hit.at < ttlMs ? hit.result : null;
    if (!r) {
      r = await checkPresentation({ vp: file.presentation, challenge: buyerChallengeV2For(networkName, site, payer.network, address), account: null, node, verify, now, whose: 'seller and paying address', strict: true });
      if (r.status === 'verified') {
        if (cache.size >= max) cache.delete(cache.keys().next().value);
        cache.set(key, { at: now(), result: r });
      }
    }
    if (r.status !== 'verified') return out(r);
    const absent = notShown(r.facts, required);
    const told = factsToTell(r.facts, required);
    if (absent.length) return out({ status: 'invalid', reason: notShownReason(absent, told, makeProofAt(required, `${buyerProofPage(network)}&pay=other`)), facts: told });
    const b = await bindingOf(file, payer, address, r.credential);
    if (needBinding === 'payer-key' && b.binding !== 'payer-key') return out({ status: 'invalid', reason: `this seller asks a proof bound to the paying address's key (CIS-8): ${b.key?.reason ?? 'the proof names no key: add payer.key, a key bound to your Concordium account in the CIS-8 registry'}`, facts: told, ...b });
    return out({ status: 'verified', payer: { network: payer.network, address }, facts: told, issuer: r.issuer, credential: r.credential, created: r.created ?? file.created ?? null, ...b });
  };
}

// The same check as a service for sellers that do not run it themselves (POST /buyer-proof/check): one check per seller
// origin, the least recently asked dropped past maxSites.
export function createCrossNetworkBuyerVerifier({ network, node, verify, now, maxSites = 200 }) {
  const sites = new Map();
  return function verifyFor(origin, file, payer, required = [], opts = {}) {
    const site = normalOrigin(origin);
    if (!site || !/^https?:$/.test(new URL(site).protocol)) return Promise.resolve({ status: 'invalid', reason: 'give origin: the seller site the proof is for (https://…)', required });
    let check = sites.get(site);
    if (check) sites.delete(site);
    else check = createCrossNetworkBuyerCheck({ network, origin: site, node, ...(verify ? { verify } : {}), ...(now ? { now } : {}) });
    sites.set(site, check);
    if (sites.size > maxSites) sites.delete(sites.keys().next().value);
    return check(file, payer, required, opts);
  };
}
