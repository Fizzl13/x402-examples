// The transactions pages, drawn on the server so they work without JavaScript:
//   GET /transactions        every transaction this facilitator's sponsor paid the fee for, with a search bar, the
//                            kind of each (from its memo), Fizzl's own accounts by name, payments from outside Fizzl
//                            marked, and a switch to show only those
//   GET /transactions/<hash> one transaction: what moved between whom, its memo as text and the receipt fingerprint in
//                            it, and who the payee is according to Concordium (the payee account's identity credential)
// The data is src/explorer.js; hashes and accounts also link to CCDExplorer. The look is src/site.js and site/site.css:
// on a phone each row of the table is a small card.
import { art, chip, page as sitePage } from './site.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n = 6) => (s && s.length > 2 * n + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s ?? '');
const num = (v) => (v === null || v === undefined ? '' : Number(v).toLocaleString('en-GB', { maximumFractionDigits: 6 }));

const CHAINS = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': { name: 'Mainnet', explorer: 'mainnet', other: { label: 'Testnet', url: 'https://ccd-facilitator.fizzl.eu/transactions' } },
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': { name: 'Testnet', explorer: 'testnet', other: { label: 'Mainnet', url: 'https://checkout.fizzl.eu/transactions' } },
};
const chainOf = (network) => CHAINS[network] || { name: 'Concordium', explorer: 'mainnet', other: null };

const netOf = (chain) => (chain.name === 'Testnet' ? 'testnet' : 'mainnet');

function links(chain, explorer) {
  const acct = (a, name, outside) => {
    if (!a) return '<span class="dim">none</span>';
    const label = name ? `<span class="name">${esc(name)}</span> ` : '';
    const out = outside ? ' <span class="tag out" title="not one of Fizzl\'s own accounts">outside</span>' : '';
    return `<span>${label}<a class="mono" href="/transactions?q=${encodeURIComponent(a)}" title="${esc(a)}: all its transactions here">${esc(short(a))}</a> <a class="ext" href="https://ccdexplorer.io/${explorer}/account/${esc(a)}" target="_blank" rel="noopener" title="${esc(a)} on CCDExplorer">↗</a>${out}</span>`;
  };
  return { acct };
}

const kindTag = (k) => `<span class="kind${k === 'Refund' ? ' refund' : ''}">${esc(k)}</span>`;

