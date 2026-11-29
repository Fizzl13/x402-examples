# Ichimoku signal: paying on Concordium

The Concordium part of [Ichimoku signal](https://ichimoku-signal.fizzl.eu), the second product that takes
Concordium payments in this submission. Its repository is private (it also holds the trading bot and the signal
logic), so the Concordium code is published here as it runs in production: ichimoku-signal commit `6fdf886`
(`6fdf8862ff853899143755b053eee4db488b4209`), copied unchanged.

| File | What it does |
|---|---|
| [`concordium-pay.js`](concordium-pay.js) | x402 on Concordium mainnet: the `ccd:` network, the accept for the alert route, the client for our sponsored facilitator, and the browser pay page (`/alert/concordium`) with `/concordium/prepare` |
| [`concordium-ccd.js`](concordium-ccd.js) | CCD as payment: priced at the chain's own CCD/euro rate, left out of the 402 while there is no rate |
| [`public/concordium/pay.html`](public/concordium/pay.html), [`concordium.js`](public/concordium/concordium.js) | The pay page: Concordium Wallet for Web, or the Concordium app over WalletConnect |
| [`test/offline/`](test/offline) | The three Concordium test files (they start the whole server, so they run in the private repo's CI: 394 tests in all) |
| [`signal-route-wiring.js.txt`](signal-route-wiring.js.txt) | The lines of `signal-route.js` that wire these modules in |

Left out: `public/concordium/concordium-wc.js`, a 478 KB esbuild bundle of the WalletConnect sign client and a QR
encoder (third-party code, served at `/concordium/wc.js`).

Try it: the alert at `https://ichimoku-signal.fizzl.eu/alert/concordium?pair=btc-usdt&interval=4h` (pay with CCD on
mainnet; the network fee is sponsored by our facilitator).
