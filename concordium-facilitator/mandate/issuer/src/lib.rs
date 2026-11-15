//! The owner's side of an agent mandate: signs a Concordium Web3 ID credential, in the browser.
//!
//! A Web3 ID credential is a set of attribute values the issuer has committed to (Pedersen commitments with the chain's
//! on-chain commitment key) and signed with its issuer key, for one holder (the agent's own Web3 ID key) and one
//! CIS-4 registry contract. The holder keeps the values, the randomness and the signature, and proves statements about
//! them later without the issuer. Concordium's JS SDK can prove and verify such credentials, but not issue them; this
//! module is that missing part, built from concordium_base itself (the same code Concordium's own issuers use).
//!
//! The issuer key is generated here, used once to sign, and need not be kept: revoking is done by the registry's
//! issuer account (the owner's account) with an ordinary contract update, not with this key.

use concordium_base::{
    contracts_common::ContractAddress,
    id::{constants::ArCurve, types::GlobalContext},
    pedersen_commitment::Randomness,
    web3id::{CredentialHolderId, SignedCommitments, Web3IdAttribute},
};
use rand::rngs::OsRng;
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;

fn err(msg: impl std::fmt::Display) -> String { msg.to_string() }

/// A fresh ed25519 key pair, as hex: {"secret": "…", "public": "…"}.
pub fn new_key_json() -> String {
    let key = ed25519_dalek::SigningKey::generate(&mut OsRng);
    serde_json::json!({
        "secret": hex::encode(key.to_bytes()),
        "public": hex::encode(key.verifying_key().to_bytes()),
    })
    .to_string()
}

/// Input (JSON): {"global": <the chain's cryptographic parameters>, "holderId": "<agent's public key, hex>",
/// "issuer": {"index": n, "subindex": n}, "values": {"<attribute>": <string | number | {"type":"date-time",...}>},
/// "issuerKey": "<issuer secret key, hex>"}.
/// Output (JSON): {"randomness": {"<attribute>": "<hex>"}, "signature": "<hex>"}: what the holder needs, with the
/// values, to prove statements about the credential.
pub fn sign_credential_json(input: &str) -> Result<String, String> {
    let input: serde_json::Value = serde_json::from_str(input).map_err(err)?;
    let global: GlobalContext<ArCurve> = serde_json::from_value(input["global"].clone()).map_err(|e| format!("global: {e}"))?;
    let holder: CredentialHolderId = input["holderId"].as_str().ok_or("holderId missing")?.parse().map_err(|e| format!("holderId: {e:?}"))?;
    let index = input["issuer"]["index"].as_u64().ok_or("issuer.index missing")?;
    let subindex = input["issuer"]["subindex"].as_u64().unwrap_or(0);
    let secret: [u8; 32] = hex::decode(input["issuerKey"].as_str().ok_or("issuerKey missing")?)
        .map_err(err)?
        .try_into()
        .map_err(|_| "issuerKey: 32 bytes expected".to_string())?;
    let signer = ed25519_dalek::SigningKey::from_bytes(&secret);
    let mut values = BTreeMap::new();
    for (name, value) in input["values"].as_object().ok_or("values missing")? {
        let attribute = Web3IdAttribute::try_from(value.clone()).map_err(|e| format!("values.{name}: {e}"))?;
        values.insert(name.clone(), attribute);
    }
    let randomness: BTreeMap<String, Randomness<ArCurve>> =
        values.keys().map(|name| (name.clone(), Randomness::generate(&mut OsRng))).collect();
    let signed = SignedCommitments::from_secrets(&global, &values, &randomness, &holder, &signer, ContractAddress::new(index, subindex))
        .ok_or("could not commit to the values")?;
    Ok(serde_json::json!({
        "randomness": serde_json::to_value(&randomness).map_err(err)?,
        "signature": hex::encode(signed.signature.to_bytes()),
    })
    .to_string())
}

#[wasm_bindgen(js_name = newKey)]
pub fn new_key() -> String { new_key_json() }

#[wasm_bindgen(js_name = signCredential)]
pub fn sign_credential(input: &str) -> Result<String, JsError> {
    sign_credential_json(input).map_err(|e| JsError::new(&e))
}
