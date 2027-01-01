// A node that is briefly unavailable (gRPC UNAVAILABLE, "Received HTTP status code 502") is asked once more; other
// errors, and a second failure, are passed on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNode, isNotFound, isTransient, retryTransient } from '../src/node.js';

const nap = { pauseMs: 0, sleep: async () => {} };

test('a transient node error is retried once; the second answer counts', async () => {
  let calls = 0;
  const out = await retryTransient(async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error('14 UNAVAILABLE: Received HTTP status code 502'), { code: 14 });
    return 'ok';
  }, nap);
  assert.equal(out, 'ok');
  assert.equal(calls, 2);
});

test('other errors are not retried, and a second transient failure is passed on', async () => {
  let calls = 0;
  await assert.rejects(retryTransient(async () => { calls++; throw new Error('account does not exist'); }, nap), /does not exist/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(retryTransient(async () => { calls++; throw new Error('Received HTTP status code 503'); }, nap), /503/);
  assert.equal(calls, 2);
});

test('what counts as transient', () => {
  assert.ok(isTransient({ code: 14, message: 'x' }));
  assert.ok(isTransient(new Error('Received HTTP status code 502')));
  assert.ok(isTransient(new Error('read ECONNRESET')));
  assert.ok(!isTransient(new Error('Received HTTP status code 404')));
  assert.ok(!isTransient(new Error('insufficient funds')));
});

test('the SDK names its gRPC status: UNAVAILABLE is transient, NOT_FOUND is not', () => {
  assert.ok(isTransient({ code: 'UNAVAILABLE', message: 'No connection established. Last error: Error: read ECONNRESET' }));
  assert.ok(!isTransient({ code: 'NOT_FOUND', message: 'account or block not found.' }));
  assert.ok(isNotFound({ code: 'NOT_FOUND' }));
  assert.ok(!isNotFound({ code: 'UNAVAILABLE' }));
});

// A fake SDK client per channel: `answers` says what each channel's getAccountInfo does.
function fakeChannels(answers) {
  const opened = [];
  const connect = () => {
    const i = opened.length;
    const ch = { closed: false, client: { _transport: { close() { ch.closed = true; } } }, async getAccountInfo() { return answers(i); } };
    opened.push(ch);
    return ch;
  };
  return { opened, connect };
}
const A = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J';

test('accountExists: true, false only when the node says NOT_FOUND, and a throw when the node is down', async () => {
  const ok = createNode(fakeChannels(() => ({ accountAddress: A })));
  assert.equal(await ok.accountExists(A), true);
  const missing = createNode(fakeChannels(() => { throw Object.assign(new Error('account or block not found.'), { code: 'NOT_FOUND' }); }));
  assert.equal(await missing.accountExists(A), false);
  const down = createNode(fakeChannels(() => { throw Object.assign(new Error('No connection established'), { code: 'UNAVAILABLE' }); }));
  await assert.rejects(down.accountExists(A), (e) => e.unavailable === true && /could not be asked/.test(e.message));
});

test('a question the node did not answer is a throw with err.unavailable; null only for what it does not know', async () => {
  const grpcs = (code, message = 'x') => createNode(fakeChannels(() => { throw Object.assign(new Error(message), { code }); }));
  assert.equal(await grpcs('NOT_FOUND').accountInfo(A), null);
  assert.equal(await createNode(fakeChannels(() => ({}))).accountInfo('no address'), null);
  for (const code of ['UNAVAILABLE', 'DEADLINE_EXCEEDED', 4, 14]) {
    for (const ask of ['accountInfo', 'balance']) await assert.rejects(grpcs(code)[ask](A, 'CCD'), (e) => e.unavailable === true, `${ask} ${code}`);
  }
  // The next nonce and a token go through other calls of the client.
  const all = (code) => {
    const fail = async () => { throw Object.assign(new Error('x'), { code }); };
    return createNode({ connect: () => ({ client: { _transport: { close() {} } }, getNextAccountNonce: fail, getTokenInfo: fail }) });
  };
  await assert.rejects(all('UNAVAILABLE').nextNonce(A), (e) => e.unavailable === true);
  await assert.rejects(all('UNAVAILABLE').token('USDR'), (e) => e.unavailable === true);
  assert.equal(await all('NOT_FOUND').token('USDR'), null);
  // A node that is busy or breaks inside did not answer either: one meaning for every question.
  for (const code of ['INTERNAL', 'RESOURCE_EXHAUSTED', 'CANCELLED', 13]) {
    const n = all(code);
    for (const ask of [() => n.token('USDR'), () => n.nextNonce(A), () => n.checkTransfer('USDR', A, A, '1', 6), () => grpcs(code).balance(A, 'CCD')]) await assert.rejects(ask(), (e) => e.unavailable === true, String(code));
  }
});

test('a channel that keeps failing is replaced (at most once a minute), and the next call uses the new one', async () => {
  let t = 1_000_000;
  const f = fakeChannels((i) => { if (i === 0) throw Object.assign(new Error('No connection established'), { code: 'UNAVAILABLE' }); return { accountAddress: A }; });
  const n = createNode({ connect: f.connect, now: () => t });
  const first = n.grpc;
  await assert.rejects(n.accountExists(A));
  assert.equal(f.opened.length, 2);
  assert.ok(!first.closed); // closed two minutes later, so a payment in flight on it can finish
  assert.notEqual(n.grpc, first);
  assert.equal(await n.accountExists(A), true);

  // Within the minute a second broken channel is not replaced again.
  const g = fakeChannels(() => { throw Object.assign(new Error('No connection established'), { code: 'UNAVAILABLE' }); });
  const m = createNode({ connect: g.connect, now: () => t });
  await assert.rejects(m.accountExists(A));
  await assert.rejects(m.accountExists(A));
  assert.equal(g.opened.length, 2);
  t += 61_000;
  await assert.rejects(m.accountExists(A));
  assert.equal(g.opened.length, 3);
});
