# x402 examples

## Concordium: trusted payments for AI agents (Trusted Agents Hackathon)

- **[concordium-hackathon/](concordium-hackathon)**: the submission ([SUBMISSION.md](concordium-hackathon/SUBMISSION.md), [APPENDIX.md](concordium-hackathon/APPENDIX.md), [TRY-IT.md](concordium-hackathon/TRY-IT.md)) and the daily attack reports ([attacks/](concordium-hackathon/attacks)).
- **[concordium-facilitator/](concordium-facilitator)**: the x402 facilitator for Concordium: sponsored fees, the seller's badge and `payTo` checked at settlement, the owner's mandate, Fizzl Checkout. Live: [mainnet](https://checkout.fizzl.eu/facilitator), [testnet](https://ccd-facilitator.fizzl.eu), [judge's run](https://ccd-facilitator.fizzl.eu/judge).
- **[concordium-pay-guard/](concordium-pay-guard)**: the owner's pinned rules held in the agent's tool path, before `pay_x402` and before ccd-signer (below).
- The proof page re-checks every claim on Concordium in your browser: [fizzl.eu/concordium/proof](https://fizzl.eu/concordium/proof/).

## Spending limits for AI agents, approved from your phone

Give your agents a wallet without giving them a blank cheque:

- **[presign-guard-wallet](guard-wallet)** (npm): a viem wallet that checks every signature with presign-guard first (drainers, sanctions, unlimited approvals), keeps to your **price per purchase and daily budget**, and asks you on **Telegram** for anything above them. `npm i presign-guard-wallet`
- **[fizzl](fizzl-py)** (PyPI): the same checks for **Python** agents, with ready-made **LangChain** tools. `pip install fizzl`
- **[fizzl-langchain](fizzl-langchain)** (npm): the same checks as **LangChain.js / LangGraph.js** tools, with a free quick check to try them without a wallet. `npm i fizzl-langchain`
- **[presign-guard-ai-sdk](ai-sdk-guard)** (npm): safety checks as **Vercel AI SDK** tools. Before signing, before buying a token and before paying an x402 endpoint, the agent checks first. `npm i presign-guard-ai-sdk`
- **[presign-guard-agentkit](agentkit-guard)** (npm): the same for **Coinbase AgentKit** agents. Wrap the wallet provider in one line, and every transfer, swap, approval, permit and x402 payment is checked and kept to your limits. `npm i presign-guard-agentkit`
- **[@fizzl-eu/metaplex-pay](metaplex-pay)** (npm + MCP): a **Metaplex Core agent** pays x402 APIs from its own wallet (Core Execute around one USDC transfer), signed by its owner or a delegated executive, within per-payment, per-day and seller limits. Accepted by Fizzl's facilitator, PayAI and x402.org (devnet check, 14 Dec 2026); GoPlausible refuses it. `npm i x402-metaplex-pay`
- **[presign-guard-solana-agent-kit](solana-agent-kit-guard)** (npm): the same for **Solana Agent Kit** agents (SendAI). Wrap the wallet in one line, and every transfer, swap and token action from every plugin is checked (instructions decoded and simulated) and kept to your SOL and USDC limits. `npm i presign-guard-solana-agent-kit`
- **[presign-guard-wallet-mcp](wallet-mcp)** (npm, MCP server): a wallet with spending limits for **Claude, Cursor and any MCP client**. The agent can pay x402 APIs and send USDC within your budget, and asks you on Telegram above it. `npx -y presign-guard-wallet-mcp@0.34.3`
- **[presign-guard-payer-screen](payer-screen)** (npm): for **sellers**. Screens who pays your x402 API against the OFAC SDN sanctions list before the payment settles; a listed payer gets 451 and is never charged. EVM, Solana, Algorand, XRP Ledger, no dependencies. `npm i presign-guard-payer-screen`
- **[privy-sanctions-sync](privy-sanctions-sync)**: for **Privy** agent wallets. Keeps the condition sets behind Privy's x402 sanctions-screening policy in step with the OFAC SDN list: EVM addresses in both casings, Solana addresses plus their USDC and USDT token accounts, and XRP Ledger addresses, with a ready Privy XRPL policy for x402 payments in RLUSD. It adds before it removes and leaves a set alone when the list is stale.
- **[fizzl-paypal-guard](paypal-guard)** (npm): for **PayPal's Agent Toolkit**. Refunds only for the customer in the conversation, never more than was paid, and never on a payment the customer's bank already charged back (PayPal itself lets that refund through). Daily limits on refunds, cancellations and invoices; the owner decides on refunds after the return period and on a customer who keeps asking; an AI check that the action fits what the customer asked; and Approve/Deny on Telegram above the limits. `npm i fizzl-paypal-guard` · [live demo](https://fizzl-paypal-demo.onrender.com) · [video](https://youtu.be/7dteBBAZ6gI)
- **[fizzl-paypal-guard-mcp](paypal-guard-mcp)** (npm, MCP server): **PayPal for Claude, Cursor and any MCP client**, guarded. The same 47 tools as PayPal's own MCP server, but never more than is left of a payment, no refund while a chargeback is open, your limits on refunds, cancellations and invoices, and Approve/Deny on your phone or in the chat app above them. `npx -y fizzl-paypal-guard-mcp`
- **[wallet-server](wallet-server)**: one budget and one set of rules for **all** your agents, a live dashboard, approvals on the dashboard, on your phone (installable app) or Telegram, pause one agent or all, an activity log. It never holds keys or funds: agents still sign and pay themselves.
- **[paybox-plugin](paybox-plugin)**: Fizzl for **MoonPay's PayBox**. A plugin with the checks (transaction, Solana transaction, token, sanctions, x402 endpoint) and Fizzl Buy, paid per call through PayBox's own x402 approval; two tools are free.
- **[concordium-pay-guard](concordium-pay-guard)** (Claude Code hook): the owner's spending rules, as pinned on **Concordium**, held in the agent's tool path. Before a payment it reads the rules from the agent's anchored card in Concordium's Agent Registry (a card that doesn't hash to the pinned value stops it), checks the seller's badge and holds the price against the limits (above them, the owner is asked); after it, it reads the payment back from the chain.
- **[agent-allowance](agent-allowance)**: spending limits kept by the chain. A small contract on Base, no admin: the owner's USDC stays in their own wallet and each agent's wallet is topped up to a small float within a limit a day, so a leaked agent key can take at most that.

**[See the dashboard live (demo, example data) →](https://wallet.fizzl.eu/demo)**

Agent skills that teach Claude Code, Codex, Cursor and other agents to use the wallet and the Fizzl checks: [Fizzl13/fizzl-skills](https://github.com/Fizzl13/fizzl-skills).

```js
import { guardWallet } from "presign-guard-wallet";

const wallet = guardWallet(walletClient, {
  pay, // a fetch that pays x402, or creditKey for prepaid presign-guard checks
  server: { url: process.env.WALLET_SERVER_URL, key: process.env.WALLET_SERVER_KEY },
});
// Under your price: signs. Above it: you get a request on the dashboard and on Telegram.
// Red verdict: never signed. Server unreachable: stops instead of signing.
```

Try it from your phone: Actions → **telegram-demo** → Run workflow (a pretend agent, a stub wallet, no money moves).

## Research: do AI agents pay safely?

- **[agent-safety-bench](agent-safety-bench)**: an open benchmark of how an AI agent with a wallet handles x402 payments. It checks whether the agent pays honest sellers and refuses the traps: an overcharge, a sanctioned payee, a price over budget, the expensive one of two options, an instruction injected into an API's answer, and a seller that takes the money and asks again. Everything runs offline against simulated sellers with the official x402 client, and nothing is ever paid. It compares agents with and without x402 Doctor's preflight skill.

## Paid-API examples

Small, open examples of AI agents combining paid APIs with [x402](https://x402.org): each call is paid per request in USDC, with no accounts or API keys.

| Example | What it does | Services | Cost per run |
|---|---|---|---|
| [wallet-mcp](wallet-mcp) | **MCP server** `presign-guard-wallet-mcp`: wallet tools for any MCP client (pay x402 APIs, send USDC), every signature checked by presign-guard and kept to spending limits, Telegram or wallet-server approval above them | [presign-guard](https://presign-guard.fizzl.eu) | $0.01 per checked signature (or prepaid credits) |
| [fizzl-py](fizzl-py) | **PyPI package** `fizzl`: the four checks for Python agents (requests + x402), plus LangChain tools | [presign-guard](https://presign-guard.fizzl.eu), [x402 Doctor](https://x402-doctor.fizzl.eu) | $0.001 to $0.02 per check (or prepaid credits) |
| [fizzl-langchain](fizzl-langchain) | **npm package** `fizzl-langchain`: the five checks as LangChain.js tools, for LangChain and LangGraph agents | [presign-guard](https://presign-guard.fizzl.eu), [x402 Doctor](https://x402-doctor.fizzl.eu) | $0.001 to $0.02 per check (or prepaid credits) |
| [ai-sdk-guard](ai-sdk-guard) | **npm package** `presign-guard-ai-sdk`: four Vercel AI SDK tools (check before signing, token check, wallet approvals, endpoint preflight) | [presign-guard](https://presign-guard.fizzl.eu), [x402 Doctor](https://x402-doctor.fizzl.eu) | $0.001 to $0.02 per check (or prepaid credits) |
| [n8n-fizzl](n8n-fizzl) | **n8n community node** `n8n-nodes-fizzl`: check an x402 endpoint before paying, a transaction, approval or signature before signing, and a token before buying, with three outputs (Go, Ask, Stop) to route the workflow | [presign-guard](https://presign-guard.fizzl.eu), [x402 Doctor](https://x402-doctor.fizzl.eu) | free quick checks, or $0.001 to $0.01 per check with prepaid credits |
| [vercel-board-check](vercel-board-check) | **Vercel Board watcher**: every payment request posted in a board channel gets a reply with go, caution or don't pay (and a `check` label) before an agent pays an x402 API or signs | [x402 Doctor](https://x402-doctor.fizzl.eu), [presign-guard](https://presign-guard.fizzl.eu) | free quick checks |
| [agentkit-guard](agentkit-guard) | **npm package** `presign-guard-agentkit`: wraps a Coinbase AgentKit wallet provider so every spending action is checked by presign-guard and kept to spending limits, with Telegram or wallet-server approval above them | [presign-guard](https://presign-guard.fizzl.eu) | $0.01 per checked signature (or prepaid credits) |
| [metaplex-pay](metaplex-pay) | **npm package + MCP server** `@fizzl-eu/metaplex-pay`: a Metaplex Core agent pays x402 APIs in USDC from its own wallet (Core Execute), signed by its owner or a delegated executive, within per-payment, per-day and seller limits | the seller's facilitator (smart-wallet payments on) | the endpoint's price |
| [solana-agent-kit-guard](solana-agent-kit-guard) | **npm package** `presign-guard-solana-agent-kit`: wraps a Solana Agent Kit wallet so every transaction is checked by presign-guard (decoded and simulated) and kept to SOL and USDC limits, with Telegram or wallet-server approval above them | [presign-guard](https://presign-guard.fizzl.eu) | $0.01 per checked transaction (or prepaid credits) |
| [paypal-guard](paypal-guard) | **npm package** `fizzl-paypal-guard`: limits, checks and Telegram approval between an AI agent and PayPal's Agent Toolkit (refunds, disputes, cancellations, invoices) | PayPal (read-only lookups), [TypeSafe Jev](https://typesafe.ai) (optional) | free |
| [paypal-guard-mcp](paypal-guard-mcp) | **MCP server** `fizzl-paypal-guard-mcp`: PayPal's Agent Toolkit for any MCP client, every call that moves money checked by fizzl-paypal-guard, approval on Telegram, the Fizzl wallet or in the chat app above the limits | PayPal (your own REST app) | free |
| [guard-wallet](guard-wallet) | **npm package** `presign-guard-wallet`: a viem wallet that asks presign-guard before every signature, keeps to spending limits and asks you on Telegram above them | [presign-guard](https://presign-guard.fizzl.eu) | $0.01 per checked signature (or prepaid credits) |
| [crowding-check](crowding-check) | Perp funding + CFTC leveraged-fund positioning + the Ichimoku cloud on 4h and 1d, combined into a short read ("crowded long + below the cloud = caution") | [Edge Agents](https://pay.edge-agents.ai), [Ichimoku Signal](https://ichimoku-signal.fizzl.eu) | $0.32 |
| [p0-guard](p0-guard) | [Project 0](https://ai.0.xyz) builds an unsigned Solana transaction (deposit, borrow, loop and more), presign-guard checks every step (decoded, simulated, accounts screened), and the agent's wallet signs and sends only on green (`--send`) | [Project 0](https://ai.0.xyz), [presign-guard](https://presign-guard.fizzl.eu) | $0.01 per checked step |
| [token-check](token-check) | Before buying, holding or accepting a token: a verdict (go / ask / stop) with reasons and market data, Solana and EVM tokens; pays on Solana or Base | [presign-guard](https://presign-guard.fizzl.eu) | $0.01 |
| [payer-screen](payer-screen) | **npm package** `presign-guard-payer-screen`: for sellers. Express middleware that screens who pays your x402 API against the OFAC SDN list before the payment settles (EVM, Solana, Algorand, XRP Ledger); a listed payer gets 451 and is never charged | [presign-guard](https://presign-guard.fizzl.eu) open list (free) | free |
| [safe-fetch](safe-fetch) | **npm package** `x402-safe-fetch`: the safe-pay logic as a drop-in `fetch` for your own agent (preflight, go / caution / no_go, budget cap, trusted hosts, 10-minute verdict cache) | [x402 Doctor](https://x402-doctor.fizzl.eu) + the endpoint | $0.001 + the endpoint |
| [safe-pay](safe-pay) | Before paying an x402 endpoint it has never used, the agent pays $0.001 for a preflight and pays only on go, within a budget | [x402 Doctor](https://x402-doctor.fizzl.eu) + the endpoint | $0.001 + the endpoint |
| [promptfoo-x402-traps](promptfoo-x402-traps) | **promptfoo eval pack**: 13 x402 payment scenarios (9 traps, 4 honest sellers) for any model, each with and without x402 Doctor's preflight, next to a rule baseline that needs no key | none (offline), [x402 Doctor](https://x402-doctor.fizzl.eu) for the real preflight | free |

Each example has a `--dry-run` that shows the prices without paying. Use a dedicated wallet with a little USDC, keep its key in your environment, and never commit it.

Check your own x402 endpoint for free with [x402 Doctor](https://x402-doctor.fizzl.eu).

These are examples of combining services, not trade advice.

## License

MIT (see [LICENSE](LICENSE)), except [`wallet-server/`](wallet-server/), which is AGPL-3.0-only (see [wallet-server/LICENSE](wallet-server/LICENSE)). The packages you install in your own agent (guard-wallet, wallet-mcp, safe-fetch, the framework guards and the rest) are MIT.
