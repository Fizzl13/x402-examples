// The sponsored transaction in the form the Concordium wallet app on a phone takes over WalletConnect
// (sign_and_send_sponsored_transaction): the Java SDK's PartiallySignedSponsoredTransaction JSON, three hex strings
// (the sponsor's signatures, the V1 header with the sponsor in it, the payload). The app adds the sender's signature
// and sends it. Checked against the Java SDK's own test vector (test/connector-concordium-phone.test.mjs).
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function forPhone(sdk, tx) {
  if (tx?.version !== 1 || !tx.header?.sponsor || !tx.signatures?.sponsor) throw new Error("not a sponsored transaction signed by its sponsor");
  const pre = sdk.Transaction.preFinalized(tx);
  return {
    sponsorSignature: hex(sdk.serializeAccountTransactionSignature(tx.signatures.sponsor)),
    header: hex(sdk.AccountTransactionV1.serializeHeader(pre.header)),
    payload: hex(sdk.Payload.serialize(pre.payload)),
  };
}
