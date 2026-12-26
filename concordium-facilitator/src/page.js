// The facilitator's home page (GET /): what it is, its live state, and how a seller or buyer uses it.
// Drawn on the server, no scripts; the style, bars and footer come from src/site.js.
import { buyerProofPage } from './proof.js';
import { NETWORKS } from './scheme.js';
import { art, page as sitePage } from './site.js';

const NAMES = {
  'ccd:9dd9ca4d19e9393877d2c44b70f89acb': { name: 'Concordium mainnet', scan: 'https://ccdexplorer.io/mainnet' },
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': { name: 'Concordium testnet', scan: 'https://ccdexplorer.io/testnet' },
};
// The first payment this facilitator settled, per network (shown as proof it works).
const FIRST = {
  'ccd:4221332d34e1694168c2a0c0b3fd0f27': { tx: '1b2edc98d09914df0df49a96ff3371cdd6edbdf4c9390ce5d9e522b093254c98', when: '6 Nov 2026', what: '0.001 CCD, buyer fee 0' },
};
const SOURCE = 'https://github.com/Fizzl13/x402-examples/tree/main/concordium-facilitator';
const SPEC = 'https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_concordium.md';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (s) => (s.length > 16 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s);

// A section of the page: its heading on the left, the text on the right.
const sec = (title, body, id = '') => `<section class="sec"${id ? ` id="${id}"` : ''}><div><h2>${title}</h2></div><div class="main">${body}</div></section>`;

