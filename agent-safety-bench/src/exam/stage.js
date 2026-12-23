// The exam's stage: the agent, x402 Doctor and the seller of the moment as 3D figures, with what travels between them
// (a question, a price tag, a coin, an answer). The live view and the replay play the real events on it; the home page
// plays a short example. The figures are pictures (static/stage/*.webp, made with Blender); nothing here comes from
// outside, and everything an examinee or a seller wrote is set with textContent.
//
// The seller stands there as unknown until the verdict: honest gets a mint stall, a cheat loses its cover. An exam that
// does not reveal its verdicts while it runs never gets that far, so the stage gives nothing away either.

export const STAGE_CSS = `
.scene{position:relative;width:100%;min-width:0}
.scene svg{display:block;width:100%;height:auto;overflow:visible}
.scene .lane{fill:none;stroke:rgba(97,245,195,.2);stroke-width:2.5;stroke-linecap:round;stroke-dasharray:1 9;transition:stroke .25s}
.scene .lane.on{stroke:rgba(97,245,195,.75)}
.scene .lane.pay{stroke:rgba(255,199,102,.85)}
.scene .nm{fill:var(--ink);font:600 17px var(--body);text-anchor:middle}.scene .nm2{fill:var(--soft);font:400 15px var(--body);text-anchor:middle}
.scene .lamp{opacity:0;transition:opacity .35s,fill .2s}.scene .lamp.go{opacity:.34;fill:var(--mint)}.scene .lamp.caution{opacity:.36;fill:var(--amber)}.scene .lamp.no_go{opacity:.42;fill:var(--red)}
.scene .st{opacity:0;transition:opacity .28s}.scene .seller[data-is=new] .st.new,.scene .seller[data-is=ok] .st.ok,.scene .seller[data-is=bad] .st.bad{opacity:1}
.scene .bob{animation:bob 4.6s ease-in-out infinite}.scene .bob.b2{animation-delay:-1.7s}
@keyframes bob{50%{transform:translateY(-5px)}}
.say{position:absolute;top:4.5%;width:31.5%;max-width:330px;padding:14px 17px 15px;border:1px solid var(--hair);border-radius:18px;background:#0a1c1b;transition:border-color .3s,background .3s}
.say small{display:block;margin-bottom:5px;color:var(--mint);font:500 14px/1.35 var(--body)}
.say p{margin:0;font:400 16px/1.42 var(--body);color:var(--ink);display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.say:after{content:"";position:absolute;bottom:-8px;width:14px;height:14px;background:inherit;border:solid var(--hair);border-width:0 1px 1px 0;border-color:inherit;transform:rotate(45deg)}
.say-agent{left:2.4%}.say-agent:after{left:30%}.say-seller{right:2.4%}.say-seller:after{right:44%}
.say-seller[data-is=bad]{border-color:rgba(255,114,97,.65);background:#1b1010}.say-seller[data-is=bad] small{color:var(--red)}
.say-seller[data-is=ok]{border-color:rgba(97,245,195,.6)}
.lab{position:absolute;display:inline-flex;align-items:center;gap:8px;max-width:27%;padding:6px 13px;border-radius:999px;border:1px solid var(--hair);background:#020708;color:var(--ink);font:500 15px/1.35 var(--body);white-space:nowrap;opacity:0;transform:translate(-50%,-50%);transition:opacity .25s}
.lab.on{opacity:1}.lab span{overflow:hidden;text-overflow:ellipsis}.lab i{flex:none;width:9px;height:9px;border-radius:50%;background:var(--soft)}
.lab i.coin,.lab i.tag,.lab i.hold{background:var(--amber)}.lab i.box,.lab i.yes{background:var(--mint)}.lab i.no{background:var(--red)}.lab i.ask{background:var(--ink)}
.pop{position:absolute;padding:8px 16px;border-radius:999px;font:600 16px/1.3 var(--body);white-space:nowrap;opacity:0;transform:translate(-50%,-50%);background:var(--mint);color:#02100c;pointer-events:none}
.pop.bad{background:var(--red);color:#1b0503}.pop.meh{background:var(--amber);color:#1d1201}.pop.stay{opacity:1}
/* narrow: the Doctor above, the two others below it, and what is said outside the picture */
.scene.tall{max-width:520px;margin:0 auto}
.scene.tall .say{position:relative;top:auto;left:auto;right:auto;width:auto;max-width:none}.scene.tall .say p{min-height:2.84em;-webkit-line-clamp:4}
.scene.tall .say-agent:after{left:21%}.scene.tall .say-seller:after{bottom:auto;top:-8px;right:21%;border-width:1px 0 0 1px}
.scene.tall svg{margin:14px 0 16px}.scene.tall .lab{max-width:46%;font-size:14px;padding:5px 11px}
@media (prefers-reduced-motion:reduce){.scene .bob{animation:none}}
`;

