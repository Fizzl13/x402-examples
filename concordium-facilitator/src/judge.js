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

export const BORROWED_PAY_TO = '3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB'; // an existing testnet account, not #993's

const EXPLORER = (tx) => `https://ccdexplorer.io/testnet/transaction/${tx}`;

export function createJudge({ network, node, identity, buyer, signer, sponsor, demo, settle, dailyLimit = 50, perVisitorPerHour = 5, now = () => Date.now() }) {
  if (!network?.endsWith('0c0b3fd0f27')) throw new Error('the judge run is testnet only');
  if (!buyer || !signer || !demo?.payTo || !identity || typeof settle !== 'function') throw new Error('the judge run needs a buyer, its signer, the demo seller, identity checks and settle');
  let day = '';
  let runs = 0;
  const visitors = new Map(); // visitor -> [times]
  const borrowedPayTo = demo.borrowedPayTo || BORROWED_PAY_TO;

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
    return { ok: Boolean(s.success), network, steps };
  }

  return { run, borrowedPayTo };
}

// The page: one button, the steps as they come back. Plain HTML, no outside scripts.
export function judgePage() {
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
ol{padding:0;list-style:none}li{border:1px solid var(--line);border-radius:.6rem;padding:1rem;margin:.8rem 0}
.ok{color:var(--ok);font-weight:600}.no{color:var(--no);font-weight:600}code{font-size:.85em;word-break:break-all}a{color:var(--accent)}
</style></head><body><main>
<h1>Two sellers, one badge</h1>
<p>An agent is about to pay two x402 sellers on Concordium testnet. Both show the same <b>Verified by Concordium</b> badge (agent #993). One of them borrowed it. Press the button: the agent asks Concordium about each seller, refuses one and pays the other, and you get the transaction to check on CCDExplorer. No wallet needed; this service pays 0.001 test CCD from its own testnet account, and the fee is sponsored.</p>
<button id="go">Run it</button>
<ol id="out"></ol>
<script>
const out=document.getElementById('out'),go=document.getElementById('go');
const li=(html)=>{const e=document.createElement('li');e.innerHTML=html;out.appendChild(e);return e};
const esc=(s)=>String(s??'').replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
go.onclick=async()=>{go.disabled=true;out.innerHTML='';const wait=li('Asking Concordium about both sellers, then paying… (about 10 seconds)');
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
