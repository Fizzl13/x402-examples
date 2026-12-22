// Sealed delivery (sealed.js): the published v1 vector, and sealFetch under a real x402 client against a seller that
// seals as x402 Doctor does (docs/sealed-delivery.md in Fizzl13/x402-doctor). Offline: nothing settles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { createSafeFetch } from "../index.js";
import { createSealedRequest, sealFetch, offersSealing, SealedError, HEADER, MEDIA_TYPE } from "../sealed.js";

const vector = JSON.parse(readFileSync(new URL("./fixtures/sealed-delivery-v1.json", import.meta.url)));
const sha = (v) => createHash("sha256").update(v).digest("hex");
const URL_ = "https://seller.example/api/data?q=New%20York";
const TARGET = "/api/data?q=New%20York";
const OFFER = { "sealed-delivery": { info: { version: 1, kem: "X-Wing", aead: "AES-256-GCM", kdf: "HKDF-SHA256", header: HEADER } } };

function seal(text, key, { method = "GET", target = TARGET, pay }, type = "application/json") {
  const { cipherText, sharedSecret } = xwing.encapsulate(new Uint8Array(Buffer.from(key, "base64url")));
  const aes = Buffer.from(hkdfSync("sha256", sharedSecret, Buffer.alloc(0), "x402-sealed-delivery:v1 AES-256-GCM", 32));
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", aes, nonce);
  c.setAAD(Buffer.from(`x402-sealed-delivery:v1\n${method}\n${target}\n${pay}`));
  const ct = Buffer.concat([c.update(text), c.final(), c.getAuthTag()]);
  const b = (x) => Buffer.from(x).toString("base64url");
  return { sealed: { v: 1, kem: "X-Wing", aead: "AES-256-GCM", kdf: "HKDF-SHA256", type, enc: b(cipherText), nonce: b(nonce), ct: b(ct) } };
}

// state: { offers, plain, answer, type, empty, drop, breaks, settledFor, sealedAs, moved, calls }
function seller(state) {
  state.calls = [];
  return async (input, init) => {
    const req = new Request(input, init);
    const pay = req.headers.get("payment-signature");
    const key = req.headers.get(HEADER);
    state.calls.push({ paid: Boolean(pay), key, pay, body: req.method === "POST" ? await req.clone().text() : null });
    if (!pay) {
      const challenge = { x402Version: 2, resource: { url: req.url }, accepts: [{ scheme: "exact", network: "eip155:8453", amount: "1000", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }], ...(state.offers === false ? {} : { extensions: OFFER }) };
      return new Response("{}", { status: 402, headers: { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") } });
    }
    if (state.empty || req.method === "HEAD") return new Response(null, { status: state.empty ?? 200 });
    if (state.drop) { state.drop -= 1; throw new TypeError("fetch failed"); }
    const answer = { answer: 42, sealed_to: key ? sha(Buffer.from(key, "base64url")) : undefined, ...state.answer };
    const moved = (res) => (state.moved ? Object.defineProperties(res, { url: { value: state.moved }, redirected: { value: true } }) : res);
    if (!key || state.plain) return moved(new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } }));
    const body = seal(JSON.stringify(answer), key, { method: req.method, pay: sha(state.settledFor ?? pay), ...state.sealedAs }, state.type);
    const headers = { "content-type": MEDIA_TYPE, "payment-response": "abc" };
    if (state.breaks) { // the connection drops halfway the answer
      state.breaks -= 1;
      return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from(JSON.stringify(body).slice(0, 100))); }, pull(c) { c.error(new TypeError("terminated")); } }), { headers });
    }
    return moved(new Response(JSON.stringify(body), { headers }));
  };
}
const paying = (fetch) => {
  const client = new x402Client();
  client.register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey())));
  return wrapFetchWithPayment(fetch, client);
};
const code = (c) => (e) => e instanceof SealedError && e.code === c;

