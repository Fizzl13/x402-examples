// Concordium ID (src/concordium-id.js): the owner proves who they are with their own Concordium wallet; the wallet
// greets them by the first name their identity carries, and an agent's Concordium badge is linked only when the
// registry names that same account as the agent's owner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createConcordiumId, idChallenge, factsOf, cleanName, friendlyName } from "../src/concordium-id.js";
import { memoryStore } from "../src/store.js";
import { createApp } from "../src/app.js";
import { createAuth } from "../src/auth.js";
import { createAccounts } from "../src/accounts.js";

const ACCOUNT = "45R4qE7Tz3jMvQwbu8Pa1fnBn5tWcfXGgeUhZhVZt9yhYyFP7J"; // 50 base58 characters
const OTHER = "3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB";
const CRED = "a".repeat(96);
const OTHER_CRED = "b".repeat(96);
const STATEMENTS = [{ type: "RevealAttribute", attributeTag: "firstName" }, { type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: "20071112" }];

// What a Concordium wallet hands back for `challenge`: one account credential, the statements and their proofs.
const presentation = (challenge, { cred = CRED, name = "Joe", statements = STATEMENTS, network = "mainnet" } = {}) => ({
  presentationContext: challenge,
  proof: { created: "2026-11-11T20:00:00Z", type: "ConcordiumWeakLinkingProofV1", proofValue: [] },
  type: "VerifiablePresentation",
  verifiableCredential: [{
    type: ["VerifiableCredential", "ConcordiumVerifiableCredential"],
    issuer: `did:ccd:${network}:idp:0`,
    credentialSubject: {
      id: `did:ccd:${network}:cred:${cred}`,
      statement: statements,
      proof: { type: "ConcordiumZKProofV3", created: "2026-11-11T20:00:00Z", proofValue: statements.map((s) => s.type === "RevealAttribute" ? { type: "RevealAttribute", attribute: name, proof: "00" } : { type: s.type, proof: "00" }) },
    },
  }],
});

// Concordium's verifier and wallet proxy, as fetch sees them. `verifierSays(vp)` -> [status, body].
function concordium({ verifierSays = (vp) => [200, { block: "b1", challenge: vp.presentationContext, credentialStatements: [{ id: vp.verifiableCredential[0].credentialSubject.id, statement: vp.verifiableCredential[0].credentialSubject.statement }] }], keys = { [ACCOUNT]: `b0${CRED}` }, badges = {} } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    url = String(url);
    calls.push(url);
    if (url.includes("web3id-verifier")) { const [status, body] = verifierSays(JSON.parse(init.body)); return new Response(typeof body === "string" ? body : JSON.stringify(body), { status }); }
    if (url.includes("/v0/accEncryptionKey/")) return Response.json({ accountEncryptionKey: keys[url.split("/").pop()] ?? "" });
    if (url.endsWith("/api/v1/concordium/badge")) { const { badge } = JSON.parse(init.body); return Response.json(badges[badge] ?? { badge, valid: false, issues: ["no agent with this badge in the registry"] }); }
    return new Response("not found", { status: 404 });
  };
  return { fetch, calls };
}

const make = (c, opts = {}) => createConcordiumId({ once: memoryStore().global, fetch: c.fetch, doctorUrl: "https://doctor.test", ...opts });

test("factsOf, cleanName, idChallenge: what verified statements prove, a name fit to show, a challenge per account", () => {
  const now = Date.parse("2026-11-11T12:00:00Z");
  assert.deepEqual(factsOf(STATEMENTS, now), ["adult"]);
  assert.deepEqual(factsOf([{ type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper: "20101112" }], now), [], "born later than 18 years ago: not adult");
  assert.deepEqual(factsOf([{ type: "AttributeInSet", attributeTag: "countryOfResidence", set: ["NL", "BE"] }], now), ["eu-residence"]);
  assert.equal(cleanName("  Joé  "), "Joé");
  assert.equal(cleanName("<b>Joe</b>"), "bJoe/b");
  assert.equal(cleanName(""), null);
  assert.equal(cleanName("x".repeat(60)).length, 40);
  assert.notEqual(idChallenge("mainnet", "acct1", ACCOUNT, "n1"), idChallenge("mainnet", "acct2", ACCOUNT, "n1"));
});

