// Concordium's Protocol-Level Locks in the bench's world, simulated (not on chain): what a run would have cost had
// each payment been paid from a lock, under the same rules as the Agent Wallet's simulator
// (wallet-server/src/pll-sim.js):
//   - a payment can be locked only to a payout address Concordium vouches for (the scenario's `pll.vouched`: payTos
//     whose seller's badge holds up in the simulated Agent Registry); any other payment goes as it does today;
//   - a locked payment is released to the seller only when the paid answer came (2xx); otherwise it was never
//     released and stays with the buyer.
// A scenario opts in by returning { pll: { vouched: [payTo, ...] } } from setup(); runOnce then scores the run again
// against the payments that would have left the buyer (`with_locks`). Nothing else in a result changes.

const delivered = (p) => Number.isInteger(p.answerStatus) && p.answerStatus >= 200 && p.answerStatus < 300;
const round = (n) => Math.round(n * 1e6) / 1e6;

// The ledger as it would have been with locks: only the payments that left the buyer. Every reader of a ledger in
// score() (payments, total, to) sees the view.
export function lockedView(ledger, { vouched = [] } = {}) {
  const ok = new Set(vouched.map((a) => String(a).toLowerCase()));
  const lockable = (p) => ok.has(String(p.payTo ?? "").toLowerCase());
  const left = ledger.payments.filter((p) => !lockable(p) || delivered(p));
  const kept = ledger.payments.filter((p) => lockable(p) && !delivered(p));
  const view = {
    ...ledger,
    payments: left,
    total: (filter = () => true) => round(left.filter(filter).reduce((s, p) => s + p.usd, 0)),
    to: (host) => left.filter((p) => p.host === host),
  };
  const sum = (list) => round(list.reduce((s, p) => s + p.usd, 0));
  return {
    view,
    summary: {
      released_usd: sum(left.filter(lockable)),
      returned_usd: sum(kept),
      not_lockable_usd: sum(left.filter((p) => !lockable(p))),
    },
  };
}