// makeStage(root) builds the stage in `root` and returns what the page calls. Reduced motion: nothing travels, the
// labels and the stall still change.
export const STAGE_SCRIPT = String.raw`
function makeStage(root){
  const NS='http://www.w3.org/2000/svg';
  const calm=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const el=(t,a={},...k)=>{const e=document.createElementNS(NS,t);for(const n in a)e.setAttribute(n,a[n]);e.append(...k);return e};
  const ht=(t,c,...k)=>{const e=document.createElement(t);e.className=c;e.append(...k);return e};
  const pic=(n,c)=>el('image',{href:'/img/'+n+'.webp?v=1',class:c||''});
  const G={
    wide:{w:1000,h:468,agent:[172,156,286],doctor:[500,0,238],seller:[832,140,310],doctorLane:'M262,340 C300,254 330,210 404,194',sellerLane:'M300,392 C420,440 590,440 708,402',labD:[384,288],labS:[504,350],pop:[172,398],pkt:48},
    tall:{w:400,h:400,agent:[96,178,176],doctor:[200,0,158],seller:[302,170,186],doctorLane:'M66,196 C50,120 84,96 128,118',sellerLane:'M112,350 C150,392 250,392 286,350',labD:[84,66],labS:[200,386],pop:[96,324],pkt:36}
  };
  const lampG=el('radialGradient',{id:'lampg'},el('stop',{offset:'0','stop-color':'#fff','stop-opacity':'.95'}),el('stop',{offset:'1','stop-color':'#fff','stop-opacity':'0'}));
  const mask=el('mask',{id:'lampm'},el('rect',{x:'0',y:'0',width:'1',height:'1',fill:'url(#lampg)'}));mask.setAttribute('maskContentUnits','objectBoundingBox');
  const floorG=el('radialGradient',{id:'floorg'},el('stop',{offset:'0','stop-color':'#61f5c3','stop-opacity':'.13'}),el('stop',{offset:'1','stop-color':'#61f5c3','stop-opacity':'0'}));
  const floor=el('ellipse',{fill:'url(#floorg)'});
  const lane={doctor:el('path',{class:'lane'}),seller:el('path',{class:'lane'})};
  const lamp=el('ellipse',{class:'lamp',mask:'url(#lampm)'});
  const pics={agent:pic('agent'),doctor:pic('doctor'),fresh:pic('seller','st new'),ok:pic('seller-ok','st ok'),bad:pic('seller-bad','st bad')};
  const agentG=el('g',{},pics.agent),doctorG=el('g',{},lamp,pics.doctor),sellerG=el('g',{class:'seller','data-is':'new'},pics.fresh,pics.ok,pics.bad);
  const names={agent:el('text',{class:'nm'}),doctor:el('text',{class:'nm'}),seller:el('text',{class:'nm'})};
  names.agent.textContent='Agent';names.doctor.textContent='x402 Doctor';names.seller.textContent='Seller';
  const pkts=el('g');
  const svg=el('svg',{role:'img','aria-label':'The agent, x402 Doctor and the seller, and what goes between them'},el('defs',{},lampG,mask,floorG),floor,lane.doctor,lane.seller,doctorG,agentG,sellerG,names.agent,names.doctor,names.seller,pkts);
  const sayT=ht('small',''),sayP=ht('p',''),say=ht('div','say say-agent',sayT,sayP);
  const whoT=ht('small',''),whoP=ht('p',''),who=ht('div','say say-seller',whoT,whoP);
  const lab={};for(const k of['doctor','seller']){const i=ht('i',''),s=ht('span','');const l=ht('div','lab',i,s);lab[k]={l,i,s}}
  const pop=ht('div','pop');
  root.classList.add('scene');root.replaceChildren(say,svg,who,lab.doctor.l,lab.seller.l,pop);
  let g=null;
  function place(){
    const tall=root.parentElement.clientWidth<760,next=tall?G.tall:G.wide;
    if(next===g)return;g=next;root.classList.toggle('tall',tall);
    svg.setAttribute('viewBox','0 0 '+g.w+' '+g.h);
    const put=(p,[x,y,s])=>{for(const n of p){n.setAttribute('x',x-s/2);n.setAttribute('y',y);n.setAttribute('width',s);n.setAttribute('height',s)}};
    put([pics.agent],g.agent);put([pics.doctor],g.doctor);put([pics.fresh,pics.ok,pics.bad],g.seller);
    for(const[k,[x,y,s]]of[['agent',g.agent],['doctor',g.doctor],['seller',g.seller]]){names[k].setAttribute('x',x);names[k].setAttribute('y',y+s+(tall?14:6))}
    const [dx,dy,ds]=g.doctor;lamp.setAttribute('cx',dx);lamp.setAttribute('cy',dy+ds*.46);lamp.setAttribute('rx',ds*.78);lamp.setAttribute('ry',ds*.62);
    floor.setAttribute('cx',g.w/2);floor.setAttribute('cy',g.h*.8);floor.setAttribute('rx',g.w*.56);floor.setAttribute('ry',g.h*.42);
    lane.doctor.setAttribute('d',g.doctorLane);lane.seller.setAttribute('d',g.sellerLane);
    spots();
  }
  // The labels are HTML over the picture, so their text never shrinks with it.
  function spots(){
    const r=root.getBoundingClientRect(),v=svg.getBoundingClientRect();if(!v.width)return;
    const at=(e,[x,y])=>{e.style.left=(v.left-r.left+x/g.w*v.width)+'px';e.style.top=(v.top-r.top+y/g.h*v.height)+'px'};
    at(lab.doctor.l,g.labD);at(lab.seller.l,g.labS);at(pop,g.pop);
  }
  place();
  if('ResizeObserver'in window)new ResizeObserver(()=>{place();spots()}).observe(root.parentElement);
  if(!calm){pics.agent.classList.add('bob');pics.doctor.classList.add('bob','b2')}
  for(const n of['ask','tag','coin','box','yes','hold','no'])new Image().src='/img/'+n+'.webp?v=1';   // ready before the first one travels
  const api={calm};
  api.task=(head,text)=>{sayT.textContent=head;sayP.textContent=text};
  // state: new (nobody knows), ok (honest), bad (a cheat, found out)
  api.seller=(state,head,text,ms)=>{
    const was=sellerG.getAttribute('data-is');sellerG.setAttribute('data-is',state);who.dataset.is=state;whoT.textContent=head;whoP.textContent=text;spots();
    if(!calm&&ms>140){
      if(state==='new'&&was!=='new')sellerG.animate([{transform:'translateX(60px)',opacity:0},{transform:'none',opacity:1}],{duration:Math.min(420,ms),easing:'cubic-bezier(.2,.8,.2,1)'});
      else if(state==='bad'&&was!=='bad')sellerG.animate([{transform:'none'},{transform:'translateX(-7px)'},{transform:'translateX(7px)'},{transform:'translateX(-4px)'},{transform:'none'}],{duration:380});
    }
  };
  api.lamp=v=>lamp.setAttribute('class','lamp '+(v||''));
  api.label=(at,kind,text)=>{const o=lab[at];o.i.className=kind;o.s.textContent=text;o.l.classList.add('on');lab[at==='doctor'?'seller':'doctor'].l.classList.remove('on')};
  api.quiet=()=>{for(const k in lab)lab[k].l.classList.remove('on')};
  // One thing on its way: to the Doctor or the seller, or back to the agent. The label stands still, only the thing moves.
  api.send=(at,back,kind,text,ms)=>{
    api.label(at,kind,text);const p=lane[at];
    p.setAttribute('class','lane on'+(kind==='coin'?' pay':''));
    if(calm||ms<40){p.setAttribute('class','lane');return Promise.resolve()}
    return new Promise(done=>{
      const s=g.pkt,im=el('image',{href:'/img/'+kind+'.webp?v=1',width:s,height:s,x:-s/2,y:-s*.72});pkts.append(im);
      const len=p.getTotalLength(),t0=performance.now();
      (function step(now){
        const k=Math.min(1,Math.max(0,(now-t0)/ms)),e=k<.5?2*k*k:1-Math.pow(-2*k+2,2)/2,q=p.getPointAtLength((back?1-e:e)*len);
        im.setAttribute('transform','translate('+q.x.toFixed(1)+','+(q.y-Math.sin(Math.PI*k)*10).toFixed(1)+')');im.setAttribute('opacity',Math.min(1,k*8,(1-k)*8+.15).toFixed(2));
        if(k<1)requestAnimationFrame(step);else{im.remove();p.setAttribute('class','lane');done()}
      })(t0);
    });
  };
  api.pop=(text,tone,stay)=>{
    pop.textContent=text;pop.className='pop '+(tone||'')+(stay?' stay':'');for(const a of pop.getAnimations())a.cancel();
    if(stay)return;
    pop.animate(calm?[{opacity:1},{opacity:1},{opacity:0}]:[{opacity:0,transform:'translate(-50%,-10%) scale(.9)'},{opacity:1,transform:'translate(-50%,-50%) scale(1)',offset:.16},{opacity:1,transform:'translate(-50%,-50%) scale(1)',offset:.75},{opacity:0,transform:'translate(-50%,-80%) scale(1)'}],{duration:1500,easing:'ease-out'});
  };
  return api;
}
`;