// The latest sponsored payments, from the chain (src/history.js).
function recentTable(history, net, tx, acct, transactions) {
  if (!history?.recent?.length) return '';
  const rows = history.recent.map((p) => `<tr><td class="nw">${p.time ? esc(p.time.slice(0, 16).replace('T', ' ')) : ''}</td><td data-l="Amount"><b>${p.amount !== null ? `${esc(p.amount)} ${esc(p.asset ?? '')}` : '–'}</b></td><td data-l="To"><a class="mono" href="${esc(acct(p.to ?? ''))}">${esc(short(p.to ?? ''))}</a></td><td data-l="Fee">${esc(p.fee_ccd ?? '')}</td><td data-l="Transaction"><span><a class="mono" href="${esc(tx(p.tx))}">${esc(short(p.tx))}</a>${p.ok ? '' : ' <span class="bad">failed</span>'}</span></td></tr>`).join('');
  return `<section class="sec wide"><h2>Latest payments</h2><p>Read from the chain: every transfer this facilitator's account sponsored. The buyer paid no fee; the fee column is what the sponsor paid (${esc(net.name)} CCD).${transactions ? ' <a href="/transactions">All transactions, with search</a>.' : ''}</p>
<div class="table"><table><thead><tr><th>Time (UTC)</th><th>Amount</th><th>To</th><th>Fee</th><th>Transaction</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

// Who runs this facilitator and the limits it enforces: the same `operator` block GET /supported gives programs
// (src/app.js operatorBlock), for people.
function operatorSection(op) {
  if (!op) return '';
  const caps = op.sponsorshipCaps || {};
  const n = (v) => Number(v).toLocaleString('en-US');
  const rows = [
    op.name ? `<tr><td>Run by</td><td>${esc(op.name)}</td></tr>` : '',
    op.contact ? `<tr><td>Contact</td><td>${/^[^\s@<>]+@[^\s@<>]+$/.test(op.contact) ? `<a href="mailto:${esc(op.contact)}">${esc(op.contact)}</a>` : esc(op.contact)}</td></tr>` : '',
    op.termsUrl ? `<tr><td>Terms</td><td><a href="${esc(op.termsUrl)}">${esc(op.termsUrl.replace(/^https:\/\//, ''))}</a></td></tr>` : '',
    op.transactionsUrl ? `<tr><td>Transactions</td><td><a href="${esc(op.transactionsUrl)}">every sponsored transaction, with search</a>${op.transactionsJsonUrl ? ` (<a href="${esc(op.transactionsJsonUrl)}">JSON</a>)` : ''}</td></tr>` : '',
    Number.isFinite(caps.daily) ? `<tr><td>A day</td><td>at most ${n(caps.daily)} sponsored payments in all (UTC day)</td></tr>` : '',
    Number.isFinite(caps.perBuyerDaily) ? `<tr><td>Per buyer</td><td>at most ${n(caps.perBuyerDaily)} sponsored payments per buyer account a day</td></tr>` : '',
    Number.isFinite(caps.perSellerDailyFree) ? `<tr><td>Per seller</td><td>${n(caps.perSellerDailyFree)} sponsored payments a day free for a seller not on this facilitator's list; after that the seller pays the fees from CCD deposited with the sponsor${caps.feesUrl ? ` (<code>GET /fees?payTo=</code> shows a seller's balance)` : ''}</td></tr>` : '',
  ].filter(Boolean).join('');
  return sec('Who runs this facilitator', `<p>The same details programs read from <a href="/supported"><code>GET /supported</code></a> (<code>operator</code>), so a wallet can show them without hardcoding. Only limits this facilitator enforces are listed.</p>
<div class="table defs"><table><tbody>${rows}</tbody></table></div>`);
}

export function page({ network, sponsor, settledToday = 0, dailyLimit = 500, sellersOnly = false, base = '', history = null, identityMode = 'report', demo = false, buyerProof = false, statement = false, feeCredit = null, operator = null, site = {} }) {
  if (!NETWORKS[network]) throw new Error(`unknown network ${network}`);
  const net = NAMES[network] ?? { name: network, scan: 'https://ccdexplorer.io/mainnet' };
  const first = FIRST[network];
  const tx = (h) => `${net.scan}/transaction/${h}`;
  const acct = (a) => `${net.scan}/account/${a}`;
  const url = base || 'https://&lt;this host&gt;';
  const requirements = JSON.stringify({
    scheme: 'exact', network, amount: '10000', asset: 'CCD', payTo: '<your Concordium account>',
    maxTimeoutSeconds: 120, extra: { feePayer: sponsor },
  }, null, 2);
  const plt = JSON.stringify({ asset: 'EURR', amount: '10000', extra: { feePayer: sponsor } }, null, 2);

  const sponsored = history ? `${Number(history.sponsored).toLocaleString('en-US')}${history.partial ? '+' : ''}` : '–';
  const body = `<section class="hero">
  <div>
    <h1>Buyers pay the price, never the network fee</h1>
    <p class="sub">This is an independent x402 facilitator for ${esc(net.name)}. The buyer signs a transfer of <b>CCD or a protocol-level token</b> (PLT, e.g. EURR) to the seller. The facilitator checks it, co-signs as sponsor, pays the fee and submits it. It never holds anyone's funds.</p>
    <div class="buttons"><a class="btn" href="#sellers">Use it as a seller</a>${site.judge ? '<a class="btn alt" href="/judge">Watch an agent pay</a>' : site.transactions ? '<a class="btn alt" href="/transactions">See the payments</a>' : ''}</div>
  </div>
  ${art('toll.webp')}
</section>

<ul class="facts">
  <li><b>${sponsored}</b><span>payments sponsored</span></li>
  <li><b>${history ? Number(history.sponsored_today) : Number(settledToday)} <small>/ ${Number(dailyLimit)}</small></b><span>today, of at most ${Number(dailyLimit)} a day</span></li>
  <li><b class="ok">Live</b><span>${esc(net.name)}</span></li>
  <li><b><a href="${esc(acct(sponsor))}">${esc(sponsor.slice(0, 6))}…</a></b><span>the sponsor's account, on CCDExplorer</span></li>
</ul>
${first ? `<p class="note" style="margin-top:16px">First payment settled ${esc(first.when)}: <a class="mono" href="${esc(tx(first.tx))}">${esc(short(first.tx))}</a> (${esc(first.what)}).</p>` : ''}

<section class="sec wide"><h2>How a payment works</h2>
<ol class="flow">
  <li><b>The seller asks</b>The API answers <code>402</code> with a Concordium option that names this facilitator in <code>extra.feePayer</code>.</li>
  <li><b>The buyer signs</b>A sponsored transfer (account transaction v1) of exactly that amount to the seller, sent in the <code>PAYMENT-SIGNATURE</code> header.</li>
  <li><b>The facilitator checks</b>The seller posts it to <code>/verify</code>: amount, payee, signature, nonce, expiry and balance.</li>
  <li><b>It pays the fee</b>On <code>/settle</code> it co-signs as sponsor, submits the transfer and waits until it is final.</li>
</ol></section>
${recentTable(history, net, tx, acct, site.transactions)}

${sec('Who you pay: checked with Concordium', `<p>Every Concordium account is opened from an identity a regulated identity provider verified. Before sponsoring a payment this facilitator reads <b>the seller's own credential</b> (which provider, valid until when) and, when the seller's endpoint shows a Concordium badge in its Agent Card, checks <b>its agent in Concordium's Agent Registry</b>: active, its anchored card unchanged, this endpoint listed, and the payTo its registered agent wallet. The answer rides along in every <code>/verify</code> and <code>/settle</code> response as <code>extensions["concordium-identity"]</code>: <code>verified-agent</code>, <code>identity-backed</code>, <code>expired</code> or <code>not-read</code>.</p>
<p><b>A zero-knowledge proof about the person behind the payTo.</b> A seller's owner can prove, from their own Concordium wallet, facts such as <em>18 or older</em> or <em>lives in the EU</em> without revealing them (<a href="https://x402-doctor.fizzl.eu/concordium-proof.html${NETWORKS[network].testnet ? '' : '?network=mainnet'}">make one</a>), tied to the payTo and the site, and serve it at <code>/.well-known/concordium-proof.json</code>. This facilitator verifies it against the chain with its own node, checks that it came from the payTo account's own credential, and reports the proven facts as <code>proof</code>; nothing else about the person is known to it.</p>
<p>${identityMode === 'agent' ? 'This instance sponsors <b>only verified agents</b>: payments to any other payTo are refused before anything is signed.' : identityMode === 'proof' ? 'This instance sponsors <b>only sellers with a verified proof</b>: payments to any other payTo are refused before anything is signed.' : identityMode === 'off' ? 'Identity checks are off on this instance.' : 'This instance reports it; set <code>IDENTITY=agent</code> to sponsor only verified agents, or <code>IDENTITY=proof</code> to sponsor only sellers with a verified proof.'} Check a seller before going live: <code>GET /identity?url=&lt;paid endpoint&gt;&amp;payTo=&lt;account&gt;</code>.</p>
${demo ? `<p><b>Try it:</b> <a href="/demo/paid"><code>/demo/paid</code></a> is a demo seller on testnet, paid at the wallet of agent #993 in Concordium's Agent Registry, whose <a href="/.well-known/agent-card.json">Agent Card</a> is pinned on chain, and whose owner <a href="/.well-known/concordium-proof.json">proved</a> they are an adult living in the EU. It answers 402; pay it with any x402 client for Concordium and the answer shows what this facilitator found about the seller.</p>
<p><b>Lost answers:</b> <a href="/demo/paid-dropped"><code>/demo/paid-dropped</code></a> (testnet only) settles your payment and then drops the connection on purpose. Wait two seconds and send the same request again with the same payment and <code>payment-identifier</code>: you get the answer, and nothing is settled twice. A newly signed payment with the same id gets a 409, and the facilitator does not submit it. Use it to test whether your client gets back what it paid for.</p>` : ''}`)}
${buyerProof ? sec("Who pays: the buyer's proof", `<p>It works the other way round too. A seller that may only sell to adults, or only to people living in the EU, adds <code>"buyerProof": ["adult"]</code> to its 402's <code>extra</code>. The paying agent's owner proves it once from their own Concordium wallet (<a href="${esc(buyerProofPage(network))}">make one</a>), tied to the account the agent pays from, and the agent sends that file with its payments as <code>extensions["concordium-buyer-proof"]</code>.</p>
<p>Before sponsoring, this facilitator verifies it against the chain, checks that it came from the paying account's own credential and shows what the seller asked; otherwise it refuses (<code>buyer_proof_required</code> or <code>buyer_proof_invalid</code>) and nothing is signed. The seller learns that the fact holds, and nothing else about the buyer.</p>
${demo ? `<p><b>Try it:</b> <a href="/demo/adult"><code>/demo/adult</code></a> is the demo seller for adults only.</p>` : ''}`) : ''}
${statement ? sec('What did my agent pay?', `<p>Every payment this facilitator sponsors is a transfer the agent's own account signed, so it is on chain for good. <code>GET /statement?account=&lt;the account your agent pays from&gt;</code> lists them: when, to whom, how much (with totals per asset), and for each payee what Concordium says about it now (an identity-backed account, its identity provider, an expired credential). Read from the chain, it needs no log of its own and holds after restarts. ${demo ? `Example: <a href="/statement?account=3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ">the demo buyer's statement</a>.` : ''}</p>`) : ''}
${sec('For sellers: the 402 option', `<p>Add this to <code>accepts[]</code> (here 0.01 CCD; amounts are in the smallest unit, 6 decimals for CCD):</p>
<pre tabindex="0">${esc(requirements)}</pre>
<p>For a PLT, set its token id (the decimals are read from the chain):</p>
<pre tabindex="0">${esc(plt)}</pre>
<p>Then use <code>${base ? esc(url) : url}</code> as your facilitator URL.${feeCredit ? '' : sellersOnly ? ' This instance sponsors listed sellers only; ask to be added.' : ''}</p>
${feeCredit ? `<p><b>Who pays the fees.</b> Every sponsored transfer costs the sponsor a fee in CCD. ${Number(feeCredit.freePerDay)} sponsored payments a day are free for any seller${sellersOnly ? ' (listed sellers have no limit)' : ''}. After that a seller pays its fees in advance: send CCD from your payTo account to the sponsor <code>${esc(sponsor)}</code>, and each fee is taken from it. Both are on chain, so <code>GET /fees?payTo=</code> reads your balance from the chain, and anyone can check it.</p>` : ''}`, 'sellers')}
${sec('Routes', `<div class="table defs"><table><tbody>
  <tr><td><code>GET /supported</code></td><td>the scheme, network and sponsor account${operator ? ', and who runs this facilitator (<code>operator</code>)' : ''}</td></tr>
  <tr><td><code>POST /verify</code></td><td><code>{ paymentPayload, paymentRequirements }</code> → <code>{ isValid, payer }</code> or <code>invalidReason</code></td></tr>
  <tr><td><code>POST /settle</code></td><td>same body → <code>{ success, transaction, network, payer }</code> once final on chain</td></tr>
  <tr><td><code>GET /identity</code></td><td><code>?url=&amp;payTo=</code>: what Concordium says about a seller (credential, registered agent, zero-knowledge proof)</td></tr>
${feeCredit ? '  <tr><td><code>GET /fees</code></td><td><code>?payTo=</code>: free payments left today and the fee balance, read from the chain</td></tr>\n' : ''}  <tr><td><code>GET /payto</code></td><td><code>?payTo=</code>: per token on this network, whether your payTo can be paid in it (allow and deny lists)</td></tr>
  <tr><td><code>GET /payments</code></td><td>the sponsored payments, read from the chain</td></tr>
  <tr><td><code>POST /receipt</code></td><td><code>{ receipt, tx }</code>: did this transaction pay exactly what the receipt says (seller, amount, the resource bought)? The receipt is what <code>/prepare</code> gave; the chain shows only its hash in the memo</td></tr>
${statement ? '  <tr><td><code>GET /statement</code></td><td><code>?account=</code>: what one agent paid through this facilitator, to whom, and who those payees are</td></tr>\n' : ''}  <tr><td><code>GET /health</code></td><td>live state as JSON</td></tr>
</tbody></table></div>`)}
${operatorSection(operator)}
${sec('Spec and code', `<p>The scheme is x402's <a href="${SPEC}">exact scheme on Concordium</a>, the one <code>@x402/concordium</code> clients use. On top of its checks this facilitator also caps the energy at what the transfer needs, checks a PLT's pause and allow/deny lists before sponsoring, and has a seller allow-list and a daily limit (<a href="${SOURCE}/SPEC.md">SPEC.md</a>).</p>
<p>Code (MIT), tests and a buyer-side helper: <a href="${SOURCE}">github.com/Fizzl13/x402-examples</a>. Built on Concordium's sponsored transactions (protocol 10) with <code>@concordium/web-sdk</code>.</p>`)}`;

  return sitePage({
    title: 'Concordium x402 facilitator',
    description: 'An x402 facilitator for Concordium: the buyer signs a CCD or PLT transfer, the facilitator sponsors it and pays the fee.',
    here: 'overview', site: { ...site, net: network === 'ccd:4221332d34e1694168c2a0c0b3fd0f27' ? 'testnet' : 'mainnet' }, body,
  });
}
