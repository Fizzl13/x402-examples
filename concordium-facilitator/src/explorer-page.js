// The transactions pages, drawn on the server so they work without JavaScript:
//   GET /transactions        every transaction this facilitator's sponsor paid the fee for, with a search bar, the
//                            kind of each (from its memo), Fizzl's own accounts by name, payments from outside Fizzl
//                            marked, and a switch to show only those
//   GET /transactions/<hash> one transaction: what moved between whom, its memo as text and the receipt fingerprint in
//                            it, and who the payee is according to Concordium (the payee account's identity credential)
// The data is src/explorer.js; hashes and accounts also link to CCDExplorer.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n = 6) => (s && s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s ?? '');
const num = (v) => (v === null || v === undefined ? '' : Number(v).toLocaleString('en-GB', { maximumFractionDigits: 6 }));

const CHAINS = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': { name: 'Mainnet', explorer: 'mainnet', other: { label: 'Testnet', url: 'https://ccd-facilitator.fizzl.eu/transactions' } },
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': { name: 'Testnet', explorer: 'testnet', other: { label: 'Mainnet', url: 'https://checkout.fizzl.eu/transactions' } },
};
const chainOf = (network) => CHAINS[network] || { name: 'Concordium', explorer: 'mainnet', other: null };

const STYLE = `
  :root { --bg:#020708; --panel:#0a1513; --mint:#61f5c3; --ccd:#7fb2ff; --amber:#f5b94a; --red:#ff7a7a; --text:#f4f8f7; --muted:#a8b5b2; --line:rgba(97,245,195,.28); --soft:rgba(255,255,255,.08); color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
  main { max-width: 1160px; margin: 0 auto; padding-block: 28px 56px; padding-left: max(16px, env(safe-area-inset-left)); padding-right: max(16px, env(safe-area-inset-right)); display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
  h1 { font-size: clamp(22px, 4.5vw, 30px); line-height: 1.2; margin: 0; text-wrap: balance; overflow-wrap: anywhere; }
  .chain { display: inline-block; vertical-align: middle; font-size: 12px; letter-spacing: .08em; text-transform: uppercase; padding: 3px 10px; border-radius: 999px; border: 1px solid; margin-left: 6px; }
  .chain-mainnet { color: var(--mint); border-color: var(--mint); } .chain-testnet { color: var(--amber); border-color: var(--amber); }
  p { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
  a { color: var(--mint); text-decoration: none; } a:hover { text-decoration: underline; }
  form { display: flex; gap: 8px; flex-wrap: wrap; }
  input[type=search] { flex: 1 1 320px; min-width: 0; background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 12px; padding: 12px 14px; font: inherit; }
  button { background: var(--mint); color: #02110c; border: 0; border-radius: 12px; padding: 12px 18px; font: inherit; font-weight: 600; cursor: pointer; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 6px 0; min-width: 0; }
  .scroll { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--soft); white-space: nowrap; vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
  .num { text-align: right; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; }
  .ext { font-size: 12px; opacity: .7; }
  .asset { color: var(--ccd); } .ok { color: var(--mint); } .bad { color: var(--red); } .dim { color: var(--muted); }
  .name { color: var(--text); }
  .tag { display: inline-block; font-size: 11px; letter-spacing: .04em; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--soft); color: var(--muted); }
  .tag.out { color: var(--amber); border-color: rgba(245,185,74,.5); }
  .kind { display: inline-block; font-size: 12px; padding: 2px 9px; border-radius: 8px; background: rgba(127,178,255,.12); color: var(--ccd); }
  .kind.refund { background: rgba(245,185,74,.12); color: var(--amber); }
  .switch { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .switch a { padding: 6px 12px; border-radius: 999px; border: 1px solid var(--soft); color: var(--muted); font-size: 14px; }
  .switch a.on { border-color: var(--mint); color: var(--mint); }
  .pager { display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  .note { font-size: 13px; }
  dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 10px 18px; margin: 0; padding: 16px 18px; }
  dt { color: var(--muted); } dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
  pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); }
  @media (max-width: 560px) { dl { grid-template-columns: 1fr; gap: 2px 0; } dd { margin-bottom: 10px; } }
`;

