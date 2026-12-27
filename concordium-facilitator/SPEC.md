# x402 "exact" on Concordium: what this facilitator implements

The scheme is x402's own: [`specs/schemes/exact/scheme_exact_concordium.md`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_concordium.md)
in the x402 repository, which the official `@x402/concordium` package (client, server and facilitator) implements.
This is an independent facilitator for that scheme. The buyer signs a V1 **sponsored transaction** (Concordium
protocol 10, `@concordium/web-sdk` 12) that transfers CCD or a protocol-level token (PLT) to the seller. The
facilitator adds its signature as sponsor and pays the fee. The buyer needs no CCD for fees, and the facilitator never
holds the buyer's funds.

(The first drafts of this facilitator, 6 Nov 2026, were written without knowing the spec existed and used other field
names; they are still accepted, see below.)

## Networks

| Network | CAIP-2 |
|---|---|
| Mainnet | `ccd:9dd9ca4d19e9393877d2c44b70f89acb` |
| Testnet | `ccd:4221332d34e1694168c2a0c0b3fd0f27` |

## PaymentRequirements

```json
{
  "scheme": "exact",
  "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "amount": "10000",
  "asset": "CCD",
  "payTo": "<seller's Concordium account>",
  "maxTimeoutSeconds": 120,
  "extra": { "feePayer": "<this facilitator's account, from GET /supported>" }
}
```

`asset` is `"CCD"` or a PLT's token id (e.g. `"EURR"`). `amount` is atomic (CCD: 6 decimals; a PLT: its own, read
from the chain). `extra.feePayer` names the sponsor; `/supported` lists it as `kinds[].extra.feePayer`.

## PaymentPayload

`{ "signedTransaction": { … } }`: the sender-signed V1 transaction as a JSON object (`Transaction.toJSON`, bigints as
numbers), the sponsor signature slot empty.

Also accepted, from this facilitator's first drafts: `extra.sponsor` instead of `extra.feePayer`, and
`payload.transaction` (the same transaction as a JSON string, `Transaction.toJSONString`) instead of
`payload.signedTransaction`.

## /verify

Everything the spec's verification rules require, which this facilitator checks as follows:

1. The transaction parses, is version 1 and names this facilitator's account as its only sponsor.
2. Its payload is exactly one plain transfer (CCD `Transfer`/`TransferWithMemo`, or a PLT `TokenUpdate` with one
   `transfer` operation) of exactly `amount` of `asset` to `payTo`, and nothing else.
3. The sender is neither `payTo` nor the sponsor, and its signature verifies against its on-chain credentials.
4. The nonce is the sender's next nonce; the expiry is in the future and at most `maxTimeoutSeconds` (+ 30 s) away.
5. The sender holds at least `amount` of `asset`.

Stricter than the spec (it allows that):

- **Energy**: the transaction's energy is what its transfer needs, it carries at most five sender signatures, and all of
  it together needs at most 1,600 energy, which is what a transfer with the longest memo takes (every signature and every
  byte adds to the fee). `/prepare` refuses an account that needs more than five signatures.
- **The seller's account exists**: a `payTo` that is no account on this chain (a mainnet account in a testnet 402) is
  refused `invalid_payment_requirements` on `/verify`, `/settle` and `/prepare`, before anything is signed: the transfer
  would be rejected on chain and the sponsor would still pay its fee.
- **PLT state**: the token exists, isn't paused, and its allow/deny lists let this sender pay this recipient. A
  refusal says whose side it is: "the seller's payTo may not receive …" or "the buyer's account may not send …".
  Sellers check beforehand with `GET /payto` (below).
- **Seller allow-list** (`SELLERS`), a **daily limit** (`DAILY_LIMIT`) and a **limit per buyer account**
  (`BUYER_DAILY_LIMIT`, default 10), so strangers can't spend the sponsor's CCD on fees by paying themselves, and one
  buyer can't use up the day for everyone. All aliases of an account count as that one account.
