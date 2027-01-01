// /demo/paid-dropped (testnet only): a demo seller that loses its answer on purpose. It settles the payment, keeps the
// answer, and drops the connection before sending anything; the same payment with the same payment-identifier then gets
// the kept answer (from two seconds after the drop), and nothing is settled twice. For buyers that want to test what
// their client does when the answer is lost after the money moved (22 Dec 2026, for the joint test with Agent OS).
//
// The id (x402's payment-identifier extension) is what shows that a retry comes from the buyer: a transaction hash is
// public on chain. So a payment without a usable id is refused before anything is settled.
//
// An id belongs to one payment. Another payment under the same id is refused with a 409 before this seller settles it: a
// client that signs again for its retry would otherwise pay twice. The extension's specification has the 409 for "same
// id, different payload"; its Request Binding would also allow the kept answer for a new payment on the same terms. Not
// here: the id alone must not be enough to get somebody's answer.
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

// take(id, payment, settle): `payment` is what tells one payment from another (paymentOf in app.js). settle() resolves to
// { status, ... }, and isn't run for an id whose payment settled. Resolves to { conflict: true } when the id belongs to
// another payment, else to { answer, drop }.
//
// An id belongs to a payment while that is settling, once it settled, and also when settling it threw: the transaction
// may have been sent all the same (the node went quiet), so another payment could be a second one. The same payment may
// try again then. The same goes for an answer marked `unsure` (the chain could not be read). A payment that is refused frees
// the id.
//
// drop: this request must lose its answer. That is the request that settled the payment, and any that comes within dropMs
// after it: some HTTP clients and proxies silently send a GET again when the connection closes without an answer, and
// the buyer would then never see the loss. A request that came while the payment was still settling waits for the answer
// and gets it. Only a 200 is kept, so requests that pay nothing can't push out an answer.
export function createDroppedAnswers({ keepMs = 60 * 60 * 1000, dropMs = 2000, max = 500, now = () => Date.now() } = {}) {
  const running = new Map(); // id -> { payment, work: a promise of the answer }
  const kept = new Map(); // id -> { payment, answer, until, dropUntil }, oldest first
  const unsure = new Map(); // id -> { payment, until }: settling it threw, oldest first
  const put = (map, id, entry) => {
    map.delete(id);
    map.set(id, entry);
    while (map.size > max) map.delete(map.keys().next().value);
  };
  return {
    size: () => kept.size,
    async take(id, paid, settle) {
      const payment = createHash('sha256').update(JSON.stringify([paid])).digest('hex');
      const busy = running.get(id);
      if (busy) return busy.payment === payment ? { answer: await busy.work, drop: false } : { conflict: true };
      const had = kept.get(id);
      if (had && had.until > now()) return had.payment === payment ? { answer: had.answer, drop: now() < had.dropUntil } : { conflict: true };
      const open = unsure.get(id);
      if (open && open.until > now() && open.payment !== payment) return { conflict: true };
      const work = Promise.resolve().then(settle);
      running.set(id, { payment, work });
      try {
        const answer = await work;
        if (answer.unsure) put(unsure, id, { payment, until: now() + keepMs });
        if (answer.status !== 200) return { answer, drop: false };
        unsure.delete(id);
        put(kept, id, { payment, answer, until: now() + keepMs, dropUntil: now() + dropMs });
        return { answer, drop: true };
      } catch (err) {
        put(unsure, id, { payment, until: now() + keepMs });
        throw err;
      } finally { running.delete(id); }
    },
  };
}