test("the published v1 vector opens to its plaintext, and to nothing for another request or payment", async () => {
  const buyer = await createSealedRequest({ seed: new Uint8Array(Buffer.from(vector.keygenSeed, "hex")) });
  assert.equal(buyer.headers[HEADER], vector.publicKey);
  const { method, target, paymentHeader } = vector.request;
  assert.deepEqual(await buyer.open({ sealed: vector.sealed }, { method, target, paymentHeader }), JSON.parse(vector.plaintext));
  assert.deepEqual(await buyer.open({ sealed: vector.sealed }, { method, target, payment_sha256: sha(paymentHeader) }), JSON.parse(vector.plaintext));
  for (const other of [{ target: "/other" }, { method: "POST" }, { paymentHeader: "abc" }, { paymentHeader: undefined }]) {
    await assert.rejects(buyer.open({ sealed: vector.sealed }, { method, target, paymentHeader, ...other }), code("open_failed"));
  }
  for (const change of [{ v: 2 }, { kem: "ML-KEM-768" }, { enc: "AAAA" }, { nonce: "+" }, { ct: "AAAA" }, { ct: 5 }]) {
    await assert.rejects(buyer.open({ sealed: { ...vector.sealed, ...change } }, { method, target, paymentHeader }), code("open_failed"), JSON.stringify(change));
  }
  await assert.rejects(buyer.open(null, { target }), code("open_failed"));
});

test("sealFetch under an x402 client: sends a key only with the payment, and hands on the opened answer", async () => {
  const state = {};
  const pay = paying(sealFetch(seller(state)));
  const res = await pay(URL_);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.equal(res.headers.get("payment-response"), "abc");
  assert.equal(res.url, URL_);
  assert.equal((await res.json()).answer, 42);
  assert.deepEqual(state.calls.map((c) => [c.paid, Boolean(c.key)]), [[false, false], [true, true]]);
  await pay(URL_, { method: "POST", body: '{"a":1}', headers: { "content-type": "application/json" } }).then((r) => r.json());
  assert.equal(state.calls[3].body, '{"a":1}', "the body goes along");
  assert.notEqual(state.calls[1].key, state.calls[3].key, "a fresh key for every purchase");
});

test("a seller that doesn't offer it is not paid, unless you allow that", async () => {
  const state = { offers: false };
  await assert.rejects(paying(sealFetch(seller(state)))(URL_), code("unsupported"));
  assert.deepEqual(state.calls.map((c) => c.paid), [false]);
  const res = await paying(sealFetch(seller(state), { require: false }))(URL_);
  assert.equal((await res.json()).answer, 42);
  assert.equal(state.calls.at(-1).key, null);
  await assert.rejects(paying(sealFetch(seller(state), { require: (u) => u.startsWith("https://seller.example/") }))(URL_), code("unsupported"));
  assert.equal((await paying(sealFetch(seller(state), { require: () => false }))(URL_)).status, 200);
});

test("paid but answered unsealed: an error that still has the answer; without require just the answer", async () => {
  const state = { plain: true };
  const err = await paying(sealFetch(seller(state)))(URL_).catch((e) => e);
  assert.equal(err.code, "not_sealed");
  assert.equal((await err.response.json()).answer, 42);
  assert.equal((await (await paying(sealFetch(seller(state), { require: false }))(URL_)).json()).answer, 42);
});

test("a key swapped on the way shows: the signed answer names another key", async () => {
  // The envelope's type isn't covered by the seal, so whoever swapped the key can write anything there.
  for (const type of ["application/json", "text/plain", "application/octet-stream", "a\nb"]) {
    await assert.rejects(paying(sealFetch(seller({ type, answer: { sealed_to: sha("another key") } })))(URL_), code("key_swapped"), type);
  }
});

test("a type no header can hold: the answer is handed on all the same", async () => {
  const res = await paying(sealFetch(seller({ type: "a\nb" })))(URL_);
  assert.deepEqual([res.headers.get("content-type"), (await res.json()).answer], ["application/octet-stream", 42]);
});