const head = (title, description) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<meta name="theme-color" content="#020708">
<style>${STYLE}</style>
</head>
<body>
<main>`;

function links(chain, explorer) {
  const acct = (a, name, outside) => {
    if (!a) return '<span class="dim">—</span>';
    const label = name ? `<span class="name">${esc(name)}</span> ` : '';
    const out = outside ? ' <span class="tag out" title="not one of Fizzl\'s own accounts">outside</span>' : '';
    return `${label}<a class="mono" href="/transactions?q=${encodeURIComponent(a)}" title="${esc(a)}: all its transactions here">${esc(short(a))}</a> <a class="ext" href="https://ccdexplorer.io/${explorer}/account/${esc(a)}" target="_blank" rel="noopener" title="${esc(a)} on CCDExplorer">↗</a>${out}`;
  };
  return { acct };
}

const kindTag = (k) => `<span class="kind${k === 'Refund' ? ' refund' : ''}">${esc(k)}</span>`;

export function explorerPage(ans, { error = null } = {}) {
  const chain = chainOf(ans?.network);
  const { acct } = links(chain, chain.explorer);
  const cls = chain.name === 'Testnet' ? 'chain-testnet' : 'chain-mainnet';
  const when = (t) => (t ? `<time datetime="${esc(t)}">${esc(t.slice(0, 16).replace('T', ' '))}</time>` : '');
  const rows = (ans?.items || []).map((r) => `<tr>
  <td>${when(r.time)}</td>
  <td>${r.ok ? '<span class="ok" title="succeeded">✓</span>' : '<span class="bad" title="failed on chain">✕</span>'}</td>
  <td>${kindTag(r.kind)}</td>
  <td><a class="mono" href="/transactions/${esc(r.tx)}" title="${esc(r.tx)}: details">${esc(short(r.tx, 8))}</a></td>
  <td>${acct(r.from, r.from_name, r.outside)}</td>
  <td>${acct(r.to, r.to_name, false)}</td>
  <td class="num">${r.asset && r.amount !== null ? `${esc(num(r.amount))} <span class="asset">${esc(r.asset)}</span>` : '<span class="dim">—</span>'}</td>
  <td class="num dim">${esc(num(r.fee_ccd))}</td>
</tr>`).join('');
  const q = ans?.q ?? '';
  const qs = (extra) => `/transactions?${new URLSearchParams({ ...(q ? { q } : {}), ...extra })}`;
  const pageLink = (p) => qs({ ...(ans?.outside ? { who: 'outside' } : {}), page: String(p) });
  const pager = ans && ans.pages > 1 ? `<nav class="pager">${ans.page > 1 ? `<a href="${esc(pageLink(ans.page - 1))}">← Newer</a>` : '<span></span>'}<span class="dim">Page ${ans.page} of ${ans.pages}</span>${ans.page < ans.pages ? `<a href="${esc(pageLink(ans.page + 1))}">Older →</a>` : '<span></span>'}</nav>` : '';
  const fees = ans ? Number(ans.fees_ccd).toLocaleString('en-GB', { maximumFractionDigits: 2 }) : '';
  const summary = ans ? (q
    ? `${ans.total} transaction${ans.total === 1 ? '' : 's'} match <b>${esc(q)}</b>. <a href="/transactions">Show all</a>`
    : `${ans.succeeded} sponsored transactions${ans.outside ? ' from outside Fizzl' : ''}, ${fees} CCD in network fees paid by this facilitator, not by the buyers.`) : '';
  const sw = ans ? `<div class="switch"><a class="${ans.outside ? '' : 'on'}" href="${esc(qs({}))}">All</a><a class="${ans.outside ? 'on' : ''}" href="${esc(qs({ who: 'outside' }))}">Only from outside Fizzl (${ans.outside_count})</a></div>` : '';
  return `${head(`Fizzl facilitator transactions (Concordium ${chain.name})`, 'Every transaction the Fizzl x402 facilitator for Concordium sponsored, read from the chain: who paid whom, what kind, with search by transaction, account, token or date.')}
  <h1>Transactions <span class="chain ${cls}">Concordium ${esc(chain.name)}</span></h1>
  <p>Every transaction the Fizzl x402 facilitator paid the network fee for, read from the chain${ans?.sponsor ? ` (sponsor account <a class="mono" href="https://ccdexplorer.io/${chain.explorer}/account/${esc(ans.sponsor)}" target="_blank" rel="noopener">${esc(short(ans.sponsor))}</a>)` : ''}. Fizzl's own accounts are shown by name; every other payer is marked <span class="tag out">outside</span>.</p>
  <form method="get" action="/transactions" role="search">
    <input type="search" name="q" value="${esc(q)}" placeholder="Transaction hash, account, token (CCD, EURR…), kind (refund) or date (2026-12-08)" aria-label="Search transactions" autocomplete="off" spellcheck="false">
    ${ans?.outside ? '<input type="hidden" name="who" value="outside">' : ''}
    <button type="submit">Search</button>
  </form>
  ${sw}
  ${error ? `<p class="bad">${esc(error)}</p>` : `<p>${summary}</p>`}
  ${ans ? `<div class="card"><div class="scroll"><table>
    <thead><tr><th>Time (UTC)</th><th>OK</th><th>Kind</th><th>Transaction</th><th>From</th><th>To</th><th class="num">Amount</th><th class="num">Fee paid (CCD)</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8" class="dim">No transactions match.</td></tr>'}</tbody>
  </table></div></div>` : ''}
  ${pager}
  <p class="note">${ans?.partial ? 'Only the newest transactions are read; older ones are on CCDExplorer. ' : ''}${ans?.read_at ? `Read at ${esc(ans.read_at.slice(0, 16).replace('T', ' '))} UTC from Concordium's wallet proxy. ` : ''}As JSON: <a href="/transactions.json${q ? `?q=${encodeURIComponent(q)}` : ''}">/transactions.json</a>.${chain.other ? ` <a href="${chain.other.url}">${chain.other.label} transactions</a> ·` : ''} <a href="/facilitator">This facilitator</a> · <a href="/stats">Numbers</a> · <a href="/checkout">Fizzl Checkout</a></p>
