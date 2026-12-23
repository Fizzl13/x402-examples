// Concordium ID for the person behind a Fizzl Agent Wallet account: proven once with the owner's own Concordium wallet,
// from the identity a regulated identity provider checked, with zero-knowledge proofs. The owner's wallet shows what
// is shared and the owner approves it there: the first name (the dashboard greets them with it) and that they are 18
// or older. Nothing else leaves their wallet, and Fizzl can't read anything they didn't approve.
//
// What makes it hold, every step on the server (src/app.js /api/concordium-id):
//   1. a one-time challenge from this server, tied to this Fizzl account, the network and the Concordium account the
//      owner's wallet shared; valid 10 minutes, used once (a proof copied from elsewhere, or replayed, is refused);
//   2. Concordium's own verifier checks the zero-knowledge proofs against the credential on chain (an expired or
//      revoked credential, or a proof that doesn't hold, is refused there);
//   3. the credential is the shared account's own: an account's encryption key ends with the registration id of its
//      first credential (Concordium's wallet proxy, /v0/accEncryptionKey);
//   4. the first name and the facts come from the statements Concordium's verifier verified and their proofs, never
//      from what the page says.
// An agent's Concordium badge (its entry in Concordium's Agent Registry) can then be linked to the wallet only when
// the registry names that same account as the agent's owner (x402 Doctor, POST /api/v1/concordium/badge): the badge is
// then known to belong to the person who proved who they are here.
import { createHash, randomBytes } from "node:crypto";

export const VERIFIER = {
  mainnet: "https://web3id-verifier.mainnet.concordium.software/v0/verify",
  testnet: "https://web3id-verifier.testnet.concordium.com/v0/verify",
};
export const WALLET_PROXY = {
  mainnet: "https://wallet-proxy.mainnet.concordium.software",
  testnet: "https://wallet-proxy.testnet.concordium.com",
};
const DOCTOR_URL = "https://x402-doctor.fizzl.eu";
const ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
const CHALLENGE_TTL_S = 600;
const TIMEOUT_MS = 8000;
const EU = new Set(["AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GR", "HR", "HU", "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PL", "PT", "RO", "SE", "SI", "SK"]);

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
export const isConcordiumAccount = (s) => typeof s === "string" && ACCOUNT_RE.test(s);
// The challenge the owner's wallet proves for: one network, one Fizzl account, one Concordium account, one nonce.
export const idChallenge = (network, owner, account, nonce) => createHash("sha256").update(`fizzl-wallet-concordium-id:v1|${network}|${owner}|${account}|${nonce}`).digest("hex");
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, "");

// A first name as it may be shown: letters, spaces, hyphens and apostrophes as the identity has them, at most 40
// characters, nothing that could be read as markup or a control character.
export function cleanName(value) {
  const s = String(value ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f<>"`\\{}[\]]/g, "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, 40) : null;
}

