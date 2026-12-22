// /demo/paid-dropped (testnet only): a demo seller that loses its answer on purpose. It settles the payment, keeps the
// answer, and drops the connection before sending anything; the same payment with the same payment-identifier then gets
// the kept answer, and nothing is settled twice. For buyers that want to test what their client does when the answer
// is lost after the money moved (22 Dec 2026, for the joint test with Agent OS).
//
// The id (x402's payment-identifier extension) is what shows that a retry comes from the buyer: a transaction hash is
// public on chain. So a payment without a usable id is refused before anything is settled.
import { createHash } from 'node:crypto';

export const PAYMENT_IDENTIFIER = 'payment-identifier';
export const DROPPED_PATH = '/demo/paid-dropped';
const ID_RE = /^[a-zA-Z0-9_-]{16,128}$/;

// What the 402 declares, as declarePaymentIdentifierExtension(true) of @x402/extensions gives it.
export const DROPPED_EXTENSIONS = {
  [PAYMENT_IDENTIFIER]: {
    info: { required: true },
    schema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { required: { type: 'boolean' }, id: { type: 'string', minLength: 16, maxLength: 128, pattern: '^[a-zA-Z0-9_-]+$' } },
      required: ['required'],
    },
  },
};

export function paymentIdOf(paymentPayload) {
  const id = paymentPayload?.extensions?.[PAYMENT_IDENTIFIER]?.info?.id;
  return typeof id === 'string' && ID_RE.test(id) ? id : null;
}

// take(id, payload, settle): settle() resolves to { status, headers, body } and runs once per id and payment.
// Resolves to { answer, first }: first is true for the request that settled it. An answer that is not a 200 is not kept.
export function createDroppedAnswers({ keepMs = 60 * 60 * 1000, max = 500, now = () => Date.now() } = {}) {
  const kept = new Map(); // key -> { until, answer: a promise }, oldest first
  return {
    size: () => kept.size,
    async take(id, payload, settle) {
      const key = createHash('sha256').update(JSON.stringify([id, payload])).digest('hex');
      const had = kept.get(key);
      if (had && had.until > now()) return { answer: await had.answer, first: false };
      const entry = { until: now() + keepMs, answer: Promise.resolve().then(settle) };
      kept.delete(key);
      kept.set(key, entry);
      while (kept.size > max) kept.delete(kept.keys().next().value);
      const drop = () => { if (kept.get(key) === entry) kept.delete(key); };
      try {
        const answer = await entry.answer;
        if (answer.status !== 200) drop();
        return { answer, first: true };
      } catch (err) { drop(); throw err; }
    },
  };
}
