# Fizzl Checkout: Verify & Pay on Concordium

A seller makes a pay link in a minute at `/checkout` (an app you can install on your phone's home screen). A person
pays it from the Concordium app or Concordium Wallet for Web, proving first what the seller asks with zero knowledge;
an agent pays the very same link as a plain x402 endpoint. This facilitator sponsors the network fee.

**What the seller asks for:** a title, a price in euro, CCD or a protocol-level token on Concordium (for example VNX's VCHF on testnet; since 4 Dec 2026), the Concordium account to be paid, and optionally what
the buyer must prove: 18 or older, living in the EU, an EU citizen, an ID document that is still valid, not from an
embargoed country (Cuba, Iran, North Korea). The seller learns only that it is true, never a name, birthday or country.

**How a person pays (`/c/<id>`):**
1. The page connects the buyer's wallet: Concordium Wallet for Web in the browser, or the Concordium app over
   WalletConnect (a QR code on a computer, a button on a phone).
2. If the seller asks for facts, the wallet proves them for the challenge
   `sha256("concordium-x402-buyer-proof:v1|<network>|<the paying account>")` (`GET /checkout/request`). The proof is
   bound to the account that pays, so it is worthless from any other account. It is kept on the device, and, when the
   buyer leaves "Remember my proof" ticked, by this facilitator for 30 days (`PROOF_MEMORY`): the page then first asks
   `/prepare` without a proof, and only when Fizzl remembers none (or it no longer holds) does the wallet prove. So
   after the first purchase every purchase is one approval, on any device and for any seller.
3. `POST /prepare`: this facilitator checks the proof and the seller, builds the transfer and signs it as sponsor. Its
   memo commits to a receipt that names this pay link.
4. The wallet signs and sends it; the page then asks `/c/<id>` again with the payment, like any x402 client, and gets
   the paid answer and the transaction on CCDExplorer.

**The till (`/checkout/till`, also `/checkout/kassa`):** for a counter with a different amount each time. The seller
types the amount on a keypad (euro or CCD, optionally "buyer proves 18 or older"), the till makes a fresh link for that
sale (the time in its title makes it unique) and shows its QR code; the buyer scans it and pays as above. The till asks
`GET /checkout/status?id=` every 2 seconds, which lists the payments this facilitator settled for that link since it
started, and shows "Paid" with the transaction once there is one.

**How an agent pays:** `GET /c/<id>` with `accept: application/json` answers 402 with the payment requirements (CCD on
this facilitator's network, `extra.buyerProof` when facts are asked, `extra.prepare`). The agent pays as with any
seller of this facilitator, with its proof (or its owner's mandate) in `extensions`.

**Nothing is stored.** A link carries what it sells, compactly (about 100 characters for a short title, so chat apps don't cut it), signed with `CHECKOUT_SECRET` (HMAC-SHA256), so a buyer can't
change the price or the account. A euro price is turned into CCD at the rate Concordium itself prices fees with (the
chain parameter `microGTUPerEuro`), rounded up to a whole CCD (0.01 CCD under 10 CCD); a quote made just before the
hourly rate update still pays. The seller's list of payments is read from the chain: what this facilitator's sponsor
paid for, to the seller's account (`GET /checkout/payments`).

**Fees:** sellers this facilitator does not list in `SELLERS` get `FEE_CREDIT_FREE_PER_DAY` sponsored payments a day
(3 by default) and after that pay the fee from CCD they deposit with the sponsor (`GET /fees`).

A token price is asked in that token: the link carries the token id and the amount in its smallest unit, the token's decimals come from the node when the link is made, and the payment settles as a token transfer through the same facilitator (fee sponsored; the token's allow and deny lists are checked before signing). The seller's list on the page (`/checkout/payments`) shows CCD payments read from the chain; token payments show in the link's status (`/checkout/status`).

Files: `checkout.js` (links, prices, requirements, the wallet's statements), `routes.js` (the routes), `page.html`
(the seller's app and the pay page), `sw.js` and `manifest.webmanifest` (installable), the icons. Tests:
`test/checkout.test.js`. A local preview with a stand-in chain: `node scripts/checkout-preview.mjs`.

**Fizzl Pay tried with CCD (`/checkout/fizzl-pay`, mainnet only):** a person pays an x402 API that takes only USDC on Base
with CCD from the Concordium app. The page asks Fizzl Pay (`https://buy.fizzl.eu/v1/pay`, which allows this origin) for
its 402, takes the CCD option this facilitator sponsors, pays it through `/prepare` like the pay page, then sends the
payment to Fizzl Pay and shows the API's answer. With CCD the transfer is on chain before the API answers, which is why
Fizzl Pay checks the API before it quotes. Files: `fizzl-pay.html`.
