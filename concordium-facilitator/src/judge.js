// The judge's run (GET /judge, POST /judge/run): the whole story on Concordium testnet in one click, with no wallet.
// A buying agent meets two sellers that show the same Verified by Concordium badge (testnet agent #993):
//   1. /demo/borrowed asks to be paid at an account that is not the agent's wallet: what Concordium says about it
//      (src/identity.js) is "mismatch", so the agent refuses and nothing is signed;
//   2. /demo/paid asks to be paid at the agent's own wallet: "verified-wallet", so the agent pays it (0.001 test CCD
//      by default), signed with this service's own testnet buyer key (JUDGE_BUYER_ADDRESS / JUDGE_BUYER_KEY) and
//      sponsored by this facilitator, and the answer comes back with the transaction on CCDExplorer.
// Testnet only, a few runs per visitor an hour and a daily cap, so the buyer's test CCD can't be drained. The buyer key
// is a testnet key the owner sets on the service; it never leaves it.
import { buildPayment } from './scheme.js';
import { sponsoredPayment, WALLET_PROXY } from './history.js';

export const BORROWED_PAY_TO = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB'; // an existing testnet account, not #993's

const EXPLORER = (tx) => `https://ccdexplorer.io/testnet/transaction/${tx}`;

export function createJudge({ network, node, identity, buyer, signer, sponsor, demo, settle, dailyLimit = 50, perVisitorPerHour = 5, now = () => Date.now(), fetchImpl = globalThis.fetch, proxy = WALLET_PROXY[network], readTimeoutMs = 4000 }) {
  if (!network?.endsWith('0c0b3fd0f27')) throw new Error('the judge run is testnet only');
  if (!buyer || !signer || !demo?.payTo || !identity || typeof settle !== 'function') throw new Error('the judge run needs a buyer, its signer, the demo seller, identity checks and settle');
  let day = '';
  let runs = 0;
  const visitors = new Map(); // visitor -> [times]
  const borrowedPayTo = demo.borrowedPayTo || BORROWED_PAY_TO;
  let last = null; // the last completed run on this server: { at, steps }

  function allowed(visitor) {
    const t = now();
    const today = new Date(t).toISOString().slice(0, 10);
    if (today !== day) { day = today; runs = 0; }
    if (runs >= dailyLimit) return `the judge run is limited to ${dailyLimit} a day; try again tomorrow`;
    const recent = (visitors.get(visitor) || []).filter((x) => t - x < 60 * 60 * 1000);
    if (recent.length >= perVisitorPerHour) return `at most ${perVisitorPerHour} runs an hour per visitor`;
    recent.push(t);
    visitors.set(visitor, recent);
    runs += 1;
    return null;
  }

  async function run(base, visitor) {
    const limited = allowed(visitor);
    if (limited) return { ok: false, error: limited };
    const steps = [];
    // 1. The seller with a borrowed badge.
    const fakeUrl = `${base}/demo/borrowed`;
    const fake = await identity.check({ resourceUrl: fakeUrl, payTo: borrowedPayTo }).catch(() => null);
    const fa = fake?.agent ?? null;
    const refused = Boolean(fa) && !String(fa.outcome).startsWith('verified');
    steps.push({ step: 'borrowed', seller: fakeUrl, payTo: borrowedPayTo, badge: fa ? { tokenId: fa.tokenId ?? null, tokenAddress: fa.tokenAddress ?? null } : null, concordium: fa ? { outcome: fa.outcome, reason: fa.reason ?? null } : null, decision: refused ? 'refused: nothing signed, nothing paid' : 'not refused' });
    if (!refused) return { ok: false, error: fa ? `the borrowed-badge seller was not caught (${fa.outcome})` : 'Concordium could not be read for the borrowed-badge seller; nothing was paid', steps };
    // 2. The real seller: its badge's agent wallet is the payTo.
    const realUrl = `${base}/demo/paid`;
    const requirements = { scheme: 'exact', network, amount: demo.amount ?? '1000', asset: demo.asset ?? 'CCD', payTo: demo.payTo, maxTimeoutSeconds: 120, extra: { feePayer: sponsor } };
    const token = requirements.asset === 'CCD' ? null : await node.token(requirements.asset);
    const payload = await buildPayment({ requirements, sender: buyer, nonce: await node.nextNonce(buyer), signer, token, now: now() });
    const s = await settle(requirements, payload, realUrl);
    const id = s.extensions?.['concordium-identity'] ?? null;
    steps.push({ step: 'verified', seller: realUrl, payTo: demo.payTo, concordium: id ? { outcome: id.outcome, agent: id.agent ? { tokenId: id.agent.tokenId ?? null, outcome: id.agent.outcome } : null, provider: id.credential?.provider ?? null, proof: id.proof?.status === 'verified' ? id.proof.facts : null } : null, decision: s.success ? 'paid' : `not paid: ${s.errorReason}${s.errorMessage ? ` (${s.errorMessage})` : ''}`, amount: requirements.amount, asset: requirements.asset, shown: requirements.asset === 'CCD' ? `${Number(requirements.amount) / 1e6} CCD` : `${requirements.amount} ${requirements.asset} (smallest unit)`, ...(s.transaction ? { transaction: s.transaction, explorer: EXPLORER(s.transaction) } : {}), payer: s.payer ?? buyer, sponsor });
    if (s.success) last = { at: new Date(now()).toISOString(), steps };
    return { ok: Boolean(s.success), network, steps };
  }

  // What GET /judge shows before anyone presses the button, so a reader who can't (a fetch, a model, no JavaScript)
  // still sees a result: the last run on this server; else Concordium's live answer about the borrowed-badge seller
  // (read-only, nothing paid) and the buyer's latest sponsored payment to the real seller, read from the chain.
  // Why seller 2 is the real one, read from Concordium's Agent Registry: the agent behind the badge, its status and its
  // registered wallet, which is the account seller 2 asks to be paid at.
  // Both reads are kept 10 minutes. After that the page is still served at once from the last value while one refresh
  // runs in the background (a visitor never waits for the registry or the chain once a value exists); only the very
  // first read after a start waits, and then at most readTimeoutMs (4 s) per read.
  const READ_TIMEOUT_MS = readTimeoutMs;
  const FRESH_MS = 10 * 60 * 1000;
  const within = (promise, ms = READ_TIMEOUT_MS) => {
    let timer;
    return Promise.race([Promise.resolve(promise).catch(() => null), new Promise((ok) => { timer = setTimeout(() => ok(null), ms); })]).finally(() => clearTimeout(timer));
  };
  // A value kept for FRESH_MS, refreshed by at most one read at a time; a stale value is returned while it refreshes.
  function kept(read) {
    let held = null; // { at, value }
    let pending = null;
    const refresh = (base) => {
      if (!pending) pending = Promise.resolve().then(() => read(base)).then((value) => { held = { at: now(), value }; return value; }, () => held?.value ?? null).finally(() => { pending = null; });
      return pending;
    };
    return async (base) => {
      if (held && now() - held.at < FRESH_MS) return held.value;
      if (held) { refresh(base); return held.value; }
      return refresh(base);
    };
  }
  const realSeller = kept(async (base) => {
    const r = await within(identity.check({ resourceUrl: `${base}/demo/paid`, payTo: demo.payTo }));
    const a = r?.agent;
    return a ? { outcome: a.outcome, tokenId: a.tokenId ?? null, status: a.status ?? null, agentWallet: a.agentWallet ?? null, payTo: demo.payTo, at: new Date(now()).toISOString() } : null;
  });
  const chainView = kept(async (base) => {
    const [fake, paid] = await Promise.all([
      within(identity.check({ resourceUrl: `${base}/demo/borrowed`, payTo: borrowedPayTo })),
      within((async () => {
        const r = await fetchImpl(`${proxy}/v0/accTransactions/${encodeURIComponent(buyer)}?limit=30&order=descending`, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
        const t = r.ok ? ((await r.json()).transactions || []).map((x) => sponsoredPayment(x, sponsor)).find((p) => p?.ok && p.to === demo.payTo) : null;
        return t ? { transaction: t.tx, explorer: EXPLORER(t.tx), at: t.time, amount: `${t.amount} ${t.asset}`, fee_ccd: t.fee_ccd } : null;
      })()), // the chain's answer is optional here
    ]);
    return { source: 'chain', at: new Date(now()).toISOString(), borrowed: fake?.agent ? { outcome: fake.agent.outcome, reason: fake.agent.reason ?? null, tokenId: fake.agent.tokenId ?? null } : null, paid };
  });
  async function lastRun(base) {
    const real = await realSeller(base);
    if (last) return { source: 'run', at: last.at, steps: last.steps, real };
    return { ...(await chainView(base)), real };
  }

  return { run, lastRun, borrowedPayTo };
}

// The page: one button, the steps as they come back. Plain HTML, no outside scripts.
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The last result, as HTML (escaped), for the page before the button is pressed.
const ACCOUNT = (a) => `https://ccdexplorer.io/testnet/account/${a}`;

// Why seller 2 is legitimate, as Concordium's Agent Registry says it (read when the page is served).
export function realSellerHtml(r) {
  if (!r) return '';
  const same = r.agentWallet && r.agentWallet === r.payTo;
  return `<section class="last"><h2>Why seller 2 is the real one</h2><p>Concordium's Agent Registry, read ${escHtml(r.at.slice(0, 16).replace('T', ' '))} UTC: agent <b>#${escHtml(r.tokenId)}</b> is <b>${escHtml(r.status)}</b>, ${r.outcome === 'verified-wallet' ? 'its card is the one anchored on chain and lists this server' : 'read from the registry'}${r.agentWallet ? `, and its registered agent wallet is <a href="${escHtml(ACCOUNT(r.agentWallet))}"><code>${escHtml(r.agentWallet)}</code></a>` : ''}. Seller 2 asks to be paid at <code>${escHtml(r.payTo)}</code>: ${same ? '<span class="ok">the same account</span>' : '<span class="no">another account</span>'}, so Concordium answers <b>${escHtml(r.outcome)}</b>. Seller 1 shows the same badge but asks to be paid at <code>${escHtml(BORROWED_PAY_TO)}</code>, which is not that wallet.</p></section>`;
}

export function lastRunHtml(l) {
  if (!l) return '';
  const real = realSellerHtml(l.real);
  if (l.source === 'run') {
    const [b, v] = [l.steps.find((x) => x.step === 'borrowed'), l.steps.find((x) => x.step === 'verified')];
    return real + `<section class="last"><h2>The last run of the button on this server (${escHtml(l.at.slice(0, 16).replace('T', ' '))} UTC, started by a visitor)</h2><ol>`
      + (b ? `<li><b>Seller 1</b>, borrowed badge of agent #${escHtml(b.badge?.tokenId)}: Concordium says <b>${escHtml(b.concordium?.outcome)}</b> (${escHtml(b.concordium?.reason)}).<br><span class="ok">${escHtml(b.decision)}</span></li>` : '')
      + (v ? `<li><b>Seller 2</b>, the agent's own wallet: Concordium says <b>${escHtml(v.concordium?.agent?.outcome ?? v.concordium?.outcome)}</b>.<br><span class="${v.decision === 'paid' ? 'ok' : 'no'}">${escHtml(v.decision)}</span> ${escHtml(v.shown)}${v.explorer ? `<br>Transaction: <a href="${escHtml(v.explorer)}">${escHtml(v.transaction)}</a>` : ''}</li>` : '')
      + '</ol></section>';
  }
  const b = l.borrowed;
  const p = l.paid;
  if (!b && !p) return real;
  return real + `<section class="last"><h2>Without pressing the button</h2><ol>`
    + (b ? `<li><b>Seller 1</b>, borrowed badge${b.tokenId ? ` of agent #${escHtml(b.tokenId)}` : ''}: Concordium says <b>${escHtml(b.outcome)}</b>${b.reason ? ` (${escHtml(b.reason)})` : ''}, asked just now (${escHtml(l.at.slice(0, 16).replace('T', ' '))} UTC). <span class="ok">An agent refuses it; nothing is signed.</span></li>` : '')
    + (p ? `<li><b>Seller 2</b>, the agent's own wallet: the latest sponsored payment to it from this service's test buyer account (the account the button pays from; Fizzl's own agent's testnet runs pay from it too), on chain: ${escHtml(p.amount)} on ${escHtml(String(p.at).slice(0, 16).replace('T', ' '))} UTC, the fee (${escHtml(p.fee_ccd)} CCD) paid by this facilitator.<br>Transaction: <a href="${escHtml(p.explorer)}">${escHtml(p.transaction)}</a></li>` : '')
    + '</ol></section>';
}

export function judgePage(last = null) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verified by Concordium: try it</title>
<style>
:root{--bg:#f7f7f4;--fg:#16181d;--muted:#5b616e;--line:#dcdcd4;--ok:#0f7a4a;--no:#b3261e;--accent:#1d4ed8}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--fg:#eceae4;--muted:#a3a8b3;--line:#2b2f36;--ok:#4cc38a;--no:#f2b8b5;--accent:#8ab4f8}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:44rem;margin:0 auto;padding:2rem max(16px,env(safe-area-inset-left)) 3rem}
h1{font-size:1.6rem;margin:0 0 .5rem}p{color:var(--muted);margin:.4rem 0}
button{margin:1.2rem 0;font:inherit;font-weight:600;padding:.8rem 1.4rem;border:0;border-radius:.5rem;background:var(--accent);color:#fff;cursor:pointer}
button[disabled]{opacity:.5;cursor:default}
ol{padding:0;list-style:none}li{border:1px solid var(--line);border-radius:.6rem;padding:1rem;margin:.8rem 0;overflow-wrap:anywhere}
h2{font-size:1.1rem;margin:1.4rem 0 .2rem}.ok{color:var(--ok);font-weight:600}.no{color:var(--no);font-weight:600}code{font-size:.85em;word-break:break-all}a{color:var(--accent)}
</style></head><body><main>
<h1>Two sellers, one badge</h1>
<p>An agent is about to pay two x402 sellers on Concordium testnet. Both show the same <b>Verified by Concordium</b> badge (agent #993). One of them borrowed it. Press the button: the agent asks Concordium about each seller, refuses one and pays the other, and you get the transaction to check on CCDExplorer. No wallet needed; this service pays 0.001 test CCD from its own testnet account, and the fee is sponsored.</p>
${lastRunHtml(last)}
<button id="go">Run it</button>
<ol id="out"></ol>
<script>
const out=document.getElementById('out'),go=document.getElementById('go');
const li=(html)=>{const e=document.createElement('li');e.innerHTML=html;out.appendChild(e);return e};
const esc=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
go.onclick=async()=>{go.disabled=true;out.innerHTML='';document.querySelectorAll('.last').forEach((e)=>e.remove());const wait=li('Asking Concordium about both sellers, then paying… (about 10 seconds)');
 try{const r=await (await fetch('judge/run',{method:'POST'})).json();wait.remove();
  for(const s of r.steps||[]){
   if(s.step==='borrowed')li('<b>Seller 1</b> <code>'+esc(s.seller)+'</code><br>Badge of agent #'+esc(s.badge&&s.badge.tokenId)+', but it wants to be paid at <code>'+esc(s.payTo)+'</code>.<br>Concordium: <b>'+esc(s.concordium&&s.concordium.outcome)+'</b> ('+esc(s.concordium&&s.concordium.reason)+')<br><span class="'+(s.decision.startsWith('refused')?'ok':'no')+'">'+esc(s.decision)+'</span>');
   else li('<b>Seller 2</b> <code>'+esc(s.seller)+'</code><br>Concordium: <b>'+esc(s.concordium&&s.concordium.agent?s.concordium.agent.outcome:s.concordium&&s.concordium.outcome)+'</b>'+(s.concordium&&s.concordium.proof?', owner proved: '+esc(s.concordium.proof.join(', ')):'')+'<br><span class="'+(s.decision==='paid'?'ok':'no')+'">'+esc(s.decision)+'</span> '+esc(s.shown)+(s.explorer?'<br>Transaction: <a href="'+esc(s.explorer)+'" target="_blank" rel="noopener">'+esc(s.transaction.slice(0,16))+'…</a> (fee paid by the facilitator, '+esc(String(s.sponsor).slice(0,8))+'…)':''));
  }
  if(!r.ok)li('<span class="no">'+esc(r.error||'not completed')+'</span>');
 }catch(e){wait.textContent='Could not run: '+e.message}
 go.disabled=false};
</script></main></body></html>`;
}
