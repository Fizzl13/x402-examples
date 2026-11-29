// A local preview of Fizzl Checkout's pages with a stand-in chain (no node, no wallet, nothing paid):
//   node scripts/checkout-preview.mjs [port]
// The seller's page at /checkout, every account exists, a euro is 400 CCD. For looking at the pages only.
import { AccountAddress } from '@concordium/web-sdk';
import { createApp } from '../src/app.js';
import { withCheckout } from '../checkout/routes.js';

const network = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const sponsor = AccountAddress.fromBuffer(Buffer.alloc(32, 7)).address;
const node = { accountInfo: async () => ({ accountAmount: 0n }) };
const app = createApp({ network, sponsor, sponsorSigner: null, node, log: { info() {}, error() {} } });
const fetchImpl = async () => ({ ok: true, json: async () => ({ transactions: [] }) });
const port = Number(process.argv[2] || 8787);
withCheckout(app, { network, sponsor, node, secret: 'preview-only-secret-0123456789', rate: { rates: async () => [400_000_000] }, fetchImpl, publicUrl: `http://127.0.0.1:${port}` });
app.listen(port, '127.0.0.1', () => console.log(`preview: http://127.0.0.1:${port}/checkout`));
