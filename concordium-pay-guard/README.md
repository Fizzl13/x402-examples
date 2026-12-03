# Concordium pay guard

A Claude Code hook that holds every payment your agent makes to its owner's spending rules, as the owner pinned them
on Concordium. The rules are not in the prompt, where the model has to remember them, and not in a local file, where
anyone can change them. The hook reads them from the agent's own Agent Card, and only when that card hashes to the
value the owner's account pinned in Concordium's Agent Registry (CIS-8004). The check sits in the tool path, so the
model can't skip it.

The Fizzl Agent Wallet pins these rules with an agent's own Verified by Concordium badge (the extension
`https://fizzl.eu/a2a/spending-rules/v1`: limits per token, per payment and per window, what happens with other
tokens, and the agent's current mandate). Any wallet or agent that puts the same extension in its anchored card works
too.

## What it does

Before a paying tool runs (`pay_x402` from any MCP server, by default):

1. **It reads the rules from the chain.** It asks Concordium's own Agent Registry service for the agent behind the
   badge (status, card URL, the card hash on chain), then reads the card. It does not ask Fizzl for this.
2. **It runs Concordium's five checks on the card** (as Concordium's workshop 6 lists them): the badge is a token
   of the official Agent Registry, the agent is Active, the card is the one at the URL on chain, it hashes to the value
   on chain, and the owner it names is the owner on chain. A card that doesn't hash to the value on chain stops the
   payment: rules changed without being pinned, or a card swapped, are not the owner's rules. An agent that is no
   longer Active may not pay.
3. **It holds the price against the rules.** It asks the seller for its price (the unpaid request, answered with a
   402; nothing is paid) and:
   - checks a Concordium payee against the seller's own badge with x402 Doctor. A seller whose badge doesn't hold is
     refused;
   - holds each amount against the pinned limits: per payment, per window (counting what it let through), tokens the
     owner set no limit for, and the mandate's budget, per-payment limit and end date. Above a limit, the owner is
     asked, as the pinned rules say: "the owner approves or denies; no answer means not paid".

After the payment (`payment_status` says paid):

4. **It reads the payment back from the chain.** It reads the Concordium transaction through Concordium's wallet proxy
   and holds it against what it let through: paid to a payee it checked, no more than it checked, with a provable
   receipt (`x402r:`) in the memo. A payment that doesn't match is shown to the user and told to the agent. The
   payment then counts toward the window limit.

## With Concordium's ccd-agent-kit

ccd-agent-kit gives an agent its own keys: ccd-chain-client builds a transaction, ccd-signer signs it once a person has
unlocked the signer, and `complete_transaction` submits it. An unlock is for the signer, not for one payment: until
someone locks it again, every signature goes through. The guard puts the owner's rules on each payment instead.

5. **Before `sign_transaction` (role sender) and before `complete_transaction` with `submit`,** it decodes the
   transaction itself (the same block item the kit builds) and holds every amount and payee to the pinned rules:
   - CCD transfers, with or without memo;
   - protocol-level token transfers such as USDR, and lock fund / lock send;
   - several transfers in one transaction count together, per token; a transaction signed again counts once;
   - an optional `payees` list in the pinned rules: a payee outside it asks.

   Above a limit the owner is asked for that one payment, even with the signer unlocked. A transaction it can't read,
   or one that moves value in a way it doesn't know (a contract call, which may send CCD or move CIS-2 tokens; a mint),
   asks too. A sponsor's signature (it pays the fee only), a submission without `submit`, and transactions that move
   no value (register data, delegation) go on without a question. After `complete_transaction` says submitted, the
   payment counts toward the window.

The tool names are matched by server name: anything with `ccd` in it, as `claude mcp add ccd-signer` and
`claude mcp add ccd-chain-client` name them. Another signer's `sign_transaction` (an EVM wallet, say) is left alone.

When something can't be read (the registry, the card, the seller), the hook asks the owner. It never lets a payment
through on a failed check, and it never signs, pays or holds a key.

## Live run

On 3 Dec 2026 (testnet) an agent paid with ccd-agent-kit's own MCP servers and this guard as its hook, the signer
unlocked for the whole run: 0.001 CCD within the rules its owner pinned for agent #1692 ([its card](live/agent-card.json))
was signed and finalized, 0.02 CCD was stopped before any signature. The run's report: [live/run-2026-12-03.json](live/run-2026-12-03.json).

The same day on mainnet, with real CCD: agent #5695 ([its card](live/agent-card-mainnet.json)), the same rules, 0.001 CCD
signed and finalized ([e406bc46…](https://ccdexplorer.io/mainnet/transaction/e406bc469a619fccb4974e3cc1697def8e9503b5066b056c7b812337f182fa6c)),
0.02 CCD stopped before any signature: [live/run-2026-12-03-mainnet.json](live/run-2026-12-03-mainnet.json).

## Install

1. Copy `concordium_pay_guard.py` to `.claude/hooks/` in your project.
2. Merge `settings.example.json` into `.claude/settings.json`.
3. Set your agent's badge (its CIS-2 token address, shown on the wallet's badge page), in the environment or in
   `.claude/concordium-pay-guard.json`:

```json
{ "badge": "Mf22oVsbu3vf4Jb1cga49", "network": "mainnet" }
```

| Setting | Environment | Default |
|---|---|---|
| `badge` | `CONCORDIUM_PAY_GUARD_BADGE` | required |
| `network` | `CONCORDIUM_PAY_GUARD_NETWORK` | `mainnet` (or `testnet`) |
| `doctor` | `CONCORDIUM_PAY_GUARD_DOCTOR` | `https://x402-doctor.fizzl.eu` |
| `ledger` | `CONCORDIUM_PAY_GUARD_LEDGER` | `~/.concordium-pay-guard/ledger.json` (the payments it let through, 31 days) |
| `pay_tools` | `CONCORDIUM_PAY_GUARD_PAY_TOOLS` | `^mcp__.+__pay_x402$` |
| `status_tools` | `CONCORDIUM_PAY_GUARD_STATUS_TOOLS` | `^mcp__.+__payment_status$` |
| `sign_tools` | `CONCORDIUM_PAY_GUARD_SIGN_TOOLS` | `^mcp__.*ccd.*__sign_transaction$` |
| `submit_tools` | `CONCORDIUM_PAY_GUARD_SUBMIT_TOOLS` | `^mcp__.*ccd.*__complete_transaction$` |

Python 3.9 or later, standard library only.

## Test

```sh
python3 -I concordium-pay-guard/test_concordium_pay_guard.py
```

28 tests against a local registry, card, sellers, Doctor and wallet proxy:
- the limits that hold;
- a card changed after pinning;
- a revoked agent;
- no rules on chain;
- a seller whose badge doesn't hold;
- the mandate;
- the window limit;
- payments read back from the chain;
- ccd-agent-kit: transactions made with Concordium's own SDK (`ccd_agent_kit_vectors.json`, @concordium/web-sdk
  13.0.0-alpha.2, built the way ccd-chain-client builds them, and one real transfer that ccd-signer signed and
  ccd-chain-client submitted in Concordium's workshop 6, whose hash is the one on chain) decoded to the same sender,
  payees and amounts; a sign
  within the limits that goes on and counts after submit; an unlocked signer stopped above the limit; the window;
  the payee list; what the guard can't hold; a sponsor signature and other tools left alone.
