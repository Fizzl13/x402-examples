# @fizzl-eu/metaplex-pay (x402 Metaplex Pay)

A [Metaplex Core](https://developers.metaplex.com/core) agent pays [x402](https://x402.org) APIs from its own wallet.

A Core agent's wallet is its asset signer PDA: no key exists for it, so an ordinary x402 client can't sign for it.
This package builds the payment the way Core expects it: one Core `ExecuteV1` around one USDC `transferChecked` from
the agent's wallet to the seller. The agent's owner signs it, or an executive the owner delegated execution to
(Metaplex agent tools). The seller's facilitator pays the network fee and settles, as with any x402 Solana payment.

Limits sit in front of the signer: per payment, per UTC day, and optionally a list of sellers and hosts. A payment
over a limit is refused before anything is signed.

```sh
npm i @fizzl-eu/metaplex-pay
```

## Use it in code

```js
import { createLimits, createMetaplexPayer, signerFromSecret, wrapFetch } from '@fizzl-eu/metaplex-pay';
import fs from 'node:fs';

const payer = createMetaplexPayer({
  asset: '7YkptMNp…',                                                        // the agent's Core asset
  signer: await signerFromSecret(fs.readFileSync('owner.json', 'utf8')),     // owner (or executive, below)
  limits: createLimits({ maxPerPayment: '0.05', maxPerDay: '1.00' }),       // USDC
});
const paidFetch = wrapFetch(fetch, payer);

const r = await paidFetch('https://ichimoku-signal.fizzl.eu/signal/BTC-USDT');
console.log(await r.json(), r.payment); // { amount, payTo, network, wallet, settlement: { transaction, … } }
```

- **Executive:** `createMetaplexPayer({ …, signer: executiveSigner, executive: true })`. The owner must first
  register the agent's identity and delegate execution to the executive (`RegisterExecutiveV1` +
  `DelegateExecutionV1`, e.g. on [/metaplex-agent/executive](https://ichimoku-signal.fizzl.eu/metaplex-agent/executive)).
  The payment then carries the delegation record, as Metaplex's own SDK builds it.
- **Check before paying:** `beforePay: async ({ option, url, amount }) => true | 'reason'` is the last word before
  signing, for example an [x402 Doctor](https://x402-doctor.fizzl.eu) preflight of the seller.
- **Devnet:** `networks: [SOLANA_DEVNET]`. Other tokens: `mints: { [network]: [mint] }` (classic SPL tokens only;
  the limits are in that token's units).
- Lower level: `pickOption`, `buildPayment`, `signPayment`, `paymentHeader`, `agentWallet`, `delegateRecord`.

## Use it as an MCP server

For Claude, Cursor and other MCP clients. Three tools: `agent_wallet` (address, USDC balance, limits, spent today),
`quote_x402` (the price, nothing paid) and `pay_x402` (call the URL, pay from the agent wallet within the limits).

```json
{
  "mcpServers": {
    "metaplex-pay": {
      "command": "npx",
      "args": ["-y", "@fizzl-eu/metaplex-pay"],
      "env": {
        "METAPLEX_AGENT_ASSET": "<the agent's Core asset address>",
        "METAPLEX_SIGNER_KEY_FILE": "/path/to/owner-or-executive.json",
        "MAX_PER_PAYMENT": "0.05",
        "MAX_PER_DAY": "1.00"
      }
    }
  }
}
```

| Variable | |
|---|---|
| `METAPLEX_AGENT_ASSET` | The agent's Core asset address (required) |
| `METAPLEX_SIGNER_KEY_FILE` | Keypair file of the owner or of the executive (required). Read once at start, never sent anywhere |
| `METAPLEX_SIGNER` | `owner` (default) or `executive` |
| `MAX_PER_PAYMENT`, `MAX_PER_DAY` | USDC, default `0.10` and `1.00` |
| `SELLERS`, `HOSTS` | Optional allow-lists (payTo addresses, URL hosts), comma-separated |
| `SOLANA_NETWORK` | `mainnet` (default) or `devnet` |
| `SOLANA_RPC_URL` | Optional RPC URL |
| `LEDGER_FILE` | Where the day total is kept (default `~/.fizzl/metaplex-pay-<asset>.json`) |

An executive key is the better choice for an always-on agent: the owner can revoke the delegation with one
transaction, and the executive can't move the agent itself.

There is also an [agent skill](skill/x402-metaplex-pay/SKILL.md) that tells a coding agent when and how to use it.

## Which sellers accept it

The seller's facilitator has to accept a payment wrapped in Core `ExecuteV1`. Tested on devnet (14 Dec 2026) with
the same payment (public facilitators: verify only, nothing settled):

| Facilitator | Result |
|---|---|
| Fizzl's facilitator ([x402 Doctor](https://x402-doctor.fizzl.eu/facilitator), serves mainnet) | verified and settled: [64bM4NY6…T4GJ](https://explorer.solana.com/tx/64bM4NY68KJ41Ac6LVpKAQYMPAFXQg5AQrL7CPKvj5TQoZw4KDkVLnS7fVuCLejjsCuSLKLReZTDcV4hV9ovT4GJ?cluster=devnet) |
| PayAI (facilitator.payai.network), devnet, verify only | verified |
| x402.org (Coinbase's reference facilitator), devnet, verify only | verified |
| GoPlausible, devnet, verify only | refused (`invalid_exact_svm_payload_unknown_instruction`) |
| Official `@x402/svm` 2.34 library with `enableSmartWalletVerification: true` | verified (Metaplex Core is on its default list) |
| Official `@x402/svm` 2.34 library, default settings | refused (`invalid_exact_svm_payload_unknown_instruction`) |

A plain-wallet payment of the same price was verified by all three hosted facilitators, so the refusal is about the
Core Execute wrapper. A seller whose facilitator refuses can switch smart-wallet verification on (with `@x402/svm`) or
use a facilitator that accepts it. Mainnet was not part of this check. On mainnet,
a Core agent paid Ichimoku Signal through Fizzl's facilitator on 12 Dec 2026:
[2q8Jq8aU…FJABys](https://solscan.io/tx/2q8Jq8aUX6Eo7HUsjMzYyxvXZckmRuDXvP9KUZmZpXnEoqivzE7JHxHxPCQnLghCCG3FpRVsLFGNvMR87BFJABys).

A 402 that names no facilitator fee payer (`extra.feePayer`), or names the agent's own key or wallet as fee payer,
is refused.

## What it checks before signing

1. An `exact` option on an allowed Solana network, in an allowed token (USDC by default), with a facilitator fee payer.
2. The limits: per payment, per day (counted when signed, so it never undercounts), sellers, hosts.
3. `beforePay`, if set.
4. On chain: the token is a classic SPL token, the agent wallet holds enough, the seller's token account exists.

One payment is built and signed at a time, so two parallel calls can't both pass the day limit.

## Tests

```sh
npm test   # offline: instructions byte for byte against Metaplex's SDKs, the payment flow, limits, MCP tools
DOCTOR_DIR=… DEVNET_DIR=… node scripts/devnet.mjs   # devnet: pays an in-process seller that settles through Fizzl's facilitator code
```

MIT. Made by [Fizzl](https://fizzl.eu).
