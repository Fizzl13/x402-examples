# presign-guard-solana-agent-kit

Spending limits and phone approvals for [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) agents (SendAI).

Wrap your agent's wallet in one line. Every transaction it signs then goes through [presign-guard](https://presign-guard.fizzl.eu) first, and through your limits. That covers transfers, swaps, token launches and staking, from every plugin, because they all sign through the wallet.

- **Red is never signed.** presign-guard reads every instruction and simulates the transaction. Handing a token account to someone else (SetAuthority) or a System Assign of the wallet is red. The agent gets the reason back and can tell the user.
- **Orange waits.** An unlimited token delegate, a durable nonce (signable much later), closing a token account to someone else, or an owner or delegate change the instructions don't show is not signed by default (`onOrange` decides).
- **Under your limit, the agent is free to act.** What the simulation shows leaving the wallet counts: SOL beyond the network fee toward `SOL`, USDC toward `USDC`. Example: up to 0.1 SOL per transaction and 0.5 SOL a day.
- **Over the limit, it waits for you.** You get a Telegram message with Approve / Deny, or decide on the [wallet server](https://github.com/Fizzl13/x402-examples/tree/main/wallet-server) dashboard. No answer means no signature.
- **Nothing is signed when something fails.** If the check can't be done or the simulation is incomplete, the spending counts as unknown and goes to you.

The key stays in your wallet. This package only decides whether a signature is allowed. Each check costs $0.01, paid in USDC on Solana or Base over x402, or from prepaid credits.

## Install

```sh
npm install presign-guard-solana-agent-kit
```

## Use

```js
import { Keypair } from "@solana/web3.js";
import { KeypairWallet, SolanaAgentKit } from "solana-agent-kit";
import TokenPlugin from "@solana-agent-kit/plugin-token";
import { guardSolanaWallet, GuardPlugin } from "presign-guard-solana-agent-kit";
import { telegramApprover } from "presign-guard-wallet/telegram";

const rpcUrl = process.env.RPC_URL;
const keypair = Keypair.fromSecretKey(secretKey);
const wallet = guardSolanaWallet(new KeypairWallet(keypair, rpcUrl), {
  pay,     // an x402-paying fetch for the $0.01 checks (below), or creditKey
  limits: { tokens: { SOL: { perTx: "0.1", perDay: "0.5" }, USDC: { perTx: "5", perDay: "20" } } },
  onOverLimit: telegramApprover({ token: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID }),
});

const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(TokenPlugin).use(GuardPlugin);
```

### Paying the checks on Solana

`pay` is a fetch that pays x402. The checks accept USDC on Solana, so the agent's own Solana account can pay them. It is not guarded itself: guarding the check would check the check, and the spend cap keeps it small.

```js
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";

const checkPayer = new x402Client().setSpendControls({ maxAmountPerPayment: "$0.05" });
checkPayer.register("solana:*", new ExactSvmScheme(await createKeyPairSignerFromBytes(keypair.secretKey)));
const pay = wrapFetchWithPayment(fetch, checkPayer);
```

Or buy prepaid credits once (100 checks for $0.80) and pass `creditKey` instead.

A refused transaction throws `PresignBlockedError` with a `code`: `red`, `orange`, `over_limit`, `paused`, `check_failed` or `unchecked`. The action fails with that message, so the agent can tell the user why.

### Limits on the wallet server instead

```js
guardSolanaWallet(wallet, {
  pay,
  server: { url: process.env.WALLET_SERVER_URL, key: process.env.WALLET_SERVER_KEY }, // instead of limits / onOverLimit
});
```

All options of [presign-guard-wallet](https://github.com/Fizzl13/x402-examples/tree/main/guard-wallet#options) work here too, including `onOrange`, `origin`, `onVerdict`, `store` and `onSpend`. Also: `network` (`"mainnet"`, default, or `"devnet"`) and `rpcUrl` (to send with, when the wallet has none).

## What is covered

| Wallet method | Used by | Guarded |
|---|---|---|
| `signTransaction`, `signAllTransactions` | `signOrSendTX` (signOnly), the plugins | checked, counts toward limits |
| `signAndSendTransaction` | `signOrSendTX`, the plugins | checked and counted, then the signed bytes are sent |
| `sendTransaction` | | checked and counted (KeypairWallet's own would sign again) |
| `signMessage` | sign-in messages | **refused**: a Solana message can't be checked (`allowRawSign: true` to permit) |
| `payer` (KeypairWallet's keypair) | | **hidden**: the raw key would sign around the guard (`allowRawSign: true` to permit) |
| `publicKey`, `rpcUrl` | | passed through |

Legacy and versioned transactions are both covered. A signature already on a transaction (a new mint's keypair, say) stays.

## The agent's own actions

`GuardPlugin` adds two actions:

- **`GET_SPENDING_LIMITS`**: the agent sees its limits and what is left today, so it can tell the user before something needs approval.
- **`PAUSE_SPENDING`**: the agent can stop itself when something looks wrong, for example an unexpected request to delegate tokens. Nothing is signed until you resume it with `wallet.guard.resume()` or on the dashboard.

## Limits on chain: fizzl-limits (Metaplex agent wallets, devnet)

The limits above live in your agent's process. For an agent that pays from a [Metaplex Core](https://developers.metaplex.com/core) agent wallet, the owner's limits can live on chain instead, in [fizzl-limits](https://github.com/Fizzl13/x402-doctor/tree/master/programs/fizzl-limits): a Solana program that is the agent's executive. The owner writes a policy: at most so much per payment and per UTC day, in one token, only to the sellers the owner listed (four, or any number under a Merkle root), and only when the agent's own key asks. That key is this Solana Agent Kit wallet. The program checks every payment, so a changed config, a bug in this package or a leaked agent key can't get past the owner's limits.

```js
import { fizzlLimits, fizzlLimitsPlugin } from "presign-guard-solana-agent-kit/limits";

const limits = fizzlLimits({ asset: "<the agent's Core asset>", network: "devnet", rpcUrl });
const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(fizzlLimitsPlugin(limits));
// actions: AGENT_WALLET_LIMITS (what the policy allows and what is left today)
//          PAY_FROM_AGENT_WALLET { amount: "0.02", seller } (paid through the program)
await limits.pay({ wallet, amount: "0.02", seller }); // or in code
```

- `wallet` can be the guarded wallet from `guardSolanaWallet` (then presign-guard checks the payment too) or a plain `KeypairWallet`.
- The payment is checked here first, so the agent gets a reason (`over_day_limit`, `seller_not_allowed`, …) without sending anything. If it is sent anyway, the program refuses it with its own error (`LimitRefused`, `onChain: true`).
- A v2 policy (sellers under a Merkle root) needs the list the owner made the root from: `fizzlLimits({ …, sellers })`.
- `limits.x402Payment({ wallet, option })` builds an x402 payment through the program, for a facilitator that allows it as a smart-wallet program (Fizzl's facilitator does with `SOLANA_FACILITATOR_EXTRA_PROGRAMS`).
- Owners set up a policy with `initPolicyInstruction` (or on [/limits](https://x402-doctor.fizzl.eu/limits) to read it back), after delegating execution to the program (Metaplex agent tools).

Other readers: [Agent OS Protocol 4.5.0](https://agent-os-protocol.com/news/v4.5.0.html) decodes the same policies, builds the same v2 roots and proofs, and pre-checks a payment against them. Its helpers and the ones in `limits.js` agree byte for byte (268/268 offline), and a devnet payment built with Agent OS's pay data went through the program (`node limits.mjs agentos` in x402-doctor).

Devnet only: the program goes to mainnet after an outside audit. Tested on devnet on 14 Dec 2026 with a real `SolanaAgentKit` (`scripts/devnet-limits.mjs`): policy 0.02 a payment, 0.04 a day, two sellers. Paid 0.02 to each seller ([4ZVee7w6…](https://explorer.solana.com/tx/4ZVee7w6YQPyYH1xcEwonnZn4G9uj1kyoxHBWB5rQuqfNM4p2uwhXeSQ31qHVWrh9dwqwuujeGmBZabrSZ6M36vd?cluster=devnet), [5qZZAy1K…](https://explorer.solana.com/tx/5qZZAy1KK28E2B8XyfLoGUn1kT9e4TT2X2e25YrkhKfpqDSHYMhWYamHgMpvP3QynCPfkMsD73eUserfetAbV2eU?cluster=devnet)). 0.03, one more payment after the day limit, and a stranger's key were refused, both here and by the program itself when sent past the local check.

## Costs and coverage

Each check is $0.01 (or 100 for $0.80 as prepaid credits). presign-guard covers Solana mainnet; on devnet the simulation runs against mainnet and usually fails (orange), so use devnet for trying the wiring, not the verdicts.

These limits live in your agent's software: they stop a confused or manipulated agent, not someone who has the private key.

Part of [Fizzl](https://fizzl.eu). Same guard for [Coinbase AgentKit](https://www.npmjs.com/package/presign-guard-agentkit), [MCP agents](https://www.npmjs.com/package/presign-guard-wallet-mcp) and [your own code](https://www.npmjs.com/package/presign-guard-wallet).
