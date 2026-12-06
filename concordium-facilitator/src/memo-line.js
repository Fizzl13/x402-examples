// Readable memos (5 Dec 2026, Frits: "Fizzl Pay in tekst zichtbaarder maken als er een transactie wordt gedaan"). A CCD
// transfer's memo used to be the receipt fingerprint alone, CBOR-wrapped as a PLT memo is (tag 24 around a byte
// string), and explorers and wallets showed it as hex. Now a CCD memo is one plain CBOR text string holding a small
// JSON object. CCDScan decodes the CBOR text and its site shows it only when the text parses as a JSON object (a plain
// line showed as "(unrecognized CBOR format: ...)", 6 Dec 2026), so:
//   {"Fizzl Pay":"x402 payment","fee":"paid by Fizzl","receipt":"x402r:<sha256>"}
//   {"Refund from Fizzl":"the paid call brought nothing back","receipt":"x402refund:<sha256>"}
// The fingerprint stays in it whole, so a receipt still proves the payment. Every reader takes the fingerprint out of
// the text (memoToken), so old memos (the fingerprint alone) and new ones read the same. Token (PLT) transfers carry the
// same line since 6 Dec 2026 (the first VCHF payment showed only the fingerprint): CborMemo.fromString wraps it as the
// protocol wants, and the text inside is the same JSON object.
//
// The line is built from fixed words and the fingerprint only, never from text in a request, so nobody can write their
// own words into a memo that our sponsor signs.

export const TOKEN_RE = /x402(?:refund|r)?:[0-9a-f]{64}/;
// The fingerprint in a memo's text, or the text itself when it holds none.
export const memoToken = (text) => (typeof text === 'string' ? (text.match(TOKEN_RE) || [text])[0] : text);

// The service that took the payment, from the paid resource's URL: Fizzl Pay (buy.fizzl.eu) and Fizzl Checkout (a pay
// link, /c/… on a facilitator) by name. What was bought is never in the line: the chain shows the service and the
// fingerprint, not the endpoint or the item (the receipt, kept by the buyer, names it).
function serviceOf(resource) {
  try {
    const u = new URL(String(resource));
    if (u.hostname === 'buy.fizzl.eu') return ['Fizzl Pay', 'x402 payment'];
    if (/(^|\.)fizzl\.eu$/.test(u.hostname) && u.pathname.startsWith('/c/')) return ['Fizzl Checkout', 'payment'];
  } catch { /* no resource */ }
  return ['x402 payment', 'through Fizzl'];
}

// The memo text for a payment with this fingerprint, for the paid resource's URL (or null): a compact JSON object.
export const paymentLine = (token, resource) => {
  const [name, what] = serviceOf(resource);
  return JSON.stringify({ [name]: what, fee: 'paid by Fizzl', receipt: token });
};

export const refundLine = (token) => JSON.stringify({ 'Refund from Fizzl': 'the paid call brought nothing back', receipt: token });

// One CBOR text string (major type 3): what explorers and wallets decode and show as text.
export function cborText(text) {
  const b = Buffer.from(String(text), 'utf8');
  if (b.length > 255) throw new Error('memo text too long');
  const head = b.length < 24 ? Buffer.from([0x60 | b.length]) : Buffer.from([0x78, b.length]);
  return Buffer.concat([head, b]);
}

// The text of a plain CBOR text string, or null when the bytes are something else.
export function plainCborText(bytes) {
  const b = Buffer.from(bytes);
  if (!b.length || b[0] >> 5 !== 3) return null;
  const info = b[0] & 31;
  const [len, at] = info < 24 ? [info, 1] : info === 24 && b.length > 1 ? [b[1], 2] : info === 25 && b.length > 2 ? [b.readUInt16BE(1), 3] : [-1, 0];
  if (len < 0 || b.length !== at + len) return null;
  return b.subarray(at).toString('utf8');
}