</main>
</body>
</html>`;
}

// What Concordium says about the payee (src/identity.js check({ payTo })), in words.
function payeeLine(id) {
  if (id === undefined) return '<span class="dim">Not checked.</span>';
  if (!id) return '<span class="dim">Could not be read from Concordium just now.</span>';
  const c = id.credential;
  if (c?.provider) return `${c.expired ? '<span class="bad">Expired</span>' : '<span class="ok">✓ Verified</span>'} by identity provider <b>${esc(c.provider)}</b>${c.validTo ? `, valid until ${esc(String(c.validTo).replace(/^(\d{4})(\d{2})$/, '$1-$2'))}` : ''}. Every Concordium account is opened from an identity a regulated provider checked; only the provider is shown here, never the person.`;
  return `<span class="dim">${esc(id.outcome || 'no identity credential found')}</span>`;
}

export function transactionPage(network, row, { identity, notFound = null } = {}) {
  const chain = chainOf(network);
  const { acct } = links(chain, chain.explorer);
  const cls = chain.name === 'Testnet' ? 'chain-testnet' : 'chain-mainnet';
  if (!row) {
    return `${head(`Transaction not found (Concordium ${chain.name})`, 'A transaction this facilitator did not sponsor.')}
  <h1>Not found <span class="chain ${cls}">Concordium ${esc(chain.name)}</span></h1>
  <p>${notFound ? `<span class="mono">${esc(short(notFound, 10))}</span> is not` : 'That is not'} a transaction this facilitator paid the fee for${notFound && /^[0-9a-f]{64}$/.test(notFound) ? `. It may still be on chain: <a href="https://ccdexplorer.io/${chain.explorer}/transaction/${esc(notFound)}" target="_blank" rel="noopener">look it up on CCDExplorer</a>` : ''}.</p>
  <p><a href="/transactions">← All transactions</a></p>
</main>
</body>
</html>`;
  }
  let memo = row.memo;
  try { memo = JSON.stringify(JSON.parse(row.memo), null, 2); } catch { /* plain text */ }
  return `${head(`Transaction ${short(row.tx, 8)} (Concordium ${chain.name})`, `A ${row.kind} the Fizzl x402 facilitator sponsored on Concordium ${chain.name}.`)}
  <p><a href="/transactions">← All transactions</a></p>
  <h1>${esc(row.kind)} <span class="chain ${cls}">Concordium ${esc(chain.name)}</span></h1>
  <div class="card"><dl>
    <dt>Status</dt><dd>${row.ok ? '<span class="ok">✓ Succeeded</span>' : '<span class="bad">✕ Failed on chain</span>'}</dd>
    <dt>Time</dt><dd>${row.time ? esc(row.time.replace('T', ' ').replace(/\.\d+Z$/, ' UTC')) : '—'}</dd>
    <dt>Amount</dt><dd>${row.asset && row.amount !== null ? `<b>${esc(num(row.amount))}</b> <span class="asset">${esc(row.asset)}</span>` : '<span class="dim">no money moved</span>'}</dd>
    <dt>From</dt><dd>${acct(row.from, row.from_name, row.outside)}<br><span class="mono dim">${esc(row.from)}</span></dd>
    <dt>To</dt><dd>${acct(row.to, row.to_name, false)}<br><span class="mono dim">${esc(row.to ?? '')}</span></dd>
    <dt>Payee's identity</dt><dd>${row.to ? payeeLine(identity) : '<span class="dim">—</span>'}</dd>
    <dt>Network fee</dt><dd>${esc(num(row.fee_ccd))} CCD, paid by this facilitator's sponsor, not by the payer</dd>
    <dt>Memo</dt><dd>${memo ? `<pre>${esc(memo)}</pre>` : '<span class="dim">none</span>'}</dd>
    ${row.receipt ? `<dt>Receipt fingerprint</dt><dd class="mono">${esc(row.receipt)}<br><span class="dim">The buyer's receipt hashes to this value: whoever holds the receipt can prove this payment was for it (POST /receipt checks one).</span></dd>` : ''}
    <dt>Transaction</dt><dd class="mono">${esc(row.tx)}<br><a href="https://ccdexplorer.io/${chain.explorer}/transaction/${esc(row.tx)}" target="_blank" rel="noopener">See it on CCDExplorer ↗</a></dd>
  </dl></div>
</main>
</body>
</html>`;
}
