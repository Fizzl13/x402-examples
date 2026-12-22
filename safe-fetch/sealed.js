// Sealed delivery (x402 extension "sealed-delivery", v1): the paid answer encrypted to a key only this process holds,
// with a post-quantum KEM, so proxies, gateways and logs on the way see only ciphertext, now and later.
// Spec: https://github.com/Fizzl13/x402-doctor/blob/master/docs/sealed-delivery.md
//
//   import { sealFetch } from "x402-safe-fetch/sealed";
//   const pay = wrapFetchWithPayment(sealFetch(), client);   // or createSafeFetch({ fetch: sealFetch(), ... })
//   const res = await pay("https://x402-doctor.fizzl.eu/api/v1/diagnose?url=...");
//   await res.json(); // the plain answer, opened here
//
// sealFetch is a fetch for under a paying client. To a request that carries a payment it adds a fresh public key; an
// answer sealed to it is opened and handed on as an ordinary Response. With require (the default) a 402 that doesn't
// offer sealed delivery is refused before anything is signed.
//
// createSealedRequest is the same by hand: for Fizzl Pay, which pays the seller for you and passes the sealed answer on.
//
// The seal doesn't say who answered: verify the seller's receipt inside the answer. An answer that says it was sealed to
// another key than yours (sealed_to, signed in that receipt) was read on the way, and is refused here.
//
// Needs @noble/post-quantum (0.7.1 or later) next to x402-safe-fetch. Keys live in memory only, one per payment.

import { ml_kem768_x25519 as xwing } from "@noble/post-quantum/hybrid.js";

export const EXTENSION = "sealed-delivery";
export const HEADER = "X-Sealed-Delivery";
export const MEDIA_TYPE = "application/x402-sealed+json";
const LABEL = "x402-sealed-delivery:v1";
const ALGORITHMS = { kem: "X-Wing", aead: "AES-256-GCM", kdf: "HKDF-SHA256" };
const ENC_BYTES = 1120;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_KEYS = 200; // payments whose answer has not come yet
const MAX_OFFERS = 500;
// The same fetch without the refusals, for calls safe-fetch makes for itself (index.js looks it up by this name).
const OPTIONAL = Symbol.for("x402-safe-fetch.sealing-optional");

/** code: unsupported (nothing was paid), not_sealed (.response is the plain answer), open_failed, key_swapped.
 *  .paid: true when a payment went with the request, so asking again may cost a second one; false when none did. */
export class SealedError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "SealedError";
    this.code = code;
    Object.assign(this, extra);
  }
}

const utf8 = (s) => new TextEncoder().encode(s);
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));

function toB64u(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64u(value, what, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new SealedError("open_failed", `${what} is not base64url`);
  let raw;
  try { raw = atob(value.replace(/-/g, "+").replace(/_/g, "/")); } catch { throw new SealedError("open_failed", `${what} is not base64url`); }
  const out = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  if (length !== undefined && out.length !== length) throw new SealedError("open_failed", `${what} must be ${length} bytes, got ${out.length}`);
  return out;
}

async function aesKey(sharedSecret) {
  const ikm = await crypto.subtle.importKey("raw", sharedSecret, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(`${LABEL} ${ALGORITHMS.aead}`) }, ikm, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
}

// Opens { sealed: {...} } for one request and payment: { type, bytes }.
async function openEnvelope(body, secretKey, { method, target, paymentSha256 }) {
  const s = body?.sealed;
  if (!s || s.v !== 1 || s.kem !== ALGORITHMS.kem || s.aead !== ALGORITHMS.aead || s.kdf !== ALGORITHMS.kdf) throw new SealedError("open_failed", "not a sealed-delivery v1 answer (X-Wing, AES-256-GCM, HKDF-SHA256)");
  const enc = fromB64u(s.enc, "enc", ENC_BYTES);
  const nonce = fromB64u(s.nonce, "nonce", NONCE_BYTES);
  const ct = fromB64u(s.ct, "ct");
  if (ct.length < TAG_BYTES) throw new SealedError("open_failed", "ct is shorter than the tag");
  const additionalData = utf8(`${LABEL}\n${method.toUpperCase()}\n${target}\n${paymentSha256}`);
  try {
    const key = await aesKey(xwing.decapsulate(enc, secretKey));
    return { type: typeof s.type === "string" ? s.type : "application/json", bytes: new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData, tagLength: 128 }, key, ct)) };
  } catch {
    throw new SealedError("open_failed", "the sealed answer doesn't open: another key, another request or payment, or changed bytes");
  }
}