// How the wallet greets the owner: the first of the given names on their identity, written as people write it.
// Identity providers keep the name as on the document, often in capitals and with every given name ("FRITS HERMAN",
// seen on mainnet 11 Nov 2026) → "Frits". A name already in mixed case is left as it is ("McKenzie", "Jean-Pierre").
export function friendlyName(firstName) {
  const first = String(firstName ?? "").trim().split(" ")[0];
  if (!first) return null;
  const upper = first.toUpperCase(), lower = first.toLowerCase();
  if (upper === lower || (first !== upper && first !== lower)) return first;
  return lower.replace(/(^|[-'\u2019])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

// The facts verified account statements establish, as of `now` (the same rules as x402 Doctor's lib/concordium-proof.js).
export function factsOf(statements, now = Date.now()) {
  const facts = new Set();
  // The exclusive dob bound for "18 or older today" (Concordium ranges are lower <= value < upper): tomorrow's date with
  // its year minus 18, compared as a YYYYMMDD string (the SDK's addMinimumAge(18)). Subtracting the years first with
  // Date would roll 29 February over to 1 March and count someone born on 1 March as 18 a day early.
  const next = ymd(new Date(now + 24 * 3600 * 1000));
  const adultBound = `${String(Number(next.slice(0, 4)) - 18).padStart(4, "0")}${next.slice(4)}`;
  for (const s of statements ?? []) {
    if (s?.type === "AttributeInRange" && s.attributeTag === "dob" && /^\d{8}$/.test(String(s.upper)) && String(s.upper) <= adultBound) facts.add("adult");
    if (s?.type === "AttributeInSet" && Array.isArray(s.set) && s.set.length && s.set.every((c) => EU.has(String(c).toUpperCase()))) {
      if (s.attributeTag === "countryOfResidence") facts.add("eu-residence");
      if (s.attributeTag === "nationality") facts.add("eu-nationality");
    }
  }
  return [...facts].sort();
}

// Two statement lists that say the same (key order and set order aside).
const norm = (list) => (Array.isArray(list) ? list : []).map((s) => [s?.type, s?.attributeTag, s?.lower ?? null, s?.upper ?? null, Array.isArray(s?.set) ? s.set.map(String).sort() : null].map((v) => (v === null || Array.isArray(v) ? v : String(v))));
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

export function createConcordiumId({ once, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), verifier = VERIFIER, walletProxy = WALLET_PROXY, doctorUrl = DOCTOR_URL, timeoutMs = TIMEOUT_MS, enabled = true } = {}) {
  const network = (n) => { if (n !== "mainnet" && n !== "testnet") throw fail("network: mainnet or testnet"); return n; };

  return {
    enabled,
    // Step 1: a challenge for this Fizzl account and the Concordium account the owner's wallet shared.
    async challenge(owner, net, account) {
      if (!enabled) throw fail("Concordium ID isn't turned on on this server.", 503);
      network(net);
      if (!isConcordiumAccount(account)) throw fail("account: the Concordium account address your wallet shared");
      const nonce = randomBytes(16).toString("hex");
      const challenge = idChallenge(net, owner, account, nonce);
      await once.putOnce("ccdid", nonce, { owner, network: net, account, challenge }, CHALLENGE_TTL_S);
      return { nonce, challenge, network: net, account, expiresIn: CHALLENGE_TTL_S };
    },

    // Steps 2-4: the presentation the owner's wallet made for that challenge. Returns what is kept for the account:
    // { network, account, credential, issuer, firstName, facts, provedAt }. Throws (status 400) with what was wrong.
    async verify(owner, nonce, presentation) {
      if (!enabled) throw fail("Concordium ID isn't turned on on this server.", 503);
      const pending = typeof nonce === "string" && /^[0-9a-f]{32}$/.test(nonce) ? await once.takeOnce("ccdid", nonce) : null;
      if (!pending || pending.owner !== owner) throw fail("That request expired or was already used. Start again.");
      const { network: net, account, challenge } = pending;
      const vp = presentation;
      if (!vp || typeof vp !== "object" || JSON.stringify(vp).length > 64_000) throw fail("That isn't a proof from a Concordium wallet.");
      if (String(vp.presentationContext ?? "").toLowerCase() !== challenge) throw fail("Your wallet proved for another request. Start again.");
      const creds = Array.isArray(vp.verifiableCredential) ? vp.verifiableCredential : [];
      const subject = creds[0]?.credentialSubject;
      const id = String(subject?.id ?? "");
      if (creds.length !== 1 || !id.includes(":cred:")) throw fail("Prove it with the identity behind one Concordium account.");
      if (!id.startsWith(`did:ccd:${net}:cred:`)) throw fail(`That proof is for another network than Concordium ${net}.`);
      const credential = id.split(":cred:")[1].toLowerCase();
      if (!/^[0-9a-f]{96}$/.test(credential)) throw fail("That proof names no account credential.");

      // 2. Concordium's verifier: the proofs hold for this challenge, against the credential on chain.
      let verified;
      try {
        const res = await fetchImpl(verifier[net], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(vp), signal: AbortSignal.timeout(timeoutMs) });
        const body = await res.text();
        if (res.status === 400) throw fail(`Concordium's verifier says the proof doesn't hold (${body.slice(0, 120)}).`);
        if (res.status === 404) throw fail("Concordium's verifier doesn't find that credential on chain.");
        if (res.status !== 200) throw fail(`Concordium's verifier can't be reached right now (HTTP ${res.status}). Try again in a minute.`, 502);
        verified = JSON.parse(body);
      } catch (err) {
        if (err.status) throw err;
        throw fail(`Concordium's verifier can't be reached right now (${err?.message ?? err}). Try again in a minute.`, 502);
      }
      const echoed = verified?.challenge ?? verified?.request?.challenge;
      if (String(echoed ?? "").toLowerCase() !== challenge) throw fail("Concordium's verifier answered for another request.");
      const checked = (verified.credentialStatements ?? verified.request?.credentialStatements ?? []).find((c) => String(c?.id ?? "").toLowerCase() === id.toLowerCase()) ?? (verified.credentialStatements ?? verified.request?.credentialStatements ?? [])[0];
      const statements = Array.isArray(checked?.statement) ? checked.statement : [];
      // The statements and proofs in the presentation must be the ones the verifier checked, one for one.
      if (!statements.length || !same(statements, subject.statement)) throw fail("What your wallet proved isn't what Concordium's verifier checked.");

      // 3. The credential is the shared account's own.
      let key = "";
      try {
        const res = await fetchImpl(`${walletProxy[net]}/v0/accEncryptionKey/${account}`, { signal: AbortSignal.timeout(timeoutMs) });
        key = String((await res.json())?.accountEncryptionKey ?? "").toLowerCase();
      } catch { throw fail("Your Concordium account can't be read right now. Try again in a minute.", 502); }
      if (!key || !key.endsWith(credential)) throw fail(`Your wallet proved with another account's identity, not ${account.slice(0, 6)}…${account.slice(-4)}'s. Make that account the active one in your wallet, then start again.`);

      // 4. The first name and the facts, from the verified statements and their proofs.
      const proofs = Array.isArray(subject?.proof?.proofValue) ? subject.proof.proofValue : [];
      const at = statements.findIndex((s) => s?.type === "RevealAttribute" && s.attributeTag === "firstName");
      const firstName = at >= 0 && proofs[at]?.type === "RevealAttribute" ? cleanName(proofs[at].attribute) : null;
      if (!firstName) throw fail("Share your first name in your wallet: that is how the wallet greets you.");
      const issuer = Number(String(creds[0].issuer ?? "").split(":idp:")[1]);
      return { network: net, account, credential, issuer: Number.isInteger(issuer) ? issuer : null, firstName, name: friendlyName(firstName), facts: factsOf(statements, now()), provedAt: now(), block: typeof verified.block === "string" ? verified.block : null };
    },

    // An agent's badge, from x402 Doctor: { badge, valid, issues, network, tokenId, owner, agentWallet, status, externalKey }.
    async badge(input) {
      const res = await fetchImpl(`${doctorUrl.replace(/\/$/, "")}/api/v1/concordium/badge`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": "fizzl-wallet/1 (agent badge)" },
        body: JSON.stringify({ badge: String(input ?? "").trim().slice(0, 200) }),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch((err) => { throw fail(`x402 Doctor can't be reached right now (${err?.message ?? err}). Try again in a minute.`, 502); });
      if (res.status === 400) throw fail("Give the badge or Agent ID as Concordium's registry shows it.");
      if (!res.ok) throw fail(`x402 Doctor answered HTTP ${res.status}. Try again in a minute.`, 502);
      const b = await res.json();
      return {
        badge: typeof b.badge === "string" ? b.badge : null, valid: b.valid === true, issues: Array.isArray(b.issues) ? b.issues.map(String).slice(0, 6) : [],
        network: b.network ?? null, tokenId: b.tokenId ?? b.token_id ?? null, owner: b.owner ?? null, agentWallet: b.agentWallet ?? null, status: b.status ?? null,
        externalKey: b.external_key ? { address: b.external_key.address ?? null, stillBound: b.external_key.still_bound ?? null } : null,
      };
    },
  };
}
