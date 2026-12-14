// WalletConnect for the approve and swap pages: any wallet app that speaks WalletConnect can sign a Base payment or
// swap, or a Solana payment, from a QR code or a link on the same phone. It uses the sign client already bundled for
// the Concordium app (/app/concordium-wc.js). The page gets the same shapes it uses for a wallet in the browser: an
// EIP-1193 provider for Base and a Wallet Standard wallet for Solana, so the signing code and the server's checks are
// the ones every other wallet goes through. Fizzl never holds a key: the wallet app signs, the page passes it on.
(function (root) {
  "use strict";
  const BASE = "eip155:8453";
  // Solana mainnet's chain id in WalletConnect (its genesis hash), and the older one some wallets still use.
  const SOLANA = ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "solana:4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZ"];
  const NS = {
    evm: { key: "eip155", ns: { chains: [BASE], methods: ["eth_signTypedData_v4", "eth_sendTransaction"], events: ["accountsChanged", "chainChanged"] } },
    solana: { key: "solana", ns: { chains: SOLANA, methods: ["solana_signTransaction"], events: [] } },
  };
  const ALPHA = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function b58decode(s) {
    let n = 0n;
    for (const c of String(s)) { const i = ALPHA.indexOf(c); if (i < 0) throw new Error("not base58"); n = n * 58n + BigInt(i); }
    const out = [];
    while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
    for (const c of String(s)) { if (c !== "1") break; out.unshift(0); }
    return Uint8Array.from(out);
  }
  const b64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return root.btoa(s); };
  const unb64 = (s) => Uint8Array.from(root.atob(s), (c) => c.charCodeAt(0));
  function compact(bytes, at) {
    let n = 0, shift = 0;
    for (;;) { const b = bytes[at.i++]; if (b === undefined) throw new Error("short transaction"); n |= (b & 0x7f) << shift; if (!(b & 0x80)) return n; shift += 7; if (shift > 14) throw new Error("bad length"); }
  }
  // A wallet that answers solana_signTransaction with only a signature: put it in the slot of the account that signed.
  function withSignature(tx, pubkey, signature) {
    if (signature.length !== 64 || pubkey.length !== 32) throw new Error("The wallet's signature has the wrong length.");
    const at = { i: 0 };
    const count = compact(tx, at);
    const sigsAt = at.i;
    const m = { i: sigsAt + count * 64 };
    if (tx[m.i] & 0x80) m.i++; // a versioned message
    const signers = tx[m.i];
    m.i += 3;
    const keys = compact(tx, m);
    for (let k = 0; k < Math.min(signers, keys, count); k++) {
      const key = tx.subarray(m.i + k * 32, m.i + k * 32 + 32);
      if (key.every((b, j) => b === pubkey[j])) { const out = Uint8Array.from(tx); out.set(signature, sigsAt + k * 64); return out; }
    }
    throw new Error("The wallet signed with an account this payment isn't from.");
  }
  // Only links a wallet app could open: https, or its own scheme (never javascript:, data: and the like).
  function safeLink(url) {
    const u = String(url ?? "");
    if (!/^[a-z][a-z0-9+.-]*:/i.test(u) || /^(javascript|data|vbscript|file|blob|about):/i.test(u)) return "";
    return u.length > 300 ? "" : u;
  }
  const peerName = (session) => String(session?.peer?.metadata?.name || "your wallet app").slice(0, 40);
  const rejected = (e) => e?.code === 4001 || e?.code === 5000 || /reject|denied|declined|cancel/i.test(String(e?.message));
  const within = (ms, promise, said) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error(said)), ms))]);

  // One sign client per page, shared with the Concordium app's flow: two would share one storage and relay socket.
  let clientPromise = null;
  async function client(projectId, loadScript) {
    if (!clientPromise) {
      clientPromise = (async () => {
        const SignClient = await loadScript("/app/concordium-wc.js", "WalletConnectSignClient");
        const origin = root.location?.origin ?? "";
        return SignClient.init({ projectId, telemetryEnabled: false, metadata: { name: "Fizzl Agent Wallet", description: "Approve what your AI agent pays", url: origin, icons: [`${origin}/app/icon-192.png`] } });
      })();
      clientPromise.catch(() => { clientPromise = null; });
    }
    return within(20000, clientPromise, "WalletConnect can't be reached right now. Try again in a minute.");
  }
  // The live session for Base or Solana, if this browser has one; else a new one, paired by QR code or link.
  async function connect({ projectId, kind, loadScript, box, now = () => Date.now() }) {
    const { key, ns } = NS[kind];
    const c = await client(projectId, loadScript);
    const live = c.session.getAll().filter((s) => s.namespaces?.[key]?.accounts?.length && s.expiry * 1000 > now() + 60_000);
    if (live.length) return { client: c, session: live[live.length - 1] };
    const { uri, approval } = await within(20000, c.connect({ optionalNamespaces: { [key]: ns } }), "WalletConnect can't be reached right now. Try again in a minute.");
    show(box, pairing(uri, kind));
    let cancel;
    const cancelled = new Promise((_, no) => { cancel = no; });
    const btn = box?.querySelector?.("[data-wc-cancel]");
    if (btn) { btn.disabled = false; btn.onclick = () => cancel(Object.assign(new Error("Cancelled."), { code: 4001 })); }
    try { return { client: c, session: await Promise.race([approval(), cancelled]) }; } finally { show(box, ""); }
  }
  async function forget(c, kind) {
    const { key } = NS[kind];
    for (const s of c.session.getAll().filter((x) => x.namespaces?.[key])) await c.disconnect({ topic: s.topic, reason: { code: 6000, message: "User disconnected." } }).catch(() => {});
  }
  function show(box, html) { if (box) box.innerHTML = html; }
  function pairing(uri, kind) {
    const qr = typeof root.WalletConnectQr === "function" ? root.WalletConnectQr(uri) : "";
    const mm = kind === "evm" ? `<a class="btn" href="${esc(`https://metamask.app.link/wc?uri=${encodeURIComponent(uri)}`)}">MetaMask</a>` : "";
    return `<p>Scan this with your wallet app's WalletConnect scanner${kind === "evm" ? " (MetaMask, Coinbase Wallet, Trust, Rainbow, …)" : " (Solflare, Trust, Backpack, …)"}. Or open a wallet app on this phone:</p>
      <div class="row" style="margin-top:6px"><a class="btn pri" href="${esc(uri)}">Open a wallet app</a>${mm}<button class="btn" type="button" data-wc-cancel>Cancel</button></div>${qr ? `<img class="qr" src="${esc(qr)}" alt="WalletConnect QR code" width="180" height="180">` : ""}`;
  }
  // Ask the wallet app; meanwhile show where to look, a link that brings it up on this phone, and a way out.
  async function ask(c, session, kind, box, fn) {
    const name = peerName(session);
    const r = session.peer?.metadata?.redirect ?? {};
    const link = safeLink(r.universal) || safeLink(r.native);
    let stop;
    const stopped = new Promise((_, no) => { stop = no; });
    show(box, `<p class="note">Check ${esc(name)} to sign.</p><div class="row" style="margin-top:6px">${link ? `<a class="btn pri" href="${esc(link)}">Open ${esc(name)}</a>` : ""}<button class="btn" type="button" data-wc-other>Use another wallet</button></div>`);
    const other = box?.querySelector?.("[data-wc-other]");
    if (other) { other.disabled = false; other.onclick = () => { forget(c, kind); stop(Object.assign(new Error("Stopped. Tap the WalletConnect button again to pick a wallet."), { code: 4001 })); }; }
    try { return await Promise.race([fn(), stopped]); }
    catch (e) { if (rejected(e)) e.code = 4001; throw e; }
    finally { show(box, ""); }
  }
  // Base: what the pages ask of window.ethereum, answered over the session.
  function evm(c, session, box) {
    const accounts = (session.namespaces?.eip155?.accounts ?? []).filter((a) => a.startsWith(`${BASE}:`)).map((a) => a.split(":")[2]);
    const name = peerName(session);
    return {
      viaWalletConnect: true, name,
      async request({ method, params }) {
        if (method === "eth_requestAccounts" || method === "eth_accounts") {
          if (!accounts.length) { forget(c, "evm"); throw new Error(`${name} didn't connect an address on Base. Tap the WalletConnect button again and allow Base.`); }
          return accounts;
        }
        if (method === "wallet_switchEthereumChain") {
          if (params?.[0]?.chainId === "0x2105" && accounts.length) return null;
          throw new Error("Only Base works here.");
        }
        if (method === "eth_signTypedData_v4" || method === "eth_sendTransaction") {
          return ask(c, session, "evm", box, () => c.request({ topic: session.topic, chainId: BASE, request: { method, params } }));
        }
        throw new Error(`${method} isn't asked over WalletConnect here.`);
      },
    };
  }
  // Solana: a Wallet Standard wallet (connect, signTransaction) over the session.
  function solana(c, session, box) {
    const found = (session.namespaces?.solana?.accounts ?? []).map((a) => a.split(":")).find((p) => p.length === 3 && SOLANA.includes(`${p[0]}:${p[1]}`));
    const chain = found ? `${found[0]}:${found[1]}` : null, address = found?.[2] ?? null;
    const name = peerName(session);
    return {
      viaWalletConnect: true, name,
      features: {
        "standard:connect": { async connect() {
          if (!address) { forget(c, "solana"); throw new Error(`${name} didn't connect a Solana mainnet account. Tap the WalletConnect button again.`); }
          return { accounts: [{ address, chains: ["solana:mainnet"], publicKey: b58decode(address) }] };
        } },
        "solana:signTransaction": { async signTransaction({ transaction }) {
          const out = await ask(c, session, "solana", box, () => c.request({ topic: session.topic, chainId: chain, request: { method: "solana_signTransaction", params: { transaction: b64(transaction), pubkey: address } } }));
          const signed = typeof out?.transaction === "string" ? unb64(out.transaction)
            : typeof out?.signature === "string" ? withSignature(transaction, b58decode(address), b58decode(out.signature))
            : null;
          if (!signed) throw new Error(`${name} sent no signature back.`);
          return [{ signedTransaction: signed }];
        } },
      },
    };
  }
  root.FizzlWalletConnect = { BASE, SOLANA, client, connect, forget, evm, solana, withSignature, b58decode, safeLink, pairing };
})(typeof window !== "undefined" ? window : globalThis);