test("a lost answer: the same payment again sends the same key; a new payment for the same purchase opens an earlier one's answer", async () => {
  const state = { drop: 1 };
  const base = seller(state);
  const fetch = sealFetch(base);
  const id = (nonce) => Buffer.from(JSON.stringify({ x402Version: 2, nonce, extensions: { "payment-identifier": { info: { id: "pay_1234567890abcdef" } } } })).toString("base64");
  const send = (p) => fetch(URL_, { headers: { "payment-signature": p } });
  await fetch(URL_);
  await assert.rejects(send(id(1)), /fetch failed/);
  assert.equal((await (await send(id(1))).json()).answer, 42);
  assert.equal(state.calls[1].key, state.calls[2].key);
  state.drop = 1;
  await assert.rejects(send(id(2)), /fetch failed/);
  state.settledFor = id(2); // the seller settled the first one, and gives its answer again
  assert.equal((await (await send(id(3))).json()).answer, 42);
  assert.equal(state.calls[3].key, state.calls[4].key);
});

test("offersSealing: only this version and these algorithms", () => {
  assert.equal(offersSealing({ extensions: OFFER }), true);
  const info = OFFER["sealed-delivery"].info;
  for (const change of [{ version: 2 }, { kem: "none" }, { aead: "x" }, { kdf: "x" }, { header: "X-Other" }]) assert.equal(offersSealing({ extensions: { "sealed-delivery": { info: { ...info, ...change } } } }), false);
  for (const c of [null, {}, { extensions: { "sealed-delivery": true } }]) assert.equal(offersSealing(c), false);
});

test("a URL written another way than fetch sends it is the same endpoint", async () => {
  for (const url of ["https://seller.example/api/data?q=New York", "https://SELLER.example/api/data?q=New%20York#top", "https://seller.example:443/api/../api/data?q=New York"]) {
    for (const require of [true, false]) {
      const state = {};
      assert.equal((await (await paying(sealFetch(seller(state), { require }))(url)).json()).answer, 42, url);
      assert.ok(state.calls[1].key, `${url}: a key went along, also without require`);
    }
  }
  const state = {};
  const safe = createSafeFetch({ register: (c) => c.register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))), trusted: ["seller.example"], fetch: sealFetch(seller(state)) });
  assert.equal((await (await safe("https://seller.example/api/data?q=New York")).json()).answer, 42);
  await assert.rejects(sealFetch()("not a url"), TypeError);
});

test("whether sealing was offered is what the paid 402 said, not a later one", async () => {
  const state = { offers: false };
  const fetch = sealFetch(seller(state), { require: false });
  await fetch(URL_); // another call for this URL saw a 402 without the offer
  const pay = Buffer.from(JSON.stringify({ x402Version: 2, extensions: OFFER })).toString("base64");
  assert.equal((await (await fetch(URL_, { headers: { "payment-signature": pay } })).json()).answer, 42);
  assert.ok(state.calls[1].key);
});

test("refused in the paying step: nothing was sent, so nothing is counted and nothing is blocked", async () => {
  const state = {};
  const fetch = sealFetch(seller(state));
  const payment = Buffer.from(JSON.stringify({ x402Version: 2 })).toString("base64"); // names no extensions
  const safe = createSafeFetch({ register: () => {}, trusted: ["seller.example"], maxTotalUsd: 1, fetch, createPayingFetch: (_cap, over) => async (url, init) => {
    state.offers = false;
    await fetch(url).catch(() => {});
    state.offers = true;
    return over(url, { ...init, headers: { "payment-signature": payment } });
  } });
  for (let i = 0; i < 2; i++) await assert.rejects(safe(URL_), (e) => e.code === "unsupported" && e.paid === false);
  assert.equal(state.calls.some((c) => c.paid), false);
  assert.equal(safe.spent().totalUsd, 0);
});

test('a query that is only "?", and a POST that was redirected: opens for what the seller saw', async () => {
  for (const target of ["/api/data?", "/api/data"]) { // Node 24 sends the "?", Node 22 doesn't
    const res = await paying(sealFetch(seller({ sealedAs: { target } })))("https://seller.example/api/data?");
    assert.equal((await res.json()).answer, 42, target);
  }
  for (const method of ["GET", "POST"]) { // after a 303, after a 307
    const state = { sealedAs: { method, target: "/new" }, moved: "https://seller.example/new" };
    const res = await paying(sealFetch(seller(state)))(URL_, { method: "POST", body: "{}" });
    assert.equal((await res.json()).answer, 42, method);
    assert.equal(res.url, "https://seller.example/new");
    const buyer = await createSealedRequest();
    const body = seal('{"a":1}', buyer.headers[HEADER], { method, target: "/new", pay: "ab" });
    assert.deepEqual(await buyer.open(body, { method: "POST", target: "/new", payment_sha256: "ab", redirected: true }), { a: 1 });
    if (method === "GET") await assert.rejects(buyer.open(body, { method: "POST", target: "/new", payment_sha256: "ab" }), code("open_failed"));
  }
});

