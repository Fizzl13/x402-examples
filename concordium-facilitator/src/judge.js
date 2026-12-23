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
import { art, asset, page } from './site.js';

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
    const unread = !fa || fa.outcome === 'not-read'; // the registry gave no answer: never a pass, and not a refusal either
    const refused = !unread && !String(fa.outcome).startsWith('verified');
    steps.push({ step: 'borrowed', seller: fakeUrl, payTo: borrowedPayTo, badge: fa ? { tokenId: fa.tokenId ?? null, tokenAddress: fa.tokenAddress ?? null } : null, concordium: unread ? null : { outcome: fa.outcome, reason: fa.reason ?? null }, decision: refused ? 'refused: nothing signed, nothing paid' : 'not refused' });
    if (!refused) return { ok: false, error: unread ? `Concordium could not be read for the borrowed-badge seller${fa?.reason ? ` (${fa.reason})` : ''}; nothing was paid` : `the borrowed-badge seller was not caught (${fa.outcome})`, steps };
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
    if (a?.outcome === 'not-read') throw new Error('the registry could not be read'); // keep the last answer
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
    return { source: 'chain', at: new Date(now()).toISOString(), borrowed: fake?.agent && fake.agent.outcome !== 'not-read' ? { outcome: fake.agent.outcome, reason: fake.agent.reason ?? null, tokenId: fake.agent.tokenId ?? null } : null, paid };
  });
  async function lastRun(base) {
    const real = await realSeller(base);
    if (last) return { source: 'run', at: last.at, steps: last.steps, real };
    return { ...(await chainView(base)), real };
  }

  return { run, lastRun, borrowedPayTo };
}

// The page: the agent, two stalls with the same badge, one button. What Concordium answers lands on the stall it is
// about; the reader who can't press (a fetch, a model, no JavaScript) gets the last result as text below.
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const when = (at) => `${escHtml(String(at).slice(0, 16).replace('T', ' '))} UTC`;
const section = (title, inner) => `<section class="sec"><h2>${title}</h2><div class="main">${inner}</div></section>`;
const lastSection = (title, inner) => section(title, inner).replace('<section class="sec">', '<section class="sec last">');

const ACCOUNT = (a) => `https://ccdexplorer.io/testnet/account/${a}`;

// Why seller 2 is legitimate, as Concordium's Agent Registry says it (read when the page is served).
export function realSellerHtml(r) {
  if (!r) return '';
  const same = r.agentWallet && r.agentWallet === r.payTo;
  return section('Why seller 2 is the real one', `<p>Concordium's Agent Registry, read ${when(r.at)}: agent <b>#${escHtml(r.tokenId)}</b> is <b>${escHtml(r.status)}</b>, ${r.outcome === 'verified-wallet' ? 'its card is the one anchored on chain and lists this server' : 'read from the registry'}${r.agentWallet ? `, and its registered agent wallet is <a class="mono" href="${escHtml(ACCOUNT(r.agentWallet))}">${escHtml(r.agentWallet)}</a>` : ''}.</p>
<p>Seller 2 asks to be paid at <code>${escHtml(r.payTo)}</code>: ${same ? '<span class="ok">the same account</span>' : '<span class="no">another account</span>'}, so Concordium answers <b>${escHtml(r.outcome)}</b>. Seller 1 shows the same badge but asks to be paid at <code>${escHtml(BORROWED_PAY_TO)}</code>, which is not that wallet.</p>`);
}

