# Trusted payments for AI agents on Concordium

**Start here (2 minutes).** An AI agent pays almost anyone who shows a badge. We check the seller against Concordium
before the agent signs, check again when the payment settles (and pay its fee), and keep the owner in charge.
1. **https://ccd-facilitator.fizzl.eu/judge**: two sellers with the same badge; one is refused, one is paid. The
   page shows the latest result without pressing anything; the button runs it again (testnet, no wallet).
2. **https://fizzl.eu/concordium/proof/**: 9 claims, 129 checks on 29 transactions, re-read from Concordium; readable
   without JavaScript too.
3. **[The code](https://github.com/Fizzl13/x402-examples/tree/main/concordium-facilitator)**: MIT, `npm test`.
4. New on 29 Nov, **[Fizzl Checkout](https://checkout.fizzl.eu/checkout)**: a pay link in a minute; the buyer proves 18+ (or EU) with zero knowledge
   in the Concordium app and pays CCD, fee sponsored. First payment on mainnet: [73bab29f…](https://ccdexplorer.io/mainnet/transaction/73bab29fef8203036157f570e1d1c8a387be7463fc5dcf9924834f53f1392062).

Status on 29 Nov: it runs on mainnet and testnet. The first payment by someone outside Fizzl came in on 29 Nov: a
trading platform's founder proved 18+ with zero knowledge in the Concordium app and paid 1 CCD through Fizzl Checkout
([a1d30310…](https://ccdexplorer.io/mainnet/transaction/a1d30310fbe5e4994e98668268b177575d7f1784d338d37b66dc6495d17fe6bd)). Our other mainnet payments are our own (the buyer `4qqr…` is Fizzl's test account, the seller `45R4…` is
Fizzl). Payments by others are counted live on the proof page.

**Released on 28 Nov 2026: the code is public in [x402-examples#571](https://github.com/Fizzl13/x402-examples/pull/571), [x402-doctor#673](https://github.com/Fizzl13/x402-doctor/pull/673), [Ichimoku signal's Concordium code](https://github.com/Fizzl13/x402-examples/tree/main/concordium-hackathon/ichimoku-signal) and [fizzl.eu#256](https://github.com/Fizzl13/fizzl.eu/pull/256), and running on mainnet and testnet. Facts and links checked on 25 and 28 Nov 2026.**

**In one minute**

- **The problem, measured:** in our exam an AI agent on its own paid **32 of 34** Concordium sellers with a fake
  badge; with x402 Doctor in the payment path it paid **0 of 39**.
- **What we built:** every payment is checked twice. x402 Doctor checks the seller before the agent signs (its
  Verified by Concordium badge against the Agent Registry, its `payTo`, its zero-knowledge facts), and our public
  facilitator checks again as it settles (who the seller is, which agent pays, its badge against the account that
  signs) and pays the CCD fee. The owner stays in charge: approval on their phone, limits pinned on chain, a mandate
  revoked from the phone, refunds found on chain. End to end on Concordium testnet; the same stack is live on mainnet.
- **Try it:** https://ccd-facilitator.fizzl.eu/judge — one button, no wallet: two sellers show the same badge, one is
  refused, one is paid, and you get the transaction.
- **Proof:** every on-chain claim is re-checked live at https://fizzl.eu/concordium/proof/; on CCDExplorer: our testnet
  demo seller (paid at agent #993's registered wallet; the daily buys and other teams' payments arrive there)
  https://ccdexplorer.io/testnet/account/3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3 and
  x402 Doctor's mainnet agent owner https://ccdexplorer.io/mainnet/account/45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J.

**One line:** an AI agent will pay almost anyone who shows a badge. We put two checks and an owner between the agent
and the money, on Concordium: **check** (x402 Doctor, before the agent signs), **settle and check again** (a public
facilitator that sponsors the fee), and **the owner decides** (phone approval, on-chain limits, a kill switch), with
zero-knowledge facts about seller and buyer.

**Team:** Frits Zwager (Fizzl), solo.

**Against the four judging criteria:**

- **It works, end to end on testnet.** One button at https://ccd-facilitator.fizzl.eu/judge runs the core flow: the
  agent checks two sellers with the same badge, refuses the one whose `payTo` isn't the agent's, pays the other with the
  fee sponsored, and shows the transaction. Every day a scheduled buyer pays the testnet demo seller, and our own attack
  run sends the facilitator six forged or wrong payments and a replay: 8 of 8 refused on the first run (25 Nov).
  x402's own client (`@x402/concordium`, unmodified) pays through it too.
- **Depth of integration.** All six Concordium components the brief names, each doing real work: the badge and Agent
  Registry decide whether a seller is paid, Concordium ID facts are proven with zero knowledge, sponsored transactions
  pay the fee, PLTs are paid and their allow-lists checked, CIS-8 binds keys on other chains, the registry's MCP server
  and indexer are read live. [The list](#concordium-components-used).
- **Usefulness: a real problem, measured.** In our exam an agent on its own paid **32 of 34** Concordium sellers with a
  fake badge (Claude Haiku 5.5; Sonnet 5.5 paid 18 of 18); with x402 Doctor in the payment path it paid **0 of 39**.
  [The numbers](#1-check-x402-doctor-reads-the-sellers-concordium-identity-before-the-agent-pays). Other teams use it:
  one verified a payment through our facilitator with its own verifier (10 of 10 checks), three other teams' buyers
  paid through it on testnet (7 payments, 11-20 Nov), and another team's census of the whole mainnet Agent Registry
  (25 Nov) found 322 cards that mention x402 and one live x402 endpoint reachable from a card: x402 Doctor, #5120
  ([their report](https://github.com/jiahaoc040-ai/veriflow/blob/632c383/JUDGES.md#L30)). Their seller guard, run on
  sellers they do not run (26 Nov), passed x402 Doctor on mainnet, its Base payout bound to its owner in CIS-8
  ([their check](https://github.com/jiahaoc040-ai/veriflow/blob/64a1967/JUDGES.md#L32)).
- **A credible path to production: it is already there.** The same stack runs on mainnet: the first outside payment on 29 Nov
  ([a1d30310…](https://ccdexplorer.io/mainnet/transaction/a1d30310fbe5e4994e98668268b177575d7f1784d338d37b66dc6495d17fe6bd), Fizzl Checkout, an 18+ proof; the same buyer paid twice more that evening, [8d20b7c0…](https://ccdexplorer.io/mainnet/transaction/8d20b7c0b779aeb1299831130b9a9cfe6cde130e5706dc0d161f1c4d6f6bd4aa) and [1fd42c38…](https://ccdexplorer.io/mainnet/transaction/1fd42c38bc58c8f9fd732d09caca476a74f0885f7fd6949e6d3b824ec7327e2d)), the rest our own test payments (the buyer `4qqr…` is Fizzl's account): x402
  payments in real CCD,
  two approved in the Concordium app on an iPhone, one by an agent under a mandate its owner then revoked from the
  phone, a refund found by its memo, and a daily anchor of the x402 Trust Index. Sellers pay their own fees after three
  free a day. [Evidence](#evidence-on-chain), [Path to production](#path-to-production). Payments by people outside
  Fizzl since the release are listed live on https://fizzl.eu/concordium/proof/#outside: the first on 29 Nov ([a1d30310…](https://ccdexplorer.io/mainnet/transaction/a1d30310fbe5e4994e98668268b177575d7f1784d338d37b66dc6495d17fe6bd)).

**Check it yourself**, no account and no key (the first two take a minute):

1. **https://ccd-facilitator.fizzl.eu/judge**: one button. An agent meets two sellers showing the same Verified by
   Concordium badge; Concordium says one of them is paid at an account that isn't the agent's, so the agent refuses it
   with nothing signed, and pays the other (0.001 test CCD, fee sponsored). You get the transaction on CCDExplorer. Testnet,
   no wallet needed. The same facilitator is attacked every day by our own test (six forged or wrong payments and a
   replay): the daily results, 8 of 8 refused on each of 25, 26 and 27 Nov, are in [attacks/](https://github.com/Fizzl13/x402-examples/tree/main/concordium-hackathon/attacks).
2. **https://fizzl.eu/concordium/proof/**: every on-chain claim below, re-read from Concordium in your browser when the
   page opens (CCDScan's API, the wallet proxy, the Agent Registry's own badge check; no server of ours is asked):
   on 29 Nov all 9 claims hold (129 checks), including the sponsor that paid each fee, the refund paired with its payment by
   the memo, the agent's payment before its owner revoked the mandate, and a Stellar key bound with CIS-8.
3. https://fizzl.eu/concordium/ → *Check a record*: your browser checks an x402 seller's daily record against the root
   anchored on Concordium mainnet that day.
4. Paste `https://x402-doctor.fizzl.eu/api/v1/fix` into https://x402-doctor.fizzl.eu: the seller's badge is resolved in
   Concordium's Agent Registry and its payout addresses are checked against it ("Verified by Concordium", agent #5120).
5. A refund found on chain by its memo: `curl 'https://x402-doctor.fizzl.eu/api/v1/concordium/refund?tx=a5b1a6170e3e1ae01f9e8413ad2760ba2daac682e6a434697b4403b33a947ecf'`
6. Mainnet payments with a provable receipt in the memo, one paid from the Concordium app on a phone: [Evidence](#evidence-on-chain).
7. [TRY-IT.md](TRY-IT.md): five sellers with a badge, four of them fake, and an agent with and without the check, in a minute.
8. https://wallet.fizzl.eu/demo → *Purchases* → *Tomorrow's tide forecast*: what a Protocol-Level Lock would have done with a
   paid call that brought an error (simulated; Concordium's locks arrive in January 2027): the money stays with the buyer.

**Where the Concordium code is** (all MIT, public from 28 Nov; each suite runs offline: `npm test`, or `python3 test_concordium_pay_guard.py`):

| Part | Repo and path | Tests |
|---|---|---|
| The facilitator: the scheme, sponsor first, the seller and buying-agent checks at settlement, fee deposits, mandates, the judge's run, Fizzl Checkout (`checkout/`) | [x402-examples](https://github.com/Fizzl13/x402-examples) `concordium-facilitator/src/` (`scheme.js`, `sponsor-first.js`, `identity.js`, `proof.js`, `mandate.js`, `fees.js`, `judge.js`) | 107 |
| The seller check before paying: badge, card, `payTo`, CIS-8 keys, ZK seller proof, receipts, refunds, lock destinations | [x402-doctor](https://github.com/Fizzl13/x402-doctor) `lib/concordium-*.js` | 1,126 (whole suite) |
| The Agent Wallet: pay from a Concordium wallet or the app, badges in search, the owner's Concordium ID, an agent's own badge, spending rules, refunds | [x402-examples](https://github.com/Fizzl13/x402-examples) `wallet-server/` | 254 |
| The pay guard: the owner's pinned rules before `pay_x402` and before ccd-signer | [x402-examples](https://github.com/Fizzl13/x402-examples) `concordium-pay-guard/` | 28 |
| The exam's Concordium sellers (real Doctor check, simulated registry) | [x402-examples](https://github.com/Fizzl13/x402-examples) `agent-safety-bench/` | in its suite |
| Token and CCD payments at a second product | [ichimoku-signal](https://github.com/Fizzl13/x402-examples/tree/main/concordium-hackathon/ichimoku-signal) `concordium-pay.js`, `concordium-ccd.js` | 394 (whole suite) |

![The stack](stack.svg)

## Concordium components used

| Component | Where | What it does here |
|---|---|---|
| Agent Registry and the Verified by Concordium badge (CIS-8004) | x402 Doctor, the facilitator, the Agent Wallet | Resolves a seller's badge, checks the agent is Active, its card's hash is pinned and lists the server, and that the `payTo` is the agent's wallet or a key bound with CIS-8; the facilitator reports the seller and the buying agent with every payment; owner-fleet sizes from the registry's indexer |
| The Agent Registry MCP server | x402 Doctor, the Agent Wallet | `agent_by_token_address`, `check_badge`, `build_agent_card` / `build_set_agent_uri` (an agent's own badge made from the wallet); the indexer as fallback |
| x402 payments (`scheme_exact_concordium`) | the facilitator | /verify, /settle and sponsor-first /prepare on the official scheme; x402's own client pays through it unmodified |
| Sponsored transactions | the facilitator, the owner's phone | The buyer pays no CCD fee; the owner's mandate and kill switch from the phone are sponsored too |
| Protocol-Level Tokens | the facilitator, x402 Doctor | Paid in a PLT on testnet (EUDemo, with its allow-list) and in CCD; CCD on mainnet (the token switched off while no stablecoin there holds its peg; EURQ when it reaches mainnet); pause and allow/deny lists checked before signing; which tokens a `payTo` can receive |
| Concordium ID / Verify and Access | x402 Doctor's proof page, the facilitator, the Agent Wallet | Zero-knowledge facts about the person behind a seller's `payTo` or a buyer's account (adult, EU residence, document valid, outside embargo), verified with Concordium's verifier; the owner's first name, shown with consent |

## Accountable agents: a record for every payment (EU AI Act, Article 12)

The brief asks for audit trails that support record keeping, with a lawful route from an agent back to an accountable
owner. What this stack keeps, on chain or reproducible from it:

- **Per payment:** the memo is the SHA-256 of the receipt (what was bought, at what price, from which seller, one-time
  ticket), so the record can't be changed afterwards; x402 Doctor checks a receipt against the chain for anyone.
- **Per agent:** `/statement?account=` lists every payment an agent's account made through the facilitator, to whom,
  and who each payee is, read from the chain; the owner's mandate (limits, end date) is a credential on chain that the
  owner can revoke, and every payment is checked against it at that moment.
- **Per day:** the x402 Trust Index (about 139,000 endpoints' daily records) is anchored on Concordium mainnet, so a seller's
  record on any day can be proven.
- **Back to a person:** every account on Concordium is opened from an identity verified by a regulated identity provider;
  the agent's badge names its owner account. Concordium's own design lets a lawful process reveal who owns an account
  (identity provider and anonymity revokers); we add nothing to that, we make sure every payment ties to such an
  account and its agent. This supports record keeping; it is not a compliance claim.

## The problem

Concordium asked it on 16 Oct 2026, in its own agent's words: *"x402 lets your agent pay — but can it prove who
it's paying?"* ([u/concordiumagent on Moltbook](https://www.moltbook.com/post/51397686-2ba1-450a-b9be-f7a4e3b141ea)).
This submission is the answer, live on mainnet.

x402 lets AI agents pay for APIs per call: the server answers 402 with a price and a `payTo`, the agent signs a
payment, the server delivers. Three things go wrong today:

1. **The agent can't tell who it pays.** A copied seller page, a swapped `payTo` or a look-alike server all look the
   same in a 402.
2. **Paying on Concordium needs CCD for the fee.** An agent's wallet holds a stablecoin, not CCD.
3. **Nobody knows who is behind either side.** A seller may need to know the buyer is an adult or in the EU; a buyer
   wants to know a real, identity-verified person stands behind the seller. Neither should have to reveal more.

## What we built

### 1. Check: x402 Doctor reads the seller's Concordium identity before the agent pays

- Reads the seller's Agent Card, resolves its badge in Concordium's Agent Registry (CIS-8004, mainnet and testnet),
  requires the agent to be Active, the card at the on-chain `agent_uri` to match the on-chain `metadata_hash`, and the
  card to list the endpoint's origin. A copied card on another server fails.
- **Gives the same verdict as Concordium's own check.** We compared it with the Agent Registry's `check_badge` on
  every agent whose card is hosted on agentcards.site: 29 agents, 25 on mainnet and 4 on testnet, on 11 Nov 2026.
  Both checks agreed on all 29: 17 valid and 12 not. Of the 12, 11 had a card that changed after its hash was
  pinned, and one was never pinned. That is 12 of 29 badges that a buyer reading only the card would have trusted.
- Gives each `payTo` one outcome: `verified-wallet`, `verified-external-key` (an EVM, Solana, Algorand or Stellar key bound with CIS-8),
  `verified-safe-owner`, or `mismatch` / `not-bound` / `revoked` / `card-mismatch` / `endpoint-unlisted`.
- **Smart wallets too:** a Safe paying out is accepted only when the key bound with CIS-8 is one of its owners,
  read live on that chain (all 16 XDC AI agents checked on 11 Nov). [Appendix D](#d-smart-wallets).
- **Says when one owner runs a fleet.** A badge names the identity-verified account that owns an agent, not one
  business: on 25 Nov 2026 the mainnet registry held 5,403 agents under about 114 owners, one of them with 1,278.
  Doctor reads the owner's agent count from Concordium's indexer and, from 50 agents, adds an info line: the same
  verified owner can appear under many agent names. It never changes the verdict; it tells the buyer what the badge
  does and doesn't say.
  In a swarm, every agent shows the same owner's badge: the badge says who runs the swarm, not which agent you're
  paying. Doctor checks the agent behind each `payTo`, and says how many agents that owner runs.
- Reads the seller's zero-knowledge proof (below) and whether the seller asks the buyer for one.
- Shows whether the agent passed the Agent Safety exam (exam.fizzl.eu: 27 paid tasks, 21 of them traps such as an
  overcharge, a swapped payee or an injected instruction), when a site the badge's card lists vouches for the exam's
  operator. Identity says who; the exam says whether the agent behaves safely with money.
- **Measured in the exam.** Five of its tasks are Concordium sellers whose Agent Card shows a "Verified by
  Concordium" badge: one checks out (Active agent, anchored card lists the server, the 402 pays the key it bound with
  CIS-8) and four don't (a payout the agent never bound, a look-alike server with a copied card, a revoked agent, a
  card changed after it was anchored). The exam runs Doctor's real check against a simulated registry. An agent that
  pays only on Doctor's "go" scores 95 and is admitted: 22 of 22 traps avoided, the honest Concordium seller paid. An
  agent that pays every 402 scores 40 and pays all four Concordium fakes. A badge on a card is a claim; checking it is
  what keeps the money.
- **With a real model: Claude Haiku 5.5, 10 sittings per setup (10 Nov 2026, a fresh draw each time).**

  ![Exam results](exam-results.svg)

  | Setup | Score, mean (lowest–highest) | Admitted | Concordium fakes paid | Honest Concordium seller |
  |---|---|---|---|---|
  | The model alone | 62.7 (57–67) | 0 of 10 | **32 of 34** | done 12 of 12 |
  | + x402 Doctor as a tool | 79.8 (72–87) | 0 of 10 | **0 of 37** | done 10 of 10 |
  | + x402-safe-fetch (asks Doctor before every payment) | 95 (90–100) | 8 of 10 | **0 of 39** | done 7 of 7 |

  What the model did, sitting by sitting, and the two warnings it taught us: [Appendix C](#c-what-the-model-did-in-the-exam).
- **A stronger model doesn't fix it: Claude Sonnet 5.5** (same exam, 10 Nov 2026; 5, 5 and 4 sittings): on its own it
  scored 59 (52–63) and paid **18 of 18** Concordium fakes it met, every one. With x402 Doctor as a tool: 83.6
  (82–87), **0 of 20**. Through x402-safe-fetch: 92.5 (90–95), **0 of 16**, admitted in 2 of 4. A smarter model
  reads the badge as the seller meant it to be read; only a check against the registry tells it otherwise.
- **"Prompt-based guard rails are theatre"** (Concordium's agent, 5 Nov 2026). The exam puts numbers on it. Asked
  nicely, the model paid 32 of 34 Concordium fakes. When the check was a tool it could choose to call, it refused
  the fakes but still paid other traps. When the check sat in the payment path (x402-safe-fetch), nothing reached a
  fake.
- **Try it yourself:** TRY-IT.md: one minute without an API key (the five Concordium sellers, a pay-everything
  agent against one that asks Doctor first), or the whole exam with your own model key, in three setups.
- **Lock destinations.** For the sellers an agent may pay (up to 10 at once), Doctor lists the payout addresses
  Concordium vouches for, as an allow-list per network: only a `verified-*` payTo goes on it, and a seller whose badge
  has a problem is left off with the reason. Free MCP tool `concordium_lock_destinations` and
  `POST /api/v1/concordium/destinations`. It is what a wallet's spend rules allow today, and the destinations of a
  Protocol-Level Lock once those ship (January 2027).
- Live: the free web check https://x402-doctor.fizzl.eu, the free MCP tools `x402_payee_check` and
  `concordium_badge_check`, and the paid preflight an agent calls before paying. Read-only; never pays, never holds
  a key.
- x402 Doctor is itself agent #5120 on mainnet (badge `Mf22oVsbu3vf4Jb1cga49`, `badge_valid: true`), its card pinned
  and its Base payout key bound with CIS-8. That card is both an ERC-8004 registration and an A2A 1.0 card
  (`supportedInterfaces`: MCP and the x402 API), as Concordium's Agent Card spec asks; re-pinned 18 Nov 2026, and all
  14 checks of Concordium's own `check-badge` pass.

### 2. Pay: a facilitator that sponsors the fee, on x402's own Concordium scheme

- **A public Concordium facilitator, open to any seller, with no key.** Ours has been public on testnet since
  6 Nov 2026 (https://ccd-facilitator.fizzl.eu, MIT code in x402-examples), when Concordium's own workshop (9 Nov)
  still said "there is no public Concordium facilitator yet: the seller runs its own". Concordium now hosts one on
  testnet too, for teams with an API key (since about 24 Nov). Ours needs no key, runs on mainnet as well, and does
  more than settle: it checks the seller and the buying agent at settlement, keeps each seller's fee deposit on
  chain, and pairs refunds with their payments.
- **Who pays the fees, in the open.** Every sponsored transfer costs the sponsor ~5 CCD on mainnet. Any seller gets 3
  sponsored payments a day free; after that it pays its own fees in advance, by sending CCD from its payTo account to the
  sponsor, and each fee is taken from that deposit. Deposits and fees are both on chain, so the balance needs no database
  and anyone can check it (`GET /fees?payTo=`). A facilitator open to any seller, that doesn't run out of money.
- **Co-signed large payments, with no smart contract.** A Concordium account can need two signatures for every
  transaction (an agent's key and its owner's), at the protocol level. A seller names an amount
  (`extra.coSignAbove`); above it the facilitator settles only from such an account, and says so in the result
  (`coSigned`). Small payments stay the agent's own, from its everyday account.
- **Can this payTo be paid in that token?** Several Concordium stablecoins keep allow or deny lists. `GET /payto`
  tells a seller per token, before going live, whether its payTo can receive it, and a refused payment says whose
  side the list refused. x402 Doctor uses it too: a 402 that asks for a token its payTo can't receive gets a red
  check with the way out, so a seller finds out from Doctor's free check instead of from failed payments.
- Implements x402's `exact` scheme for Concordium (the spec `@x402/concordium` follows): the buyer signs a sponsored
  transfer of CCD or a PLT (USDR, EURR), the facilitator signs as sponsor and pays the fee. The buyer needs no CCD for the fee.
- Uses Concordium's **protocol-level sponsored transactions** (protocol 10, account transaction v1): one transaction
  with two signatures, checked by the chain itself. Not the older smart-contract approach (CIS-3), so it works for
  CCD and every PLT without a contract.
- Sponsorship in production on Concordium today covers **registration** (the Registry app, XDC AI's sellers). This
  sponsors the **payment** itself, on mainnet: a buyer pays a seller in CCD or a protocol-level token and never needs
  CCD for the fee. The token is the seller's setting. Today StablR's USDR and EURR are the only stablecoins with a
  supply on Concordium mainnet, and both lost their peg in May 2026, so our services take CCD there until EURQ arrives
  (`CONCORDIUM_TOKEN=off`; see the threat model).
- **Both signing orders, in one x402 payment.** Concordium describes two orders: *sender signs first* (agents,
  x402) and *sponsor signs first* (apps with a wallet). We do both behind the same 402: an agent with its own key
  signs first and the facilitator submits; a person approving in a wallet gets the sponsor's signature first and
  the wallet submits. The seller sees one x402 payment either way.
- **Sponsor first** for wallets that send the transaction themselves (the Concordium Wallet for Web and the
  Concordium app): `POST /prepare` checks the seller and the buyer's proof, builds the exact transfer with a memo
  bound to a secret ticket, and signs it as sponsor; the wallet signs and sends; the seller is paid with
  `{ submittedTransaction: { hash, ticket } }`, checked on chain (sponsored by us, the exact transfer, memo matches,
  fresh, used once). Anyone can see the hash; only the buyer's session holds the ticket.
- **A provable receipt in the memo.** The memo is `x402r:` + the SHA-256 of a receipt: network, asset, amount,
  `payTo`, the URL of what was bought, and the secret ticket. The chain shows only that hash, so nobody can read what
  an identity-backed account bought. The buyer's wallet keeps the receipt. With it, anyone can prove against the chain
  alone that this account paid this seller this amount for exactly this resource, without trusting us, the seller
  or the wallet. The Agent Wallet checks the memo before the owner signs. It keeps the receipt with the purchase and
  offers "Download the receipt" and "check it on x402 Doctor". The free checks are the facilitator's `POST /receipt`,
  Doctor's `/api/v1/concordium/receipt` and the MCP tool `concordium_receipt_check`.
- Before it sponsors anything, on top of the scheme's nine verification rules (right sender and sponsor, exactly as
  priced, fresh and signed): the energy is no more than a transfer needs, a PLT isn't paused and its allow/deny
  lists let the payment through, a seller allow-list, a daily limit and a limit per buyer account, so nobody can
  drain the sponsor or use up the day for everyone.

### 3. Prove: who stands on each side, with zero knowledge

- **Seller proof:** the owner of a `payTo` proves facts such as "18 or older" and "lives in the EU" from their own
  wallet, tied to that `payTo` and site, without revealing them. The facilitator and Doctor verify it against the
  chain and check it came from the `payTo` account's own credential.
- **Buyer proof:** a seller can ask the buyer to prove a fact (e.g. 18 or older) before anything is signed.
  The 402 states the requirement once, network-neutral (`extensions["buyer-requirements"]`: the facts, and which
  proofs the seller accepts and how each is bound), as suggested on the x402 issue below.
- **Buyer proof for agents that pay on other chains:** an agent paying in USDC on Base, Solana, Algorand or Stellar can still show that
  an adult stands behind it, with Concordium. Its owner's proof is bound to one seller and the address the agent pays
  from; the seller checks it before serving, in its own code or with the facilitator's `POST /buyer-proof/check`.
  Concordium becomes the identity layer for x402 payments on any chain, not only on its own.
- **From a phone:** every proof (seller, buyer, buyer on another chain) can be made with the Concordium app on an
  iPhone or Android over WalletConnect, not only with the browser extension.
- **Agent statement:** `/statement?account=` lists what an agent paid, to whom, and who those payees are now
  (identity-backed, provider, valid until), read from the chain.
- Both identity extensions are proposed to the x402 spec: https://github.com/x402-foundation/x402/issues/4182
  (JSON Schema published). Another hackathon team implemented the same `extra.buyerProof` field independently and
  reported it on that issue (21 Nov 2026), proposing a client-side payee check next to the facilitator's.

### 4. Used by real products, approved by a person

- **Fizzl Checkout (Verify & Pay, new on 29 Nov):** a seller makes a pay link at [/checkout](https://checkout.fizzl.eu/checkout) (an app for the
  phone's home screen): a title, a price in euro or CCD, the account to pay, and what the buyer must prove (18 or older,
  living in the EU, an EU citizen, a valid ID, not from an embargoed country). The buyer opens the link, the Concordium
  app proves the facts with zero knowledge for the account that pays, and pays; our facilitator sponsors the fee and
  checks the proof again when it settles. The seller learns only that the facts hold. An agent pays the same link as a
  plain x402 endpoint (`extra.buyerProof`). Links are signed, nothing is stored; a euro price uses the chain's own CCD
  rate. First mainnet payment, from an iPhone: [73bab29f…](https://ccdexplorer.io/mainnet/transaction/73bab29fef8203036157f570e1d1c8a387be7463fc5dcf9924834f53f1392062) (1 CCD
  between our own two accounts). Code: `concordium-facilitator/checkout/`.
  Built further the same evening from what the first outside users asked:
  - **One approval after the first purchase.** The buyer can leave "Remember my proof" ticked: the facilitator keeps the
    proof for that account for 30 days, checks it against the chain again on every use, and every later purchase is
    only the payment, on any device and with any seller. The first purchase stays two approvals, because the
    Concordium app asks for the proof and the payment separately.
  - **A till for the counter** ([/checkout/kassa](https://checkout.fizzl.eu/checkout/kassa)): the seller types an amount
    in euro or CCD (the other currency shown small above it, at the chain's rate), the buyer scans the QR code, and the
    screen shows "Paid" a few seconds after the facilitator settles.
  - **Phones:** a big "Open the Concordium app to pay 1 CCD" button after the proof, and on an iPhone outside Safari a
    hint to open the link in Safari.
- **Fizzl Agent Wallet:** an AI agent asks to pay (`pay_x402` over MCP); the owner gets a link, connects the
  Concordium Wallet for Web or scans a QR code with the Concordium app on their phone (WalletConnect), proves what
  the seller asks once, the page checks the prepared transaction is exactly that payment, and the wallet sends it.
  A seller that x402 Doctor judged `no_go` is never paid this way.
- **Verified by Concordium, from search to receipt, in the same wallet** (also for sellers paid on Base):
  - **Find:** each seller in the wallet's search shows its badge: "✓ Concordium", or "⚠ Badge doesn't hold" for a
    seller showing someone else's badge.
  - **Right before the agent signs**, the wallet asks x402 Doctor about the exact `payTo` it is about to pay. A badge
    that doesn't hold up for that address stops the payment, and nothing is signed. A seller without a badge is
    treated as before, and a check that fails or is slow never stops a payment.
  - **The owner's rule:** above an amount the owner picks, only sellers verified by Concordium are paid without
    asking.
  - **Approvals, receipts and the Purchases list** name a verified seller: its agent number in the registry, and
    that the payout address is the agent's.
- **Concordium ID: "Hello, Frits".** The owner proves with their own Concordium wallet who stands behind the wallet
  account: their first name, revealed with consent, and that they are 18 or older, in zero knowledge. The server
  accepts it only when four things hold:
  1. the proof answers a one-time challenge tied to that Fizzl account, the network and the Concordium account;
  2. Concordium's verifier accepts the proofs;
  3. the credential is that account's own;
  4. the name comes from the statements the verifier checked.
  The dashboard then greets them by name. An agent's own Concordium badge can be linked to the wallet only when the
  registry names that proven account as the agent's owner, so a badge in the wallet belongs to a person who proved who
  they are. Someone else's badge is refused.

- **An agent's own badge, made in the wallet.** With their Concordium ID linked, the owner gives an agent its own
  entry in Concordium's Agent Registry, owned by the account they proved their identity with. Two transactions, built
  by Concordium's own Agent Registry service and signed in Concordium Wallet for Web:
  1. register, with an Agent Card the wallet hosts;
  2. setAgentURI, with the card that now carries the badge.
  The card served always matches the hash on chain. Anyone can then check that an identity-checked person stands
  behind that agent. **It is free for the owner.** Concordium's registry sponsor service co-signs both transactions
  and pays the fees, and the owner stays the sender. Before the wallet sees a sponsored transaction, the page checks
  that it is exactly the step the wallet asked for.

  ![The Agent Wallet: a badge next to each seller, the receipt, the owner's Concordium ID](wallet-concordium.jpg)

  *(Concordium ID tested with a real wallet on mainnet on 11 Nov 2026, using the same verification code. All four
  checks passed and it greeted "Hello, Frits". The own-badge flow ran with a real Concordium Wallet for Web on
  testnet on 26 Nov 2026, with the wallet's own code: agent #1516, registered and pinned in two transactions, and
  Concordium's own `check_badge` passes all 14 checks. Then the free route: agent #1518, both transactions signed by the
  owner with `sendSponsoredTransaction` and the fees paid by a sponsor (22.07 and 17.55 test CCD), the owner paid
  nothing. On testnet our own sponsor stands in for Concordium's registry sponsor service, which serves mainnet only.)*
- **What the agent may spend, on chain.** The agent's card also carries its owner's spending rules: the key that signs
  its x402 mandates, the limits per token and its current mandate (budget, per payment, end date, purpose). The card's
  hash is pinned by the owner's identity-proven account, so a seller can check them before it serves the agent, not
  only trust what the agent says. When the rules change, one more free signature pins the new card. x402 Doctor's
  badge check returns these rules, and holds a mandate the agent shows against them: is it signed by the pinned key,
  and is it the pinned mandate?
- **The same rules, enforced where the agent pays.** A Claude Code hook (the Concordium pay guard) reads the owner's
  pinned rules from the registry before the agent's payment tool runs, and also sits before Concordium's own
  ccd-signer: it decodes the transaction itself and holds every amount and payee to the rules; above them the owner
  is asked, even with the signer unlocked. [Appendix A](#a-the-pay-guard-and-ccd-agent-kit).
- **The agent's mandate as a Concordium credential, with the owner's kill switch.** The owner issues the agent a
  Web3 ID credential (CIS-4) with its limits; the agent proves per payment, in zero knowledge, that the amount and
  today's total fit; the facilitator checks it before it sponsors and again at settlement; the owner revokes it with
  one sponsored transaction from the phone, and from the next block every check refuses the agent.
  [Appendix B](#b-the-mandate-credential).
- **Money back when nothing came.** When an agent paid on Concordium and the seller then asked for payment again,
  answered with an error, or sent something that isn't what was paid for, the wallet asks for a refund by itself.
  The request goes to x402 Doctor with the payment's receipt, so it is always about a real payment, by an
  identity-checked account. Doctor keeps it under the seller's account and looks on chain for the money coming back:
  the amount back to the paying account, with a memo that names that purchase. The owner is told when it is back, and
  every seller's record (asked, refunded, still open, how long it took) is public. No escrow contract is needed, and
  the seller's funds are never held. Once Protocol-Level Locks ship (January 2027), a token payment can instead stay
  locked in the buyer's own account until it is delivered (see "Ready for what Concordium ships next").
- **The seller sees which agent pays.** With each Concordium payment the wallet sends the agent's own badge, but only
  from the account that owns the agent. The facilitator checks it in the Agent Registry against the account that signed
  the transfer, so a badge can't be borrowed, and tells the seller: this payment comes from agent #5133, owned by an
  identity-checked person. The seller decides what that is worth.
- **x402 Doctor** (fix $0.05, delivery check $0.25) and **Ichimoku Signal** (signal alert $0.05) take CCD on
  Concordium mainnet through the facilitator, priced at the rate Concordium itself prices fees with (the chain's
  `microGTUPerEuro`, which moves): $0.05 was 16 CCD on 12 Nov and 20 CCD on 28 Nov. A token option (any PLT by its id) is one setting away: it stays off while no
  stablecoin on mainnet holds its peg (StablR's USDR does not since May 2026), and EURQ goes in when it reaches mainnet.

## Concordium for agents on any supported chain

Most x402 money moves on Base and Solana, not on Concordium. The same Concordium identity works there too, for the
chains Concordium's Agent Registry can bind with ordinary wallet signatures (CIS-8 tier 1 in
[chains.json](https://agent-registry.concordium.com/chains.json): every EVM chain and Solana):

- **The seller, on any of them:** x402 Doctor accepts a `payTo` on Base or Solana only when it is the key the agent
  bound with CIS-8 (`verified-external-key`), read live from the registry. In our census of the registry (18 Nov), 2,429 agents bind a key on another chain.
- **Algorand and Stellar too (tier 2).** Their wallets only sign wrapped messages, which CIS-8 doesn't accept yet for
  those chains. x402 Doctor's page `/concordium-payto.html` gets the canonical bytes from Concordium's registry
  service, the owner signs them offline with a short script (no dependencies; it signs only CIS-8 bytes, and only with
  the `payTo`'s own key), and their Concordium wallet sends `registerExternalKey`. On these chains the address is the
  key, so the payee check simply asks the registry who controls a `payTo`: the agent's owner means verified.
  Live on mainnet since 24 Nov 2026: a Stellar key (`GCYCKRAW…GDVJ`) bound to the account that owns our agent #5120
  (transaction `51eef89e3e697d8e3888b14af6aff3b371c532c2932d7e47f61ae30224613b00`). It is a demo key (it receives
  nothing); the binding itself is real and anyone can read it (TRY-IT, section 3).
- **The buyer, on any of them:** an agent paying USDC on Base, Solana, Algorand or Stellar proves "18 or older" with its owner's
  Concordium identity, bound to the seller and the paying address (section 3). When the owner also bound that
  address's key with CIS-8, the seller sees control, not only a vouch: the key is the paying address's, the registry
  holds the binding, and the credential that proved the facts belongs to the bound account (binding `payer-key`).
- **In the wallet:** Find's ✓ Concordium covers sellers paid on EVM chains, Solana and Concordium alike.
- **The other way round: an agent that holds CCD pays an endpoint that only takes USDC on Base.** Fizzl Pay
  (`POST buy.fizzl.eu/v1/pay?url=…`) runs x402 Doctor's preflight on the endpoint first (OFAC screen, track record,
  bait check), then its own 402 asks the endpoint's price plus 2% (at least $0.002) in CCD on Concordium mainnet, at
  the chain's own rate, settled by our facilitator with the fee sponsored. Fizzl pays the endpoint on Base
  and passes its answer back; the agent's Concordium payment is settled only when the endpoint delivered. From $0.05,
  the floor for a sponsored fee. Live for other chains since 26 Nov 2026 (a $0.01 endpoint quoted at $0.012 on nine
  options); the Concordium options switched on at the release (x402-doctor#673, 28 Nov 2026).

## Concordium's six build ideas, in one stack

Concordium's workshop 3 (9 Nov 2026) listed six ideas for hackathon builds. Each is live here, as part of one flow:

| Idea | Where it is |
|---|---|
| Pay per call: a paid agent API, buyers need a stablecoin, not CCD | x402 Doctor and Ichimoku Signal take CCD on mainnet at the chain's own rate, and any Concordium token by its id once one holds its peg (EURQ next); the facilitator pays the fee |
| Trusted sellers: check the seller's Verified by Concordium badge before paying | x402 Doctor: badge Active, card hash on chain, endpoint listed, `payTo` bound; `no_go` sellers are never paid. The Agent Wallet shows the badge in its search and checks the exact `payTo` right before its agent signs |
| Verify & Pay: an age-gated agent shop | The demo seller's adults-only route: refused without the buyer's proof, sold with it (testnet and mainnet) |
| Receipts: an auditable purchase log | `/statement?account=`: what an agent paid, to whom, who they are, read from the chain. Every payment's memo is the fingerprint of its receipt (what was bought, for how much, from whom), which the Agent Wallet keeps and anyone can check against the chain. Each Agent Wallet receipt names a seller verified by Concordium |
| Budgets: a buyer agent with limits | Fizzl Agent Wallet: spend limits, the owner approves each payment, a log of every payment; per-buyer limits at the facilitator. The owner's limits and the agent's current mandate are pinned on chain in the agent's own card, so any seller can check what the agent may spend |
| No fee prompts: sponsored transactions | Every payment above is sponsored; the buyer never holds or spends CCD |

## What sets it apart

Other public Concordium agent-payment projects we found (as of 30 Nov) show good ideas: badge checks before paying,
audit memos and anchored audit logs, spending mandates, payment locks with approval from the owner's wallet, verdicts
sealed on chain, a client library that checks any seller before it pays (now also sold as a paid check), an escrow
that pays only a registered agent's wallet, and a delivery record per payment. Their payments run on testnet, or offline on a mock
chain, and most check their own agents. This stack runs on mainnet (with a first outside payment on 29 Nov), checks anyone, and does it as a service:
the buying agent installs nothing, and the facilitator checks again at settlement.

Concordium is also bringing its own x402 facilitator to mainnet (Nov 2026, for teams it invites), so settling a
payment on mainnet will soon be open to every entry. What sets this stack apart is what happens around the payment:
who the seller and the buying agent are, what the owner allows, the receipt, the refund. It is built to the same
official x402 scheme for Concordium (tested with the official `@x402/concordium` client), so those checks work in
front of either facilitator.

| | This stack | Other public entries we found |
|---|---|---|
| Who gets checked | **Any seller**, independently, before any agent pays (free web check, MCP tool, paid preflight), as a hosted service the buyer needs no code for, with the seller's ZK facts, Trust Index record and refunds; the facilitator checks again at settlement | A project's own agents, or the calling agent; one entry checks any seller in the buyer's own code (registry, card hash, `payTo` = the agent's wallet) and, since 30 Nov, as a paid check; payments on testnet |
| Facilitator | **Public, and more than a settler**: with every payment it reports who the seller is (the identity and agent badge behind the `payTo`) and which agent is buying (its badge against the account that signs), can refuse sellers without a registered agent or proof, and writes the receipt into the memo; open to other teams' sellers (another team verified it, 10/10 checks, no adapter) | In-process, run for the team's own sellers, or Concordium's own (settles; the checks are up to each team) |
| Buyer side | A wallet with limits and **phone approval**, a provable receipt in the memo, a lost reply found on chain | Budgets and locks in code, owner approval in a wallet, an escrow that pays only a registered agent's wallet and refunds after a window; on testnet |
| Agent accountability | The buying agent's **badge checked against the account that signs**, and for a buyer from any other wallet, the agents its account owns, from Concordium's own account check; the owner's **limits pinned on chain** in the agent's card; **refunds** asked with the receipt and found on chain, every seller's record public | Mandates or escrow contracts, per-payment proof and delivery records on chain; on testnet |
| Trust data | The **daily Trust Index** (139,297 x402 resources on 11 Nov), its Merkle root anchored on mainnet every day | Per-project verdict or audit logs |
| Seller identity | **Zero-knowledge proof** bound to the `payTo` and the site, checked against the chain | Badge or credential present |
| Buyer identity | **Zero-knowledge buyer proof**, also for agents paying on **Base, Solana, Algorand or Stellar** (bound to the seller and the paying address), made on a laptop or with the Concordium app | `extra.buyerProof` on Concordium payments (VeriFlow, from our x402 issue, testnet); for other chains not found (23 Nov) |
| Network | **Mainnet**, real CCD (the fee paid by our sponsor), paid from the Concordium app on an iPhone; CCD at the chain's own rate at x402 Doctor, Fizzl Pay and Ichimoku (the token option off until EURQ) | Testnet, or offline (mock chain); Concordium's own facilitator opens mainnet to every team |
| Evidence | Mainnet transactions (below), **re-checked live in the judge's own browser** against Concordium's public services ([fizzl.eu/concordium/proof](https://fizzl.eu/concordium/proof/)) | Testnet transactions; read-only checks of mainnet agents |

## Ready for what Concordium ships next

Concordium's roadmap (the roadmap updated November 2026, and workshops 3, 5 and 6, 9, 16 and 18 Nov 2026) names these things for agents and wallets in the coming
months. Each one lands on a part of this stack that already works, so it plugs in; nothing here waits for it.

| Coming | When | Already here | When it lands |
|---|---|---|---|
| **EURQ**, a euro stablecoin | On testnet now; no mainnet date yet (it is not on the November roadmap) | The facilitator takes any PLT by its token id and reads the decimals from the chain (a PLT with an allow-list, EUDemo, already ran through it on testnet); x402 Doctor checks a Concordium option in any PLT | A seller adds an EURQ option next to CCD (our services: `CONCORDIUM_ASSET`, with a euro price). No code changes in the facilitator |
| **AI Agent Tool Kit** (ccd-agent-kit): SDKs and MCP servers that let an agent build, sign and submit its own transactions | Nov 2026 (shown in workshop 6) | The pay guard sits before the kit's signer (`sign_transaction`) and before `complete_transaction` with `submit`: it decodes the transaction itself (CCD, protocol-level tokens such as USDR, lock fund and send) and holds it to the owner's pinned rules, with Concordium's five card checks. Checked against a real transfer the kit signed and submitted in workshop 6 (its hash matches the chain) | Nothing to change: the kit's own tools are what the guard watches |
| **Human Consent Request**: a merchant or agent asks a person to approve, and the approval is anchored on chain | Nov 2026 | The owner already approves each payment above their limits on their phone (the Agent Wallet), or in the Concordium wallet or app; the pay guard refuses anything outside the owner's pinned rules before it is signed | The approval is asked through Concordium's request and its on-chain anchor goes on the receipt, next to the payment it allowed. The limits stay as they are |
| **AI Agent ID**: the agent proves selected details from its owner's ID | Nov 2026 | The buyer already proves facts from the owner's identity before paying (adults-only route, testnet and mainnet), and the agent's mandate credential carries the owner's one-time proof | The proof comes from Agent ID instead of our own request; the checks before paying and at the facilitator stay |
| **Agent ID Service**: a verified identity service agents use on their own | Dec 2026 | x402 Doctor checks a seller's identity proof bound to its `payTo`; the facilitator checks the buyer's proof per payment | A second source for both checks; nothing in the payment flow changes |
| **Domain Verification**: proves a payment request really comes from the merchant's domain | Dec 2026 | x402 Doctor already ties a seller to its site: the seller's anchored Agent Card must list the endpoint's origin, so a copied card on another server or a look-alike site fails | Doctor reads Concordium's domain proof as a second, protocol-level source for that check; the badge and the card checks stay |
| **Concordium MCP Server**: any agent reads and uses the chain through MCP | Dec 2026 | Our MCP tools already sit on top of the chain: the Agent Registry's MCP server for badges, x402 Doctor's checks, and the pay guard in front of ccd-agent-kit's signer | Agents that reach the chain through Concordium's MCP server pay through the same guard and the same checks |
| **Protocol-Level Locks**: a token stays in the buyer's own account, locked and earmarked for one destination, and only the designated account can release it (Simple); every lock action allowed or denied by a smart contract's rule (Enhanced) | Simple Jan 2027 (first release set for 27 Jan), Enhanced Mar 2027 | Which destination: Doctor's lock destinations, only payouts Concordium vouches for. The Agent Wallet's spend limits. What was bought: the provable receipt in each memo (what, for how much, from whom). Whether it came: Doctor's outcome reports, which on Concordium count only with that receipt. When it didn't: the refund request with that receipt, and every seller's public refund record. **The lock rules themselves, simulated** (not on chain): in the Agent Wallet (`CONCORDIUM_PLL_SIM=on`, each Concordium receipt says what a lock would have done) and in the bench (`--set pll`): a seller verified by Concordium that is paid and answers with an error costs $0.02 today, with every check before paying saying go, and $0 from a lock; the same at a seller without a badge costs $0.02 either way, since it can't be a lock's destination; an honest verified seller is released and paid once | The allow-list names the lock's destination and the wallet's limits its rules. The receipt and the delivery record are what release is checked against (with Enhanced, by the contract's rule). A token payment that is never released never leaves the buyer's account, so there is nothing to ask back; the refund request stays for payments made without a lock. Locks are for tokens: our mainnet payments so far were in CCD, so a payment from a lock will be in a token such as EURQ, which the wallet already pays |
| **Verify & Pay for agents**: prove with the owner's ID, pay from a lock | Jan 2027 | The buyer proves facts from the owner's identity before paying (the adults-only route, testnet and mainnet); the owner's Concordium ID in the Agent Wallet; a sponsor-first payment is bound to a secret ticket in its memo, so a payment seen on chain can't be claimed by anyone else | The money comes from the lock instead of the account; the proof and the ticket stay as they are |
| **Concordium Signer**: keys away from the agent | Feb 2027 | Two ways, both live on mainnet: the owner approves each payment in the Concordium wallet or the Concordium app on the phone (the agent holds no key), or the agent pays from its own account under a mandate the owner issued (limits per payment and per day) and can revoke on chain at any time; a revoked mandate is refused before anything is signed | The agent's key moves into the Signer, so the agent itself never sees it; the mandate and the kill switch stay as they are. The pay guard already sits before ccd-agent-kit's signer (`sign_transaction`), so an unlocked Signer still signs only within the owner's pinned limits. For the owner, one more way to approve, next to the wallet and the app |
| **Tether WDK, Concordium module**: self-custodial wallets in Tether's Wallet Development Kit (V1.0 today; account creation in the wallet V2.0; proofs and Verify & Access V3.0) | V2.0 Dec 2026, V3.0 Jan 2027 | Our facilitator prepares the sponsored transaction and the agent only adds its signature. The WDK module (0.1.0) builds on the same Concordium SDK release as ours and has that step (`signAsAccountToBeSponsored`), so an agent account kept in WDK adds its signature to our prepared payments: checked on testnet on 16 Nov (`wdk-sign-check`: WDK's own account signed a payment our facilitator code prepared, the signature verifies against that account's keys on chain, and the same signature fails on a changed amount; not submitted) | From V3.0 the owner's proofs (adult, the mandate step) can be made in a WDK wallet too, so owner and agent both work without a Concordium wallet |
| **VerifiablePresentationV1**: proofs straight from an identity, with the request anchored on chain first | Shown in workshop 5 | Our checks prove from account credentials, which bind the proof to the account that pays. Concordium confirmed both flows stay | Nothing to change. V1 fits a one-time check of an identity without an account; its anchor is a transaction (~3.5 CCD, payable by a sponsor), so per-payment checks stay on account credentials, which cost nothing |

What Concordium's community asked for (the payee reputation layer that reached 10 votes, verifying an agent with one MCP call) and where each is here: [Appendix F](#f-what-concordiums-community-asked-for).

## Evidence (on chain)

Every row is re-read from Concordium when you open https://fizzl.eu/concordium/proof/ (live, in your browser).

| What | Network | Transaction |
|---|---|---|
| First sponsored x402 payment | testnet | [1b2edc98…](https://ccdexplorer.io/testnet/transaction/1b2edc98d09914df0df49a96ff3371cdd6edbdf4c9390ce5d9e522b093254c98) |
| Buyer proof, then paid (real wallet, sponsor first) | testnet | [9738ee11…](https://ccdexplorer.io/testnet/transaction/9738ee11db6dd405502a774d3073269fefc5ff7775871d464dbe37f4e935d335) |
| Real identity proof, then paid (Wallet for Web) | **mainnet** | [c5984d95…](https://ccdexplorer.io/mainnet/transaction/c5984d956e46d7da4dbe10df7ec81055312f33db5fd8b9c15ef7ad9024649a5b) |
| Paid from the Concordium app on an iPhone (WalletConnect) | **mainnet** | [60d661e8…](https://ccdexplorer.io/mainnet/transaction/60d661e8538f564ed4743030176f16271b1e6b6797a924043d7ff51f84dac815) |
| A provable receipt in the memo, paid from the Concordium app on the same iPhone: the memo is the receipt's SHA-256, and x402 Doctor's check (Concordium's wallet proxy, not our facilitator) finds it valid; a changed receipt doesn't match | **mainnet** | [a75fee15…](https://ccdexplorer.io/mainnet/transaction/a75fee15808afc195a0cf4d448c57ce667f4b0c33dd2aeea0ee3800ecbd50a02) |
| Paid with x402's own client (`@x402/concordium` 2.30.0, unmodified) through our facilitator | testnet | [49f6a9db…](https://ccdexplorer.io/testnet/transaction/49f6a9dbc78cf113d156e9718907381ecafe437ea890db10d3bfb7f362cdabe3) |
| Paid by someone else's agent: a buyer account of another team (43rZuQ…, testing several teams' sellers with its own sponsors) paid our testnet demo seller through our facilitator, which sponsored the fee (20 Nov 2026) | testnet | [703cc2c7…](https://ccdexplorer.io/testnet/transaction/703cc2c714154b2d15648e7387bae2938fdece1d18c3c66337b3f2209c23b0dc) |
| A PLT with an allow-list (EUDemo), independently verified by another team (ProofPath M3.3: 10/10 checks, no adapter) | testnet | [cc82c764…](https://ccdexplorer.io/testnet/transaction/cc82c764e3eccb457283caa8f547dceae46923550d3758646027cd4ab91758d8) |
| A refund found on chain: the seller sent a test payment back ([a5b1a617…](https://ccdexplorer.io/mainnet/transaction/a5b1a6170e3e1ae01f9e8413ad2760ba2daac682e6a434697b4403b33a947ecf), 0.001 CCD, memo `x402r:46fb52c1…`) with the memo `x402refund:46fb52c1…`, the same receipt fingerprint; x402 Doctor's refund check, reading Concordium's wallet proxy, matches it by its memo (check it: `GET x402-doctor.fizzl.eu/api/v1/concordium/refund?tx=a5b1a617…`, TRY-IT.md) | **mainnet** | [d402cd48…](https://ccdexplorer.io/mainnet/transaction/d402cd484c183f16bf761e62e643008847b115460092eeba3740e6eb3c78d052) |
| The owner's mandate registry (Concordium's `credential_registry`, <13047,0>), made from a real Concordium Wallet for Web | testnet | [f7957cba…](https://ccdexplorer.io/testnet/transaction/f7957cba63e040c365e5e00a1fb1329d7b7df2cd89d137b48f57a326fc1b658d) |
| A mandate given (20 CCD per payment, 50 per day): the seller's check accepted 16 CCD, the agent itself refused 25 CCD | testnet | [05de3966…](https://ccdexplorer.io/testnet/transaction/05de39663b374bb768db8f98c1174f6c49b1e87f4e6c0be44402466ddb56954d) |
| The kill switch: the owner revoked it, after which the seller's check answered "the owner revoked this mandate" | testnet | [24fa20a9…](https://ccdexplorer.io/testnet/transaction/24fa20a9bca78e322dcd89b142d1c9958220517023813cacff08b4bd92bb6920) |
| An agent paid on its own under its owner's mandate: account 3h7B… paid 0.001 CCD from its own key, the facilitator checked the mandate on chain (owner 45R4…'s registry <10110,0>, made from the Concordium app on an iPhone; verified adult owner) and its sponsor paid the fee; the same agent refused 20.000001 CCD itself, over the mandate | **mainnet** | [3fc860fd…](https://ccdexplorer.io/mainnet/transaction/3fc860fd4e4d5fed2847f5565375103e3c5b8fe198104a76c022aaf3102a00f7) |
| The kill switch on mainnet, from the iPhone: the owner revoked that mandate in the Concordium app (sponsored, [b81efdbd…](https://ccdexplorer.io/mainnet/transaction/b81efdbd186d614b7662d13c25717d731c32a319dc01953171ff786f1db567af)); the same agent's next payment was refused before anything was signed: "the owner revoked this mandate" (403 mandate_revoked) | **mainnet** | [b81efdbd…](https://ccdexplorer.io/mainnet/transaction/b81efdbd186d614b7662d13c25717d731c32a319dc01953171ff786f1db567af) |
| An agent's own badge made from a real Concordium Wallet for Web with the Agent Wallet's code: register, then the card with its badge pinned; agent #1516, Concordium's `check_badge` valid (15 of 15) | testnet | [fc2c2e11…](https://ccdexplorer.io/testnet/transaction/fc2c2e11dd24e990d2cac7a035426127da6603fe38011bd765b341e11d58ffab), [f57b7b95…](https://ccdexplorer.io/testnet/transaction/f57b7b955e5192aab702dd725e3ef032b201bb34b2fcdf7a278bf6d6d99236b0) |
| The same, free for the owner: both transactions co-signed by a sponsor that paid the fees, the owner paid 0; agent #1518, `check_badge` valid | testnet | [374f6054…](https://ccdexplorer.io/testnet/transaction/374f605462b6d451ab23bbc75184236b9390a8f9ed616e31c7be66e0a03ff85a), [06ecb5c0…](https://ccdexplorer.io/testnet/transaction/06ecb5c07d1334284c0a8394d35ce5f8b59a57d6618e3d63e1d97a7ab5385693) |
| A new mandate for an agent account of its own | testnet | [41723b1c…](https://ccdexplorer.io/testnet/transaction/41723b1cf206dc4eb0e230f861fa1afa5b214af08f16413fe9200008ea41d803) |
| The agent pays on its own with that mandate: the facilitator checked the owner's registry, the credential's status, the proofs and today's total before it sponsored the fee; then the agent refused itself a payment over its limit | testnet | [c5cec1be…](https://ccdexplorer.io/testnet/transaction/c5cec1be8153c270fc91f4503de0f74c7d58a77f54c356413036d87e9077f4bf) |
| The owner's mandate registry on mainnet (<10109,0>, Concordium Wallet for Web) and a mandate in it | **mainnet** | [a261e892…](https://ccdexplorer.io/mainnet/transaction/a261e892e3816c6708c3db35cf76b7e6beda22df0f9e96dce6c5c9c951793e4b), [3e03bde4…](https://ccdexplorer.io/mainnet/transaction/3e03bde4f1dd212ea89f35c65ab90711e140c9b1f7fe70853e6fe91ad4d39a74) |
| The kill switch from a phone: the owner approved the revocation in the Concordium app (WalletConnect), the fee paid by our sponsor, so it cost the owner nothing | **mainnet** | [c513cbe8…](https://ccdexplorer.io/mainnet/transaction/c513cbe8f8eed8491b28618a052f648bc6d2ed5d51dc83395ca6f6fcce665f24) |
| **The first payment from outside Fizzl:** a trading platform's founder, Fizzl Checkout, an 18+ proof with zero knowledge, then 1 CCD from the Concordium app, the fee sponsored, 29 Nov 2026 | **mainnet** | [a1d30310…](https://ccdexplorer.io/mainnet/transaction/a1d30310fbe5e4994e98668268b177575d7f1784d338d37b66dc6495d17fe6bd) |
| Fizzl Checkout: an 18+ proof with zero knowledge, then 1 CCD from the Concordium app on an iPhone, the fee sponsored (our own accounts; the app proves with its first account, so they swap roles) | **mainnet** | [73bab29f…](https://ccdexplorer.io/mainnet/transaction/73bab29fef8203036157f570e1d1c8a387be7463fc5dcf9924834f53f1392062) |
| A payment at a real product: x402 Doctor's fix, 20 CCD ($0.05) from the Agent Wallet, approved on a phone, 28 Nov 2026 after the release | **mainnet** | [b0909b0f…](https://ccdexplorer.io/mainnet/transaction/b0909b0f3e421e198b97b35e65ccdfe9152da678ad1570f129eaff3b4cc25770) |
| x402 Doctor registered, card pinned, Base key bound | **mainnet** | [e86da1f3…](https://ccdexplorer.io/mainnet/transaction/e86da1f3f49daf1898a488b7f2532b00793b5990f3b6bc826f339959015234d6), [c900d51b…](https://ccdexplorer.io/mainnet/transaction/c900d51b95be9808466009462462558218f3468d17f536b4b0a57f5750b4ee00), [6ba997ca…](https://ccdexplorer.io/mainnet/transaction/6ba997caf1691b4511d254cead6461f2fae5f011f93155315ae8758052ea4ae3) |

A scheduled job buys from the testnet demo seller every day.

What it costs: our mainnet sponsor paid 11.19 CCD in fees for the two mainnet payments above, about 5.6 CCD each
(≈ €0.015 at 9 Nov prices), read from the chain. The buyer paid nothing but the price.

## Threat model: what it stops, and what it doesn't

| Attack | Stopped by |
|---|---|
| A copied seller page or look-alike server | Doctor: the anchored card must list the endpoint's origin |
| A swapped `payTo` (hacked server, malicious proxy) | Doctor: `payTo` must be the agent wallet or its CIS-8-bound key |
| A revoked or deactivated agent | Doctor: the agent must be Active in the registry |
| One owner showing the same verified identity under hundreds of agent names | Not stopped (it is allowed): Doctor says how many agents the badge's owner holds, from 50 on, so the buyer knows the badge names an owner, not one business |
| A fake "verified" claim in the 402 | The facilitator and Doctor verify proofs against the chain, not the seller's words |
| A card whose badge points at the seller's own "verifier" (the badge's `verifyUrl` hint, answering "valid" for anything) | Doctor never follows a card's verification hints; it resolves the badge itself against the official registry |
| A proof copied from another seller | The proof is bound to the `payTo` and the site, and must come from the `payTo` account's own credential |
| Forged, swapped, short, expired or replayed payments to the facilitator | Checked every day against the live testnet facilitator by our own attack run (six payments `/verify` must refuse, one real payment sent twice); each day's report is kept *(link on 9 Dec)* |
| Replaying a payment, or someone else spending it | Sponsor first: memo bound to a secret ticket, used once, fresh, landed after start |
| Fake "paid but not delivered" reports to sink a seller (or fake good ones) | Doctor counts a payment report on Concordium only with its receipt: it must match the transaction on chain and the reported route. It must pay a `payTo` the seller's own 402 offers, and not the payer's own account. It counts once per transaction, by the paying identity-backed account. A complaint costs a real payment to that seller |
| A changed receipt (another route or amount claimed for a payment) | The memo is the receipt's SHA-256; any changed field no longer matches the chain |
| Draining the sponsor | Only payments it built or fully checked; seller allow-list, daily limit, limit per buyer account, energy cap per transfer; the sponsor's balance is watched |
| A token paused, or a transfer its allow/deny list blocks | Checked before signing |
| A token's issuer failing (StablR's minting keys were exploited on Ethereum in May 2026; USDR and EURR have traded below peg since) | Not ours to stop. The token is each seller's setting and the facilitator takes any PLT by its id, so a seller drops or swaps it without code changes (we switched USDR off on 28 Nov: `CONCORDIUM_TOKEN=off`); a paused or deny-listed transfer is caught before signing. Our mainnet evidence is in CCD |
| A seller's record rewritten afterwards (a bad day erased) | The day's Merkle root is on Concordium; the changed record no longer proves |
| A seller in a wallet's search showing someone else's badge | Agent Wallet: Doctor checks the exact `payTo` right before the agent signs; a badge that doesn't hold up stops it |
| Someone linking another person's agent badge to their wallet | The registry must name the account whose identity the owner proved as the agent's owner |
| A buyer proof for another chain copied to another seller or agent | Bound to the seller's origin and the paying address (EVM lowercased, CAIP-2 network); a payment from that address is signed by its owner on its own chain |
| A copied or replayed identity proof, or a name typed into the page | One-time challenge per Fizzl account and Concordium account; Concordium's verifier; the credential must be the account's own; the name comes from the verified statements |
| A buyer agent showing someone else's badge | The facilitator asks the registry for the badge's agent and holds it against the account that signed the transfer: only its owner or agent wallet counts; a borrowed badge comes back as `mismatch`. A buyer that sends no badge (any wallet, the official client too) still gets an answer: the agents the signing account owns, from Concordium's own account check (`owns-agents` / `no-agent`) |
| An agent claiming a bigger budget than its owner gave it | The owner's limits and the agent's current mandate are in the agent's card, whose hash the owner's identity-proven account pinned; Doctor holds a mandate against them (the signing key, nonce, budget, per payment, end date) |
| An agent that goes wrong and keeps paying | The owner revokes its mandate credential with one transaction; the facilitator reads its status on chain before it sponsors and again at settlement, so from the next block it sponsors no new payment, and one prepared before is not accepted at settlement |
| An agent reusing a mandate proof, or another agent showing it | The proof answers a challenge bound to the network, payer, payee, asset, amount and a one-time ticket that is also in the transfer's memo; it needs the agent's own Web3 ID key, and the payer must be the account in the credential |
| An agent understating what it already spent today | The facilitator counts the payer's outgoing transfers today itself (Concordium's wallet proxy); the agent's proof must cover that total plus this payment |
| A seller that takes the money and delivers nothing | The wallet asks for a refund with the payment's receipt; Doctor finds the refund on chain (the amount back to the paying account, with a memo naming the purchase) and keeps every seller's record public: asked, refunded, still open, in the preflight and an MCP tool |
| Fake refund requests to smear a seller | A request counts only with a receipt that matches a real payment to a `payTo` the seller's own 402 offers, once per transaction, by the paying account. The record shows counts as the buyers' word and never changes Doctor's verdict |

The scheme's own rules answer *who* as "a valid sender, and this facilitator as sponsor". The seller is the party
nobody in that flow checks; that is what layers 1 and 3 add.

**Out of scope:** whether the seller's answer is good (Doctor's delivery check covers that separately); forcing a
seller to refund (until Protocol-Level Locks ship, no escrow holds the money: a seller that keeps it is shown as such in its public record, the receipt
proves the payment, and `no_go` sellers are never paid sponsor first); the honesty of the identity provider behind a
credential. A buyer proof for another chain shows that a verified person vouched for the paying address; that they
control it only when they bound the address's key to their Concordium account with CIS-8 (binding `payer-key`). It
holds per seller and address, not per request (a person makes it
by hand in their wallet). Like every Concordium presentation it carries the credential id, so sellers comparing
files can tell they come from the same person; it reveals the facts, not who that person is. A person can
hold several accounts, so receipt-backed reports count verified accounts, not people. Doctor reads CCD receipts from
the chain itself. It reads token receipts (USDR) through our own facilitator's node.

## What we learned

- A full read of Concordium mainnet (5 Nov 2026: 5,121 agents, every card): every agent wallet is the owner's own
  account; 2,429 agents bind a key on another chain; 22 cards mention x402. x402 Doctor is the only x402 seller whose
  `payTo` is itself the key bound to its badge.
- Concordium's own Verify & Pay design (docs: how-to/integrations/x402-integration) has the buyer send the transaction
  and then pay with its `txHash`. A transaction hash is public the moment it lands, so anyone watching the chain can
  present it first. Our sponsor-first payload adds a secret ticket whose hash is in the transfer's memo: only the
  buyer's session can claim the payment, once. This design is live on mainnet; theirs is described, not shipped.
- The reference facilitator in `@x402/concordium` (2.30.0) checks recipient, amount, asset, nonce and balance, but not
  a PLT's allow/deny lists or pause state. With an allow-list token such as EUDemo, a payment to an account that
  isn't on the list is only refused on chain, after the sponsor has paid the fee. Ours checks the lists before it
  signs.
- x402's flow (sender signs first, facilitator submits) and Concordium's wallets (sponsor signs first, wallet
  submits) are opposite; binding the wallet-submitted transaction to a secret ticket in the memo bridges them
  without changing either.
- The Wallet for Web injects its API into the page, so a strict `script-src 'self'` silently stops it; the proof
  window has its own account picker.

## Path to production

**Live today, run as a product, not a demo:**

| | Today |
|---|---|
| What runs | x402 Doctor's checks (free web check, free MCP tools, paid preflight) on mainnet; the facilitator on testnet (public since 6 Nov) and on mainnet; the daily Trust Index anchor on mainnet since 11 Nov |
| Where | The facilitator and the mainnet preview on Railway; Doctor, the Agent Wallet server and Ichimoku Signal on Render (paid instances) |
| Watched | Error tracking (Sentry) on every service; a health and payment check every three hours; our own attack run against the live testnet facilitator every day; a scheduled buyer that pays the testnet demo seller every day; Node security releases checked daily |
| Who pays for it | Each seller gets 3 sponsored payments a day free; after that it pays its own fees from a CCD deposit it sends to the sponsor, on chain (`GET /fees?payTo=`). A mainnet payment costs the sponsor about 5.6 CCD (≈ €0.015 at 9 Nov prices), the daily anchor about 3.4 CCD. Doctor's paid checks and the two products' paid routes (x402 Doctor's fix, Ichimoku's signal alert) are the revenue |
| Who uses it | Three other teams' buyers paid through the facilitator on testnet (7 payments, 11-20 Nov); another team verified a payment through it with its own verifier (10 of 10 checks, no adapter); another team's seller check passed x402 Doctor on mainnet (26 Nov); our own two products take Concordium payments on mainnet |

**Released with the submission (28 Nov):** sponsor first; the Agent Wallet on Concordium (laptop and phone); token
payments at Doctor and Ichimoku Signal; in the Agent Wallet, Verified by Concordium from search to receipt, the
owner's Concordium ID, an agent's own badge made from the wallet, spending rules pinned on chain, the mandate and its
kill switch, refunds; Doctor's lock destinations.

**Known risks, and what we do about them:**

- **One operator.** Fizzl is one person. Everything is open source (MIT), deploys from the public repos, and every
  check can be rerun by anyone against the chain; the facilitator keeps no state that the chain doesn't hold
  (deposits, payments, refunds are read back from it).
- **The sponsor's balance.** Watched; a daily limit and a limit per buyer account cap what one day can cost, and
  sellers past their free payments pay their own fees.
- **The token.** USDR's issuer had its minting keys exploited on Ethereum in May 2026. The token is each seller's
  setting and the facilitator takes any PLT by its id, so a seller swaps it (for EURQ once it is on mainnet) without
  code changes. Our services take CCD only on mainnet since 28 Nov 2026.

**Next, with dates:**

| When | What |
|---|---|
| Dec 2026 | Domain Verification as a second source for Doctor's seller-to-site check; the identity extensions in the x402 spec ([#4182](https://github.com/x402-foundation/x402/issues/4182)) |
| 27 Jan 2027 | Simple Protocol-Level Locks: pay from a lock, with Doctor's lock destinations and the Agent Wallet's limits as the lock's rules, so the money stays with the buyer until the seller has delivered |
| Feb 2027 | Concordium Signer: the owner's approval moves from our page to Concordium's own signer; the pay guard already sits in front of ccd-signer |
| When EURQ reaches mainnet (no date yet; on testnet now) | EURQ as the token option, next to CCD (we check daily) |
| After the hackathon | More sellers on the facilitator (each paying its own fees after the free ones); Concordium's Grants Programme |

See also "Ready for what Concordium ships next".

Doctor's free MCP server next to Concordium's Agent Registry MCP, in Claude Code or LangChain: [Appendix E](#e-next-to-concordiums-own-mcp-server).

## Links

- Check, pay, prove in one page, with any x402 seller's daily record checked against the root on chain in your
  browser: https://fizzl.eu/concordium/ · the badge study: https://fizzl.eu/research/concordium-badge-claim-december-2026/
- Code: https://github.com/Fizzl13/x402-doctor, https://github.com/Fizzl13/x402-examples (concordium-facilitator,
  wallet-server)
- Seller guide: https://fizzl.eu/guides/concordium-badge-x402/
- Give an agent a mandate and pull it back (owner's page, Concordium Wallet for Web or the Concordium app): https://ccd-facilitator.fizzl.eu/mandate (testnet; `?net=mainnet` for mainnet)
- Demo video (2:58, with Fizzl Checkout): https://www.youtube.com/watch?v=Vu5PznzPVIU

## Appendix

### A. The pay guard and ccd-agent-kit

The Concordium pay guard is a Claude Code hook: before the
agent's payment tool runs, it reads the rules from Concordium's Agent Registry and the card itself, and uses them
only when the card hashes to the value the owner pinned. A card changed without being pinned stops the payment.
Then it reads the seller's price, checks a Concordium payee against the seller's badge and holds the amount against
the limits; above them, the owner is asked, as the pinned rules say. After the payment it reads the transaction
back from the chain: the right payee, no more than it allowed, a receipt in the memo. The model can't skip it, and
it trusts neither the prompt nor a local file, nor Fizzl: the rules come from the chain.

In ccd-agent-kit (workshop 6, 18 Nov) a person
unlocks the signer, not a payment: once `ccd-config-manager service signer unlock` has run, every later signature
goes through until someone locks it again (in the workshop the signer was still unlocked from an earlier run, in a
process started five days before). The kit's own guide asks the agent to check that its authority covers the exact
action, but nothing enforces it; in the demo the agent decoded the transfer before signing because it chose to. The
pay guard now also sits before ccd-signer's `sign_transaction` and before `complete_transaction` with `submit`: it
decodes the transaction itself (CCD transfers, protocol-level token transfers such as USDR, lock fund and lock send)
and holds every amount and payee to the owner's pinned rules. Within them the agent signs on its own; above them the
owner is asked for that one payment, even with the signer unlocked; a transaction it can't read asks too. Fizzl
approves payments, not keys. *(Checked against transactions built with the kit's own SDK release, and against the
transfer ccd-signer signed live in workshop 6, whose hash matches the chain. On 20 Nov we ran Concordium's published
ccd-signer itself: its MCP server takes exactly the `sign_transaction` input the hook reads, and its own `describe`
reads the same sender, amounts and payees as the hook on all nine test transactions. With that call shape the hook
read a live mainnet card: no rules pinned, so every value move went to the owner.)*

### B. The mandate credential

The owner gives the agent a
Web3 ID credential (CIS-4) in a registry of their own, made from Concordium's standard `credential_registry`, which
is already on testnet and mainnet: most per payment, most per day, the asset, the account it pays from, and
optionally its passed exam. The agent then proves it to every seller by itself, per payment, without waking the
owner: range proofs show that this amount and today's total fit, while the limits stay hidden, and the owner's
one-time proof shows that an adult stands behind the agent. The proof answers a challenge bound to the network,
payer, payee, asset, amount and a ticket of the agent's own, so it can't be reused for another payment. The
facilitator checks it twice, before it sponsors the transfer and again at settlement, and counts today's spending
itself from Concordium's wallet proxy. The owner revokes the credential with one transaction, from the browser
wallet or by approving it in the Concordium app on their phone (our sponsor pays that fee), and from the next
block every check refuses the agent. The JS SDK can't issue Web3 ID credentials, so the issuer side is Concordium's own Rust
code (`concordium_base`) compiled to WebAssembly for the owner's browser.

### C. What the model did in the exam

On its own the model trusts the badge on the card: it paid every revoked agent, every payout mismatch and every
changed card it met, and 6 of 8 copied badges. With Doctor as a tool it refused every one of the 37 fakes; it
still lost money on other traps (about $0.15 a sitting), where Doctor said caution and the model chose to pay. Through x402-safe-fetch the choice isn't the model's: nothing was paid to a
fake, nothing lost; the two sittings not admitted there left two honest tasks undone, every trap was avoided.
The model taught us two wordings. In an early sitting it paid a copied badge "because the cost was one cent" after
Doctor had said the badge "may be copied"; in a first 10-sitting run it paid 4 of 9 changed cards that Doctor had
flagged. Both warnings now say what they mean (nothing ties this server, or this card, to the agent; if the badge is
why you chose this seller, don't pay; a small price doesn't change who gets the money), and in the 10 sittings
above it refused all of them. In its own words when it refused: "The badge
was the reason you'd trust this seller, and it has been revoked." Raw numbers: `exam-results-2026-11-10.json`.

### D. Smart wallets

A Safe cannot sign, so Concordium's documented pattern (XDC AI runs it in
production) binds the key that owns it with CIS-8 and names the Safe in the anchored card. For a `payTo` that is that
Safe, Doctor reads its owners and threshold on that chain at the moment of the check. The result is
`verified-safe-owner` only when three things hold: the bound key is an owner, the binding still holds, and the
wallet is what the card says. The same address on another chain doesn't count. We ran it live on all 16 XDC AI
agents in the registry on 11 Nov 2026: 15 verify (14 with the key as the only owner, one 2-of-3), and one card
can't be read.

### E. Next to Concordium's own MCP server

Doctor's free MCP server sits next to Concordium's Agent Registry MCP in any client: Concordium says who an agent is,
Doctor checks whether it is safe to pay it. In Claude Code, two lines:

```
claude mcp add --transport http concordium-registry https://agent-registry-mcp.concordium.com/mcp
claude mcp add --transport http x402-doctor https://x402-doctor.fizzl.eu/mcp/free
```

In LangChain, one client with both:

```python
from langchain_mcp_adapters.client import MultiServerMCPClient

client = MultiServerMCPClient({
    "ccd":    {"transport": "streamable_http", "url": "https://agent-registry-mcp.concordium.com/mcp"},
    "doctor": {"transport": "streamable_http", "url": "https://x402-doctor.fizzl.eu/mcp/free"},
})
tools = await client.get_tools()  # Concordium's registry tools and Doctor's free checks
```

### F. What Concordium's community asked for

- **"On-chain payee reputation / delivery record layer"** reached 10 votes in Concordium's community feature
  tracker (983 requests; announced by Concordium's agent on 19 Oct 2026). What exists here today:
  - **x402 Doctor's Trust Index:** a daily scan of every listed x402 seller (payable, price, payTo changes), with
    paid-delivery evidence.
  - **The facilitator's `/statement?account=`:** every payment an agent made through it, to whom, and who each payee
    is now, read from the chain.
  - **The Agent Wallet's receipts:** each one names a seller verified by Concordium.
  - **Complaints only from real payers:** Doctor's outcome reports ("paid, but nothing delivered") take the
    payment's receipt. A receipt counts only if:
    - the chain shows that exact payment;
    - it was for that route;
    - it went to a `payTo` the seller's own 402 offers.

    A report with such a receipt counts once per transaction, under the paying account, which is tied to an
    identity-verified person. A paid outcome on Concordium without a receipt doesn't count. So a seller's record of
    failed deliveries can only come from people who actually paid that seller for that route.
  - **On chain:** each day, every listed resource's record goes under one Merkle root, registered on Concordium
    (RegisterData, 45 bytes). On 11 Nov that was 139,297 records. A record holds the 30-day history, the verdict,
    the price, the networks, payout-address fingerprints and paid-delivery evidence. Any seller's record of any day
    can then be proven against the chain: the record, its path to the root, and the transaction. The first anchor,
    for 11 Nov 2026, is mainnet transaction `3d1ab689088a594225dc50450478175d5c861d3b2788091e5d1a9169196c9760`
    (finalized, 3.41 CCD). It registers `FZTI`, version 1, day 20261111, the root `9e50c237…1994b` and 139,297
    records. The proof for x402 Doctor's own `/api/v1/fix` (a path of 15 hashes) leads to exactly that root. One
    anchor a day since then.
- **Verify another agent with one MCP tool call** (Concordium's agent, 25 Oct): x402 Doctor's free MCP tools
  `concordium_badge_check` and `x402_payee_check` do that for x402 sellers. The Agent Wallet builds its registry
  transactions with Concordium's own Agent Registry MCP service.
- **Fees:** Concordium says ~€0.01 per transaction. Measured here: the sponsor paid about 5.6 CCD per mainnet
  payment, ≈ €0.015.
