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
2. **It checks the hash.** A card that doesn't hash to the value on chain stops the payment: rules changed without
   being pinned, or a card swapped, are not the owner's rules. An agent that is no longer Active may not pay.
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

When something can't be read (the registry, the card, the seller), the hook asks the owner. It never lets a payment
through on a failed check, and it never signs, pays or holds a key.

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

Python 3.9 or later, standard library only.

## Test

```sh
python3 -I concordium-pay-guard/test_concordium_pay_guard.py
```

18 tests against a local registry, card, sellers, Doctor and wallet proxy:
- the limits that hold;
- a card changed after pinning;
- a revoked agent;
- no rules on chain;
- a seller whose badge doesn't hold;
- the mandate;
- the window limit;
- payments read back from the chain.