test("a PUT that a 303 turned into a GET opens too", async () => {
  const state = { sealedAs: { method: "GET", target: "/new" }, moved: "https://seller.example/new" };
  assert.equal((await (await paying(sealFetch(seller(state)))(URL_, { method: "PUT", body: "{}" })).json()).answer, 42);
});

const safeOver = (fetch, more = {}) => createSafeFetch({ register: (c) => c.register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))), trusted: ["seller.example"], maxTotalUsd: 1, fetch, ...more });

test("a sealed answer that is an error report, or says 'not ready yet', is not paid again", async () => {
  for (const answer of [{ answer: undefined, error: "upstream down" }, { answer: undefined, status: "queued", message: "Request it again in a few seconds" }]) {
    const state = { answer };
    const safe = safeOver(sealFetch(seller(state)));
    assert.equal((await (await safe(URL_)).json()).sealed_to?.length, 64);
    await assert.rejects(safe(URL_), (e) => e.code === "paid_no_delivery");
    assert.deepEqual([state.calls.filter((c) => c.paid).length, safe.spent().totalUsd], [1, 0.001]);
  }
});

test("an opened answer still says it was redirected: the URL it ended at isn't paid for the same purchase", async () => {
  const state = { answer: { answer: undefined, error: "upstream down" }, sealedAs: { target: "/new" }, moved: "https://seller.example/new" };
  const safe = safeOver(sealFetch(seller(state)));
  assert.equal((await safe(URL_)).status, 200);
  await assert.rejects(safe("https://seller.example/new"), (e) => e.code === "paid_no_delivery");
  assert.equal(state.calls.filter((c) => c.paid).length, 1);
});

test("an answer that can't be handed on blocks the URL a redirect ended at too", async () => {
  for (const [state, error] of [[{ plain: true }, "not_sealed"], [{ sealedAs: { target: "/other" } }, "open_failed"]]) {
    state.moved = "https://seller.example/new";
    const safe = safeOver(sealFetch(seller(state)));
    await assert.rejects(safe(URL_), code(error));
    await assert.rejects(safe("https://seller.example/new"), (e) => e.code === "paid_no_delivery");
    assert.deepEqual([state.calls.filter((c) => c.paid).length, safe.spent().totalUsd], [1, 0.001]);
  }
});

test("no diagnosis is bought for an answer that doesn't open, and a preflight that doesn't open pays no seller", async () => {
  const state = { sealedAs: { target: "/other" } };
  const doctor = {};
  const [sells, checks] = [seller(state), seller(doctor)];
  const fetch = sealFetch((input, init) => (new URL(input.url ?? input).host === "x402-doctor.fizzl.eu" ? checks : sells)(input, init));
  await assert.rejects(safeOver(fetch, { diagnoseOnFailure: true })(URL_), code("open_failed"));
  assert.equal(doctor.calls.length, 0);
  Object.assign(doctor, { sealedAs: { target: "/other" } });
  state.calls.length = 0;
  const err = await safeOver(fetch, { trusted: [] })(URL_).catch((e) => e);
  assert.deepEqual([err.code, err.cause?.code, err.paid], ["preflight_failed", "open_failed", undefined]);
  assert.match(err.message, /the endpoint was not paid/);
  assert.equal(state.calls.some((c) => c.paid), false);
});

test("the first answer is lost, the second comes unsealed: you still get it", async () => {
  const state = { drop: 1, plain: true };
  const safe = safeOver(sealFetch(seller(state)));
  const err = await safe(URL_).catch((e) => e);
  assert.deepEqual([err.code, err.paid, (await err.response.json()).answer], ["not_sealed", true, 42]);
  const paid = state.calls.filter((c) => c.paid);
  assert.deepEqual([paid.length, paid[0].pay === paid[1].pay, safe.spent().totalUsd], [2, true, 0.001]);
  await assert.rejects(safe(URL_), (e) => e.code === "paid_no_delivery");
});