export function explorerPage(ans, { error = null, site = {} } = {}) {
  const chain = chainOf(ans?.network);
  const { acct } = links(chain, chain.explorer);
  const when = (t) => (t ? `<time datetime="${esc(t)}">${esc(t.slice(0, 16).replace('T', ' '))}</time>` : '');
  const rows = (ans?.items || []).map((r) => `<tr>
  <td class="nw"><span>${when(r.time)}${r.ok ? '' : ' <span class="bad">failed</span>'}</span></td>
  <td data-l="Kind"><span>${kindTag(r.kind)}</span></td>
  <td data-l="Amount" class="nw">${r.asset && r.amount !== null ? `<span><b>${esc(num(r.amount))}</b> <span class="asset">${esc(r.asset)}</span></span>` : '<span class="dim">none</span>'}</td>
  <td data-l="From">${acct(r.from, r.from_name, r.outside)}</td>
  <td data-l="To">${acct(r.to, r.to_name, false)}</td>
  <td data-l="Fee paid" class="nw">${esc(num(r.fee_ccd))}</td>
  <td data-l="Transaction"><a class="mono" href="/transactions/${esc(r.tx)}" title="${esc(r.tx)}: details">${esc(short(r.tx, 5))}</a></td>
</tr>`).join('');
  const q = ans?.q ?? '';
  const qs = (extra) => `/transactions?${new URLSearchParams({ ...(q ? { q } : {}), ...extra })}`;
  const pageLink = (p) => qs({ ...(ans?.outside ? { who: 'outside' } : {}), page: String(p) });
  const pager = ans && ans.pages > 1 ? `<nav class="pager" aria-label="Pages">${ans.page > 1 ? `<a href="${esc(pageLink(ans.page - 1))}">← Newer</a>` : '<span></span>'}<span class="dim">Page ${ans.page} of ${ans.pages}</span>${ans.page < ans.pages ? `<a href="${esc(pageLink(ans.page + 1))}">Older →</a>` : '<span></span>'}</nav>` : '';
  const fees = ans ? Number(ans.fees_ccd).toLocaleString('en-GB', { maximumFractionDigits: 2 }) : '';
  const summary = ans ? (q
    ? `${ans.total} transaction${ans.total === 1 ? '' : 's'} match <b>${esc(q)}</b>. <a href="/transactions">Show all</a>`
    : `${ans.succeeded} sponsored transactions${ans.outside ? ' from outside Fizzl' : ''}, ${fees} CCD in network fees paid by this facilitator, not by the buyers.`) : '';
  const sw = ans ? `<div class="switch"><a${ans.outside ? '' : ' class="on" aria-current="true"'} href="${esc(qs({}))}">All</a><a${ans.outside ? ' class="on" aria-current="true"' : ''} href="${esc(qs({ who: 'outside' }))}">Only from outside Fizzl (${ans.outside_count})</a></div>` : '';
  const body = `<section class="hero small">
  <div>
    <h1>Transactions ${chip(netOf(chain), `Concordium ${chain.name}`)}</h1>
    <p class="sub">Every transaction the Fizzl x402 facilitator paid the network fee for, read from the chain${ans?.sponsor ? ` (sponsor account <a class="mono" href="https://ccdexplorer.io/${chain.explorer}/account/${esc(ans.sponsor)}" target="_blank" rel="noopener">${esc(short(ans.sponsor))}</a>)` : ''}. Fizzl's own accounts are shown by name; every other payer is marked <span class="tag out">outside</span>.</p>
  </div>
  ${art('roll.webp')}
</section>
<form class="search" method="get" action="/transactions" role="search">
  <input type="search" name="q" value="${esc(q)}" placeholder="Hash, account, token, kind or date" aria-label="Search transactions by hash, account, token (CCD, EURR), kind (refund) or date (2026-12-08)" autocomplete="off" spellcheck="false">
  ${ans?.outside ? '<input type="hidden" name="who" value="outside">' : ''}
  <button type="submit">Search</button>
</form>
${sw}
${error ? `<p class="sum bad">${esc(error)}</p>` : `<p class="sum">${summary}</p>`}
${ans ? `<div class="table"><table>
  <thead><tr><th>Time (UTC)</th><th>Kind</th><th>Amount</th><th>From</th><th>To</th><th>Fee paid (CCD)</th><th>Transaction</th></tr></thead>
  <tbody>${rows || '<tr><td colspan="7" class="dim">No transactions match.</td></tr>'}</tbody>
</table></div>` : ''}
${pager}
<p class="note" style="margin-top:26px">${ans?.partial ? 'Only the newest transactions are read; older ones are on CCDExplorer. ' : ''}${ans?.read_at ? `Read at ${esc(ans.read_at.slice(0, 16).replace('T', ' '))} UTC from Concordium's wallet proxy. ` : ''}As JSON: <a href="/transactions.json${q ? `?q=${encodeURIComponent(q)}` : ''}">/transactions.json</a>.${chain.other ? ` <a href="${chain.other.url}">${chain.other.label} transactions</a>.` : ''}</p>`;
  return sitePage({ title: `Fizzl facilitator transactions (Concordium ${chain.name})`, description: 'Every transaction the Fizzl x402 facilitator for Concordium sponsored, read from the chain: who paid whom, what kind, with search by transaction, account, token or date.', here: 'transactions', site: { transactions: true, ...site, net: netOf(chain) }, body });
}

// What Concordium says about the payee (src/identity.js check({ payTo })), in words.
function payeeLine(id) {
  if (id === undefined) return '<span class="dim">Not checked.</span>';
  if (!id) return '<span class="dim">Could not be read from Concordium just now.</span>';
  const c = id.credential;
  if (c?.provider) return `${c.expired ? '<span class="bad">Expired</span>' : '<span class="ok">✓ Verified</span>'} by identity provider <b>${esc(c.provider)}</b>${c.validTo ? `, valid until ${esc(String(c.validTo).replace(/^(\d{4})(\d{2})$/, '$1-$2'))}` : ''}. Every Concordium account is opened from an identity a regulated provider checked; only the provider is shown here, never the person.`;
  return `<span class="dim">${esc(id.outcome || 'no identity credential found')}</span>`;
}

