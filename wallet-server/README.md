# Fizzl agent wallet server

One budget and one set of rules for all your AI agents. Your agents buy on their own up to the price you set; above it they ask you, on the dashboard, in the app on your phone or on Telegram. Every purchase lands in an activity log.

**[Live demo with example data →](https://wallet.fizzl.eu/demo)**

The server **never holds keys or funds**: each agent signs and pays itself with [presign-guard-wallet](../guard-wallet), and only asks this server "may I?" first. If the server can't be reached, the agent stops instead of signing.

## What it does

- **Price rule and budget:** a max per purchase and a daily budget per token (USDC on six chains, ETH, BNB, POL, or any token by address), an optional allow list (EVM, XRPL or Algorand addresses). Same format as presign-guard-wallet's `limits`, edited on the dashboard.
- **One budget for all agents:** checks run one at a time, so two agents can't both fit in the last of a budget.
- **Approvals:** over a limit, the agent waits (up to 10 minutes) while you approve or deny on the dashboard, from a notification on your phone or with the Telegram or WhatsApp buttons. No answer means not signed.
- **Agents:** each gets its own key (`awk_…`, stored only as a hash); pause or remove one, or pause all. A paused agent that still tries to pay or act signs nothing; the attempt goes in the activity log and you get one message (at most once per agent per 10 minutes).
- **Trust:** a presign-guard verdict counts only with its valid signature over exactly that request.

## Receipts

Every signature an agent makes gets a receipt. Click a line in the activity log, or "Receipt" on an approved request, to see:
- **what** was bought: the URL and description the agent gave with `withPurchase()` in presign-guard-wallet (0.6+);
- the **amount**, recipient and network, with explorer links;
- presign-guard's **verdict**, with its signed receipt ID; the server checks that signature;
- the **approval**: who decided, how and when;
- the **result**: the transaction or signature, the x402 settlement and the API's answer, or why it failed (the spending is then given back).

Receipts are kept for 90 days. The MCP server and agents using `withPurchase` fill in "what" automatically. The receipts CSV has an `approval_reason` column: the limit or rule that made the payment wait for your OK.

## Run it on Render

1. New Web Service from this repository, **Root Directory** `wallet-server` (or use `render.yaml`). Build `npm ci --omit=dev`, start `node server.js`. Run a single instance.
2. Environment variables (only in Render, never in code):
   | Variable | |
   |---|---|
   | `ADMIN_PASSWORD` | dashboard password, 12+ characters |
   | `WALLET_REDIS_URL` | a persistent Redis, e.g. a free Upstash database: `rediss://default:…@…upstash.io:6379`. Without it, everything is lost on a restart |
   | `PUBLIC_URL` | the service's URL, e.g. `https://wallet.fizzl.eu` |
   | `TELEGRAM_BOT_TOKEN` | optional: a bot **only this server uses** (the server sets a webhook on it, so it can't also be polled by `telegramApprover`) |
   | `TELEGRAM_CHAT_ID` | your Telegram user id |
   | `PASS_SIGNING_KEY` | optional: any random value of at least 32 characters (Render's Generate button works) or a 32-byte Ed25519 seed. Signs Fizzl Pass proofs; its public key is published at `/.well-known/fizzl-pass.json`. Without it the pass and its public check work, without a signed proof |
   | `PASS_SALE_KEY` | optional: a long random value, the same on x402 Doctor. Lets Doctor hand in a Fizzl Pass it sold over x402 (`POST /hooks/pass-sale`); the buyer then fetches its proof at `GET /v1/pass/claim/<id>` |
   | `ONRAMP_KEY` | optional: a long random value, the same on x402 Doctor. Signed-in owners (`POST /api/onramp`, for their own wallet or an agent's) and agents (`GET /v1/onramp`, for their own linked wallet) get a Coinbase Onramp checkout for USDC on Base; Doctor holds the CDP key and Coinbase takes the payment |
   | `PRO_PAY_TO` | optional: the address customers' Pro payments go to |
   | `PRO_PRICE_USDC` | optional: Pro per 30 days (default 5) |
   | `SESSION_SECRET` | optional: signs dashboard sessions (default: derived from `ADMIN_PASSWORD`) |
   | `BASE_RPC_URL` | optional: the Base RPC used to check payments (default `https://mainnet.base.org`) |
   | `WALLET_SIGNIN` | `off` for a private server only you use (no customer sign-in) |
   | `OPERATOR_NAME` | who runs the service, shown in the privacy statement at `/privacy` |
   | `CONTACT_EMAIL` | where customers reach you about their data, shown in the privacy statement |
   | `SUBSCRIPTION_CONTRACT` | optional: the deployed [subscription contract](../subscription) for automatic Pro payments |
   | `ETHEREUM_RPC_URL`, `ARBITRUM_RPC_URL`, `OPTIMISM_RPC_URL`, `POLYGON_RPC_URL` | optional: RPCs to check Pro payments made on those networks (public RPCs by default). Pro can be paid in USDC on Base, Arbitrum, Optimism, Polygon or Ethereum, to `PRO_PAY_TO` on each |
   | `SOLANA_PAY_TO` | optional: the Solana address that receives Pro payments. Turns on signing in with Phantom on Solana and paying Pro in USDC on Solana |
   | `SOLANA_RPC_URL` | optional: a Solana RPC to build and check those payments (default `https://api.mainnet-beta.solana.com`) |
   | `XRPL_PAY_TO` | the XRPL account that receives Pro paid in RLUSD (needs an RLUSD trust line; default Fizzl's account). `off` turns it off |
   | `XRPL_RPC_URL` | optional: an XRPL JSON-RPC node to check those payments (default `https://xrplcluster.com`) |
   | `WALLETCONNECT_PROJECT_ID` | optional: a free WalletConnect (Reown) project id, 32 hex characters ([cloud.reown.com](https://cloud.reown.com), add this server's domain to the project's allowed domains). Lets the approve page pay on Concordium with the Concordium wallet app on a phone too: a QR code to scan, or a link that opens the app on the same phone (`public/app/concordium-wc.js`, built from `vendor/concordium-wc`). The app gets the same checked transaction as the browser wallet, as the Java SDK's sponsored-transaction JSON (`vendor/concordium/phone.js`). The app makes a buyer proof only in a wallet set up with a recovery phrase |
   | `CONCORDIUM_PLL_SIM` | optional, `on` to show on each paid Concordium receipt what Concordium's Protocol-Level Locks (Simple PLL from January 2027) would have done with the payment: released to the seller when the answer was what was paid for, kept in the buyer's account when it wasn't, not lockable for CCD or a payout address Concordium doesn't vouch for (`src/pll-sim.js`). A simulation: nothing is locked or moved, the payment goes as it does without it. Off by default |
   | `CONCORDIUM_EUR_PER_USD` | optional (default 0.90): euros per dollar, for a seller that asks CCD on Concordium mainnet. The wallet values CCD at the rate the chain prices its fees with (`microGTUPerEuro`, read through the wallet proxy every hour) and this, so limits, budgets and receipts count it in dollars; without a rate younger than a day it doesn't pay CCD on mainnet. A seller that asks a token first (USDR) and CCD second is paid in CCD when the owner's account holds too little of the token |
   | `XAMAN_API_KEY` | optional: the public API key of a Xaman app ([apps.xumm.dev](https://apps.xumm.dev), redirect URI `<PUBLIC_URL>/api/signin/xaman/callback`). Turns on "Sign in with Xaman": OAuth2 with PKCE, no secret needed; the XRPL account is the identity and pays Pro in RLUSD |

"Sign in with Pera" (Algorand) needs no setting: Pera Connect is served from this server (`public/app/pera-connect.js`, built from `vendor/pera-connect`), Pera signs the sign-in message with `signData` ("MX" + the bytes) and the server checks the ed25519 signature against the address itself. Accounts are `algo:<address>` and pay Pro in USDC on Algorand (ASA 31566704) to `ALGORAND_PAY_TO` (default the owner's Pera address; `off` turns it off): payment links open Pera with the transfer filled in (ARC-26), and "I've paid" finds the newest unused USDC transfer from the account's own address through the public AlgoNode indexer (`ALGORAND_INDEXER_URL`), or checks a pasted transaction id: confirmed, to the owner, at least the price, within 7 days, used once. RLUSD works too. Rekeyed and hardware accounts can't sign in this way. Add your own Algorand address to `USAGE_OWN_WALLETS` to mark your sign-ins as own.
   | `PG1_API_KEY` | optional: a PG1 membership key. Before Find services shows a seller's skill.md, PG1's free `check_agent_message` reads it for prompt injection and payment tricks (a malicious one isn't shown, a suspicious one gets a warning); without a key that's 60 checks an hour. `PG1_DISABLED=1` turns the check off |
   | `CHARGER_KEY` | optional: private key of a **new, separate** wallet with a little ETH on Base that sends the monthly charges (never your payout wallet) |
3. Open the URL, log in, set your price rule, add an agent and copy its key.

## Customers (hosted)

Anyone can sign in with their wallet: MetaMask, Phantom, Coinbase Wallet, Rabby or any other EVM wallet in the browser (every installed wallet gets its own button, EIP-6963; "Sign-In with Ethereum"). It costs one free signature: no password, no transaction. Each customer gets their own space with their own agents, rules, approvals, receipts and log; nobody sees anyone else's. You keep signing in with the password, as the owner.

- **Telegram:** one bot for everyone. A customer clicks "Connect Telegram", presses Start, and their approval requests go to their chat. Only that Telegram user can tap Approve or Deny on them.
- **WhatsApp (optional):** one business number for everyone, through Meta's WhatsApp Cloud API (`src/whatsapp.js`). A customer clicks "Connect WhatsApp" and sends the message WhatsApp opens with (a one-time code); their approval requests then come as an approved template with Approve and Deny buttons. Only that number can tap them; every webhook call is checked against Meta's signature. Set all five of `WHATSAPP_TOKEN` (a system user's token), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` and `WHATSAPP_NUMBER`; the webhook is `https://<your host>/whatsapp/webhook` (field `messages`). The template (`WHATSAPP_TEMPLATE`, default `fizzl_payment_approval`, language `WHATSAPP_TEMPLATE_LANG`, default `en`) is a Utility template with three body variables (the agent, what it wants, the details) and two quick-reply buttons, Approve and Deny. Meta charges per delivered template (in the Netherlands about $0.05). The server owner keeps Telegram.
- **Give a Fizzl Pass (owner only):** on the dashboard (Your plan → Give a Fizzl Pass) the owner gives one wallet a pass for free, for a partner or a project: Gold unless another tier is chosen, with no end date unless days are given (`POST /api/admin/passes`). The signed proof (Copy proof) carries a grant id (`gid`); Revoke puts that id in the `revoked` list of `/.well-known/fizzl-pass.json`, and Fizzl's services refuse the proof from their next key refresh (at most 6 hours). Needs `PASS_SIGNING_KEY`.
- **Outreach to sellers (owner only, optional):** short one-off e-mails to sellers whose paid endpoint is broken, with the fix and a link to the page for sellers. x402 Doctor hands in a draft when someone checks a broken endpoint that publishes a contact address (`POST /hooks/outreach-draft` with `OUTREACH_KEY`); you can also add one on the dashboard (Stats → Outreach to sellers). Claude can hand in a written message too (`POST /hooks/outreach-message` with `DRAFT_KEY`, a separate key; the `outreach-draft` workflow does it). Nothing is mailed until you press Send there or on Telegram. Right before a draft about Doctor's findings is mailed, the server asks Doctor again (`POST /api/outreach/recheck` with `OUTREACH_KEY`): when everything in it has been fixed since, it isn't sent; when part of it has, you hear which part first, and a second Send sends it as it stands. When Doctor can't be asked, the draft goes as written. One mail per address, ever; at most `OUTREACH_DAILY_LIMIT` (10) a day; every mail ends with a "reply stop" line, and "Never mail" records a stop. Needs `RESEND_API_KEY`, `OUTREACH_FROM` (a fizzl.eu sender) and optionally `OUTREACH_REPLY_TO`.
- **Sign in with e-mail (optional):** with `RESEND_API_KEY` set, customers can also sign in with a 6-digit code mailed to them, no wallet needed (their agents keep their own wallets). Only a fingerprint of the address and a hint ("f…@gmail.com") are kept. A wallet account can add an e-mail to sign in with either; an e-mail account connects the wallet it pays Pro from with one free signature.
- **Face ID (passkeys):** once signed in, add Face ID, Touch ID or a fingerprint on the Account tab; then "Sign in with Face ID" needs nothing else. Standard WebAuthn, checked with node:crypto; only the public key is kept, and the device must confirm it's you (user verification required).
- **On your phone:** the dashboard installs as an app (iPhone: Safari → Share → Add to Home Screen; Android and computers: Install). Turn on notifications on the Account tab and approval requests and alerts arrive as notifications; a tap opens the approval, and on Android you can approve or deny right in the notification. Standard Web Push, encrypted end to end, no extra setup: the signing key comes from `VAPID_PRIVATE_KEY` or else from the session secret.
- **Free:** 1 agent, receipts kept 7 days.
- **Pro:** unlimited agents, receipts kept 90 days, $5 per 30 days (`PRO_PRICE_USDC`).
  - Paid in USDC on Base, Arbitrum, Optimism, Polygon or Ethereum (or on Solana with `SOLANA_PAY_TO`), straight from the customer's wallet to `PRO_PAY_TO`. The server checks each payment on-chain: from the signed-in address, to your address, at least the price, within 7 days, and used once. Or in RLUSD on the XRP Ledger (Xaman or any XRPL wallet), from any account: each account has its own destination tag; the customer pastes the transaction hash and the server checks the delivered RLUSD (Ripple's issuer, $1 each), the tag, within 7 days, used once.
  - Paying for 12 months at once adds a year.
  - A Telegram reminder goes out 3 days before Pro ends. After it ends there are 3 days of grace, then the account drops to free. Extra agents are paused, nothing is deleted.
- **Automatic payment:** with the [subscription contract](../subscription) deployed (one click on your dashboard), customers can turn on automatic payment.
  - They approve at most 12 months and subscribe. The contract can only pay you $5 per 30 days.
  - The server charges what is due every hour, reminds them on Telegram 3 days before each payment, and tells them if a charge can't go through (approval used up, not enough USDC).
  - They can turn it off any time.
- **Terms and privacy:** terms of service at `/terms` and a privacy statement at `/privacy` that matches what the server stores.
  - Customers can delete their account themselves. Payment records stay for 7 years.
  - Decided approval requests are deleted after 7 days.
  - Fonts are served by the server, so pages load nothing from third parties.
- **Bookkeeping:** as the owner, "Download Pro payments (CSV)" on your dashboard lists every payment.

## Connect an agent

```js
import { guardWallet } from "presign-guard-wallet";

const wallet = guardWallet(walletClient, {
  pay, // or creditKey: presign-guard checks every signature first
  server: { url: process.env.WALLET_SERVER_URL, key: process.env.WALLET_SERVER_KEY },
});
```

Everything else stays the same: red verdicts are never signed, `onOrange` still decides on orange, and with the server in place the limits, budget and approvals come from the dashboard.

## Mandates

Unusual purchases: once an agent has 5 or more purchases, every new one within the rules is compared with what it usually buys, by TypeSafe's Jev, in the background. Clearly out of character (85% or more, e.g. a market-data agent paying for an "airdrop claim") gives the owner a heads-up on Telegram and the phone, and a line in the log, at most once a day per agent and seller. It never blocks or delays a purchase; off without `TYPESAFE_API_KEY`.

Creeping prices: when the last 5 or more payments to the same API never went down, at least 4 of them were raises and the latest is 1.5× the first of them (and half a cent more), the owner gets a heads-up (Telegram, phone, log), at most once a day per agent and API. A seller raising its price a little on every call (a ratchet, class E1 of AgentCommerceBench) stays under the 2× price-jump alert at each step; this catches the climb. No AI, never blocks.

Charged more than others: x402 Doctor calls every paid URL in its Trust Index each day, the way any buyer would. When an agent paid 1.25× the price the seller asked Doctor for the same URL (and half a cent more), the owner gets a heads-up (Telegram, phone, log), at most once a day per agent and API: the seller may quote this agent more than other buyers (price discrimination, class F2 of AgentCommerceBench). A seller that prices per request, or changed its price since the scan, looks the same, so it never blocks. The lookup is Doctor's free `GET /api/trust?url=`, kept 6 hours per URL; `DOCTOR_URL` points it elsewhere. No AI.

Split purchases: when an agent pays the same seller 3 or more times within 10 minutes, each payment at least a quarter of its per-call USDC limit and together more than that limit, the owner gets a heads-up (Telegram, phone, log), at most once a day per agent and seller. That is what a purchase split into parts to stay under the per-call limit looks like (structuring, class E2 of AgentCommerceBench); an honest burst can look the same, so it never blocks. No AI.

Per agent, the owner can set a spending mandate on the dashboard ([x402 `authority` extension draft](https://github.com/x402-foundation/x402/pull/3220), `x402-mandate/1`): a total budget in USDC on Base, an optional maximum per payment, the sellers it may pay (or any), how many days, and what it is for. The server signs it for the owner with an Ed25519 key of the account, derived from `MANDATE_SECRET` (set it in Render; without it, mandates are off), and is the accountant: every spend of that agent is held to the terms, including the running total, and anything outside is stopped. The purpose is judged per purchase by TypeSafe's Jev (as the plain-words rule): outside it or unsure, the owner is asked. Agents fetch the signed mandate with `GET /v1/mandate`; presign-guard-wallet-mcp (0.10+) does that by itself, so its x402 payments carry the mandate's binding and presign-guard checks them too. New terms start a new mandate (spent back to 0); "end" removes it and the normal limits apply again.

## On-chain limits

An agent pays from its own wallet, so its key is on the computer it runs on, where a capable agent or anyone who copies the key could sign without the rules above. With `ALLOWANCE_CONTRACT` set (the [FizzlAgentAllowance](../agent-allowance) contract on Base, deployed once from the owner's Stats tab), each customer can put an agent's limit on the chain too:

- **Their USDC stays in their own wallet.** On the agent's card (**On-chain limit**) they sign two transactions: an approval for the contract (a capped total), then the limit for that agent's wallet (so much a day, and the most it holds at once, its float).
- **The agent's wallet is topped up to its float**, never past the day's limit. presign-guard-wallet-mcp (0.21+) asks for a top-up by itself before a payment when its wallet holds less than the payment may cost (`POST /v1/topup`); the server's `CHARGER_KEY` wallet sends it and pays the gas, so the agent needs no ETH. The money only ever goes from that owner's wallet to the agent address the owner set.
- **A leaked key can take at most the float plus the day's limit.** The owner stops it on the card (or sets the approval to 0); what the agent holds stays there.

## API (for agents)

`Authorization: Bearer awk_…`

| | |
|---|---|
| `POST /v1/reserve` `{ method, request, verdict, purchase? }` | `{ status: "ok", entries, purchaseId }`, `{ status: "pending", approvalId }`, `{ status: "denied" }` or `{ status: "paused" }` |
| `GET /v1/approvals/:id?wait=25` | long poll: `pending`, `approved` (with entries and purchaseId), `denied`, `expired` |
| `POST /v1/release` `{ entries, purchaseId?, error? }` | signing failed: give the spending back |
| `POST /v1/spent` `{ entries, result, purchaseId? }` | record the signed result |
| `POST /v1/purchases/annotate` `{ ids, outcome }` | what happened afterwards: `{ httpStatus, settlement: { transaction, network }, error }` |
| `GET /v1/spending`, `GET /v1/policy` | |
| `POST /v1/pair/start` `{ address, label? }` (no key) | a code to link an agent that has no key yet (wallet-mcp without `AGENT_KEY`): `{ code, token, url, expiresIn, interval }`. The owner enters the code on the dashboard (Agents → Link an agent with a code) and names the agent; its address is filled in |
| `POST /v1/pair/poll` `{ token }` (no key) | `{ status: "waiting" }` until the owner enters the code, then once `{ status: "linked", key, agent }` |
| `GET /v1/mandate?address=0x…` | the agent's signed spending mandate (`{ mandate, alg, sig, terms }`), or 404 without one |
| `GET /v1/onchain` | the agent's on-chain limit: `{ on, perPeriodUsdc, floatUsdc, leftThisPeriodUsdc, agentBalanceUsdc, … }`, or `{ on: false, reason }` |
| `POST /v1/topup` `{ needUsdc? }` | top the agent's wallet up to its float from the owner's wallet, within the on-chain limit: `{ toppedUp, tx }`, or `{ toppedUp: 0, reason }` when it has enough, the day's limit is used up, or no limit is set |

MIT licensed.

## License

Copyright (C) 2026 Frits Zwager. The wallet server is licensed under the GNU Affero General Public License v3.0 only (AGPL-3.0-only); see [LICENSE](LICENSE). If you run a modified version as a network service, you must offer its source code to the users of that service. The rest of this repository (the client packages and examples) stays MIT.
