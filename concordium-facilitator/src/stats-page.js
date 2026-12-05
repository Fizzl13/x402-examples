// The public numbers page (GET /stats in a browser): this facilitator's numbers from GET /stats (the chain) and Fizzl
// Pay's from https://buy.fizzl.eu/v1/pay-stats (its usage log), drawn in the browser. Without JavaScript it says
// where the JSON is.
export const STATS_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Fizzl on Concordium: the numbers (__CHAIN_LABEL__)</title>
<meta name="description" content="Payments this Concordium x402 facilitator sponsored, per day, from the chain; the network fees it paid; its CCD balances; and Fizzl Pay's paid calls, sellers paid and margin.">
<meta name="theme-color" content="#020708">
<style>
  :root { --bg:#020708; --panel:#0a1513; --mint:#61f5c3; --ccd:#7fb2ff; --amber:#f5b94a; --text:#f4f8f7; --muted:#a8b5b2; --line:rgba(97,245,195,.28); --soft:rgba(255,255,255,.08); color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  main { max-width: 900px; margin: 0 auto; padding-block: 28px 56px; padding-left: max(16px, env(safe-area-inset-left)); padding-right: max(16px, env(safe-area-inset-right)); display: grid; gap: 18px; }
  h1 { font-size: clamp(24px, 5vw, 32px); line-height: 1.2; margin: 0; text-wrap: balance; }
  .chain { display: inline-block; vertical-align: middle; font-size: 13px; letter-spacing: .08em; text-transform: uppercase; padding: 4px 10px; border-radius: 999px; border: 1px solid; }
  .chain-mainnet { color: var(--mint); border-color: var(--mint); }
  .chain-testnet { color: var(--amber); border-color: var(--amber); }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .08em; color: var(--muted); margin: 0 0 10px; }
  p { margin: 0; color: var(--muted); }
  a { color: var(--mint); }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 18px; min-width: 0; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .tile { border: 1px solid var(--soft); border-radius: 12px; padding: 12px; }
  .tile b { display: block; font-size: 24px; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .tile span { color: var(--muted); font-size: 13px; }
  .ccd { color: var(--ccd); } .usd { color: var(--amber); } .mint { color: var(--mint); }
  .scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: 7px 8px; border-bottom: 1px solid var(--soft); white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; }
  th { color: var(--muted); font-weight: 600; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; overflow-wrap: anywhere; }
  .note { font-size: 13px; }
