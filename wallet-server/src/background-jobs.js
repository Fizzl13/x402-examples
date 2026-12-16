// BACKGROUND_JOBS=off: this copy answers requests but runs none of the timed work. Used while a second copy of the
// wallet runs next to the live one (a new host tested before the DNS switch, or the old host after it), so the hourly
// job does not run twice: Pro charges, Pro and refund reminders, new-seller alerts, endpoint monitor checks and the
// Monday digest. It also skips IndexNow and the Telegram webhook setup (setWebhook with drop_pending_updates would drop
// the live copy's pending button taps). Same switch as x402-doctor, presign-guard and ichimoku-signal.
export function backgroundJobsOn(env = process.env) {
  return String(env.BACKGROUND_JOBS ?? "").trim().toLowerCase() !== "off";
}
