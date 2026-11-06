// The Concordium web SDK pieces the approve page needs, as a global, served from this server (CSP: script-src 'self')
// and loaded only when the owner pays on Concordium: turn the facilitator's sponsored transaction (JSON) back into
// the object the Concordium Browser Wallet's sendSponsoredTransaction takes, read the transfer in it before the wallet
// shows it, and build the statements of a buyer proof when the seller asks for one.
// Rebuild with `npm ci && npm run build` in this folder after a version bump.
import { AccountAddress, Transaction, Web3StatementBuilder } from "@concordium/web-sdk";
import { parseTokenUpdatePayload } from "@concordium/web-sdk/plt";
window.ConcordiumSdk = { AccountAddress, Transaction, Web3StatementBuilder, parseTokenUpdatePayload };
