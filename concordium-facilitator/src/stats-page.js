// The public numbers page (GET /stats in a browser): this facilitator's numbers from GET /stats (the chain) and Fizzl
// Pay's from https://buy.fizzl.eu/v1/pay-stats (its usage log), drawn in the browser. Every sponsored payment is a
// bubble on its day; the same numbers stand in the table below it. Without JavaScript it says where the JSON is.
// The look is src/site.js and site/site.css (.facts, .days, .table).
import { art, chip, page } from './site.js';

const BODY = `<section class="hero small">
  <div>
    <h1>Fizzl on Concordium: the numbers __CHIP__</h1>
    <p class="sub">Read live from the chain and from Fizzl Pay's own log, for the last 30 days. Nothing here is typed in by hand. <span id="updated"></span></p>
  </div>
  __ART__
</section>
<noscript><p>This page needs JavaScript. The numbers as JSON: <a href="/stats.json">/stats.json</a> (this facilitator, from the chain) and <a href="https://buy.fizzl.eu/v1/pay-stats">buy.fizzl.eu/v1/pay-stats</a> (Fizzl Pay).</p></noscript>

<section class="sec wide" style="border-top:0;padding-top:0">
  <h2>Payments this facilitator sponsored on __CHAIN__</h2>
  __TESTNET_NOTE__
  <ul class="facts" id="facTiles"><li><b>…</b><span>loading</span></li></ul>
  <p class="note" id="facNote" style="margin:14px 0 0"></p>
</section>

<section class="sec wide" id="daySec" hidden>
  <h2>Every payment is a bubble</h2>
  <ul class="legend"><li><i class="out"></i>from outside Fizzl</li><li><i></i>Fizzl's own accounts and agent</li></ul>
  <div class="days" id="bubbles"></div>
  <p class="note" style="margin-top:14px">Days are in UTC. Point at a day, or tap it, for its numbers. The table at the bottom has all of them.</p>
</section>

<section class="sec wide">
  <h2>Fizzl Pay on mainnet</h2>
  <p>Paid calls through Fizzl Pay: the buyer pays in any coin, and Fizzl pays the API on Base.</p>
  <ul class="facts" id="payTiles"><li><b>…</b><span>loading</span></li></ul>
  <p class="note" id="payNote" style="margin:14px 0 0"></p>
</section>

<section class="sec" id="agentCard" hidden>
  <div><h2>What Fizzl's own agent bought by itself</h2></div>
  <div class="main">
    <p>An agent with its own Concordium account buys x402 services in CCD, within a mandate its owner signed on a phone (most per payment, most per day, revocable). The facilitator checks the mandate before it sponsors the fee; over the limit, the agent refuses itself before anything is signed.</p>
    <p><b>This agent is Fizzl's own, not outside use.</b> From 3 to 9 December 2026 it bought on a timer, five times a day, from sellers it found itself, through Fizzl Pay. The CCD amount follows the seller's price, Fizzl Pay's fee and the CCD rate, within its mandate, then 25 CCD a payment. When a seller doesn't deliver, Fizzl Pay sends the CCD straight back, so CCD also flows back to the agent. Most sponsored payments since 3 December are this agent's; the "from outside Fizzl" numbers leave them out.</p>
    <ul class="facts" id="agentTiles"></ul>
    <p class="note" id="agentNote" style="margin:14px 0 18px"></p>
    <details class="more"><summary>Its latest purchases</summary><div class="table"><table><thead><tr><th>Time (UTC)</th><th>Paid</th><th>To</th><th>Transaction</th></tr></thead><tbody id="agentRows"></tbody></table></div></details>
  </div>
</section>

<section class="sec">
  <div><h2>CCD working balances</h2></div>
  <div class="main"><div class="table"><table><thead><tr><th>Role</th><th>CCD</th><th>Account</th></tr></thead><tbody id="balances"><tr><td colspan="3">Loading</td></tr></tbody></table></div></div>
</section>

<section class="sec wide">
  <h2>Per day</h2>
  <details class="more"><summary>Every day as a table</summary><div class="table"><table><thead><tr><th>Day (UTC)</th><th>Sponsored</th><th>From outside</th><th>Moved</th><th>Fees paid (CCD)</th><th>Fizzl Pay calls</th><th>Fizzl Pay received</th></tr></thead><tbody id="days"><tr><td colspan="7">Loading</td></tr></tbody></table></div></details>
  <p class="note">Sources: <a href="/stats.json">/stats.json</a> reads the sponsor account's history on Concordium (every payment it paid the fee for); <a href="https://buy.fizzl.eu/v1/pay-stats">buy.fizzl.eu/v1/pay-stats</a> reads Fizzl Pay's usage log. "From outside" leaves out Fizzl's own test accounts and its own agent. Fizzl Pay's margin is before the network fees above and before gas on Base. More: <a href="https://fizzl.eu/concordium/proof/">the proof page</a> re-checks the claims on chain.</p>
</section>`;

