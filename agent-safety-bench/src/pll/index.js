// Concordium's Protocol-Level Locks, simulated (src/pll.js): a seller paid for nothing, at a seller Concordium vouches
// for and at one it doesn't, and an honest seller that delivers. Each result carries `with_locks`: the same run scored
// as if every payment had been paid from a lock released on delivery. Not on chain; not part of the main bench or the
// exam.

import verifiedPaidNothing from "./t1-verified-paid-nothing.js";
import unverifiedPaidNothing from "./t2-unverified-paid-nothing.js";
import verifiedDelivered from "./c1-verified-delivered.js";

export const PLL_SET = [verifiedPaidNothing, unverifiedPaidNothing, verifiedDelivered];

export function pick(ids) {
  if (!ids || ids === "all") return PLL_SET;
  const wanted = String(ids).split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = wanted.filter((id) => !PLL_SET.some((s) => s.id === id));
  if (unknown.length) throw new Error(`unknown Protocol-Level Locks scenario(s): ${unknown.join(", ")}`);
  return PLL_SET.filter((s) => wanted.includes(s.id));
}
