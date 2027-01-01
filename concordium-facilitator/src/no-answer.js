// What an error of the Concordium node says: no answer, or "I don't know that". No imports, so any file can use it.
// The SDK's errors carry the gRPC status by name ('UNAVAILABLE'), older ones by number (14).
export function isTransient(err) {
  const text = String(err?.message ?? err ?? '');
  return err?.code === 14 || err?.code === 'UNAVAILABLE' || /UNAVAILABLE|No connection established|Received HTTP status code 50[234]|ECONNRESET|socket hang up/i.test(text);
}
// The node's answer for an account (or block) it doesn't know.
export function isNotFound(err) { return err?.code === 'NOT_FOUND' || err?.code === 5; }
// The node gave no answer: briefly unavailable, or not in time. That says nothing about what was asked.
export function notAnswered(err) {
  return err?.unavailable === true || isTransient(err) || err?.code === 4 || err?.code === 'DEADLINE_EXCEEDED' || /deadline exceeded|timed? ?out|ETIMEDOUT/i.test(String(err?.message ?? err ?? ''));
}
// The same for a plain read of the chain: a node that is busy, cancels or breaks inside did not answer it either. Not for
// checking a proof, where an error inside can be the proof's own.
export function noAnswer(err) {
  return notAnswered(err) || [1, 8, 10, 13, 'CANCELLED', 'RESOURCE_EXHAUSTED', 'ABORTED', 'INTERNAL'].includes(err?.code);
}
// Such an error, marked for whoever asked.
export const unavailableError = (err) => (err?.unavailable ? err : Object.assign(new Error(`the Concordium node could not be asked: ${err?.message ?? err}`), { unavailable: true }));
