// fizzl.eu's menu as a slim bar on top of wallet.fizzl.eu's public pages (Frits, 27 Nov 2026: "1"; the same
// links and order as fizzl.eu, without FORGE (Frits, 15 Nov and 30 Nov 2026)). Loaded right after <body>, so the bar is
// there before the page paints; it is in the normal flow, so the pages' own sticky headers stick under nothing.
(function () {
  var LINKS = [["HOME", "https://fizzl.eu/", ""], ["TOOLS", "https://fizzl.eu/#tools", ""], ["WALLET", "https://wallet.fizzl.eu/", ""], ["CONCORDIUM", "https://fizzl.eu/concordium/", "Fizzl on Concordium: checked payments for AI agents, and Fizzl Checkout"], ["BENCH", "https://exam.fizzl.eu/", "Agent Safety Index: which AI agents can be trusted with a wallet"], ["AI", "https://ai.fizzl.eu/", "AI and automation: what Fizzl builds with AI"], ["LAB", "https://lab.fizzl.eu/", "The lab: experiments in AI, automation and digital workflows"], ["ATLAS", "https://atlas.fizzl.eu/", "Atlas: the x402 market on a map"], ["RESEARCH", "https://fizzl.eu/research/", "All research and guides on AI agent payments"], ["PROJECTS", "https://projects.fizzl.eu/", ""], ["BRAIN", "https://fizzl.eu/brain/", "How Fizzl works, as a 3D map"], ["CV", "https://cv.fizzl.eu/", ""], ["CONTACT", "https://fizzl.eu/#contact", ""]];
  var CSS = ".fizzl-bar{display:flex;align-items:center;justify-content:safe center;gap:clamp(14px,1.6vw,30px);padding:0 16px;height:34px;overflow-x:auto;scrollbar-width:none;background:#020708;border-bottom:1px solid rgba(97,245,195,.12);font:500 11px/1 'IBM Plex Sans',system-ui,-apple-system,Segoe UI,Arial,sans-serif;letter-spacing:1.2px;white-space:nowrap}.fizzl-bar::-webkit-scrollbar{display:none}.fizzl-bar a{color:#c8d2d0;text-decoration:none;padding:6px 0;flex:0 0 auto}.fizzl-bar a:hover{color:#61f5c3;text-decoration:none}.fizzl-bar a.active{color:#61f5c3}@media (max-width:760px){.fizzl-bar{justify-content:flex-start;height:32px;font-size:10px;letter-spacing:1px}}";
  if (document.querySelector('.fizzl-bar')) return;
  var style = document.createElement('style');
  style.textContent = CSS;
  document.head.appendChild(style);
  var nav = document.createElement('nav');
  nav.className = 'fizzl-bar';
  nav.setAttribute('aria-label', 'Fizzl');
  LINKS.forEach(function (l) {
    var a = document.createElement('a');
    a.href = l[1];
    a.textContent = l[0];
    if (l[2]) a.title = l[2];
    if (l[0] === 'WALLET') { a.className = 'active'; a.setAttribute('aria-current', 'page'); }
    nav.appendChild(a);
  });
  document.body.insertBefore(nav, document.body.firstChild);
})();
