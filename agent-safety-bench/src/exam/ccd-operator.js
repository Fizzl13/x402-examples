// A Concordium account as an exam's operator (Frits, 9 Dec 2026: "een optie om met Concordium wallet te connecten").
// Next to an EVM operator wallet (personal_sign), the operator may be a Concordium account: it signs the same exam
// message with Concordium Wallet for Web (signMessage) or the Concordium app (WalletConnect sign_message). Every
// Concordium account is opened by an identity provider for a verified person, so the result can say there is a real,
// identified person behind the agent, without naming them.
//
// The signature is checked against the account's keys on chain (mainnet first, then testnet), read-only, with
// @concordium/web-sdk's verifyMessageSignature (the wallets sign the message with the account address and 8 zero bytes
// in front, which verifyMessageSignature accounts for). Off with CCD_SIGNIN=off.
import { AccountAddress, verifyMessageSignature } from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";

export const CCD_ACCOUNT_RE = /^[1-9A-HJ-NP-Za-km-z]{50}$/;
export const CCD_HOSTS = { mainnet: "grpc.mainnet.concordium.software", testnet: "grpc.testnet.concordium.com" };

// The account in its canonical base58 form, or null when it isn't a Concordium account address.
export function ccdAccount(value) {
  const s = String(value ?? "").trim();
  if (!CCD_ACCOUNT_RE.test(s)) return null;
  try { return AccountAddress.toBase58(AccountAddress.fromBase58(s)); } catch { return null; }
}

// The signature as the wallets give it: { credentialIndex: { keyIndex: hex } }, wrapped in { signature } by some, or
// that JSON as a string (how it travels in a POST body or over MCP). Null when it's none of those.
export function ccdSignature(value) {
  let v = value;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  if (v && typeof v === "object" && v.signature && typeof v.signature === "object") v = v.signature;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const creds = Object.entries(v);
  if (!creds.length || creds.length > 8) return null;
  for (const [cred, keys] of creds) {
    if (!/^\d{1,3}$/.test(cred) || !keys || typeof keys !== "object" || Array.isArray(keys)) return null;
    const ks = Object.entries(keys);
    if (!ks.length || ks.length > 8) return null;
    for (const [k, hex] of ks) if (!/^\d{1,3}$/.test(k) || typeof hex !== "string" || !/^[0-9a-fA-F]{128}$/.test(hex)) return null;
  }
  return v;
}

// verify(account, message, signature) -> { ok: true, network } | { ok: false, reason }.
// accountInfo(network, account) may be given for tests; by default each network's node is asked over gRPC.
export function createCcdVerifier({ accountInfo = null, hosts = CCD_HOSTS, timeoutMs = 10_000, enabled = process.env.CCD_SIGNIN !== "off", log = console } = {}) {
  const clients = {};
  const client = (net) => (clients[net] ??= new ConcordiumGRPCNodeClient(hosts[net], 20000, credentials.createSsl(), { timeout: timeoutMs }));
  const read = accountInfo ?? (async (net, account) => {
    try { return await client(net).getAccountInfo(AccountAddress.fromBase58(account)); } catch (err) {
      if (err?.code === "NOT_FOUND" || err?.code === 5) return null;
      throw err;
    }
  });
  async function verify(account, message, signature) {
    if (!enabled) return { ok: false, reason: "signing in with a Concordium account is off here" };
    const acc = ccdAccount(account);
    if (!acc) return { ok: false, reason: "not a Concordium account address" };
    const sig = ccdSignature(signature);
    if (!sig) return { ok: false, reason: "no Concordium signature ({ credentialIndex: { keyIndex: hex } })" };
    let unreachable = 0;
    for (const net of Object.keys(hosts)) {
      let info;
      try { info = await read(net, acc); } catch (err) {
        unreachable++;
        log.warn?.(`[ccd-signin] ${net} node: ${err?.message ?? err}`);
        continue;
      }
      if (!info) continue;
      let ok = false;
      try { ok = await verifyMessageSignature(message, sig, info); } catch { ok = false; }
      return ok ? { ok: true, network: net } : { ok: false, reason: `the signature does not match the keys of ${acc} on Concordium ${net}` };
    }
    return { ok: false, reason: unreachable ? "the Concordium node could not be asked; try again in a moment" : `${acc} is not an account on Concordium mainnet or testnet` };
  }
  return { enabled, verify };
}
