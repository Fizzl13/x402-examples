# Check our Concordium claims yourself

The [proof page](https://fizzl.eu/concordium/proof/) re-checks the submission's claims in your browser, using CCDScan
and Concordium's wallet proxy. This script needs neither of them, and nothing from Fizzl. It asks a Concordium node
directly over gRPC: Concordium's public nodes by default, or your own.

```sh
cd concordium-hackathon/self-check
npm install
node self-check.mjs                    # every claim, mainnet and testnet
node self-check.mjs --net mainnet      # mainnet only
node self-check.mjs --only mandate,refund
node self-check.mjs --mainnet-node localhost:20000 --insecure   # your own node
node self-check.mjs --json             # machine-readable
```

## What it checks

For each of the 49 transactions on the proof page it calls `GetBlockItemStatus` and then `GetBlockInfo` for the
transaction's block. A transaction passes when:

- it is finalized and succeeded;
- it has the expected type, sender, receiver and memo;
- its fee was paid by a sponsor, where the claim says so;
- for a contract call, it hits the expected contract and entrypoint.

Then it checks across each claim:

- **refund:** the refund carries the same receipt fingerprint as its payment, goes back to the account that paid, for
  the full amount, and comes after the payment;
- **mandate:** the transactions are in the right order on chain, the agent paid from its own account and not its
  owner's, and the revocation came after the last payment;
- **procure** and the **ccd-agent-kit** runs: each amount stays within the owner's limit.

The claims and their expectations are in [claims.mjs](claims.mjs), copied from the proof page. The rules are in
[check.mjs](check.mjs). It reads only and has no keys: nothing is signed, paid or sent.

The script exits with 0 when every claim holds, 1 when one doesn't, and 2 when the node can't be reached.

## What it does not check

Things that are not on the chain:

- the Agent Cards behind their pinned hashes;
- Concordium's live badge check, and the CIS-8 key lookup (the proof page does both);
- the zero-knowledge presentation, which stays off chain;
- payments that were refused before signing, which never reached the chain;
- what a paid answer contained. For a Fizzl Pay payment, check the delivery itself at
  [fizzl.eu/concordium/delivery/](https://fizzl.eu/concordium/delivery/): paste the reply, and your browser hashes the
  answer, fetches its proof (`GET https://buy.fizzl.eu/v1/delivery-proof?tx=<your CCD payment tx>`, or the facilitator's
  `/delivery/<tx>`), walks the Merkle path and finds that day's `FZDL/1` root on Concordium mainnet.

## Run by GitHub

[concordium-self-check.yml](../../.github/workflows/concordium-self-check.yml) runs the offline tests and then this
script against Concordium's public nodes. Start it by hand with **Run workflow**. Each run keeps its JSON result as
an artifact.
