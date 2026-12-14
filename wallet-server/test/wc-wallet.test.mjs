// WalletConnect on the approve and swap pages (public/app/wc-wallet.js): the shapes the pages sign with, over a
// WalletConnect session, against a fake sign client; a Solana signature put in the right slot of a real payment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { randomBytes, generateKeyPairSync, sign as edSign } from "node:crypto";
import { b58encode, USDC_MINT } from "../src/solana.js";
import { paymentMessage, unsignedTransaction, checkSigned, SOLANA_MAINNET } from "../src/connector-solana.js";

const SOURCE = readFileSync(new URL("../public/app/wc-wallet.js", import.meta.url), "utf8");
function load(extra = {}) {
  const window = { btoa, atob, location: { origin: "https://wallet.test" }, WalletConnectQr: (uri) => `data:image/png;base64,${Buffer.from(uri).toString("base64")}`, ...extra };
  vm.runInNewContext(SOURCE, { window, setTimeout, clearTimeout, Promise, Uint8Array, BigInt, encodeURIComponent, Error, Object, String, Number, Math, Array });
  return window.FizzlWalletConnect;
}
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { address: b58encode(Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")), sign: (m) => new Uint8Array(edSign(null, Buffer.from(m), privateKey)) };
}
const BASE_ADDR = "0x6b0f4651ed42893ab58139938175e4a69f175f25";
// A fake sign client: its sessions, what it was asked, and the wallet's answer.
function fakeClient({ sessions = [], answer = async () => "0xsig" } = {}) {
  const asked = [], gone = [];
  return {
    asked, gone,
    session: { getAll: () => sessions },
    request: async (r) => { asked.push(r); return answer(r); },
    disconnect: async ({ topic }) => { gone.push(topic); },
    connect: async (opts) => { asked.push({ connect: opts }); return { uri: "wc:abc@2?relay-protocol=irn&symKey=<x>", approval: async () => sessions[0] }; },
  };
}
const session = (namespaces, extra = {}) => ({ topic: "t1", expiry: Math.floor(Date.now() / 1000) + 3600, namespaces, peer: { metadata: { name: "MetaMask Wallet", redirect: { universal: "https://metamask.app.link" } } }, ...extra });
const box = () => ({ innerHTML: "", seen: [], set html(v) { this.seen.push(v); } });

test("wc-wallet Base: accounts on Base only, Base as the chain, signing asked in the wallet app, a no is a no (4001)", async () => {
  const W = load();
  const s = session({ eip155: { accounts: [`eip155:1:0x0000000000000000000000000000000000000001`, `eip155:8453:${BASE_ADDR}`] } });
  const c = fakeClient({ sessions: [s] });
  const eth = W.evm(c, s, box());
  assert.equal(eth.viaWalletConnect, true);
  assert.deepEqual([...await eth.request({ method: "eth_requestAccounts" })], [BASE_ADDR]);
  assert.equal(await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x2105" }] }), null);
  await assert.rejects(eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x1" }] }), /Only Base/);
  await assert.rejects(eth.request({ method: "eth_sign", params: [] }), /isn't asked/);
  assert.equal(await eth.request({ method: "eth_signTypedData_v4", params: [BASE_ADDR, "{}"] }), "0xsig");
  assert.deepEqual(JSON.parse(JSON.stringify(c.asked.at(-1))), { topic: "t1", chainId: "eip155:8453", request: { method: "eth_signTypedData_v4", params: [BASE_ADDR, "{}"] } });
  const no = fakeClient({ sessions: [s], answer: async () => { throw Object.assign(new Error("User rejected."), { code: 5000 }); } });
  await assert.rejects(W.evm(no, s, box()).request({ method: "eth_sendTransaction", params: [{}] }), (e) => e.code === 4001);
  // A wallet that connected without Base: said, and the session is dropped so the next tap pairs again.
  const mainnetOnly = session({ eip155: { accounts: ["eip155:1:0x0000000000000000000000000000000000000001"] } });
  const c2 = fakeClient({ sessions: [mainnetOnly] });
  await assert.rejects(W.evm(c2, mainnetOnly, box()).request({ method: "eth_requestAccounts" }), /didn't connect an address on Base/);
  assert.deepEqual(c2.gone, ["t1"]);
});

test("wc-wallet Solana: a signature-only answer goes into the owner's slot and passes the server's check; a signed transaction passes through", async () => {
  const W = load();
  const owner = keypair(), feePayer = keypair().address, payTo = keypair().address;
  const offer = { scheme: "exact", network: SOLANA_MAINNET, amount: "10000", asset: USDC_MINT, payTo, maxTimeoutSeconds: 300, extra: { feePayer }, feePayer, price: "0.01" };
  const message = paymentMessage(offer, owner.address, b58encode(randomBytes(32)), "memo");
  const unsigned = unsignedTransaction(message);
  const s = session({ solana: { accounts: [`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:${owner.address}`] } });
  const c = fakeClient({ sessions: [s], answer: async () => ({ signature: b58encode(Buffer.from(owner.sign(message))) }) });
  const w = W.solana(c, s, box());
  const { accounts } = await w.features["standard:connect"].connect();
  assert.equal(accounts[0].address, owner.address);
  const [out] = await w.features["solana:signTransaction"].signTransaction({ account: accounts[0], transaction: unsigned, chain: "solana:mainnet" });
  const asked = c.asked.at(-1);
  assert.equal(asked.chainId, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  assert.equal(asked.request.method, "solana_signTransaction");
  assert.equal(asked.request.params.transaction, Buffer.from(unsigned).toString("base64"));
  assert.ok(checkSigned(Buffer.from(out.signedTransaction).toString("base64"), message, owner.address).transaction, "the server takes it");
  assert.equal(Buffer.from(out.signedTransaction.subarray(1, 65)).equals(Buffer.alloc(64)), true, "the fee payer's slot stays empty");

  const full = Buffer.from(out.signedTransaction).toString("base64");
  const c2 = fakeClient({ sessions: [s], answer: async () => ({ signature: "x", transaction: full }) });
  const [out2] = await W.solana(c2, s, box()).features["solana:signTransaction"].signTransaction({ transaction: unsigned });
  assert.equal(Buffer.from(out2.signedTransaction).toString("base64"), full);
  // Another account's signature, a short one, or none: refused before the server sees it.
  assert.throws(() => W.withSignature(unsigned, W.b58decode(keypair().address), new Uint8Array(64)), /isn't from/);
  assert.throws(() => W.withSignature(unsigned, W.b58decode(owner.address), new Uint8Array(10)), /wrong length/);
  const c3 = fakeClient({ sessions: [s], answer: async () => ({}) });
  await assert.rejects(W.solana(c3, s, box()).features["solana:signTransaction"].signTransaction({ transaction: unsigned }), /no signature/);
  // Devnet only: no account.
  const devnet = session({ solana: { accounts: [`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${owner.address}`] } });
  await assert.rejects(W.solana(fakeClient({ sessions: [devnet] }), devnet, box()).features["standard:connect"].connect(), /mainnet account/);
});

test("wc-wallet connect: a live session is used again; else a QR code and a link, and only Base or Solana is asked for", async () => {
  const s = session({ eip155: { accounts: [`eip155:8453:${BASE_ADDR}`] } });
  let inits = 0;
  const live = fakeClient({ sessions: [s] });
  const W = load({ WalletConnectSignClient: { init: async (o) => { inits++; assert.equal(o.projectId, "p"); assert.equal(o.telemetryEnabled, false); return live; } } });
  const loadScript = async (src, name) => { assert.equal(src, "/app/concordium-wc.js"); return { init: async (o) => { inits++; return live; } }; };
  const got = await W.connect({ projectId: "p", kind: "evm", loadScript, box: box() });
  assert.equal(got.session, s);
  assert.equal(live.asked.length, 0, "no new pairing");
  // No Solana session yet: pair, asking for Solana mainnet only.
  const b = box();
  const sol = session({ solana: { accounts: [`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:${keypair().address}`] } });
  live.session.getAll = () => [s];
  live.connect = async (opts) => { live.asked.push({ connect: opts }); return { uri: "wc:abc@2?symKey=<x>", approval: async () => sol }; };
  const paired = await W.connect({ projectId: "p", kind: "solana", loadScript, box: b });
  assert.equal(paired.session, sol);
  assert.deepEqual(JSON.parse(JSON.stringify(live.asked.at(-1).connect)), { optionalNamespaces: { solana: { chains: ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZ"], methods: ["solana_signTransaction"], events: [] } } });
  assert.equal(inits, 1, "one sign client per page");
  // An expired session is not used.
  live.session.getAll = () => [session({ eip155: { accounts: [`eip155:8453:${BASE_ADDR}`] } }, { expiry: 1 })];
  live.connect = async (opts) => { live.asked.push({ connect: opts }); return { uri: "wc:new", approval: async () => s }; };
  await W.connect({ projectId: "p", kind: "evm", loadScript, box: box() });
  assert.deepEqual(JSON.parse(JSON.stringify(live.asked.at(-1).connect.optionalNamespaces.eip155.chains)), ["eip155:8453"]);
});

test("wc-wallet pairing and links: escaped, and only links a wallet app could open", () => {
  const W = load();
  const html = W.pairing('wc:x"><script>alert(1)</script>', "evm");
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /href="wc:x&quot;&gt;&lt;script&gt;/);
  assert.match(html, /metamask\.app\.link\/wc\?uri=wc%3Ax/);
  assert.match(html, /<img class="qr" src="data:image\/png;base64,/);
  assert.doesNotMatch(W.pairing("wc:y", "solana"), /metamask/);
  assert.equal(W.safeLink("javascript:alert(1)"), "");
  assert.equal(W.safeLink("JavaScript:alert(1)"), "");
  assert.equal(W.safeLink("data:text/html,x"), "");
  assert.equal(W.safeLink("/relative"), "");
  assert.equal(W.safeLink("https://metamask.app.link"), "https://metamask.app.link");
  assert.equal(W.safeLink("trust://"), "trust://");
});

test("wc-wallet: one sign client per page, also for the Concordium app's flow; a failed start can be tried again", async () => {
  let inits = 0, fail = true;
  const made = { session: { getAll: () => [] } };
  const W = load();
  const loadScript = async () => ({ init: async () => { inits++; if (fail) throw new Error("relay down"); return made; } });
  await assert.rejects(W.client("p", loadScript), /relay down/);
  fail = false;
  const [a, b] = await Promise.all([W.client("p", loadScript), W.client("p", loadScript)]);
  assert.equal(a, made);
  assert.equal(b, made);
  assert.equal(inits, 2, "the failed start, then one client for both");
});