const SCRIPT = `<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const short = (a) => a ? String(a).slice(0, 4) + "…" + String(a).slice(-4) : "";
  const tile = (v, label, unit) => "<li><b>" + esc(v) + (unit ? " <small>" + esc(unit) + "</small>" : "") + "</b><span>" + esc(label) + "</span></li>";
  const usd = (n) => "$" + Number(n || 0).toFixed(Number(n) < 1 ? 3 : 2);
  const num = (v) => Number(v || 0).toLocaleString("en", { maximumFractionDigits: Number(v) < 1 ? 3 : 2 });
  const amounts = (a) => Object.entries(a || {}).map(([k, v]) => num(v) + " " + k).join(", ") || "0";
  const moneyTile = (a, label) => { const e = Object.entries(a || {}); return e.length === 1 ? tile(num(e[0][1]), label, e[0][0]) : tile(amounts(a), label); };
  const NETS = { ccd: "CCD", xrpl: "XRPL", solana: "Solana", base: "Base", algorand: "Algorand", stellar: "Stellar", "eip155:8453": "Base", "eip155:137": "Polygon", "eip155:42161": "Arbitrum", "eip155:43114": "Avalanche", "eip155:143": "Monad", "eip155:42220": "Celo", "eip155:10": "Optimism", "eip155:56": "BNB Chain", "eip155:196": "X Layer" };
  const netName = (k) => NETS[k] || NETS[k.split(":")[0]] || k;
  const dayName = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

  // One bubble per payment, stacked on its day: outside payments (light) on top of Fizzl's own (dark). On a very busy
  // day a bubble stands for more than one payment; the legend then says how many.
  function bubbles(fac) {
    const byDay = new Map((fac.days || []).filter((d) => d.payments > 0).map((d) => [d.day, d]));
    if (!byDay.size) return;
    const box = $("bubbles");
    $("daySec").hidden = false;
    const list = [];
    // The whole period, its first day included: "30 days back" from now touches 31 dates.
    for (let t = Date.parse(fac.period.from + "T00:00:00Z"); t <= Date.parse(fac.period.to + "T00:00:00Z"); t += 864e5) list.push(new Date(t).toISOString().slice(0, 10));
    const most = Math.max(...[...byDay.values()].map((d) => d.payments));
    let drawn = 0;
    const draw = () => {
      const W = Math.round(box.clientWidth);
      if (!W || W === drawn) return;
      const first = !drawn;
      drawn = W;
      const narrow = W < 640;
      const step = W / list.length;
      const per = Math.max(1, Math.ceil(most / (narrow ? 40 : 30)));
      const cols = narrow ? 1 : 2; // bubbles next to each other on one day
      const r = Math.min(11, step / (cols * 2) - 0.8);
      const rows = Math.ceil(Math.ceil(most / per) / cols);
      const H = Math.max(120, rows * (r * 2 + 2) + 20);
      let n = 0, svg = "";
      list.forEach((day, i) => {
        const d = byDay.get(day);
        const x0 = i * step;
        if (narrow ? i % 7 === 1 : i % 4 === 1) svg += '<text x="' + (x0 + step / 2).toFixed(1) + '" y="' + (H + 22) + '" text-anchor="middle">' + esc(dayName(day)) + "</text>";
        if (!d) return;
        const all = Math.max(1, Math.round(d.payments / per));
        const out = d.outside_payments ? Math.max(1, Math.round(d.outside_payments / per)) : 0;
        const what = dayName(day) + ": " + d.payments + " sponsored, " + d.outside_payments + " from outside Fizzl, " + amounts(d.amounts) + " moved, " + num(d.fees_ccd) + " CCD in fees";
        svg += '<g class="day" tabindex="0" role="img" aria-label="' + esc(what) + '" data-day="' + day + '" data-x="' + (x0 + step / 2).toFixed(1) + '"><rect class="hit" x="' + x0.toFixed(1) + '" y="0" width="' + step.toFixed(1) + '" height="' + H + '" rx="8"/>';
        for (let k = 0; k < all; k++) {
          const col = k % cols, row = Math.floor(k / cols);
          const cx = x0 + step / 2 + (cols === 1 ? 0 : (col ? 1 : -1) * (r + 0.6));
          svg += '<circle class="bub' + (k >= all - out ? " out" : "") + '" cx="' + cx.toFixed(1) + '" cy="' + (H - r - 2 - row * (r * 2 + 2)).toFixed(1) + '" r="' + r.toFixed(1) + '"' + (first ? ' style="--d:' + (0.02 * n++).toFixed(2) + 's"' : ' style="animation:none"') + "/>";
        }
        svg += "</g>";
      });
      const grad = (id, a, b) => '<radialGradient id="' + id + '" cx=".34" cy=".28" r=".8"><stop offset="0" stop-color="#fff"/><stop offset=".16" stop-color="' + a + '"/><stop offset="1" stop-color="' + b + '"/></radialGradient>';
      box.innerHTML = '<svg viewBox="0 0 ' + W + " " + (H + 30) + '" height="' + (H + 30) + '" role="group" aria-label="Sponsored payments per day">' + "<defs>" + grad("gOwn", "#4c8f82", "#12322d") + grad("gOut", "#a5ffe2", "#2fbf92") + '</defs><line x1="0" y1="' + H + '" x2="' + W + '" y2="' + H + '"/>' + svg + '</svg><div class="tip" hidden></div>' + (per > 1 ? '<p class="note" style="margin:10px 0 0">One bubble stands for ' + per + " payments.</p>" : "");
    };
    const tip = (g) => {
      const t = box.querySelector(".tip");
      if (!t) return;
      if (!g) { t.hidden = true; return; }
      const d = byDay.get(g.dataset.day);
      t.innerHTML = "<b>" + esc(dayName(g.dataset.day)) + "</b>" + d.payments + " sponsored, " + d.outside_payments + " from outside<br>" + esc(amounts(d.amounts)) + " moved<br>" + esc(num(d.fees_ccd)) + " CCD in fees";
      t.hidden = false;
      const w = t.offsetWidth;
      t.style.left = Math.max(0, Math.min(box.clientWidth - w, Number(g.dataset.x) - w / 2)) + "px";
      t.style.top = -t.offsetHeight - 8 + "px";
    };
    draw();
    if (window.ResizeObserver) new ResizeObserver(draw).observe(box);
    const dayOf = (e) => (e.target.closest ? e.target.closest(".day") : null);
    box.addEventListener("pointerover", (e) => tip(dayOf(e)));
    box.addEventListener("pointerleave", () => tip(null));
    box.addEventListener("focusin", (e) => tip(dayOf(e)));
    box.addEventListener("focusout", () => tip(null));
    box.addEventListener("click", (e) => tip(dayOf(e)));
    box.addEventListener("keydown", (e) => { if (e.key === "Escape") tip(null); });
  }

  Promise.allSettled([
    fetch("/stats.json", { cache: "no-store" }).then((r) => r.ok ? r.json() : Promise.reject(r.status)),
    fetch("https://buy.fizzl.eu/v1/pay-stats").then((r) => r.ok ? r.json() : Promise.reject(r.status)),
  ]).then(([f, p]) => {
    const fac = f.status === "fulfilled" ? f.value : null;
    const pay = p.status === "fulfilled" ? p.value : null;
    if (fac) {
      const t = fac.total;
      $("facTiles").innerHTML = tile(t.payments, "payments sponsored, Fizzl's own included") + tile(t.outside_payments, "of them from outside Fizzl") + moneyTile(t.amounts, "moved") + tile(num(t.fees_ccd), "network fees Fizzl paid", "CCD") + tile(t.other_sponsored ?? 0, "mandates written or revoked");
      $("facNote").textContent = fac.period.from + " to " + fac.period.to + (fac.complete ? "" : " (older history not read)") + ". Sponsor " + short(fac.sponsor) + ".";
      $("balances").innerHTML = (fac.balances || []).map((b) => "<tr><td>" + esc(b.role) + '</td><td data-l="CCD"><b>' + esc(b.ccd == null ? "?" : num(b.ccd)) + '</b></td><td data-l="Account"><a class="mono" href="https://ccdexplorer.io/__CHAIN__/account/' + esc(b.address) + '">' + esc(short(b.address)) + "</a></td></tr>").join("");
      $("updated").textContent = "Updated " + new Date(fac.updated).toUTCString().slice(5, 22) + " UTC.";
      const ag = (fac.agents || [])[0];
      if (ag) {
        $("agentCard").hidden = false;
        $("agentTiles").innerHTML = tile(ag.payments, "purchases in 30 days") + moneyTile(ag.amounts, "spent");
        $("agentNote").innerHTML = 'Its account: <a class="mono" href="https://ccdexplorer.io/__CHAIN__/account/' + esc(ag.address) + '">' + esc(short(ag.address)) + "</a>. Its CCD balance is in the table below.";
        $("agentRows").innerHTML = (ag.last || []).map((p) => '<tr><td class="nw">' + esc(String(p.time || "").slice(0, 16).replace("T", " ")) + '</td><td data-l="Paid"><b>' + esc(num(p.amount) + " " + p.asset) + '</b></td><td data-l="To"><span class="mono">' + esc(short(p.to)) + '</span></td><td data-l="Transaction"><a class="mono" href="https://ccdexplorer.io/__CHAIN__/transaction/' + esc(p.tx) + '">' + esc(String(p.tx).slice(0, 8)) + "…</a></td></tr>").join("") || '<tr><td colspan="4">No purchases yet in this period.</td></tr>';
      }
      bubbles(fac);
    } else { $("facTiles").innerHTML = tile("–", "the chain could not be read just now"); $("balances").innerHTML = '<tr><td colspan="3">Could not be read just now.</td></tr>'; }
    if (pay) {
      const t = pay.total;
      $("payTiles").innerHTML = tile(t.paid_calls, "paid calls") + tile(t.outside_calls, "of them from outside Fizzl") + tile(usd(t.received_usd), "buyers paid") + tile(usd(t.sellers_usd), "Fizzl paid the APIs") + tile(usd(t.margin_usd), "margin") + tile(t.ccd_refunds, "CCD payments sent back");
      const coins = new Map();
      for (const [k, v] of Object.entries(t.by_network || {})) coins.set(netName(k), (coins.get(netName(k)) || 0) + v);
      $("payNote").textContent = "What buyers paid with: " + [...coins].sort((a, b) => b[1] - a[1]).map(([k, v]) => k + " " + usd(v)).join(", ") + ".";
    } else { $("payTiles").innerHTML = tile("–", "Fizzl Pay's numbers could not be read just now"); }
    const rows = new Map();
    for (const d of fac?.days || []) rows.set(d.day, { ...rows.get(d.day), fac: d });
    for (const d of pay?.days || []) rows.set(d.day, { ...rows.get(d.day), pay: d });
    $("days").innerHTML = [...rows.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([day, r]) => '<tr><td class="nw">' + esc(day) + '</td><td data-l="Sponsored">' + esc(r.fac?.payments ?? 0) + '</td><td data-l="From outside">' + esc(r.fac?.outside_payments ?? 0) + '</td><td data-l="Moved">' + esc(amounts(r.fac?.amounts)) + '</td><td data-l="Fees (CCD)">' + esc(num(r.fac?.fees_ccd)) + '</td><td data-l="Pay calls">' + esc(r.pay?.paid_calls ?? 0) + '</td><td data-l="Pay received">' + esc(usd(r.pay?.received_usd)) + "</td></tr>").join("") || '<tr><td colspan="7">' + (fac || pay ? "No payments in this period." : "Could not be read just now.") + "</td></tr>";
  });
})();
</script>
`;

/** The page for one facilitator: names its chain (mainnet or testnet) in the title and heading, also without JavaScript. */
export function statsPage(chain, site = {}) {
  const name = chain === 'testnet' ? 'testnet' : 'mainnet';
  const note = name === 'testnet'
    ? '<p>Test CCD only, no real money. Fizzl\'s own test account (3acK…) is not counted as outside.</p>'
    : '';
  const fill = (s) => s.replaceAll('__CHAIN__', name).replace('__TESTNET_NOTE__', note).replace('__CHIP__', chip(name)).replace('__ART__', art('roll.webp'));
  return page({
    title: `Fizzl on Concordium: the numbers (${name === 'testnet' ? 'Testnet' : 'Mainnet'})`,
    description: "Payments this Concordium x402 facilitator sponsored, per day, from the chain; the network fees it paid; its CCD balances; and Fizzl Pay's paid calls, sellers paid and margin.",
    here: 'stats', site: { stats: true, ...site, net: name }, body: fill(BODY), script: fill(SCRIPT),
  });
}
