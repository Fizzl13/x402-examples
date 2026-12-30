/* Fizzl visitor counter (fizzl.eu and its subdomains). Counts a page view (with the name of the site whose
   link brought you, e.g. x.com) and clicks to the Agent Wallet or a Fizzl service: sets no cookies, no storage,
   no IP address, nothing about you. Respects Do Not Track and Global Privacy Control, and counts nothing in a
   browser that turned counting off at https://wallet.fizzl.eu/count-off (the cookie fizzl_count=no on .fizzl.eu).
   Details: https://wallet.fizzl.eu/privacy */
(function () {
  try {
    if (navigator.doNotTrack === "1" || window.doNotTrack === "1" || navigator.globalPrivacyControl) return;
    if (/(?:^|;\s*)fizzl_count=no(?:;|$)/.test(document.cookie)) { // this browser turned counting off (/count-off)
      // Browsers drop a cookie sooner than asked (after 400 days, or a week without a visit), so every visit renews the "no".
      document.cookie = "fizzl_count=no; max-age=157680000; path=/; SameSite=Lax; Secure; domain=.fizzl.eu";
      return;
    }
    var END = "https://wallet.fizzl.eu/api/public/usage/site";
    var TARGETS = /^(wallet|ichimoku-signal|presign-guard|x402-doctor|plaintext)\.fizzl\.eu$/;
    var send = function (o) {
      var body = JSON.stringify(o);
      fetch(END, { method: "POST", body: body, keepalive: true, credentials: "omit" }).catch(function () {}); // no cookies along
    };
    // The site whose link brought you here, by name only (e.g. x.com), never the page you were on.
    var from; try { from = document.referrer ? new URL(document.referrer).hostname : ""; } catch (x) { from = ""; }
    send(from && !/(^|\.)fizzl\.eu$/.test(from) ? { kind: "view", path: location.pathname, from: from } : { kind: "view", path: location.pathname });
    var mark = function (e) {
      var a = e.target && e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      var u; try { u = new URL(a.href, location.href); } catch (x) { return; }
      if (!TARGETS.test(u.hostname) || u.hostname === location.hostname) return;
      // Tell the wallet which Fizzl site the visitor came from (only the site's name).
      if (u.hostname === "wallet.fizzl.eu" && !u.searchParams.has("ref")) { u.searchParams.set("ref", location.hostname); a.href = u.href; }
      if (e.type === "click" || e.type === "auxclick") send({ kind: "out", path: location.pathname, to: u.hostname });
    };
    document.addEventListener("mousedown", mark, true);
    document.addEventListener("touchstart", mark, { capture: true, passive: true });
    document.addEventListener("click", mark, true);
    document.addEventListener("auxclick", mark, true);
  } catch (x) {}
})();