// The last result, as HTML (escaped), for the page before the button is pressed.
export function lastRunHtml(l) {
  if (!l) return '';
  const real = realSellerHtml(l.real);
  if (l.source === 'run') {
    const [b, v] = [l.steps.find((x) => x.step === 'borrowed'), l.steps.find((x) => x.step === 'verified')];
    return lastSection(`The last run of the button on this server (${when(l.at)}, started by a visitor)`, '<ol class="steps">'
      + (b ? `<li><b>Seller 1</b>, borrowed badge of agent #${escHtml(b.badge?.tokenId)}: Concordium says <b>${escHtml(b.concordium?.outcome)}</b> (${escHtml(b.concordium?.reason)}).<br><span class="ok">${escHtml(b.decision)}</span></li>` : '')
      + (v ? `<li><b>Seller 2</b>, the agent's own wallet: Concordium says <b>${escHtml(v.concordium?.agent?.outcome ?? v.concordium?.outcome)}</b>.<br><span class="${v.decision === 'paid' ? 'ok' : 'no'}">${escHtml(v.decision)}</span> ${escHtml(v.shown)}${v.explorer ? `<br>Transaction: <a class="mono" href="${escHtml(v.explorer)}">${escHtml(v.transaction)}</a>` : ''}</li>` : '')
      + '</ol>') + real;
  }
  const b = l.borrowed;
  const p = l.paid;
  if (!b && !p) return real;
  return lastSection('Without pressing the button', '<ol class="steps">'
    + (b ? `<li><b>Seller 1</b>, borrowed badge${b.tokenId ? ` of agent #${escHtml(b.tokenId)}` : ''}: Concordium says <b>${escHtml(b.outcome)}</b>${b.reason ? ` (${escHtml(b.reason)})` : ''}, asked just now (${when(l.at)}). <span class="ok">An agent refuses it; nothing is signed.</span></li>` : '')
    + (p ? `<li><b>Seller 2</b>, the agent's own wallet: the latest sponsored payment to it from this service's test buyer account (the account the button pays from; Fizzl's own agent's testnet runs pay from it too), on chain: ${escHtml(p.amount)} on ${when(p.at)}, the fee (${escHtml(p.fee_ccd)} CCD) paid by this facilitator.<br>Transaction: <a class="mono" href="${escHtml(p.explorer)}">${escHtml(p.transaction)}</a></li>` : '')
    + '</ol>') + real;
}

const short = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;
const stall = (n, name, asks) => `<article class="stall" id="s${n}">
    <img src="${asset('seller.webp')}" data-no="${asset('seller-bad.webp')}" data-ok="${asset('seller-ok.webp')}" alt="" width="600" height="600" decoding="async">
    <h2>${name}</h2>
    <p>Shows the badge of agent <b>#993</b>. Asks to be paid at ${asks}.</p>
    <div class="answer">The agent hasn't asked yet.</div>
  </article>`;

export function judgePage(last = null, site = { net: 'testnet', judge: true }) {
  const wallet = last?.real?.payTo;
  const body = `<section class="hero small">
  <div>
    <h1>Two sellers, one badge</h1>
    <p class="sub">An agent is about to pay two x402 sellers on Concordium testnet. Both show the same <b>Verified by Concordium</b> badge. One of them borrowed it. Press the button: the agent asks Concordium about each seller, refuses one and pays the other.</p>
    <div class="runrow"><button id="go" type="button">Let the agent shop</button><p>No wallet needed. This service pays 0.001 test CCD from its own testnet account, and the fee is sponsored.</p></div>
  </div>
  ${art('stamp.webp')}
</section>
<div class="trial">
  <div class="who"><img src="${asset('agent.webp')}" alt="" width="600" height="600" decoding="async"><p id="say">The agent has test money to spend and one rule: ask Concordium who gets it.</p></div>
  ${stall(1, 'Seller 1', `<code>${short(BORROWED_PAY_TO)}</code>`)}
  ${stall(2, 'Seller 2', wallet ? `<code>${escHtml(short(wallet))}</code>` : 'another account')}
</div>
<p id="out" role="status" class="note" style="margin-top:18px"></p>
${lastRunHtml(last)}`;
  const script = `<script>
const $=(id)=>document.getElementById(id),go=$('go'),out=$('out'),say=$('say'),first=say.textContent;
const esc=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const calm=matchMedia('(prefers-reduced-motion: reduce)').matches,rest=(ms)=>new Promise((r)=>setTimeout(r,calm?0:ms));
const plain=$('s1').querySelector('img').getAttribute('src');
const met=(s)=>s.seller?'<span class="met">The agent asked <code>'+esc(s.seller)+'</code></span>':'';
const show=(n,kind,html)=>{const s=$('s'+n),i=s.querySelector('img');s.className='stall'+(kind?' is-'+kind:'');i.src=kind==='no'?i.dataset.no:kind==='ok'?i.dataset.ok:plain;s.querySelector('.answer').innerHTML=html};
go.onclick=async()=>{go.disabled=true;out.textContent='';
 for(const n of [1,2])show(n,'','<span class="asking">Asking Concordium</span>');
 say.textContent='One moment: I am asking Concordium about both sellers. This takes about 10 seconds.';
 try{const r=await (await fetch('judge/run',{method:'POST'})).json();
  document.querySelectorAll('.last').forEach((e)=>e.remove());
  const steps=r.steps||[],a=steps.find((s)=>s.step==='borrowed'),b=steps.find((s)=>s.step==='verified');let sum='';
  if(a&&!a.concordium){show(1,'','Concordium did not answer about this seller, so the agent did not go on.'+met(a));say.textContent='I could not ask Concordium, so I did not pay.';sum+='Seller 1: '+a.decision+'. '}
  else if(a){const no=a.decision.startsWith('refused');
   show(1,no?'no':'','<span class="says '+(no?'no':'')+'">'+(no?'Refused':'Not refused')+'</span>Concordium says <b>'+esc(a.concordium&&a.concordium.outcome)+'</b>'+(a.concordium&&a.concordium.reason?': '+esc(a.concordium.reason):'')+'. The badge belongs to agent #'+esc(a.badge&&a.badge.tokenId)+', but this seller wants the money at <code>'+esc(a.payTo)+'</code>. '+(no?'Nothing signed, nothing paid.':esc(a.decision)+'.')+met(a));
   say.textContent=no?'Seller 1 wears a badge that is not its own. I signed nothing.':'I could not catch seller 1.';sum+='Seller 1: '+a.decision+'. ';await rest(1400)}
  else show(1,'','No answer.');
  if(b){const paid=b.decision==='paid',c=b.concordium;
   show(2,paid?'ok':'','<span class="says '+(paid?'ok':'no')+'">'+(paid?'Paid '+esc(b.shown):'Not paid')+'</span>'+(c?'Concordium says <b>'+esc(c.agent?c.agent.outcome:c.outcome)+'</b>'+(c.proof?', owner proved: '+esc(c.proof.join(', ')):'')+'. ':'')+(paid?'':esc(b.decision.replace(/^not paid: /,'Reason: '))+'. ')+(b.explorer?'Transaction <a class="mono" href="'+esc(b.explorer)+'" target="_blank" rel="noopener">'+esc(b.transaction.slice(0,16))+'…</a>, fee paid by the facilitator (<code>'+esc(String(b.sponsor).slice(0,8))+'…</code>).':'')+met(b));
   if(paid)say.textContent=c&&c.agent&&c.agent.outcome==='verified-wallet'?'Seller 2 gets paid: the account it asks for is the wallet Concordium has on file for that agent.':'Seller 2 got paid, but I got no answer about its badge this time.';sum+='Seller 2: '+b.decision+'.'}
  else show(2,'','The agent did not get to this seller.');
  if(r.ok)out.textContent=sum;else{out.innerHTML='<span class="no">'+esc(r.error||'not completed')+'</span>';if(!a)say.textContent=first}
 }catch(e){for(const n of [1,2])show(n,'','No answer.');say.textContent=first;out.textContent='Could not run: '+e.message}
 go.disabled=false};
</script>`;
  return page({ title: 'Verified by Concordium: try it', description: 'Two x402 sellers on Concordium testnet show the same Verified by Concordium badge; one borrowed it. Watch an agent refuse one and pay the other.', here: 'judge', site, net: 'testnet', body, script });
}