export function transactionPage(network, row, { identity, notFound = null, site = {} } = {}) {
  const chain = chainOf(network);
  const { acct } = links(chain, chain.explorer);
  const net = netOf(chain);
  const label = chip(net, `Concordium ${chain.name}`);
  const wrap = (title, description, body) => sitePage({ title, description, here: 'transactions', site: { transactions: true, ...site, net }, body: `<p style="margin:26px 0 0"><a href="/transactions">← All transactions</a></p>\n${body}` });
  if (!row) {
    return wrap(`Transaction not found (Concordium ${chain.name})`, 'A transaction this facilitator did not sponsor.', `<section class="hero small" style="padding-top:28px"><div>
  <h1>Not found ${label}</h1>
  <p class="sub">${notFound ? `<span class="mono">${esc(short(notFound, 10))}</span> is not` : 'That is not'} a transaction this facilitator paid the fee for${notFound && /^[0-9a-f]{64}$/.test(notFound) ? `. It may still be on chain: <a href="https://ccdexplorer.io/${chain.explorer}/transaction/${esc(notFound)}" target="_blank" rel="noopener">look it up on CCDExplorer</a>` : ''}.</p>
</div>${art('roll.webp')}</section>`);
  }
  let memo = row.memo;
  try { memo = JSON.stringify(JSON.parse(row.memo), null, 2); } catch { /* plain text */ }
  const money = row.asset && row.amount !== null;
  const who = (name, account) => `<b>${esc(name || short(account))}</b>`;
  return wrap(`Transaction ${short(row.tx, 8)} (Concordium ${chain.name})`, `A ${row.kind} the Fizzl x402 facilitator sponsored on Concordium ${chain.name}.`, `<section class="hero plain" style="padding-top:28px"><div>
  <h1>${esc(row.kind)} ${label}</h1>
  <p class="sub">${row.ok ? '<span class="ok">Succeeded</span>' : '<span class="bad">Failed on chain</span>'}${row.time ? ` on ${esc(row.time.replace('T', ' at ').replace(/(\.\d+)?Z$/, ' UTC'))}` : ''}. The network fee was ${esc(num(row.fee_ccd))} CCD, paid by this facilitator's sponsor, not by the payer.</p>
</div></section>
${row.to ? `<div class="move${row.ok ? '' : ' failed'}" aria-hidden="true">
  <div class="orb"><small>From</small>${who(row.from_name, row.from)}</div>
  <div class="across"><b>${money ? esc(num(row.amount)) : 'No money'}</b><small>${money ? esc(row.asset) : 'moved'}</small></div>
  <div class="orb"><small>To</small>${who(row.to_name, row.to)}</div>
</div>` : ''}
<div class="sheet"><dl>
  <dt>Amount</dt><dd>${money ? `<b>${esc(num(row.amount))}</b> <span class="asset">${esc(row.asset)}</span>` : '<span class="dim">no money moved</span>'}</dd>
  <dt>From</dt><dd>${acct(row.from, row.from_name, row.outside)}<br><span class="mono dim">${esc(row.from)}</span></dd>
  <dt>To</dt><dd>${acct(row.to, row.to_name, false)}<br><span class="mono dim">${esc(row.to ?? '')}</span></dd>
  <dt>Payee's identity</dt><dd>${row.to ? payeeLine(identity) : '<span class="dim">no payee</span>'}</dd>
  <dt>Memo</dt><dd>${memo ? `<pre>${esc(memo)}</pre>` : '<span class="dim">none</span>'}</dd>
  ${row.receipt ? `<dt>Receipt fingerprint</dt><dd><span class="mono">${esc(row.receipt)}</span><br><span class="dim">The buyer's receipt hashes to this value: whoever holds the receipt can prove this payment was for it (POST /receipt checks one).</span></dd>` : ''}
  <dt>Transaction</dt><dd><span class="mono">${esc(row.tx)}</span><br><a href="https://ccdexplorer.io/${chain.explorer}/transaction/${esc(row.tx)}" target="_blank" rel="noopener">See it on CCDExplorer ↗</a></dd>
</dl></div>`);
}
