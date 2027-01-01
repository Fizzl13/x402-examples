# Concordium x402 facilitator (testnet first)

An independent facilitator for x402's [exact scheme on Concordium](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_concordium.md),
the scheme `@x402/concordium` clients use. A buyer signs a transfer of CCD or a protocol-level token (PLT, e.g. EURR)
to the seller and names this facilitator as fee payer (`extra.feePayer`, the transaction's sponsor); the facilitator
checks it, adds its signature as sponsor, pays the fee and submits it. The buyer needs no CCD for fees, and the
facilitator never holds anyone's funds. It uses Concordium's sponsored transactions (account transaction v1,
protocol 10) through `@concordium/web-sdk` 12.

[SPEC.md](SPEC.md) lists what it checks, including the checks it adds on top of the spec's.

## Routes

| Route | What |
|---|---|
| `GET /supported` | `{ kinds: [{ x402Version: 2, scheme: "exact", network, extra: { feePayer, prepare } }], extensions: ["concordium-identity", "concordium-buyer-proof", "concordium-agent-mandate", "agent-os-decision-receipt"] }` (each off with `IDENTITY=off` / `BUYER_PROOF=off` / `MANDATE=off` / `APPROVAL=off`), and an optional `operator` block: `{ name, contact, termsUrl, transactionsUrl, transactionsJsonUrl, sponsorshipCaps: { daily, perBuyerDaily, perSellerDailyFree, feesUrl } }`, only the limits this service enforces (`OPERATOR_NAME` / `OPERATOR_CONTACT` / `OPERATOR_TERMS_URL`, `OPERATOR=off`) |
| `POST /prepare` | sponsor first: `{ paymentRequirements, sender }` → the transfer, signed by the sponsor, for a wallet that signs and sends it itself (the Concordium Browser Wallet's `sendSponsoredTransaction`), and a `ticket`; the seller is then paid with `{ submittedTransaction: { hash, ticket } }` ([SPEC](SPEC.md#sponsor-first-for-wallets-that-send-the-transaction-themselves-beyond-the-spec)). Off with `SPONSOR_FIRST=off` |
| `POST /verify` | x402 v2 body `{ paymentPayload, paymentRequirements }` → `{ isValid, payer }` or `{ isValid: false, invalidReason, invalidMessage }` |
| `POST /settle` | same body → `{ success, transaction, network, payer }` once the transfer is final on chain |
| `GET /health` | `{ ok, network, sponsor, settled_today, daily_limit, sponsored, sponsored_today, fees_ccd }` |
| `GET /identity` | `?url=<paid endpoint>&payTo=<account>`: what Concordium says about a seller (its identity credential; its agent in the Agent Registry) |
| `GET /demo/paid` | testnet: a demo x402 seller (paid at agent #993's wallet), settled by this facilitator in-process; `GET /.well-known/agent-card.json` is its card, pinned in the Agent Registry |
| `GET /demo/paid-dropped` | testnet only: the same seller, but it loses its answer on purpose, to test what a buyer does then. It settles the payment and drops the connection (behind the host's proxy the buyer may see a 502 instead). The same request with the same payment and `payment-identifier`, two seconds later or more, then gets the answer (kept an hour, in memory), and nothing is settled twice; sooner, it is dropped again, because some clients and proxies silently resend a GET that got no answer. If the chain doesn't confirm the payment in time the buyer gets an error, and there is no answer to fetch. Another payment with an id that is already used: 409 `payment_identifier_conflict`, and the facilitator doesn't submit it, so a client that signs again for its retry doesn't pay twice (also when the first try ended in an error halfway). With `/prepare` the buyer sends the transaction itself: that money has moved before the 409, and the payment needs a new id within 3 minutes. Without an id in the payment: 400, nothing settled |
| `GET /demo/adult` | testnet: the same seller, adults only: its 402 asks for a buyer proof (`extra.buyerProof: ["adult"]`), and a payment without one is refused before anything is signed |
| `GET /judge` | testnet, with `JUDGE_BUYER_ADDRESS` and `JUDGE_BUYER_KEY` set: one button, no wallet. An agent meets two sellers with the same Verified by Concordium badge: `/demo/borrowed` (payTo not the agent's wallet: Concordium says `mismatch`, refused, nothing signed) and `/demo/paid` (`verified-wallet`: paid 0.001 test CCD from this service's own test account, fee sponsored, transaction on CCDExplorer). `POST /judge/run` returns the steps; 5 runs an hour per visitor, 50 a day ([src/judge.js](src/judge.js)) |
| `GET /demo/borrowed` | testnet, with the judge page: a seller showing agent #993's badge but asking to be paid at another account; it exists to be refused and never takes a payment |
| `GET /schema/concordium-identity.json` | the JSON Schema of `extensions["concordium-identity"]` and of the /identity answer ([schema/concordium-identity.schema.json](schema/concordium-identity.schema.json)) |
| `GET /.well-known/concordium-proof.json` | testnet: the demo seller's zero-knowledge proof (18 or older, EU resident), made in its owner's wallet |
| `GET /payments` | the payments the sponsor account paid for, read from the chain (the wallet proxy's account history) |
| `POST /receipt` | `{ receipt, tx }`: a sponsor-first payment's receipt (what `/prepare` returned: network, asset, amount, payTo, the resource bought, the ticket) against the chain: the memo carries `x402r:` + the receipt's SHA-256, so the receipt and the hash prove the payment, while the chain shows nothing of what was bought. Since 5 Dec 2026 a CCD memo is one readable line that explorers and wallets show as text, e.g. `Fizzl Pay · x402 payment · fee paid by Fizzl · receipt x402r:…` (refunds: `Refund from Fizzl · … · x402refund:…`); readers take the fingerprint out of it, so older memos (the fingerprint alone) still read the same. Free, read-only |
| `POST /refund` | `{ receipt, tx, refund_tx }`: did `refund_tx` send that payment back? From the account that was paid to the account that paid, in the same asset, at least the amount; with the memo `x402refund:` + the same SHA-256 it names exactly this purchase (`matchedBy: "memo"`), without it a transfer back counts too (`"amount"`), with another purchase's memo it doesn't. x402 Doctor asks here for token refunds when it counts per seller whether refunds come. Free, read-only |
| `GET /statement` | `?account=<the account an agent pays from>`: what that agent paid through this facilitator (when, to whom, how much, totals per asset) and who each payee is (identity-backed, provider, expired), read from the account's own history on chain |
| `GET /delivery/<tx>` | What was delivered for a payment settled here, as a proof that checks without trusting us: the record (SHA-256 of the answer and of the endpoint's URL, HTTP status, TypeSafe Jev's verdict), its Merkle path and the day's root, anchored on Concordium mainnet (profile `fizzl-fzdl-v1`; `src/delivery.js`). Mainnet only, for Fizzl Pay's CCD payments; such rows in `/transactions.json` carry `delivery`, and `/supported` names it under `delivery` |
| `GET /mandate` | the owner's page (Concordium Wallet for Web): prove you are an adult, make your mandate registry, give your agent its mandate, watch a seller check it, and revoke it (also from the Concordium app on a phone, the fee sponsored by this facilitator on its own network; with `WALLETCONNECT_PROJECT_ID`). `?net=mainnet` for mainnet. `MANDATE_PAGE=off` turns it off |
| `GET /exam-credential` | Fizzl's exam credentials ([exam-credential/](exam-credential/README.md)): an agent that passed exam.fizzl.eu asks (`POST /exam-credential/request`, signed by the exam's operator), Frits issues it in his wallet, the agent picks it up and proves "passed, score at least N" to sellers in zero knowledge (`POST /exam-credential/check`). Open on a network once `EXAM_REGISTRY_<NET>` is set |
| `GET /mandate/approve` | the owner approves one payment of their agent with their Concordium account (an Agent OS DecisionReceipt, see below); `POST /mandate/approve/check` checks its terms and signature for the page |
| `GET /checkout` | Fizzl Checkout, an installable app (PWA) for sellers: make a pay link and its QR code (a title, a price in euro or CCD, your account, and what the buyer must prove: 18 or older, living in the EU, …), and see what was paid. With `CHECKOUT_SECRET` (see `checkout/`) |
| `GET /c/<id>` | a Checkout pay link: for a person the pay page (prove with the Concordium app or Concordium Wallet for Web, then pay, the fee sponsored); for an agent the same link is a plain x402 endpoint (402 with `extra.buyerProof`, 200 once paid) |
| `GET /` | a page for people: what it is, its live state, and the 402 option a seller adds |
| `GET /site/<file>` | the style, fonts and pictures of the pages (`site/`, put around each page by `src/site.js`); nothing is loaded from third parties for the look. Pages, styles and scripts go out with gzip (`src/gzip.js`), JSON as it was |

What `/verify` checks: one plain transfer of exactly `amount` of `asset` to `payTo`; this facilitator as sole sponsor;
the buyer's signature against its on-chain keys; the buyer's next nonce; an expiry within `maxTimeoutSeconds`; no
more energy than the transfer needs (so the sponsor never pays for more); the balance; for a PLT, that it isn't paused
and the allow/deny lists let it through. `/settle` checks the same again, then sponsors and submits; a transaction is
never submitted twice (its nonce is used), and a failed transfer on chain is reported as failed.

When the Concordium node does not answer one of these questions, the reason is `node_unavailable`, not a refusal of the
payment: that request signed and sent nothing, it uses no place of the day, and the same payment (or the same `/prepare`)
can be sent again in a minute. `/prepare`, the demo seller and a Checkout link answer it with `503` and `Retry-After`;
`/verify` and `/settle` name it in `invalidReason` and `errorReason`. A transaction the buyer's wallet already sent may have
paid: send that same payment again, don't pay a second time. The same goes for an owner's mandate or approval that could
not be read. A payment this facilitator sends itself (`/settle` without `/prepare`) can't be recognised later: when such a
`/settle` got no answer, look on the chain (the buyer's nonce) before signing a new payment.

Limits against abuse of the sponsor's CCD: `SELLERS` (only these payTo accounts are sponsored), `DAILY_LIMIT` and `BUYER_DAILY_LIMIT` (per paying account, so one buyer can't use up the day for everyone).

## Run

```sh
npm ci --ignore-scripts
npm test          # offline, against a stand-in node
SPONSOR_ADDRESS=… SPONSOR_KEY=… npm start
```

| Variable | |
|---|---|
| `SPONSOR_ADDRESS` | the facilitator's Concordium account (testnet) |
| `SPONSOR_KEY` | its Ed25519 signing key, 64 hex characters: set it in Render, never in the repo |
| `CONCORDIUM_NETWORK` | `ccd:4221332d34e1694168c2a0c0b3fd0f27` (testnet, default) |
| `CONCORDIUM_NODE` / `CONCORDIUM_PORT` | gRPC node, default `grpc.testnet.concordium.com:20000` |
| `SELLERS` | comma-separated payTo accounts it sponsors (empty: any) |
| `DAILY_LIMIT` | settlements a day (default 500) |
| `FEE_CREDIT` | `on`: sellers not on `SELLERS` are sponsored too: `FEE_CREDIT_FREE_PER_DAY` (default 3) payments a day free, then from CCD they deposited with the sponsor (`GET /fees?payTo=`) |
| `BUYER_DAILY_LIMIT` | sponsored payments per buyer account a day (default 10; 0 = no limit) |
| `IDENTITY` | `report` (default): who the seller is rides along in /verify and /settle as `extensions["concordium-identity"]`; `agent`: sponsor only sellers paid at the wallet of a registered Concordium agent for that endpoint; `proof`: sponsor only sellers serving a verified zero-knowledge proof about the person behind their payTo (`/.well-known/concordium-proof.json`); `off` |
| `BUYER_PROOF` | `on` (default): sellers may ask who stands behind the paying account (`extra.buyerProof`: facts such as `"adult"`, or a list of countries they must live in, `{ "residenceIn": ["AT", "CZ"] }`, or that they have a tie to that the seller chooses, `{ "countryIn": ["AT", "CZ"], "by": ["countryOfResidence", "nationality", "idDocIssuer"] }`; see SPEC.md), and payments are sponsored only with a verified buyer proof (`paymentPayload.extensions["concordium-buyer-proof"]`); `off` |
| `PROOF_MEMORY` | `on` (default): a buyer whose proof carries `"remember": true` (Fizzl Checkout's "Remember my proof" box, ticked by default) has it remembered for their account, so the next payment from that account needs no proof file: only the payment is approved, on any device and with any seller of this facilitator. Not for a seller's own list of countries (`residenceIn`, `countryIn`): there the buyer sends the proof with every payment, so where somebody lives is only told to whom they show it. Kept: the account and its proof file (facts, credential id, issuer; no name or birthday, and a country only as the list the proof was made for), for `PROOF_MEMORY_DAYS` (default 30, at most 90) from the proof, and checked against the chain again on every use, so an expired or revoked credential stops it. `"remember": false` forgets it. `off`: nothing is remembered. |
| `PROOF_MEMORY_FILE` | A JSON file to keep remembered proofs across restarts and deploys (put it on a mounted volume, e.g. `/data/proof-memory.json`). Unset: they last until the process restarts, then the buyer proves once more. |
| `EXAM_REGISTRY_TESTNET`, `EXAM_REGISTRY_MAINNET` | `index,subindex` of Fizzl's exam credential registry on that network, made once on `GET /exam-credential`. Unset: agents can't ask there yet. |
| `EXAM_CREDENTIAL_FILE` | A JSON file (on a mounted volume) keeping exam credential requests and issued credentials until the agent picks them up. Unset: memory only. |
| `EXAM_AUTO_ACCOUNT_TESTNET`, `EXAM_AUTO_ACCOUNT_KEY_TESTNET`, `EXAM_AUTO_REGISTRY_TESTNET` (and `_MAINNET`), `EXAM_AUTO_PER_DAY` | Automatic exam credentials ([exam-credential/](exam-credential/README.md)): the exam issuer account, its signing key (hex) and its registry (`index,subindex`); at most `EXAM_AUTO_PER_DAY` a day (default 10). Frits gets a revoke link for each. |
| `OWNER_REPORT_KEY` | The Fizzl wallet server's owner-report key: a Telegram message to Frits for each exam credential request (`OWNER_REPORT_URL`, default `https://wallet.fizzl.eu/hooks/owner-report`). |
| `CHECKOUT_SECRET` | 16+ characters: turns on Fizzl Checkout; the key its pay links are signed with, so a buyer can't change a price (changing it ends every link made before). `CHECKOUT=off` turns it off |
| `DEMO_PAY_TO` | testnet only: the demo seller's payTo (default agent #993's wallet), or `off` |
| `WALLET_PROXY` | wallet proxy for the payment history (default: Concordium's, per network) |

## An agent paying on its own: its owner's mandate

An agent can pay from its own account without waking its owner each time, with a mandate its owner gave it: a
Concordium Web3 ID credential (CIS-4) in a registry of the owner's own, made from Concordium's standard
`credential_registry` (module `9630530e…`, on testnet and mainnet). The credential holds the most per payment, the
most per day, the asset, the paying account and optionally a passed exam.fizzl.eu result. See [mandate/](mandate/).

- The agent sends `extensions["concordium-agent-mandate"]` to `POST /prepare` with a `ticket` of its own (22 to 64
  characters, new for every payment). Its presentation answers a challenge bound to the network, payer, payee, asset,
  amount and that ticket; the transaction's memo commits to the ticket too, so a proof can't be reused.
- The facilitator checks it before it sponsors and again at `/settle`: the registry is the standard one, the
  credential is active (not revoked, not expired), the range proofs cover this amount and today's total (which the
  facilitator counts itself, from Concordium's wallet proxy), and the owner's one-time proof that they are an adult.
- The owner's kill switch: `revokeCredentialIssuer` from their wallet. From the next block every check refuses the
  agent; a payment prepared before is not accepted at settlement.
- A seller can ask for it (`extra.mandate: true`); a verified mandate also covers a seller's `extra.buyerProof` when
  the owner's proven facts do. `MANDATE=off` turns it off.
- A refusal says why in `errorReason` (`/settle`), `invalidReason` (`/verify`) or `error` (`/prepare`):
  `mandate_required`, `mandate_revoked`, `mandate_expired`, `mandate_over_cap` (the proof does not cover this amount
  or today's total), `mandate_invalid`, `mandate_unchecked` or `mandate_unsupported`. Where the meaning is the same,
  `reasonCode` adds the refusal code of the Agent OS Open Protocol v1.0 (`spec/v1/decision-receipt-v1.md`):
  `MANDATE_REVOKED`, `SPEND_CAP_EXCEEDED` (for `mandate_over_cap`) and `APPROVAL_REQUIRED` (for `mandate_required`).
- The owner does all of it on `GET /mandate`; `scripts/mandate-e2e.mjs` runs that page in Chromium with a stand-in wallet and chain.
- `scripts/mandate-pay.mjs`: one real testnet payment by an agent with its mandate, then one over its limit, which
  the agent refuses itself.


## An agent paying with its owner's approval of one payment (Agent OS DecisionReceipt)

Instead of a standing mandate, an owner can approve one payment: an Agent OS Open Protocol v1.0 `DecisionReceipt`
(github.com/ronnikc/agent-os-protocol, `spec/v1`) signed by the owner's Concordium account. See `src/approval.js`.

- The agent sends `extensions["agent-os-decision-receipt"] = { receipt, ownerProof }` to `POST /prepare` with a
  `ticket` of its own, as with a mandate.
- `receipt.signer.scheme` is `concordium-account` (the owner's account address in `signer.id`; `signature` is the
  account signature map as JSON), `decision` is `approved` and `agent_id` is the account the agent pays from.
- `terms_digest` covers this payment: the Agent OS terms envelope `{ mode: "structured-terms", title: "x402 payment",
  category: "payment", mandate_ref?, terms: { network, payer, payTo, asset, amount, ticket } }` with prefix
  `agent-os-decision-terms-v1:`. The facilitator recomputes it from the payment, so an approval can't be moved to
  another payee, amount or ticket.
- Checked at `/prepare` and again at `/settle`: payload digest, the signature against the owner account's keys on
  chain (signed over the receipt bytes directly, as Agent OS's wallet does, or with a Concordium wallet's
  `signMessage`), decided in the last 15 minutes, and the owner's one-time adult proof. Each approval pays once.
- A verified approval does what a verified mandate does: it meets `extra.mandate: true` and, when the owner's facts
  cover it, `extra.buyerProof`. There are no limits to check: the owner approved this exact amount.
- Refusals: `approval_terms_mismatch` (`reasonCode` `TERMS_DIGEST_MISMATCH`), `approval_rejected`
  (`APPROVAL_REQUIRED`), `approval_invalid` (`INVALID_DECISION_RECEIPT`), `approval_stale`, `approval_unsupported`.
  `APPROVAL=off` turns it off.
- The owner makes one on `GET /mandate/approve?net=&payer=&payTo=&amount=&asset=` (Concordium Wallet for Web, or the
  Concordium app over WalletConnect with `sign_message`); the page has the facilitator check the terms and the signature
  (`POST /mandate/approve/check`) and hands over `{ network, payer, payTo, amount, asset, ticket, receipt }`.
  `scripts/approve-e2e.mjs` runs that page in Chromium with a stand-in wallet; `scripts/approval-pay.mjs` is the agent:
  it pays with that JSON through a live facilitator (`APPROVAL`, `AGENT_KEY`, `OWNER_PROOF` or `MANDATE_FILE`).
- `test/approval.test.js` checks the digests against Agent OS's own conformance vectors
  (`test/fixtures/agent-os-conformance-vectors-v1.json`, Apache-2.0).
## Buyer side

```js
import { buildPayment } from './src/scheme.js';
const payload = await buildPayment({ requirements, sender, nonce, signer }); // { signedTransaction }; signer: buildBasicAccountSigner(key)
// PAYMENT-SIGNATURE: base64 of { x402Version: 2, accepted: requirements, payload }
// A seller that asks for a buyer proof (extra.buyerProof): add extensions: { "concordium-buyer-proof": <the proof file> },
// made once by the owner at https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer (on mainnet with
// &network=mainnet) for the account the agent pays from.
```

## Status

Live on the Concordium testnet: https://ccd-facilitator.fizzl.eu (Railway; on Render until 14 Nov 2026, at
concordium-facilitator.onrender.com). Its first payment, 0.001 CCD with the buyer paying no fee, settled on
6 Nov 2026: [1b2edc98…](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=1b2edc98d09914df0df49a96ff3371cdd6edbdf4c9390ce5d9e522b093254c98).
`.github/workflows/concordium-testnet.yml` checks it against the live testnet (read-only on every pull request; one
real testnet payment when started by hand with mode `pay`). PLT payments (e.g. EURR) are next.
