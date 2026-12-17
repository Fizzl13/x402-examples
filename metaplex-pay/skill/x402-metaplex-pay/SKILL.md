---
name: x402-metaplex-pay
description: Pay an x402 API (HTTP 402 Payment Required) in USDC on Solana from a Metaplex Core agent's own wallet (its asset signer), signed by the agent's owner or a delegated executive, within per-payment and per-day limits. Use when a Metaplex agent needs to buy data or a service from a paid API, or when code must build an x402 payment for a Core asset.
---

# Pay x402 APIs from a Metaplex Core agent

A Metaplex Core agent's wallet is its asset signer PDA. Nobody holds a key for it, so a normal x402 client can't pay
from it. `@fizzl-eu/metaplex-pay` builds the payment Core accepts: `ExecuteV1` around one USDC `transferChecked`, signed by
the owner or by an executive the owner delegated execution to.

## With the MCP tools (agent_wallet, quote_x402, pay_x402)

1. `agent_wallet` first: it shows the wallet, its USDC balance, the limits and what was spent today.
2. `quote_x402` with the URL: the price and whether the limits allow it. Nothing is paid.
3. `pay_x402` with the URL (and `method`/`body` for POST): pays once, within the limits, and returns the answer and
   the settlement transaction.

Rules:
- Pay only for what the user or task asked for. Quote first when the price matters or is unknown.
- A refusal (`refused: over_day_limit`, `seller_not_allowed`, `insufficient_funds`, …) means nothing was signed.
  Tell the user why; don't retry another way, and don't ask for the limits to be raised on your own.
- `no_payable_option` means the seller offers no Solana USDC option with a facilitator fee payer: this agent can't
  pay it.
- If the seller answers 402 again after payment, its facilitator likely refuses smart-wallet payments (Core Execute).
  Say so; don't pay again.
- Never ask for, print or move the signer key file.

## In code

```js
import { createLimits, createMetaplexPayer, signerFromSecret, wrapFetch } from '@fizzl-eu/metaplex-pay';
const payer = createMetaplexPayer({
  asset: process.env.METAPLEX_AGENT_ASSET,
  signer: await signerFromSecret(fs.readFileSync(process.env.METAPLEX_SIGNER_KEY_FILE, 'utf8')),
  executive: false, // true when the key is a delegated executive's
  limits: createLimits({ maxPerPayment: '0.05', maxPerDay: '1.00' }),
});
const res = await wrapFetch(fetch, payer)(url); // res.payment = { amount, payTo, wallet, settlement }
```

Catch `PaymentRefused` (`err.code`, `err.message`). Use `beforePay` to check a seller first (for example an x402
Doctor preflight) and return a reason string to refuse.

## Seller side

The seller's facilitator must accept smart-wallet payments. Fizzl's facilitator, PayAI and x402.org do (devnet check,
14 Dec 2026); GoPlausible and the default `@x402/svm` settings refuse it (`enableSmartWalletVerification: true` fixes
the latter).
