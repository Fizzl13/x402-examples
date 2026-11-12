// The dollar value of CCD, for a seller that asks CCD on Concordium mainnet: the rate Concordium itself prices
// transaction fees with (the chain parameter microGTUPerEuro, microCCD per euro, read through the wallet proxy every
// hour) and a euro/dollar rate (CONCORDIUM_EUR_PER_USD, default 0.90: the ECB's 1.1081 dollars per euro on
// 12 Nov 2026). The same rate x402 Doctor prices its CCD option with, so a $0.05 route asks about $0.05 of CCD and the
// owner's limits, budgets and receipts count it in dollars. Without a rate younger than a day: null, and the wallet
// doesn't pay CCD on mainnet.

const REFRESH_MS = 60 * 60_000;
const MAX_AGE_MS = 24 * 60 * 60_000;

/** microCCD per euro from the chain parameters (microGTUPerEuro: { numerator, denominator }), or null. */
export function microCcdPerEuro(params) {
  const n = Number(params?.microGTUPerEuro?.numerator);
  const d = Number(params?.microGTUPerEuro?.denominator);
  const v = n / d;
  return n > 0 && d > 0 && Number.isFinite(v) && v > 0 ? v : null;
}

export function createCcdRate({ walletProxy, eurPerUsd = 0.9, fetch: fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const eur = Number(eurPerUsd) > 0 ? Number(eurPerUsd) : 0.9;
  let cache = null; // { at, perEuro }
  let inflight = null;
  async function refresh() {
    try {
      const res = await fetchImpl(`${String(walletProxy).replace(/\/+$/, "")}/v0/chainParameters`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`wallet proxy HTTP ${res.status}`);
      const perEuro = microCcdPerEuro(await res.json());
      if (!perEuro) throw new Error("no microGTUPerEuro in the chain parameters");
      cache = { at: now(), perEuro };
    } catch (err) {
      console.warn(`[ccd-rate] ${err.message}`);
    }
  }
  /** Dollars per whole CCD, or null without a rate younger than a day. Never throws. */
  async function usdPerCcd() {
    if (!walletProxy) return null;
    if (!cache || now() - cache.at >= REFRESH_MS) {
      inflight ??= refresh().finally(() => { inflight = null; });
      await inflight;
    }
    return cache && now() - cache.at <= MAX_AGE_MS ? 1e6 / (cache.perEuro * eur) : null;
  }
  return { usdPerCcd };
}
