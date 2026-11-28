// The Concordium web SDK pieces the approve page needs, as a global, served from this server (CSP: script-src 'self')
// and loaded only when the owner pays on Concordium: turn the facilitator's sponsored transaction (JSON) back into
// the object the Concordium Browser Wallet's sendSponsoredTransaction takes, read the transfer in it before the wallet
// shows it, build the statements of a buyer proof when the seller asks for one, and write the transaction the way the
// Concordium wallet app on a phone takes it over WalletConnect (forPhone, phone.js). The owner's own Concordium badge for an agent
// (/concordium-agent): the pieces sendTransaction takes for a contract update (register, setAgentURI in Concordium's
// Agent Registry), and Buffer for the module schema sendSponsoredTransaction takes with a sponsored contract update.
// Rebuild with `npm ci && npm run build` in this folder after a version bump.
import { AccountAddress, Transaction, Web3StatementBuilder, AccountTransactionV1, Payload, serializeAccountTransactionSignature, AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Energy } from "@concordium/web-sdk";
import { parseTokenUpdatePayload } from "@concordium/web-sdk/plt";
import { Buffer } from "buffer";
import { forPhone } from "./phone.js";
const sdk = { Transaction, AccountTransactionV1, Payload, serializeAccountTransactionSignature };
window.ConcordiumSdk = { AccountAddress, Transaction, Web3StatementBuilder, parseTokenUpdatePayload, forPhone: (tx) => forPhone(sdk, tx), AccountTransactionType, CcdAmount, ContractAddress, ReceiveName, Energy, Buffer };
