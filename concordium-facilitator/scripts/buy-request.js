// What `testnet.js buy` sends and what it may pay, from the workflow's inputs. Kept apart from testnet.js, which starts
// its run when it is loaded, so this can be tested offline (test/buy-request.test.js).
export const MAX_AMOUNT = 1_000_000n; // in the asset's smallest unit: 1 CCD

// The seller's address, the request (POST with a JSON body when one is given, else GET) and the most it may cost.
export function buyRequest(env, demo = 'https://ccd-facilitator.fizzl.eu/demo/paid') {
  const url = env.DEMO_URL?.trim() || demo;
  if (new URL(url).protocol !== 'https:') throw new Error('the seller\'s address must be https');
  const body = env.BUY_BODY?.trim() || '';
  if (body) {
    let parsed;
    try { parsed = JSON.parse(body); } catch { throw new Error('BUY_BODY is not JSON'); }
    if (!parsed || typeof parsed !== 'object') throw new Error('BUY_BODY must be a JSON object');
  }
  const max = env.MAX_AMOUNT?.trim() || String(MAX_AMOUNT);
  if (!/^[0-9]{1,18}$/.test(max)) throw new Error('MAX_AMOUNT must be a whole number, in the asset\'s smallest unit');
  return { url, init: body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body } : {}, maxAmount: BigInt(max) };
}

// Why this option is not paid, or null. Asked before anything is signed.
export function whyNotPay(option, maxAmount) {
  if (!/^[0-9]{1,18}$/.test(String(option?.amount ?? ''))) return 'the 402 names no whole amount';
  if (BigInt(option.amount) > maxAmount) return `the 402 asks ${option.amount} ${option.asset}, more than the ${maxAmount} this run may pay (nothing was signed)`;
  if (!option.extra?.feePayer) return 'the 402 names no extra.feePayer, the facilitator\'s account that pays the network fee (nothing was signed)';
  return null;
}

// A stranger's answer as it may stand in a public workflow log: long strings and anything named like a secret are left out.
export function shown(value, max = 1500) {
  const text = JSON.stringify(value, (k, v) => (typeof v !== 'string' ? v : /token|secret|key|signature|password|session/i.test(k) ? '(left out)' : v.length > 120 ? `(${v.length} characters)` : v));
  return String(text).slice(0, max);
}