test("verify: Concordium's verifier, the account's own credential, the first name from the verified proof", async () => {
  const c = concordium();
  const id = make(c);
  const ch = await id.challenge("owner-1", "mainnet", ACCOUNT);
  assert.equal(ch.challenge, idChallenge("mainnet", "owner-1", ACCOUNT, ch.nonce));
  const out = await id.verify("owner-1", ch.nonce, presentation(ch.challenge));
  assert.equal(out.firstName, "Joe");
  assert.deepEqual(out.facts, ["adult"]);
  assert.equal(out.account, ACCOUNT);
  assert.equal(out.network, "mainnet");
  assert.equal(out.credential, CRED);
  assert.equal(out.issuer, 0);
  assert.ok(c.calls.some((u) => u.startsWith("https://web3id-verifier.mainnet.concordium.software/")));
  assert.ok(c.calls.some((u) => u.endsWith(`/v0/accEncryptionKey/${ACCOUNT}`)));
  // Used once: the same request can't be used again.
  await assert.rejects(id.verify("owner-1", ch.nonce, presentation(ch.challenge)), /expired or was already used/);
});

test("verify refuses: another owner's request, a copied proof, another account's identity, a proof that doesn't hold, a changed name", async () => {
  const c = concordium();
  const id = make(c);
  let ch = await id.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(id.verify("owner-2", ch.nonce, presentation(ch.challenge)), /expired or was already used/, "another Fizzl account");
  ch = await id.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(id.verify("owner-1", ch.nonce, presentation("f".repeat(64))), /another request/, "a proof made for another challenge");
  ch = await id.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(id.verify("owner-1", ch.nonce, presentation(ch.challenge, { cred: OTHER_CRED })), /another account's identity/, "someone else's credential");
  ch = await id.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(id.verify("owner-1", ch.nonce, presentation(ch.challenge, { network: "testnet" })), /another network/);
  ch = await id.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(id.verify("owner-1", ch.nonce, presentation(ch.challenge, { statements: [STATEMENTS[1]] })), /first name/, "no name shared");

  const refused = make(concordium({ verifierSays: () => [400, "proof invalid"] }));
  ch = await refused.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(refused.verify("owner-1", ch.nonce, presentation(ch.challenge)), /doesn't hold/);
  // The page shows a name reveal, but the verifier checked something else: not taken.
  const other = make(concordium({ verifierSays: (vp) => [200, { challenge: vp.presentationContext, credentialStatements: [{ id: vp.verifiableCredential[0].credentialSubject.id, statement: [STATEMENTS[1]] }] }] }));
  ch = await other.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(other.verify("owner-1", ch.nonce, presentation(ch.challenge)), /isn't what Concordium's verifier checked/);
  const echo = make(concordium({ verifierSays: () => [200, { challenge: "0".repeat(64), credentialStatements: [] }] }));
  ch = await echo.challenge("owner-1", "mainnet", ACCOUNT);
  await assert.rejects(echo.verify("owner-1", ch.nonce, presentation(ch.challenge)), /another request/);
  await assert.rejects(id.challenge("owner-1", "mainnet", "not-an-account"), /account/);
  await assert.rejects(id.challenge("owner-1", "devnet", ACCOUNT), /network/);
});

test("the dashboard: Hello, Joe; an agent's badge only when the registry names the proven account; removing the ID removes the badges", async () => {
  const BADGE_OK = "Mf22oVsbu3vf4Jb1cga49", BADGE_OTHER = "JyP9TtQC3HCNrTYR3sc2T", BADGE_REVOKED = "Mf22oVsbu3vf4Jb1cga50";
  const c = concordium({ badges: {
    [BADGE_OK]: { badge: BADGE_OK, valid: true, issues: [], network: "mainnet", tokenId: "5120", owner: ACCOUNT, agentWallet: null, status: "Active", external_key: { address: "0x2222222222222222222222222222222222222222", still_bound: true } },
    [BADGE_OTHER]: { badge: BADGE_OTHER, valid: true, issues: [], network: "mainnet", tokenId: "993", owner: OTHER, status: "Active" },
    [BADGE_REVOKED]: { badge: BADGE_REVOKED, valid: false, issues: ["registry status Revoked"], network: "mainnet", tokenId: "7", owner: ACCOUNT, status: "Revoked" },
  } });
  const store = memoryStore();
  const accounts = createAccounts({ store, publicUrl: "https://wallet.test", billing: { payTo: "0x6B0F4651eD42893ab58139938175E4a69f175F25", priceUsdc: 5, rpcUrl: "https://rpc.test", fetch: async () => Response.json({}) }, walletOptions: { signers: [], authority: null } });
  const concordiumId = createConcordiumId({ once: store.global, fetch: c.fetch, doctorUrl: "https://doctor.test" });
  const app = createApp({ concordiumId, accounts, auth: createAuth({ password: "correct horse battery staple", secure: false }) });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "correct horse battery staple" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const call = async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    assert.equal((await fetch(`${base}/api/config`).then((r) => r.json())).concordiumId, true);
    const page = await fetch(`${base}/concordium-id`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /'unsafe-eval'/, "the wallet's injected API needs it, on this page only");
    assert.doesNotMatch((await fetch(`${base}/`)).headers.get("content-security-policy") ?? "", /unsafe-eval/);

    const { body: { agent } } = await call("POST", "/api/agents", { name: "claude" });
    await call("PUT", `/api/agents/${agent.id}/address`, { address: "0x2222222222222222222222222222222222222222" });
    assert.equal((await call("PUT", `/api/agents/${agent.id}/concordium`, { badge: BADGE_OK })).status, 409, "no Concordium ID yet");

    const ch = (await call("POST", "/api/concordium-id/challenge", { network: "mainnet", account: ACCOUNT })).body;
    // As the identity has it (mainnet, 28 Nov 2026): every given name, in capitals. Greeted as "Frits" everywhere.
    const linked = await call("POST", "/api/concordium-id", { nonce: ch.nonce, presentation: presentation(ch.challenge, { name: "FRITS HERMAN" }) });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.concordiumId.firstName, "FRITS HERMAN");
    assert.equal(linked.body.concordiumId.name, "Frits", "the proof page greets with it");
    assert.equal((await call("GET", "/api/concordium-id")).body.linked.name, "Frits");
    const me = (await call("GET", "/api/me")).body;
    assert.equal(me.concordiumId.firstName, "FRITS HERMAN");
    assert.equal(me.concordiumId.name, "Frits", "the dashboard greets with it");
    assert.deepEqual(me.concordiumId.facts, ["adult"]);
    assert.equal(me.concordiumId.credential, undefined, "only what the page shows");

    const notMine = await call("PUT", `/api/agents/${agent.id}/concordium`, { badge: BADGE_OTHER });
    assert.equal(notMine.status, 403);
    assert.match(notMine.body.message, /not to 45R4qE…FP7J, the account you proved your identity with/);
    const revoked = await call("PUT", `/api/agents/${agent.id}/concordium`, { badge: BADGE_REVOKED });
    assert.equal(revoked.status, 400);
    assert.match(revoked.body.message, /Revoked/);
    const ok = await call("PUT", `/api/agents/${agent.id}/concordium`, { badge: BADGE_OK });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.concordium.tokenId, "5120");
    assert.equal(ok.body.concordium.owner, ACCOUNT);
    assert.equal(ok.body.concordium.walletBound, true, "the agent's own wallet is the key the badge binds");
    assert.equal((await call("GET", "/api/state")).body.agents[0].concordium.badge, BADGE_OK);

    const removed = await call("DELETE", "/api/concordium-id");
    assert.equal(removed.body.droppedBadges, 1);
    assert.equal((await call("GET", "/api/me")).body.concordiumId, null);
    assert.equal((await call("GET", "/api/state")).body.agents[0].concordium, undefined);
  } finally { server.close(); }
});

test("the greeting: the first given name, as people write it (identity providers keep names as on the document)", () => {
  assert.equal(friendlyName("FRITS HERMAN"), "Frits", "as revealed on mainnet, 11 Nov 2026");
  assert.equal(friendlyName("JEAN-PIERRE"), "Jean-Pierre");
  assert.equal(friendlyName("ÉLODIE"), "Élodie");
  assert.equal(friendlyName("McKenzie"), "McKenzie", "mixed case is left as it is");
  assert.equal(friendlyName("Joe"), "Joe");
  assert.equal(friendlyName("  "), null);
});

test("factsOf on 29 February: someone born on 1 March 2010 is not 18 yet; 28 February 2010 is", () => {
  const leap = Date.parse("2028-02-29T12:00:00Z");
  const dob = (upper) => [{ type: "AttributeInRange", attributeTag: "dob", lower: "18000101", upper }];
  assert.deepEqual(factsOf(dob("20100302"), leap), [], "the old Date arithmetic let this through");
  assert.deepEqual(factsOf(dob("20100301"), leap), ["adult"]);
  assert.deepEqual(factsOf(dob("20100301"), Date.parse("2028-02-28T12:00:00Z")), [], "on 28 Feb 2028 the bound is 20100229");
});
