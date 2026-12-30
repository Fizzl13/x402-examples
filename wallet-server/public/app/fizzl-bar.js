// fizzl.eu's menu as a slim bar on top of wallet.fizzl.eu's public pages (Frits, 27 Nov 2026: "1"; the same
// links and order as fizzl.eu, without FORGE (Frits, 15 Nov and 30 Nov 2026)). Loaded right after <body>, so the bar is
// there before the page paints; it is in the normal flow, so the pages' own sticky headers stick under nothing.
(function () {
  var LINKS = [["Home", "https://fizzl.eu/", ""], ["Tools", "https://fizzl.eu/#tools", ""], ["Wallet", "https://wallet.fizzl.eu/", ""], ["Concordium", "https://fizzl.eu/concordium/", "Fizzl on Concordium: checked payments for AI agents, and Fizzl Checkout"], ["Safety exam", "https://exam.fizzl.eu/", "Agent Safety Index: which AI agents can be trusted with a wallet"], ["AI", "https://ai.fizzl.eu/", "AI and automation: what Fizzl builds with AI"], ["Lab", "https://lab.fizzl.eu/", "The lab: experiments in AI, automation and digital workflows"], ["Trust City", "https://x402-doctor.fizzl.eu/trust/city", "x402 Trust City: every seller of paid APIs as a canal house, in 3D"], ["Research", "https://fizzl.eu/research/", "All research and guides on AI agent payments"], ["Projects", "https://projects.fizzl.eu/", ""], ["Brain", "https://fizzl.eu/brain/", "How Fizzl works, as a 3D map"], ["CV", "https://cv.fizzl.eu/", ""], ["Contact", "https://fizzl.eu/#contact", ""]];
  var CSS = ".fizzl-bar{display:flex;align-items:center;justify-content:safe center;gap:clamp(16px,1.7vw,28px);padding:0 16px;height:38px;overflow-x:auto;scrollbar-width:none;background:#020708;border-bottom:1px solid rgba(97,245,195,.12);font:400 14px/1 'IBM Plex Sans',system-ui,-apple-system,Segoe UI,Arial,sans-serif;white-space:nowrap}.fizzl-bar::-webkit-scrollbar{display:none}.fizzl-bar a{color:#c8d2d0;text-decoration:none;padding:6px 0;flex:0 0 auto}.fizzl-bar a:hover{color:#61f5c3;text-decoration:none}.fizzl-bar a.active{color:#61f5c3}@media (max-width:760px){.fizzl-bar{justify-content:flex-start;}}";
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
    if (l[0] === 'Wallet') { a.className = 'active'; a.setAttribute('aria-current', 'page'); }
    nav.appendChild(a);
  });
  document.body.insertBefore(nav, document.body.firstChild);
})();

// A box that scrolls (code, a wide table) can be reached with the Tab key, so the arrow keys move it: not every browser
// does that by itself. Only while it really scrolls, and not when something in it can be reached already.
(() => {
  const nl = () => document.documentElement.lang === "nl";
  const fix = () => {
    for (const box of document.querySelectorAll("pre,code,div,table")) {
      const over = box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1;
      if (!over && !box.dataset.scrolls) continue;
      const style = getComputedStyle(box);
      const on = over && [style.overflowX, style.overflowY].some((o) => o === "auto" || o === "scroll") && box.clientWidth > 0;
      if (on && !box.dataset.scrolls && !box.hasAttribute("tabindex") && !box.querySelector("a[href],button,input,select,textarea,summary,[tabindex]")) {
        box.dataset.scrolls = "1";
        box.tabIndex = 0;
        if (box.tagName !== "TABLE" && !box.hasAttribute("role") && !box.hasAttribute("aria-label")) {
          box.dataset.scrolls = "2";
          box.setAttribute("role", "group");
          const table = box.querySelector("table");
          box.setAttribute("aria-label", nl() ? (table ? "Tabel, schuift" : "Tekst, schuift") : (table ? "Table, scrolls" : "Text, scrolls"));
        }
      } else if (!on && box.dataset.scrolls && box !== document.activeElement) {
        box.removeAttribute("tabindex");
        if (box.dataset.scrolls === "2") { box.removeAttribute("role"); box.removeAttribute("aria-label"); }
        delete box.dataset.scrolls;
      }
    }
  };
  let wait;
  const soon = () => { clearTimeout(wait); wait = setTimeout(fix, 300); };
  if (document.readyState === "complete") soon(); else addEventListener("load", soon);
  addEventListener("resize", soon);
  document.addEventListener("click", soon);
})();
