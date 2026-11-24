// Can a seller's payTo be paid in each token on this network? Several protocol-level tokens (PLTs) on Concordium keep
// an allow list (only listed accounts may hold or move them) or a deny list, at the protocol level. A seller whose
// payTo is not on a token's allow list can offer that token in its 402, but every payment in it fails at the
// facilitator: the token refuses the transfer. GET /payto?payTo=<account> says so before the seller goes live, per
// token: can_receive, and why not (paused, on the deny list, not on the allow list: ask the issuer to add it).
// Read from the chain; nothing is signed.
//
// payToStanding(rules, membership) -> [{ asset, can_receive, why? }]
//   rules:      [{ asset, allowList, denyList, paused }]  (the token's own settings)
//   membership: { [asset]: { allowList, denyList } }      (this account's place on each token's lists)
export function payToStanding(rules, membership) {
  return rules.map((r) => {
    const m = membership[r.asset] ?? {};
    if (r.paused) return { asset: r.asset, can_receive: false, why: 'the token is paused' };
    if (r.denyList && m.denyList) return { asset: r.asset, can_receive: false, why: 'payTo is on the token\'s deny list' };
    if (r.allowList && !m.allowList) return { asset: r.asset, can_receive: false, why: 'the token has an allow list and payTo is not on it (the issuer adds accounts)' };
    return { asset: r.asset, can_receive: true, ...(r.allowList ? { note: 'on the token\'s allow list' } : {}) };
  });
}

export function createPayToCheck({ node, ttlMs = 10 * 60_000, now = () => Date.now() }) {
  let rules = null, at = 0;
  async function tokenRules() {
    if (rules && now() - at < ttlMs) return rules;
    const ids = await node.tokenList();
    rules = await Promise.all(ids.map(async (asset) => ({ asset, ...(await node.tokenRules(asset)) })));
    at = now();
    return rules;
  }
  return async function check(payTo) {
    const [r, membership] = await Promise.all([tokenRules(), node.listMembership(payTo)]);
    if (!membership) return null; // no such account
    return { payTo, ccd: { can_receive: true }, tokens: payToStanding(r, membership) };
  };
}