</style>
</head>
<body>
<main>
  <h1>Fizzl on Concordium: the numbers <span class="chain chain-__CHAIN__">__CHAIN_LABEL__</span></h1>
  <p>Read live from the chain and from Fizzl Pay's own log, for the last 30 days. Nothing here is typed in by hand. <span id="updated"></span></p>
  <noscript><p>This page needs JavaScript. The numbers as JSON: <a href="/stats.json">/stats.json</a> (this facilitator, from the chain) and <a href="https://buy.fizzl.eu/v1/pay-stats">buy.fizzl.eu/v1/pay-stats</a> (Fizzl Pay).</p></noscript>

  <section class="card">
    <h2>The facilitator on __CHAIN__: payments it sponsored</h2>
    __TESTNET_NOTE__
    <div class="tiles" id="facTiles"><div class="tile"><b>…</b><span>loading</span></div></div>
    <p class="note" id="facNote" style="margin-top:10px"></p>
  </section>

  <section class="card">
    <h2>Fizzl Pay on mainnet: paid calls (any coin, the API paid on Base)</h2>
    <div class="tiles" id="payTiles"><div class="tile"><b>…</b><span>loading</span></div></div>
    <p class="note" id="payNote" style="margin-top:10px"></p>
  </section>

  <section class="card" id="agentCard" hidden>
    <h2>Fizzl's own procurement agent: what it bought on its own</h2>
    <p class="note" style="margin-bottom:10px">An agent with its own Concordium account buys x402 services in CCD, within a mandate its owner signed on a phone (most per payment, most per day, revocable). The facilitator checks the mandate before it sponsors the fee; over the limit, the agent refuses itself before anything is signed.</p>
    <p class="note" style="margin-bottom:10px"><b>This agent is ours, not outside use.</b> Since 3 Dec it buys on a timer, five times a day (02:23, 07:23, 12:23, 17:23 and 22:23 UTC) until 9 Dec, from sellers it finds itself, through Fizzl Pay. The CCD amount follows the seller's price, Fizzl Pay's fee and the CCD rate, within the mandate's 25 CCD a payment. When a seller doesn't deliver, Fizzl Pay sends the CCD straight back, so CCD also flows back to the agent. Most payments counted above since 3 Dec are this agent's; the "from outside Fizzl" figure leaves them out.</p>
    <div class="tiles" id="agentTiles"></div>
    <p class="note" id="agentNote" style="margin-top:10px"></p>
    <div class="scroll" style="margin-top:10px"><table><thead><tr><th>When (UTC)</th><th>Paid</th><th>To</th><th>Transaction</th></tr></thead><tbody id="agentRows"></tbody></table></div>
  </section>

  <section class="card">
    <h2>CCD working balances</h2>
    <div class="scroll"><table><thead><tr><th>Role</th><th>CCD</th><th>Account</th></tr></thead><tbody id="balances"></tbody></table></div>
  </section>

  <section class="card">
    <h2>Per day</h2>
    <div class="scroll"><table><thead><tr><th>Day (UTC)</th><th>Sponsored</th><th>From outside</th><th>Moved</th><th>Fees paid (CCD)</th><th>Fizzl Pay calls</th><th>Fizzl Pay received</th></tr></thead><tbody id="days"></tbody></table></div>
  </section>

  <p class="note">Sources: <a href="/stats.json">/stats.json</a> reads the sponsor account's history on Concordium (every payment it paid the fee for); <a href="https://buy.fizzl.eu/v1/pay-stats">buy.fizzl.eu/v1/pay-stats</a> reads Fizzl Pay's usage log. "From outside" leaves out Fizzl's own test accounts. Fizzl Pay's margin is before the network fees above and before gas on Base. More: <a href="https://fizzl.eu/concordium/proof/">the proof page</a> re-checks the claims on chain.</p>
