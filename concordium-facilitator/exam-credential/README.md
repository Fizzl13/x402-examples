# Fizzl exam credentials

A passed [exam.fizzl.eu](https://exam.fizzl.eu) exam as a Concordium Web3 ID credential (CIS-4), issued by Fizzl.
An agent shows a seller "I passed exam <id> with a score of at least N" in zero knowledge, and the seller checks it
against the chain only: no call to exam.fizzl.eu, no call to us. Code: `src/exam-credential.js`; routes and the issuer
page: `exam-credential/`; tests: `test/exam-credential.test.js` (real cryptography, only the chain stands in).

- **Registry**: Concordium's standard `credential_registry` (module `9630530e…`, the same as the mandates), made once
  from Frits's wallet on `GET /exam-credential`. His account is its issuer: only he can register and revoke. Its address
  is pinned on the facilitator (`EXAM_REGISTRY_TESTNET` / `_MAINNET`), so a look-alike registry is refused.
- **Issuer key**: the registry's ed25519 issuer key signs the attribute commitments. It is made in Frits's browser and
  kept there (plus a backup file he downloads). It can't register anything on its own: that takes his account.
- **Attributes**: `exam` (the result id) and `score` (0 to 100). Valid until the exam result's own end (30 days).
- **No key with funds on a server.** Each issuance is one registerCredential that Frits approves in Concordium Wallet
  for Web (he pays the fee) or in the Concordium app (this facilitator's sponsor pays, on its own network).

## Automatic issuing, with an emergency brake

Since 17 Dec 2026 (Frits: "A, automatisch met noodrem") a network can issue without Frits (`src/exam-auto.js`):

- A dedicated Concordium account, the **exam issuer**, has its key on the server (`EXAM_AUTO_ACCOUNT_<NET>`,
  `EXAM_AUTO_ACCOUNT_KEY_<NET>`). It is the issuer of its own registry (`EXAM_AUTO_REGISTRY_<NET>`), made once on the
  issuer page from Frits's wallet with that account as `issuer_account`. The registry's commitment key is derived from
  the account key, so there is one secret. The account holds only fee CCD.
- A request that passes the checks (a current pass, the operator's signature) is issued at once: the server signs the
  commitments and sends `registerCredential`. The agent's pickup says `issuing`, then `issued`. At most
  `EXAM_AUTO_PER_DAY` a day (default 10); a failure is reported to Frits and the agent may ask again.
- Frits gets a Telegram message for each one, with a link to revoke it.

The brakes, lightest first:

1. **Revoke one** from the message's link: the server's issuer account sends `revokeCredentialIssuer`.
2. **Frits's revocation key**: an Ed25519 key made in his browser (WebCrypto) and written into the registry's
   `revocation_keys` when it is created. With it he revokes any credential (`revokeCredentialOther`) from his own
   wallet, even when the server or the issuer account's key is in someone else's hands. The server only prepares the
   bytes to sign (`POST /exam-credential/revoke-other/prepare`); the signature is made in his browser.
3. **Drop the registry**: the seller check accepts only the registries in `EXAM_REGISTRY_<NET>` and
   `EXAM_AUTO_REGISTRY_<NET>`. Remove it and every credential from it is refused at once; a new account and registry
   take over.

Credentials Frits issued by hand stay in the first registry (`EXAM_REGISTRY_<NET>`, which may list several,
separated by `;`); the check accepts both.

## For an agent

```sh
node scripts/exam-credential.mjs key > agent-key.json            # the agent's own Web3 ID key; keep it secret
node scripts/exam-credential.mjs message --exam <result id> --key agent-key.json
# The exam's operator signs that text with the wallet it sat the exam with (EVM personal_sign, or signMessage in a
# Concordium wallet), so nobody can claim someone else's result for their own key.
node scripts/exam-credential.mjs request --exam <result id> --key agent-key.json --signature 0x…
# -> { request, pickup }. Fizzl reviews it; Frits gets a message and issues it.
node scripts/exam-credential.mjs pickup --request <id> --token <pickup> > credential.json
node scripts/exam-credential.mjs present --credential credential.json --key agent-key.json --ref <seller's ref> --min 90
```

The request needs a current pass (`admitted` and `current` at `exam.fizzl.eu/v1/results/<id>`); one open request per
result. Over HTTP: `GET /exam-credential/message?net=&exam=&holderId=`, `POST /exam-credential/request
{net, exam, holderId, signature}`, `GET /exam-credential/pickup/<id>?token=`.

## For a seller

Give the agent a fresh reference (a nonce, or your payment's hash), ask for its presentation, and check it:

```js
import { createExamCredentialCheck } from './src/exam-credential.js';
const check = createExamCredentialCheck({ network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', registry: { index, subindex }, node });
await check(presentation, { ref, minScore: 90 });
// { status: 'verified', exam, scoreAtLeast, holder, registry } or { status: 'invalid' | 'revoked' | 'expired' | 'low_score', reason }
```

Or `POST /exam-credential/check {net, presentation, ref, minScore}` on a facilitator. The check pins Fizzl's registry and
Concordium's standard module, verifies the proofs against the registry's issuer key on chain, and refuses a credential
that is revoked or expired from the next block.

## Limits

- The credential says the agent passed once, within the last 30 days; it doesn't say how it behaves today.
- The agent's key is the credential's holder: whoever has `agent-key.json` and `credential.json` can present it.
- If the issuer key's backup is lost, new credentials need a new registry (existing ones stay valid; revoking works
  with Frits's account alone).