// The first of these requests the answer opens for.
async function openFirst(body, secretKey, requests) {
  let failed;
  for (const request of requests) {
    try { return await openEnvelope(body, secretKey, request); } catch (err) { failed = err; }
  }
  throw failed;
}
// What the seller may have been asked, where fetch doesn't say: a redirect can turn the call into a GET (a POST by a 302
// or 303, any method by a 303), and a query that is only "?" is sent by some (Node 24) and dropped by others (Node 22).
const methodsOf = (method, redirected) => (redirected && method.toUpperCase() !== "GET" ? [method, "GET"] : [method]);
function targetsOf(url) {
  const u = new URL(url);
  u.hash = "";
  const target = u.pathname + u.search;
  return !u.search && u.href.endsWith("?") ? [`${target}?`, target] : [target];
}

const parsed = (bytes) => { try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return undefined; } };
function checkSealedTo(answer, sealedTo) {
  if (answer && typeof answer === "object" && answer.sealed_to !== undefined && answer.sealed_to !== sealedTo) {
    throw new SealedError("key_swapped", "the seller sealed this answer to another key than yours: it was read on the way");
  }
}

/**
 * One purchase by hand: a fresh key, the header to send, and open() for the answer.
 * Through Fizzl Pay: `await sealed.open(out.answer, out.sealed_for)`.
 */
export async function createSealedRequest({ seed } = {}) {
  const { publicKey, secretKey } = seed ? xwing.keygen(seed) : xwing.keygen();
  const sealedTo = await sha256(publicKey);
  return {
    headers: { [HEADER]: toB64u(publicKey) },
    sealedTo,
    // target: path and query as sent. paymentHeader: the PAYMENT-SIGNATURE value sent (none: paid another way), or
    // payment_sha256, its hash. redirected: the call was redirected.
    async open(body, { method = "GET", target, paymentHeader, payment_sha256: hash, redirected = false } = {}) {
      if (typeof target !== "string") throw new TypeError("target is required: the path and query as sent");
      const paymentSha256 = hash ?? (paymentHeader ? await sha256(utf8(paymentHeader)) : "-");
      const { type, bytes } = await openFirst(body, secretKey, methodsOf(method, redirected).map((m) => ({ method: m, target, paymentSha256 })));
      const answer = parsed(bytes);
      checkSealedTo(answer, sealedTo);
      return answer === undefined || !/json/i.test(type) ? new TextDecoder().decode(bytes) : answer;
    },
  };
}

function decodeHeader(value) {
  try { return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))); } catch { return null; }
}

/** Whether a 402 offers sealed delivery in the version and algorithms this file opens. */
export function offersSealing(challenge) {
  const info = challenge?.extensions?.[EXTENSION]?.info;
  return Boolean(info) && info.version === 1 && info.kem === ALGORITHMS.kem && info.aead === ALGORITHMS.aead && info.kdf === ALGORITHMS.kdf && String(info.header ?? "").toLowerCase() === HEADER.toLowerCase();
}

async function offerOf(res) {
  const header = res.headers.get("payment-required");
  if (header) return offersSealing(decodeHeader(header));
  return offersSealing(await res.clone().json().catch(() => null));
}

/**
 * A fetch that seals: give it to the x402 client that pays.
 * @param {typeof fetch} [baseFetch]
 * @param {{ require?: boolean | ((url: string) => boolean) }} [options] require: refuse to pay a seller that doesn't
 *   offer sealed delivery (default true); false pays it and hands on the plain answer; a function decides per URL
 */