</main>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const short = (a) => a ? String(a).slice(0, 4) + "…" + String(a).slice(-4) : "";
  const tile = (v, label, cls = "") => '<div class="tile"><b class="' + cls + '">' + esc(v) + '</b><span>' + esc(label) + '</span></div>';
  const usd = (n) => "$" + Number(n || 0).toFixed(Number(n) < 1 ? 3 : 2);
  const num = (v) => Number(v || 0).toLocaleString("en", { maximumFractionDigits: Number(v) < 1 ? 3 : 2 });
  const amounts = (a) => Object.entries(a || {}).map(([k, v]) => num(v) + " " + k).join(", ") || "0";
  const netName = (k) => k.startsWith("ccd:") ? "CCD" : k.startsWith("xrpl:") ? "XRPL" : k.startsWith("solana:") ? "Solana" : k === "eip155:8453" ? "Base" : k === "eip155:137" ? "Polygon" : k === "eip155:42161" ? "Arbitrum" : k === "eip155:43114" ? "Avalanche" : k === "eip155:143" ? "Monad" : k.startsWith("algorand:") ? "Algorand" : k.startsWith("stellar:") ? "Stellar" : k;
  Promise.allSettled([
    fetch("/stats.json", { cache: "no-store" }).then((r) => r.ok ? r.json() : Promise.reject(r.status)),
    fetch("https://buy.fizzl.eu/v1/pay-stats").then((r) => r.ok ? r.json() : Promise.reject(r.status)),
  ]).then(([f, p]) => {
    const fac = f.status === "fulfilled" ? f.value : null;
    const pay = p.status === "fulfilled" ? p.value : null;
    if (fac) {
      const t = fac.total;
      $("facTiles").innerHTML = tile(t.outside_payments, "from outside Fizzl", "mint") + tile(t.payments, "payments sponsored, ours included", "mint") + tile(amounts(t.amounts), "moved", "ccd") + tile(num(t.fees_ccd) + " CCD", "network fees Fizzl paid", "ccd") + tile(t.other_sponsored ?? 0, "mandates written or revoked", "mint");
      $("facNote").textContent = fac.period.from + " to " + fac.period.to + (fac.complete ? "" : " (older history not read)") + ". Sponsor " + short(fac.sponsor) + ".";
      $("balances").innerHTML = (fac.balances || []).map((b) => '<tr><td style="white-space:normal">' + esc(b.role) + '</td><td class="ccd">' + esc(b.ccd == null ? "?" : num(b.ccd)) + '</td><td class="mono"><a href="https://ccdexplorer.io/__CHAIN__/account/' + esc(b.address) + '">' + esc(short(b.address)) + '</a></td></tr>').join("");
      $("updated").textContent = "Updated " + new Date(fac.updated).toUTCString() + ".";
      const ag = (fac.agents || [])[0];
      if (ag) {
        $("agentCard").hidden = false;
        $("agentTiles").innerHTML = tile(ag.payments, "purchases in 30 days", "mint") + tile(amounts(ag.amounts), "spent", "ccd");
        $("agentNote").innerHTML = 'Its account: <a class="mono" href="https://ccdexplorer.io/__CHAIN__/account/' + esc(ag.address) + '">' + esc(short(ag.address)) + '</a>. Its CCD balance is in the table below.';
        $("agentRows").innerHTML = (ag.last || []).map((p) => '<tr><td>' + esc(String(p.time || "").slice(0, 16).replace("T", " ")) + '</td><td class="ccd">' + esc(num(p.amount) + " " + p.asset) + '</td><td class="mono">' + esc(short(p.to)) + '</td><td class="mono"><a href="https://ccdexplorer.io/__CHAIN__/transaction/' + esc(p.tx) + '">' + esc(String(p.tx).slice(0, 8)) + '…</a></td></tr>').join("") || '<tr><td colspan="4">No purchases yet in this period.</td></tr>';
      }
    } else { $("facTiles").innerHTML = tile("–", "the chain could not be read just now"); }
    if (pay) {
      const t = pay.total;
      $("payTiles").innerHTML = tile(t.paid_calls, "paid calls", "mint") + tile(t.outside_calls, "from outside Fizzl", "mint") + tile(usd(t.received_usd), "buyers paid", "usd") + tile(usd(t.sellers_usd), "Fizzl paid the APIs", "usd") + tile(usd(t.margin_usd), "margin", "usd") + tile(t.ccd_refunds, "CCD payments sent back", "ccd");
      $("payNote").textContent = "By coin: " + Object.entries(t.by_network || {}).map(([k, v]) => netName(k) + " " + usd(v)).join(" · ");
    } else { $("payTiles").innerHTML = tile("–", "Fizzl Pay's numbers could not be read just now"); }
    const rows = new Map();
    for (const d of fac?.days || []) rows.set(d.day, { ...rows.get(d.day), fac: d });
    for (const d of pay?.days || []) rows.set(d.day, { ...rows.get(d.day), pay: d });
    $("days").innerHTML = [...rows.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([day, r]) => '<tr><td>' + esc(day) + '</td><td>' + esc(r.fac?.payments ?? 0) + '</td><td>' + esc(r.fac?.outside_payments ?? 0) + '</td><td>' + esc(amounts(r.fac?.amounts)) + '</td><td>' + esc(num(r.fac?.fees_ccd)) + '</td><td>' + esc(r.pay?.paid_calls ?? 0) + '</td><td>' + esc(usd(r.pay?.received_usd)) + '</td></tr>').join("") || '<tr><td colspan="7">No payments in this period.</td></tr>';
  });
})();
</script>
</body>
</html>
`;

/** The page for one facilitator: names its chain (mainnet or testnet) in the title and heading, also without JavaScript. */
export function statsPage(chain) {
  const name = chain === "testnet" ? "testnet" : "mainnet";
  const note = name === "testnet"
    ? '<p class="note" style="margin:0 0 10px">Test CCD only, no real money. Fizzl\'s own test account (3acK…) is not counted as outside.</p>'
    : "";
  return STATS_PAGE.replaceAll("__CHAIN_LABEL__", name === "testnet" ? "Testnet" : "Mainnet").replaceAll("__CHAIN__", name).replace("__TESTNET_NOTE__", note);
}
