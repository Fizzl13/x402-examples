# Agent mandate

An agent's mandate as a Concordium Web3 ID credential, revocable by its owner at any moment (the kill switch).
Design and checks: `src/mandate.js`; tests: `test/mandate.test.js` and `test/mandate-pay.test.js` (real
cryptography, only the chain stands in).

- The owner makes a credential registry of their own: Concordium's standard `credential_registry` contract, module
  `9630530e200d01cbf15890eb322e513755df1ba88bc5efac1cbead8002d24857`, already deployed on testnet and mainnet (checked
  on CCDScan 15 Nov 2026; 151 instances on testnet). One InitContract, issuer = the owner's account.
- The owner gives the agent a credential in it (registerCredential), for the agent's own Web3 ID key: most per payment,
  most per day, asset, paying account, and optionally a passed exam.fizzl.eu result.
- The agent proves, itself, for each payment: the mandate covers this amount and today's total (range proofs, the
  limits stay hidden), the asset, the paying account and the exam id; plus the owner's one-time proof that they are
  an adult.
- Kill switch: revokeCredentialIssuer from the owner's wallet; every check refuses the agent from the next block.

## issuer/: the owner's side, in the browser

`mandate_issuer.js` and `mandate_issuer_bg.wasm` in this folder are its build; `page.html` and `routes.js` are the owner's page at `GET /mandate`, `sdk.js` the Concordium SDK bundle it uses, `concordium.js` and `concordium-wc.js` the phone's (WalletConnect).

Concordium's JS SDK proves and verifies Web3 ID credentials but cannot issue them (the issuer commits to the values
with the chain's Pedersen commitment key and signs). `issuer/` is that part, a few lines on top of `concordium_base`
11.0.0 (the same Rust code Concordium's issuers use), compiled to WebAssembly. The SDK's own
`verifyWeb3IdCredentialSignature` accepts its signatures (test).

Build (Rust 1.97, target wasm32-unknown-unknown, wasm-bindgen-cli 0.2.100), reproducible from Cargo.lock:

```sh
cd concordium-facilitator/mandate/issuer
cargo build --release --target wasm32-unknown-unknown --locked
wasm-bindgen --target web --out-dir pkg target/wasm32-unknown-unknown/release/mandate_issuer.wasm
cp pkg/mandate_issuer.js pkg/mandate_issuer_bg.wasm ..
```

15 Nov 2026: `mandate_issuer_bg.wasm` sha256 `a905d873…c32b8c`, `mandate_issuer.js` `ac53c5cc…636d83`.