export function sealFetch(baseFetch = globalThis.fetch, { require: needed = true } = {}) {
  const offers = new Map(); // "METHOD url" -> whether its last 402 offered sealing
  const keys = new Map(); // payment id or header -> { secretKey, header, sealedTo, payments: Set of header hashes }
  const put = (map, key, value, max) => { map.delete(key); map.set(key, value); if (map.size > max) map.delete(map.keys().next().value); };
  const always = (url) => (typeof needed === "function" ? Boolean(needed(url)) : needed);
  // The URL as fetch sends it, whatever way it was written: the unpaid request comes with the caller's text, the paid one
  // often as a Request with the URL already rewritten ("New York" -> "New%20York").
  const sentAs = (url) => { try { const u = new URL(url, globalThis.location?.href); u.hash = ""; return u.href; } catch { return null; } };
  const refusal = (url) => new SealedError("unsupported", `${new URL(url).host} doesn't offer sealed delivery for this endpoint, so it was not paid. Use sealFetch(fetch, { require: false }) to pay it and get the plain answer.`, { paid: false });

  // One key per purchase: a retry after a lost answer (the same payment, or the same payment-identifier) must send the
  // same key, and its answer is sealed for the payment that was settled, which can be an earlier one.
  async function keyFor(payment) {
    const id = decodeHeader(payment)?.extensions?.["payment-identifier"]?.info?.id;
    const name = typeof id === "string" && id ? `id ${id}` : payment;
    let k = keys.get(name);
    if (!k) {
      const { publicKey, secretKey } = xwing.keygen();
      k = { name, secretKey, header: toB64u(publicKey), sealedTo: await sha256(publicKey), payments: new Set() };
      if (keys.has(name)) k = keys.get(name); // another request for this purchase was quicker
    }
    put(keys, name, k, MAX_KEYS);
    k.payments.add(await sha256(utf8(payment)));
    return k;
  }

  const sealing = (isNeeded) => async function sealingFetch(input, init) {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const url = sentAs(isRequest ? input.url : String(input));
    if (!url) return baseFetch(input, init); // not a URL: fetch says so
    const method = String(init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined));
    const payment = headers.get("payment-signature") || headers.get("x-payment");
    const name = `${method} ${url}`;
    if (!payment) {
      const res = await baseFetch(input, init);
      if (res.status !== 402) return res;
      const offered = await offerOf(res);
      put(offers, name, offered, MAX_OFFERS);
      if (!offered && isNeeded(url)) throw refusal(url); // here, before the client signs anything
      return res;
    }
    // Offered: says the 402 this payment was made for (x402 v2 repeats its extensions in the payment), else the last 402
    // seen here.
    if (!offersSealing(decodeHeader(payment)) && !offers.get(name)) {
      if (isNeeded(url)) throw refusal(url); // signed, but not sent
      return baseFetch(input, init);
    }
    const k = await keyFor(payment);
    headers.set(HEADER, k.header);
    const res = await baseFetch(input, { ...init, headers });
    if (!res.ok) {
      if (res.status === 402) put(offers, name, await offerOf(res), MAX_OFFERS);
      return res;
    }
    if (method === "HEAD" || res.status === 204 || res.status === 205) return res; // no content: nothing to seal
    // An answer that can't be handed on still says where a redirect ended: that URL was paid for as well.
    const paid = { paid: true, ...(res.redirected && res.url ? { redirectedTo: res.url } : {}) };
    if (String(res.headers.get("content-type")).split(";")[0].trim().toLowerCase() !== MEDIA_TYPE) {
      if (isNeeded(url)) throw new SealedError("not_sealed", `${new URL(url).host} offers sealed delivery but answered unsealed; the answer is in error.response`, { response: res, ...paid });
      return res;
    }
    // A connection that breaks here, or an abort, throws as it does for any fetch: the answer is lost, and the same payment
    // can ask for it again.
    const body = parsed(new Uint8Array(await res.arrayBuffer()));
    let opened;
    try {
      const requests = [];
      for (const paymentSha256 of [...k.payments].reverse()) {
        for (const m of methodsOf(method, res.redirected)) for (const target of targetsOf(res.redirected && res.url ? res.url : url)) requests.push({ method: m, target, paymentSha256 });
      }
      opened = await openFirst(body, k.secretKey, requests);
      checkSealedTo(parsed(opened.bytes), k.sealedTo); // whatever type the envelope says: the seal doesn't cover it
    } catch (err) {
      throw Object.assign(err, paid);
    }
    keys.delete(k.name);
    const out = new Headers(res.headers);
    out.delete("content-length");
    out.delete("content-encoding");
    try { out.set("content-type", opened.type); } catch { out.set("content-type", "application/octet-stream"); } // no type a header can hold
    const answer = new Response(opened.bytes, { status: res.status, statusText: res.statusText, headers: out });
    Object.defineProperties(answer, { url: { value: res.url || url }, redirected: { value: res.redirected } });
    return answer;
  };
  return Object.defineProperty(sealing(always), OPTIONAL, { value: sealing(() => false) });
}