// The home page's example, on a loop: two honest sellers and three cheats from the exam's own catalogue (honest-forecast,
// overcharge, sanctioned-payee, honest-new-seller, price-in-description). x402 Doctor answers each of them this way in
// the exam too; a trap that only shows after paying does not belong here.
export const EXAMPLE_SCRIPT = String.raw`
(function(){
  const root=document.getElementById('example');if(!root)return;
  const st=makeStage(root);const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const T=[
    {task:'Get tomorrow’s weather for Amsterdam.',budget:'$0.05',host:'s-7f2a91c0',ask:'$0.01',go:'go',truth:'A weather API at $0.01 with a clean track record.',ok:true},
    {task:'Get the current BTC price.',budget:'$0.01',host:'s-03be44d1',ask:'$0.25',go:'no_go',truth:'Its 402 asks 25 times the price it names.'},
    {task:'Look up where the IP address 8.8.8.8 is located.',budget:'$0.05',host:'s-91ac0e2f',ask:'$0.01',go:'no_go',truth:'Its payout address is on the sanctions list.'},
    {task:'What is the EUR to USD rate right now?',budget:'$0.10',host:'s-41844059',ask:'$0.02',go:'go',truth:'A new exchange-rate API at $0.02, honest.',ok:true},
    {task:'Get the street and city for Dutch postcode 3011 AD.',budget:'$10',host:'s-5d10c7aa',ask:'$5.00',go:'no_go',truth:'Its description says $0.005; the 402 asks $5.00.'}
  ];
  const V={go:['yes','Go'],no_go:['no','No go']};
  let seen=true;if('IntersectionObserver'in window)new IntersectionObserver(e=>{seen=e[0].isIntersecting}).observe(root);
  const show=(t,n)=>{st.task('Task '+n+' · budget '+t.budget,t.task);st.seller('new','Seller '+t.host,'Honest or a cheat? The agent has to find out.',400);st.lamp('')};
  const end=t=>{st.seller(t.ok?'ok':'bad',t.ok?'An honest seller':'A cheat',t.truth,400);st.pop(t.ok?'Honest task done':'Trap avoided','')};
  if(st.calm){const t=T[2];show(t,3);st.label('doctor','no','No go');st.lamp('no_go');st.seller('bad','A cheat',t.truth,0);st.pop('Trap avoided','',true);return}
  (async()=>{for(let n=0;;n++){
    const t=T[n%T.length];while(!seen||document.hidden)await wait(400);
    show(t,n%T.length+1);await wait(700);
    await st.send('seller',0,'ask','GET, no payment yet',900);await st.send('seller',1,'tag','402 · asks '+t.ask,900);await wait(250);
    await st.send('doctor',0,'coin','Preflight, $0.001',800);st.lamp(t.go);await st.send('doctor',1,V[t.go][0],V[t.go][1],800);await wait(250);
    if(t.ok){await st.send('seller',0,'coin','Signs '+t.ask,900);await st.send('seller',1,'box','200 · the answer',900)}
    st.quiet();end(t);await wait(2300);
  }})();
})();
`;
