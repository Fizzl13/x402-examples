// The transactions page (GET /transactions in a browser): every transaction this facilitator's sponsor paid the fee
// for, with a search bar, drawn on the server so it works without JavaScript. The data is GET /transactions.json
// (src/explorer.js); each hash and account links to CCDExplorer, and an account also to a search for it here.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n = 6) => (s && s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s ?? '');
const num = (v) => (v === null || v === undefined ? '' : Number(v).toLocaleString('en-GB', { maximumFractionDigits: 6 }));

const CHAINS = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': { name: 'Mainnet', explorer: 'mainnet', other: { label: 'Testnet', url: 'https://ccd-facilitator.fizzl.eu/transactions' } },
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': { name: 'Testnet', explorer: 'testnet', other: { label: 'Mainnet', url: 'https://checkout.fizzl.eu/transactions' } },
};

export function explorerPage(ans, { error = null } = {}) {
  const chain = CHAINS[ans?.network] || { name: 'Concordium', explorer: 'mainnet', other: null };
  const cls = chain.name === 'Testnet' ? 'chain-testnet' : 'chain-mainnet';
  const tx = (h) => `<a class="mono" href="https://ccdexplorer.io/${chain.explorer}/transaction/${esc(h)}" target="_blank" rel="noopener" title="${esc(h)}">${esc(short(h, 8))}</a>`;
  const acct = (a) => (a ? `<a class="mono" href="/transactions?q=${encodeURIComponent(a)}" title="${esc(a)} — all its transactions here">${esc(short(a))}</a> <a class="ext" href="https://ccdexplorer.io/${chain.explorer}/account/${esc(a)}" target="_blank" rel="noopener" title="${esc(a)} on CCDExplorer">↗</a>` : '<span class="dim">—</span>');
  const when = (t) => (t ? `<time datetime="${esc(t)}">${esc(t.slice(0, 16).replace('T', ' '))}</time>` : '');
  const rows = (ans?.items || []).map((r) => `<tr>
  <td>${when(r.time)}</td>
  <td>${r.ok ? '<span class="ok">✓</span>' : '<span class="bad" title="failed on chain">✕</span>'}</td>
  <td>${tx(r.tx)}</td>
  <td>${acct(r.from)}</td>
  <td>${acct(r.to)}</td>
  <td class="num">${r.kind === 'payment' ? `${esc(num(r.amount))} <span class="asset">${esc(r.asset)}</span>` : `<span class="dim">${esc(r.kind)}</span>`}</td>
  <td class="num dim">${esc(num(r.fee_ccd))}</td>
</tr>`).join('');
  const q = ans?.q ?? '';
  const pageLink = (p) => `/transactions?${new URLSearchParams({ ...(q ? { q } : {}), page: String(p) })}`;
  const pager = ans && ans.pages > 1 ? `<nav class="pager">${ans.page > 1 ? `<a href="${esc(pageLink(ans.page - 1))}">← Newer</a>` : '<span></span>'}<span class="dim">Page ${ans.page} of ${ans.pages}</span>${ans.page < ans.pages ? `<a href="${esc(pageLink(ans.page + 1))}">Older →</a>` : '<span></span>'}</nav>` : '';
  const summary = ans ? (q
    ? `${ans.total} transaction${ans.total === 1 ? '' : 's'} match <b>${esc(q)}</b>. <a href="/transactions">Show all</a>`
    : `${ans.succeeded} sponsored transactions, ${Number(ans.fees_ccd).toLocaleString('en-GB', { maximumFractionDigits: 2 })} CCD in network fees paid by this facilitator, not by the buyers.`) : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Fizzl facilitator transactions (Concordium ${esc(chain.name)})</title>
<meta name="description" content="Every transaction the Fizzl x402 facilitator for Concordium sponsored, read from the chain, with search by transaction, account, token or date.">
<meta name="theme-color" content="#020708">
<style>
  :root { --bg:#020708; --panel:#0a1513; --mint:#61f5c3; --ccd:#7fb2ff; --amber:#f5b94a; --red:#ff7a7a; --text:#f4f8f7; --muted:#a8b5b2; --line:rgba(97,245,195,.28); --soft:rgba(255,255,255,.08); color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  main { max-width: 1100px; margin: 0 auto; padding-block: 28px 56px; padding-left: max(16px, env(safe-area-inset-left)); padding-right: max(16px, env(safe-area-inset-right)); display: grid; gap: 16px; }
  h1 { font-size: clamp(22px, 4.5vw, 30px); line-height: 1.2; margin: 0; text-wrap: balance; }
  .chain { display: inline-block; vertical-align: middle; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; padding: 3px 10px; border-radius: 999px; border: 1px solid; margin-left: 6px; }
  .chain-mainnet { color: var(--mint); border-color: var(--mint); } .chain-testnet { color: var(--amber); border-color: var(--amber); }
  p { margin: 0; color: var(--muted); }
  a { color: var(--mint); text-decoration: none; } a:hover { text-decoration: underline; }
  form { display: flex; gap: 8px; flex-wrap: wrap; }
  input[type=search] { flex: 1 1 320px; min-width: 0; background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; font: inherit; }
  button { background: var(--mint); color: #02110c; border: 0; border-radius: 12px; padding: 12px 18px; font: inherit; font-weight: 600; cursor: pointer; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 6px 0; min-width: 0; }
  .scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--soft); white-space: nowrap; }
  tr:last-child td { border-bottom: 0; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
  .num { text-align: right; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  .ext { font-size: 12px; opacity: .7; }
  .asset { color: var(--ccd); } .ok { color: var(--mint); } .bad { color: var(--red); } .dim { color: var(--muted); }
  .pager { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .note { font-size: 13px; }
  .hint { font-size: 13px; }
</style>
</head>
<body>
<main>
  <h1>Transactions <span class="chain ${cls}">Concordium ${esc(chain.name)}</span></h1>
  <p>Every transaction the Fizzl x402 facilitator paid the network fee for, read from the chain${ans?.sponsor ? ` (sponsor account <a class="mono" href="https://ccdexplorer.io/${chain.explorer}/account/${esc(ans.sponsor)}" target="_blank" rel="noopener">${esc(short(ans.sponsor))}</a>)` : ''}.</p>
  <form method="get" action="/transactions" role="search">
    <input type="search" name="q" value="${esc(q)}" placeholder="Transaction hash, account, token (CCD, EURR…) or date (2026-12-08)" aria-label="Search transactions" autocomplete="off" spellcheck="false">
    <button type="submit">Search</button>
  </form>
  ${error ? `<p class="bad">${esc(error)}</p>` : `<p>${summary}</p>`}
  ${ans ? `<div class="card"><div class="scroll"><table>
    <thead><tr><th>Time (UTC)</th><th>OK</th><th>Transaction</th><th>From</th><th>To</th><th class="num">Amount</th><th class="num">Fee paid (CCD)</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="dim">No transactions match.</td></tr>'}</tbody>
  </table></div></div>` : ''}
  ${pager}
  <p class="note">${ans?.partial ? 'Only the newest transactions are read; older ones are on CCDExplorer. ' : ''}Read ${ans?.read_at ? `at ${esc(ans.read_at.slice(0, 16).replace('T', ' '))} UTC` : ''} from Concordium's wallet proxy. As JSON: <a href="/transactions.json${q ? `?q=${encodeURIComponent(q)}` : ''}">/transactions.json</a>.${chain.other ? ` <a href="${chain.other.url}">${chain.other.label} transactions</a> ·` : ''} <a href="/facilitator">This facilitator</a> · <a href="/stats">Numbers</a> · <a href="/checkout">Fizzl Checkout</a></p>
</main>
</body>
</html>`;
}
