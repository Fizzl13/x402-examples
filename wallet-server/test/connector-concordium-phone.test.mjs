// The approve page pays with the Concordium wallet app on a phone (WalletConnect, sign_and_send_sponsored_transaction):
// public/app/concordium.js writes the facilitator's sponsored transaction as the Java SDK's
// PartiallySignedSponsoredTransaction JSON the app reads. The fixture holds two transactions made by the facilitator's
// own preparePayment with throwaway keys (USDR and CCD). The layout (header bitmap, V1 header with the sponsor at the
// end, the signature map, the digest prefix) was matched against the Java SDK's test vector
// (PartiallySignedSponsoredTransactionTest, concordium-java-sdk) when this was written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";
import { ed25519 } from "@noble/curves/ed25519";

const fx = JSON.parse(readFileSync(new URL("./fixtures-concordium-phone.json", import.meta.url), "utf8"));
const window = {};
const ctx = vm.createContext({ window, TextEncoder, TextDecoder, Uint8Array, ArrayBuffer, DataView, BigInt, console, crypto: globalThis.crypto, setTimeout, clearTimeout, URL });
vm.runInContext(readFileSync(new URL("../public/app/concordium.js", import.meta.url), "utf8"), ctx);
const sdk = window.ConcordiumSdk;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function accountBytes(address) {
  let n = 0n;
  for (const c of address) n = n * 58n + BigInt(B58.indexOf(c));
  const hex = n.toString(16).padStart(74, "0"); // version byte + 32 bytes + 4 checksum bytes
  return hex.slice(2, 66);
}
const PREFIX = "00".repeat(31) + "01";

for (const kind of ["usdr", "ccd"]) {
  test(`phone format of a sponsored ${kind.toUpperCase()} transfer: header, payload and the sponsor's signature`, () => {
    const tx = sdk.Transaction.signableFromJSON(fx[kind]);
    const p = sdk.forPhone(tx);
    assert.deepEqual(Object.keys(p).sort(), ["header", "payload", "sponsorSignature"]);
    for (const v of Object.values(p)) assert.match(v, /^([0-9a-f]{2})+$/);
    // Bitmap 0x0001 (a sponsor), the sender, ..., the sponsor last.
    assert.equal(p.header.slice(0, 4), "0001");
    assert.equal(p.header.slice(4, 68), accountBytes(fx.buyer));
    assert.equal(p.header.slice(-64), accountBytes(fx.sponsor));
    assert.equal(p.header.length / 2, 2 + 32 + 8 + 8 + 4 + 8 + 32);
    // The payload size in the header is the payload's length.
    assert.equal(parseInt(p.header.slice(68 + 32, 68 + 40), 16), p.payload.length / 2);
    // Transfer with memo (22) or token update (27), to the seller.
    assert.equal(p.payload.slice(0, 2), kind === "ccd" ? "16" : "1b");
    if (kind === "ccd") assert.equal(p.payload.slice(2, 66), accountBytes(fx.seller));
    // One credential, one key, 64 bytes: and it is the sponsor's signature over exactly this header and payload.
    assert.equal(p.sponsorSignature.slice(0, 12), "010001000040");
    const digest = createHash("sha256").update(Buffer.from(PREFIX + p.header + p.payload, "hex")).digest();
    assert.ok(ed25519.verify(p.sponsorSignature.slice(12), digest, fx.sponsorKey));
  });
}

test("phone format: refuses a transaction without the sponsor's signature", () => {
  const tx = sdk.Transaction.signableFromJSON(fx.ccd);
  assert.throws(() => sdk.forPhone({ ...tx, signatures: { sender: {} } }), /sponsor/);
  assert.throws(() => sdk.forPhone({ ...tx, header: { ...tx.header, sponsor: undefined } }), /sponsor/);
});

test("the approve page checks the prepared transaction's memo is this purchase's receipt (CCD and a token alike)", () => {
  const rx = JSON.parse(readFileSync(new URL("./fixtures-concordium-receipt.json", import.meta.url), "utf8"));
  const html = readFileSync(new URL("../public/approve.html", import.meta.url), "utf8");
  const src = html.slice(html.indexOf("function transferProblem"), html.indexOf("// Two ways to the owner's Concordium wallet"));
  const short = (a) => `${String(a).slice(0, 6)}…`;
  const transferProblem = new Function("short", `${src}; return transferProblem;`)(short);
  for (const asset of ["CCD", "USDR"]) {
    const tx = sdk.Transaction.signableFromJSON(rx[asset].transaction);
    const expect = { payTo: rx.payTo, amount: "50000", asset, feePayer: rx.feePayer, memo: rx[asset].memo };
    assert.equal(transferProblem(sdk, tx, expect, rx.buyer), null, `${asset}: the memo is the receipt's`);
    assert.match(transferProblem(sdk, tx, { ...expect, memo: `x402r:${"0".repeat(64)}` }, rx.buyer), /memo isn't this purchase's receipt/, asset);
    assert.equal(transferProblem(sdk, tx, { ...expect, memo: undefined }, rx.buyer), null, `${asset}: no receipt asked (an older facilitator): not checked`);
  }
});