test("an answer without a body has nothing to seal", async () => {
  assert.equal((await paying(sealFetch(seller({ empty: 204 })))(URL_, { method: "POST", body: "{}" })).status, 204);
  assert.equal((await paying(sealFetch(seller({})))(URL_, { method: "HEAD" })).status, 200);
});

test("the connection breaks halfway the sealed answer: a lost answer, asked for again with the same payment", async () => {
  const state = { breaks: 1 };
  await assert.rejects(paying(sealFetch(seller(state)))(URL_), (e) => !(e instanceof SealedError) && /terminated/.test(e.message));
  state.breaks = 1;
  const safe = createSafeFetch({ register: (c) => c.register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))), trusted: ["seller.example"], maxTotalUsd: 1, fetch: sealFetch(seller(state)) });
  assert.equal((await (await safe(URL_)).json()).answer, 42);
  const paid = state.calls.filter((c) => c.paid);
  assert.deepEqual([paid.length, paid[0].pay === paid[1].pay, paid[0].key === paid[1].key, safe.spent().totalUsd], [2, true, true, 0.001]);
});

test('checkAnswers "paid" still works over sealFetch: presign-guard offers no sealing, and is asked all the same', async () => {
  const state = {};
  const guard = { offers: false, answer: { verdict: "red", reasons: [] } };
  const [sells, checks] = [seller(state), seller(guard)];
  const fetch = sealFetch((input, init) => (new URL(input.url ?? input).host === "presign-guard.fizzl.eu" ? checks : sells)(input, init));
  const safe = createSafeFetch({ register: (c) => c.register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))), trusted: ["seller.example"], checkAnswers: "paid", fetch });
  await assert.rejects(safe(URL_), (e) => e.code === "answer_injection");
  assert.ok(state.calls[1].key, "the answer itself came sealed");
  assert.deepEqual(guard.calls.map((c) => c.paid), [false, true]);
  // an answer that came in the clear is read too, and held back or marked
  state.plain = true;
  await assert.rejects(safe("https://seller.example/plain"), (e) => e.code === "answer_injection" && e.cause?.code === "not_sealed");
  guard.answer = { verdict: "green", reasons: [] };
  const err = await safe("https://seller.example/plain2").catch((e) => e);
  assert.deepEqual([err.code, err.response.headers.get("x-answer-check")], ["not_sealed", "green"]);
  // the endpoint you ask for is still refused when it offers no sealing
  state.offers = false;
  await assert.rejects(safe("https://seller.example/other"), code("unsupported"));
});

test("as the fetch of createSafeFetch: opened answers, nothing paid without sealing, and an unsealed answer is paid once", async () => {
  const state = {};
  const safe = (fetch) => createSafeFetch({ register: (c) => c.register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(generatePrivateKey()))), trusted: ["seller.example"], maxTotalUsd: 1, fetch });
  const ok = safe(sealFetch(seller(state)));
  assert.equal((await (await ok(URL_)).json()).answer, 42);
  assert.equal(ok.spent().totalUsd, 0.001);

  const none = safe(sealFetch(seller(Object.assign(state, { offers: false }))));
  await assert.rejects(none(URL_), code("unsupported"));
  assert.equal(state.calls.some((c) => c.paid), false);
  assert.equal(none.spent().totalUsd, 0);

  const plain = safe(sealFetch(seller(Object.assign(state, { offers: true, plain: true }))));
  const err = await plain(URL_).catch((e) => e);
  assert.deepEqual([err.code, err.paid, (await err.response.json()).answer], ["not_sealed", true, 42]);
  assert.equal(state.calls.filter((c) => c.paid).length, 1, "the same payment is not sent again");
  assert.equal(plain.spent().totalUsd, 0.001, "it stays counted");
  await assert.rejects(plain(URL_), (e) => e.code === "paid_no_delivery");
  assert.equal(state.calls.filter((c) => c.paid).length, 1);
});