- **One at a time**: the same transaction is never being settled twice at once; a second submission fails at the
  node anyway (its nonce is used).
- **One request per transaction**: whoever sent it, this facilitator or the buyer's wallet, it pays for one request, and one
  that paid for a request isn't refunded. One that was sent here but got no outcome in time (`/settle` answers an error)
  hasn't paid: when it lands after all, and its memo is that of a ticket, it can still be used as a submitted transaction,
  once, or be refunded.

## Who is being paid (beyond the spec)

Concordium ties every account to an identity a regulated identity provider verified, and runs an Agent Registry
(CIS-8004) for AI agents. Before sponsoring, this facilitator reads both for the seller (src/identity.js):

- the payTo account's credential: its identity provider and `validTo` (expired is reported);
- when the paid endpoint (`paymentPayload.resource.url`) serves an Agent Card with a Concordium badge: the agent in the
  registry must be Active, its card at `agent_uri` must still hash to the `metadata_hash` on chain, the card must list
  this origin, and payTo must be the agent wallet it registered (the same rules as x402 Doctor's payee check).

The result is `extensions["concordium-identity"]` in the /verify and /settle answers: `verified-agent`,
`identity-backed`, `expired` or `not-read`, with the credential and the agent's own outcome. With `IDENTITY=agent` the
facilitator sponsors only `verified-agent` sellers (`seller_identity_not_verified` otherwise), before anything is
signed. `GET /identity?url=&payTo=` gives the same answer for a seller to check itself.

### A zero-knowledge proof about the person behind the payTo

A seller can also prove facts about the identity behind its payTo, without revealing them: an adult (18 or older),
an EU resident, an EU national, an identity document still valid. The owner makes the proof once in their own
Concordium wallet (x402 Doctor's page https://x402-doctor.fizzl.eu/concordium-proof.html), for the challenge
`sha256("concordium-x402-seller-proof:v1|<network>|<origin>|<payTo>")`, and serves the file at
`/.well-known/concordium-proof.json`. Before sponsoring, this facilitator (src/proof.js):

1. checks that the file is for this network, this site and this payTo, and that the presentation was made for that
   challenge (a copied proof fails on another site or payTo);
2. verifies the zero-knowledge proofs against the chain with its own node (`getPublicData` + `verifyPresentation`
   from `@concordium/web-sdk`), and that the credential is active;
3. checks that the credential that proved it is one of the payTo account's own credentials;
4. reads the facts from the verified statements only (what the file claims doesn't count).

The result is `proof: { status: "verified", facts, issuer, credential, created }` (or `status: "invalid"` with a
`reason`, or `status: "unavailable"` when the Concordium node did not answer in time: not checked, asked again on the
next request) in `extensions["concordium-identity"]`. With `IDENTITY=proof` the facilitator sponsors only sellers with a
verified proof. The demo seller serves one (adult, EU resident), made in its owner's wallet on 6 Nov 2026.

The extension's exact shape is a JSON Schema: [schema/concordium-identity.schema.json](schema/concordium-identity.schema.json),
also served at `GET /schema/concordium-identity.json`. `/supported` lists `"concordium-identity"` in `extensions` when
the check is on. Example, the demo seller (testnet agent #993):

```json
{
  "outcome": "verified-agent",
  "credential": { "provider": "Concordium testnet IP", "validTo": "2027-11", "expired": false, "revealed": null },
  "agent": { "tokenAddress": "JyP9Y8gHmf4U8QPMm1TkT", "tokenId": "993", "status": "Active",
             "agentWallet": "3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3", "outcome": "verified-wallet" }
}
```

The agent outcomes: `verified-wallet`, `owner-only` (no agent wallet set; payTo is the owner), `mismatch`, `revoked`,
`card-mismatch`, `endpoint-unlisted`, `other-network` (a badge from the other network's registry) and `not-read`; any
outcome but `verified-wallet` carries a `reason`.

## Who is paying (beyond the spec): the buyer's proof

The same zero-knowledge proof works the other way round. A seller can sell only to buyers with an adult behind the
paying account (an age-restricted service), or an EU resident or national (an EU-only one), without learning anything
else about them. It lists the facts in its requirements:

```json
"extra": { "feePayer": "<this facilitator>", "buyerProof": ["adult"] }
```

(`adult`, `eu-residence`, `eu-nationality`, `id-document-valid`, `outside-embargo`; `{ "facts": [...] }` is accepted too.
`outside-embargo`: neither a national nor a resident of Cuba, Iran or North Korea, the countries under a comprehensive
US embargo (OFAC), proven with two non-membership statements, `nationality` and `countryOfResidence` not in
`["CU", "IR", "KP"]`. Nothing about the country itself is revealed.)

A seller with a list of its own asks for a buyer who lives in one of those countries:

```json
"extra": { "feePayer": "<this facilitator>", "buyerProof": ["adult", { "residenceIn": ["AT", "CZ", "DE"] }] }
```

1 to 100 two-letter country codes (ISO 3166-1, so GB and not UK). The wallet proves with one set-membership statement
about `countryOfResidence`, the country in the owner's verified identity (not where they are at the moment), that it is on
the list; not which one it is, so a list of one country does reveal it. In answers the fact reads
`residence-in:AT,CZ,DE` (sorted). A proof for a shorter list shows it too (every country on it is on the asked list), and
`eu-residence` shows a list with all 27 EU countries on it; the answer still names only the list this seller asked for.
The buyer sends this proof with every payment (to `/prepare`, and in the payment payload): a remembered proof is
never used for a list of countries, so where somebody lives is only told to whom they show it. A wallet proves one
thing about the country of residence, so `residenceIn` can't be asked twice or next to `eu-residence` or
`outside-embargo`. Anything the facilitator can't read in `extra.buyerProof` (an unknown country, another key next to
`facts`) is refused with `invalid_payment_requirements`: a requirement is never skipped. `/prepare`, `/verify` and
`/settle` all check it, `/prepare` before anything is signed. The seller passes the same requirements to `/settle` as in its 402: a buyer
can send `/prepare` requirements without the list, and `/settle` then refuses that payment.

Not everyone can prove where they live. In a Concordium identity `nationality` is mandatory, `countryOfResidence` and
`idDocIssuer` (the country that issued the identity document) are optional
([ID attributes](https://docs.concordium.com/en/mainnet/technical-reference/id-attributes-reference.html)): when an identity
has no country of residence, its wallet can only refuse. A seller that accepts another tie to its countries says which:

```json
"buyerProof": ["adult", { "countryIn": ["AT", "CZ", "DE"], "by": ["countryOfResidence", "nationality", "idDocIssuer"] }]
```

`by` names one or more of those three and is required; a set-membership proof about any one of them is enough. **This is a
weaker rule than `residenceIn`**: with `nationality` in `by`, a national of a listed country who lives anywhere else passes, and
nothing in the proof tells. A seller that must sell to residents only keeps `residenceIn`, which nothing but a proof about
`countryOfResidence` shows. In answers the rule reads `country-in:AT,CZ,DE;by=countryOfResidence,nationality,idDocIssuer`,
followed by what showed it, over the list the seller asked for: `residence-in:`, `nationality-in:` or `document-issuer-in:`.
The page takes it as `&country=AT,CZ,DE&by=countryOfResidence,nationality,idDocIssuer`. The other rules above hold for
`countryIn` too: two-letter codes, never from a remembered proof, checked by all three endpoints, once per seller. It may
stand next to other facts as long as `by` holds an attribute none of them is about. `idDocIssuer` can hold a region
(ISO 3166-2, `DE-BY`), which is on no list of countries.

The agent's owner makes the proof once in their own wallet
(https://x402-doctor.fizzl.eu/concordium-proof.html?role=buyer, with `&network=mainnet` on mainnet and
`&residence=AT,CZ,DE` for a list of countries), for
the challenge `sha256("concordium-x402-buyer-proof:v1|<network>|<account>")`, tied to the account the agent pays from:

```json
{ "type": "concordium-x402-buyer-proof", "version": 1, "network": "testnet", "account": "<paying account>",
  "proves": ["adult"], "challenge": "…", "created": "…", "presentation": { … } }
```

and the agent sends it with the payment as `paymentPayload.extensions["concordium-buyer-proof"]`. It is no secret: from
any other account it is worthless, because the credential that proved it must be one of the paying account's own and
the transfer is signed by that account. Once the payment itself verifies, and before anything is signed, this
facilitator (src/proof.js `createBuyerProofCheck`) checks that the file is for this network and the paying account, that
the presentation was made for that challenge, that the zero-knowledge proofs verify against the chain and the
credential is active, that the credential is one of the paying account's own, and that the verified statements show
every fact asked. Otherwise `/verify` answers `isValid: false` and `/settle` `success: false` with `buyer_proof_required`
(none sent) or `buyer_proof_invalid` (and why), and nothing is submitted. When the checks cannot finish because the
Concordium node does not answer, the proof is neither valid nor invalid: the answer is `buyer_proof_verifier_unavailable`
(x402#4767), `/prepare` answers it with `503` and `Retry-After: 30`, the demo seller does the same, and again nothing is
signed or submitted. The buyer keeps its proof and tries again. On testnet, `/demo/adult-verifier-down` is a twin of `/demo/adult`
whose verifier never reaches the node, so the outage answer can be checked live: a valid proof with a signed payment
gets the `503`, and no transfer lands. It offers no `/prepare` (a wallet sending the transfer itself could not be stopped). A verified proof rides along in the answers as
`extensions["concordium-buyer-proof"]`: `{ status: "verified", account, facts, issuer, credential, created, required }`.
A verified file is checked against the chain once per account and file for ten minutes, not on every payment.

The demo seller's `/demo/adult` (testnet) asks for `["adult"]` and also says so in the 402's top-level
`extensions["concordium-buyer-proof"].info` (the facts, the challenge, where to make the proof).

What a seller requires, apart from how it is proved. A requirement such as `adult` says nothing about how funds move,
so besides `extra.buyerProof` (which the facilitator enforces, because `/verify` and `/settle` only see the payment
requirements) the demo seller states it once in the 402's top-level `extensions["buyer-requirements"]` (x402 v2 keeps
`extra` for scheme-specific keys and optional functionality in `extensions`, §5.1.2), where it covers every entry in
`accepts`:

```json
"buyer-requirements": { "info": { "facts": ["adult"], "covers": "every entry in accepts",
  "accepted": [{ "proof": "concordium-buyer-proof", "binding": "payer-account", "verifier": "facilitator",
    "networks": ["ccd:…"], "make": "…" }] } }
```

`accepted` lists the ways of proving the facts that the seller takes, each with how its proof is bound and who checks
it before settlement (`verifier`, required since x402#4767; here always this facilitator). The
Concordium proof above is bound to the paying account, so only a buyer paying from a Concordium account can meet it
that way. Suggested by Marc Molas on x402-foundation/x402#4182.

### A buyer paying on another network (v2)

Most agents pay on Base, Solana or another chain. Their owner can still prove a fact with Concordium, in a v2 file
bound to one seller and to the address the agent pays from:

```
challenge = sha256("concordium-x402-buyer-proof:v2|<concordium network>|<seller origin>|<payer network>|<payer address>")
```

The origin is the seller's scheme, host and port, lowercased; the payer network is CAIP-2 (`eip155:8453`,
`solana:…`); EVM addresses are lowercased, others kept as they are. The owner makes it once per seller and address
(x402 Doctor's `/concordium-proof.html?role=buyer&pay=other`, with `&network=mainnet` on mainnet), and the agent sends
it with its payments as
`paymentPayload.extensions["concordium-buyer-proof"]`:

```json
{ "type": "concordium-x402-buyer-proof", "version": 2, "network": "testnet", "origin": "https://shop.example",
  "payer": { "network": "eip155:8453", "address": "0x…" }, "proves": ["adult"], "challenge": "…", "presentation": { … } }
```

The seller lists it in `buyer-requirements` with `"version": 2, "binding": "origin+payer"`, the payer networks it
accepts, its origin and where to check it. Its own facilitator only sees the payment, so the seller checks the proof
before it serves: in process with `createCrossNetworkBuyerCheck({ network, origin })` (src/proof.js), or by asking this
facilitator, which settles nothing for it:

```
POST /buyer-proof/check  { "origin": "https://shop.example", "payer": { "network": "eip155:8453", "address": "0x…" },
                           "facts": ["adult"], "proof": { …the v2 file… } }
-> { "status": "verified", "payer": {…}, "facts": ["adult", …], "issuer": 0, "credential": "…", "required": ["adult"] }
   or { "status": "missing" | "invalid" | "unavailable", "reason": "…" }
```

The check is the v1 one without the account: the presentation is made for this challenge, holds one account
credential, verifies against the chain (zero-knowledge proofs, credential active) and shows the facts asked. What that
does and does not show:

- a copied file buys nothing: it is worthless to another seller (origin) and from another address, and a payment from
  that address is signed by its owner on its own chain;
- without a key binding (below) there is no Concordium account to own the credential, so it shows that the
  credential's holder vouched for this address, not that they control it (v1 shows both);
- it is not bound to one request: the owner makes it by hand in their wallet, so per-request binding
  (x402-foundation/wg-identity#46) would mean a wallet prompt for every payment. Per seller and address is what a
  person can make;
- it is not unlinkable: the presentation carries the credential id, so sellers comparing files can tell they come from
  the same person. It reveals the facts, not who the person is.

### Control of the paying address: the payer's key, bound with CIS-8 (binding `payer-key`)

Concordium's CIS-8 External Key Registry binds a key on another chain (an EVM, Solana, Algorand or Stellar key) to a Concordium
account; the registration is signed with that key, so only its holder can make it. When the v2 file also names the
payer's key, the proof shows control, not only a vouch:

```json
"payer": { "network": "eip155:8453", "address": "0x…",
           "key": { "namespace": "eip155:8453", "key_type": "secp256k1-uncompressed", "public_key_hex": "04…" } }
```

The check, after the v2 checks above:

1. the key is the key of the paying address (EVM: keccak-256 of the uncompressed secp256k1 key; Solana: the ed25519
   key itself; Algorand: base32 of the ed25519 key and its SHA-512/256 checksum; Stellar: the G… StrKey of the
   ed25519 key). Algorand and Stellar are CIS-8 tier 2 (bound with a raw ed25519 signature, namespaces
   `algorand:mainnet` and `stellar:pubnet`);
2. the CIS-8 registry holds an active binding of that key (`owner_of_key`, read through Concordium's Agent Registry
   service), to a Concordium account;
3. the credential that proved the facts is one of that account's own.

Then the answer has `"binding": "payer-key"`, the bound `account` and `"key": { "status": "bound", … }`; otherwise
`"binding": "origin+payer"` and `key.status` says why not (`invalid`, `not-bound`, `other-account`, `not-read`). A seller
that accepts only control lists `"binding": "payer-key", "via": "CIS-8"` in `buyer-requirements` and checks with
`{ needBinding: 'payer-key' }` (or `"binding": "payer-key"` in `POST /buyer-proof/check`), which refuses anything else
with the reason. Still per seller and address, and still linkable, as above.

## Which agent is paying (beyond the spec): the buyer's badge

An agent with its own badge in Concordium's Agent Registry can say so with the payment. The buyer's wallet (the Fizzl
Agent Wallet does it when the paying account is the agent's owner or agent wallet) sends

```json
"extensions": { "concordium-agent": { "tokenAddress": "<the agent's CIS-8004 token address>", "tokenId": "5133", "network": "ccd:…" } }
```

Once the payment verifies, this facilitator (src/identity.js `buyerAgent`) asks the registry for that agent and holds it
against the account that signed the transfer, so the claim can't be borrowed: `owner` (the paying account owns the
agent), `agent-wallet` (it is the agent's registered wallet), `mismatch` (the badge is someone else's), `revoked`,
`other-network` or `not-read`. The answer rides along in `/verify` and `/settle` as `extensions["concordium-agent"]`:
`{ outcome, tokenAddress, tokenId, card, reason? }`, with the agent's anchored card URL. It never refuses a payment: the
seller decides what a verified agent gets (a discount, a higher limit, or nothing). `/supported` lists it with
`concordium-identity`.

Without a badge from the wallet (any wallet, the official `@x402/concordium` client included), the facilitator asks
Concordium's own account check, the registry service's `GET /v1/check-badge/<paying account>` (src/identity.js
`payerAgents`), which agents the account that signed the transfer owns and whether each badge holds. The same extension
then says `{ source: "account", outcome: "owns-agents", count, valid, agents: [{ tokenId, tokenAddress, status,
badgeValid }] }` (at most five listed) or `{ source: "account", outcome: "no-agent" }`, or `not-read`. Read once per
account for ten minutes; never a refusal.

## An agent's statement (beyond the spec)

`GET /statement?account=<paying account>` answers what an agent paid through this facilitator: every transfer that
account signed and this facilitator sponsored (`payments`: tx, time, ok, to, asset, amount, sponsor_fee_ccd), the
totals per asset (successful transfers only), and per payee how many payments and what Concordium says about it now
(`identity`: identity-backed, expired or not-read, with provider and validTo). It is read from the account's own
history on Concordium's wallet proxy (the latest 100 transactions; `partial: true` when there are more), so it needs
no log of the facilitator's and holds after restarts. Every entry is a transfer the account itself signed.

## Sponsor first, for wallets that send the transaction themselves (beyond the spec)

The Concordium Browser Wallet signs a sponsored transaction only once the sponsor has signed it, and then sends it
itself (`sendSponsoredTransaction`, as in Concordium's sponsored-transaction tutorial). So this facilitator also
signs first:

1. `POST /prepare` `{ paymentRequirements, sender, resource?, extensions? }`. It checks what `/settle` would (the
   seller list, the identity policy, the buyer proof the requirements ask for, sent in
   `extensions["concordium-buyer-proof"]`; the sender exists and can pay; for a PLT, the allow/deny lists), builds the
   transfer from `sender` (its next nonce, an expiry within `maxTimeoutSeconds`, at most 300 s), with the memo
   `"x402:" + sha256(ticket)` for a random `ticket`, signs it as sponsor and answers
   `{ transaction (Transaction.toJSON), ticket, expiry, memo }`. Five asks per sender and nonce at most; each new one
   counts toward `DAILY_LIMIT`.
2. The buyer's wallet signs and sends it (`Transaction.signableFromJSON`, then `sendSponsoredTransaction`) and returns
   its hash.
3. The buyer pays the seller with the payload `{ "submittedTransaction": { "hash": "<hex>", "ticket": "<ticket>" } }`.
   `/verify` and `/settle` read the transaction from the chain (waiting up to 30 s for finalization): successful,
   sponsored by this facilitator, sent by neither `payTo` nor the sponsor, exactly one transfer of `amount` of `asset`
   to `payTo`, its memo matching the ticket, landed within the last 3 minutes and after this facilitator started, and not used for a payment before.
   `/settle` submits nothing; it marks the transaction used and answers `{ success, transaction: <hash>, payer }`.

The hash is public once the transaction is on chain; the ticket is not (only its hash is in the memo), so only whoever
asked for the transaction can pay with it. What changes for the buyer: the money moves when the wallet sends it,
before the seller answers, so a buyer who wants the seller checked does that before asking. Used hashes are kept in
memory, and a transaction that landed before the facilitator (re)started is refused, as it can't know whether that one
paid already; the price is that a payment caught by a restart in those seconds gets no answer (the buyer keeps its receipt).

## Who pays the fees (beyond the spec): fee credit

Every transfer this facilitator sponsors costs its sponsor account a fee in CCD (6 to 10 CCD on mainnet
in December 2026: the network sets it in euro, so it moves with the price of CCD). With
`FEE_CREDIT=on`, sellers not on `SELLERS` are sponsored too: `FEE_CREDIT_FREE_PER_DAY` (default 3) payments a UTC day
free, and after that the seller pays its fees in advance: it sends CCD from its payTo account to the sponsor, and
each sponsored payment beyond the free ones is taken from that deposit. Both are read from the chain (the sponsor's
history on Concordium's wallet proxy), so the balance needs no database and anyone can check it:
`GET /fees?payTo=<account>` gives `free_left_today`, `deposited_ccd`, `charged_ccd`, `balance_ccd`, `needed_ccd` (what
the balance must cover: the middle fee of the last 20 payments, at least 6 CCD) and `ok`. The whole history is read (up to
200,000 transactions), so a deposit counts until it is used up. A seller without a free payment left and without enough balance is refused
`seller_fee_credit_needed`, with the how-to in `invalidMessage` / `errorMessage`.

## Co-signed payments (beyond the spec): `extra.coSignAbove`

A Concordium account can need more than one signature for every transaction: it holds several credentials (keys)
and an account threshold, at the protocol level, with no smart contract. An owner who gives an agent such an account,
with the agent's key and their own and threshold 2, signs every payment from it too. A seller that wants that for
large payments names an amount in the requirements:

```json
"extra": { "feePayer": "…", "coSignAbove": "50000000" }
```

A payment above `coSignAbove` (atomic units of `asset`) from an account whose threshold is 1 is refused before
anything is signed (`invalid_payload`, the message names the amount and the account's threshold). The threshold is
read from the chain, and the signature check already demands that many credentials' signatures, so a 2-of-2 payment
signed by one key fails as `invalid_exact_signature`. A verified or settled payment from an account with threshold 2
or more carries `coSigned: { threshold, credentials }`. The same rule holds for sponsor first (`/prepare` and the
submitted transaction). A co-signed account's transaction names how many signatures it carries (the header's
`numSignatures`); `/prepare` sets it from the account's credentials.

What it shows, honestly: that two (or more) separate keys signed; not who holds them. "An agent key and its owner's"
is the setup we document, not something the chain can see.

## Can this payTo be paid in a token? (beyond the spec): `GET /payto`

Several PLTs on Concordium keep an allow list (only listed accounts may receive them) or a deny list. On mainnet on
24 Nov 2026: USDR, EURR, VEUR, VCHF and VGBP have a deny list; eUSD, eEUR, eGBP, eSGD, eGOLD and USC an allow list
too; t-USDC and t-USDT neither. A seller whose payTo is not on a token's allow list can still offer that token in a
402, but every payment in it fails at the facilitator. `GET /payto?payTo=<account>` answers per token on this
network: `{ asset, can_receive, why? }` (paused, on the deny list, or not on the allow list: the issuer adds
accounts), plus `ccd.can_receive`. 404 for an account that doesn't exist. Read from the chain (the token list and
settings cached ten minutes); nothing is signed.

## /settle

Verify again, sign as sponsor (`Transaction.sponsor`), submit, wait for finalization, and return
`{ success, transaction, network, payer }` only if the transfer succeeded on chain; a failed transfer is reported as
`transaction_failed`.

## /supported

`{ "kinds": [{ "x402Version": 2, "scheme": "exact", "network": "ccd:…", "extra": { "feePayer": "<account>", "prepare": "https://<this service>/prepare" } }], "extensions": ["concordium-identity", "concordium-buyer-proof"], "signers": { "ccd:…": ["<account>"] } }`
