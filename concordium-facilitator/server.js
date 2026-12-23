// Concordium x402 facilitator (testnet first). Environment:
//   SPONSOR_ADDRESS   the facilitator's Concordium account (pays the fees as sponsor)
//   SPONSOR_KEY       its Ed25519 signing key, hex (set by the owner in Render; never logged)
//   CONCORDIUM_NETWORK  ccd:4221332d34e1694168c2a0c0b3fd0f27 (testnet, default) or the mainnet id
//   CONCORDIUM_NODE   gRPC host (default grpc.testnet.concordium.com), CONCORDIUM_PORT (default 20000)
//   SELLERS           optional: comma-separated payTo accounts it sponsors; empty = any seller
//   DAILY_LIMIT       optional: settlements per day (default 500)
//   FEE_CREDIT        optional: on = sellers not on SELLERS pay their own fees after FEE_CREDIT_FREE_PER_DAY (default 3)
//   BUYER_DAILY_LIMIT optional: sponsored payments per buyer account a day (default 10; 0 = no limit)
//   IDENTITY          off | report (default: who the seller is, in the verify/settle answers) | agent (sponsor only
//                     sellers paid at the wallet of a registered Concordium agent for that endpoint) | proof (sponsor
//                     only sellers serving a verified zero-knowledge proof about the person behind their payTo)
//   BUYER_PROOF       on (default: sellers may ask the buyer for a zero-knowledge proof about the person behind the
//                     paying account, extra.buyerProof, and this facilitator checks it before sponsoring; and
//                     POST /buyer-proof/check for sellers paid on other networks) | off
//   MANDATE_PAGE      on (default: GET /mandate, the owner's page to give an agent a mandate and revoke it) | off
//   WALLETCONNECT_PROJECT_ID  optional: a Reown project id; /mandate then also revokes from the Concordium app on a phone
//   EXAM_REGISTRY_TESTNET, EXAM_REGISTRY_MAINNET  optional, "index,subindex": Fizzl's exam credential registry on that
//                     network (made once on GET /exam-credential). Set: agents that passed exam.fizzl.eu may ask for a
//                     credential there, Frits issues each one in his wallet (src/exam-credential.js). Needs MANDATE_PAGE
//   EXAM_CREDENTIAL_FILE  optional: a JSON file (on a mounted volume) keeping requests and issued credentials across
//                     restarts until the agent picks them up. Unset: memory only
//   EXAM_AUTO_ACCOUNT_TESTNET, EXAM_AUTO_ACCOUNT_KEY_TESTNET (and _MAINNET)  optional: the exam issuer account and its
//                     signing key (hex). Set: exam credentials are issued automatically on that network, from the
//                     registry EXAM_AUTO_REGISTRY_<NET> ("index,subindex", made on /exam-credential with this account as
//                     its issuer); EXAM_AUTO_PER_DAY a day at most (default 10). Frits gets a message with a revoke link
//                     for each (src/exam-auto.js)
//   OWNER_REPORT_KEY  optional: the Fizzl wallet server's key for its owner report, so Frits gets a Telegram message for
//                     each exam credential request (OWNER_REPORT_URL, default https://wallet.fizzl.eu/hooks/owner-report)
//   MANDATE           on (default: an agent may pay from its own account with its owner's Web3 ID mandate, extension
//                     concordium-agent-mandate, checked at /prepare and at /settle; see src/mandate.js) | off
//   APPROVAL          on (default: or with its owner's approval of that one payment, an Agent OS DecisionReceipt v1
//                     signed by the owner's Concordium account, extension agent-os-decision-receipt; src/approval.js) | off
//   SPONSOR_FIRST     on (default: POST /prepare signs the transfer as sponsor first, for wallets that send a sponsored
//                     transaction themselves; see src/sponsor-first.js) | off
//   CANONICAL_URL     optional: this service's own https address; browsers on its *.up.railway.app name go there
//   SECURITY_HEADERS  'off' drops the security headers (on by default)
//   PUBLIC_URL        optional: this service's https URL, named in /supported as kinds[].extra.prepare
//   OPERATOR_NAME, OPERATOR_CONTACT, OPERATOR_TERMS_URL  optional: who runs this facilitator, in /supported's `operator`
//                     block (defaults: Fizzl, frits@fizzl.eu, fizzl.eu/terms); OPERATOR=off leaves the block out
//   DEMO_PAY_TO       testnet only: the demo seller's payTo (default agent #993's wallet), or off
//   JUDGE_BUYER_ADDRESS, JUDGE_BUYER_KEY  testnet only: a test account of this service's own that pays the demo seller
//                     in the judge's run (GET /judge, src/judge.js); both unset: no judge page
//   WALLET_PROXY      optional: Concordium wallet proxy for the payment history on the page (default per network)
//   CHECKOUT_SECRET   optional, 16+ characters: turns on Fizzl Checkout (GET /checkout, pay links /c/<id>; checkout/):
//                     the key its pay links are signed with, so a buyer can't change a price. Changing it ends every
//                     link made before. Unset: no checkout. CHECKOUT=off turns it off while the secret stays set
//   REFUND_ACCOUNT, REFUND_KEY, REFUND_SECRET  optional, all three: POST /refund/send (src/refund-send.js). A seller paid
//                     into REFUND_ACCOUNT (an account kept for this; its key, hex, lives only here) that could not deliver
//                     asks, with "authorization: Bearer <REFUND_SECRET>" (24+ characters), to send a CCD payment back.
//                     REFUND_MAX_CCD (default 50) per refund, REFUND_PER_DAY (default 10). Unset: no refunds sent here
//   DELIVERY_PROOFS   GET /delivery/:tx (src/delivery.js): the proof service it asks (default on mainnet
//                     https://buy.fizzl.eu/v1/delivery-proof, none on testnet), or off
//   DELIVERY_PAY_TO   the accounts whose payments have delivery records (default on mainnet: Fizzl Pay's CCD account)
//   PORT              HTTP port (default 10000)
import { buildBasicAccountSigner } from '@concordium/web-sdk';
import { createApp } from './src/app.js';
import { createNode } from './src/node.js';
import { createFeeCredit } from './src/fees.js';
import { createPayToCheck } from './src/payto.js';
import { createHistory, createStatement } from './src/history.js';
import { createExplorer, whoIs } from './src/explorer.js';
import { createIdentity } from './src/identity.js';
import { createBuyerProofCheck, createCrossNetworkBuyerVerifier, createProofMemory } from './src/proof.js';
import { createDayTotal, createExamLookup, createMandateCheck } from './src/mandate.js';
import { createApprovalCheck } from './src/approval.js';
import { withMandatePage } from './mandate/routes.js';
import { acceptedFromEnv, createOwnerReport, registriesFromEnv, withExamCredentials } from './exam-credential/routes.js';
import { autoConfigFromEnv, createAutoIssuer } from './src/exam-auto.js';
import { parseRegistry } from './src/exam-credential.js';
import { withCheckout } from './checkout/routes.js';
import { refundConfig } from './src/refund-send.js';
import { createDeliveryLookup, deliveryConfig } from './src/delivery.js';
import { createStats, statsAccounts } from './src/stats.js';
import { readFileSync } from 'node:fs';
import { loadBadgeCards } from './src/badge-cards.js';
import { withWebGuard } from './src/web-guard.js';
import { withGzip } from './src/gzip.js';

const env = process.env;
const network = env.CONCORDIUM_NETWORK?.trim() || 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const sponsor = env.SPONSOR_ADDRESS?.trim();
const key = env.SPONSOR_KEY?.trim();
if (!sponsor || !/^[0-9a-fA-F]{64}$/.test(key ?? '')) {
  console.error('Set SPONSOR_ADDRESS and SPONSOR_KEY (64 hex characters) first.');
  process.exit(1);
}
const node = createNode({ host: env.CONCORDIUM_NODE?.trim() || undefined, port: env.CONCORDIUM_PORT || 20000 });
const identity = createIdentity({ network, node });
const proofMemory = env.BUYER_PROOF?.trim() === 'off' || env.PROOF_MEMORY?.trim() === 'off' ? null
  : createProofMemory({ path: env.PROOF_MEMORY_FILE?.trim() || null, days: Math.min(90, Math.max(1, Number(env.PROOF_MEMORY_DAYS || 30) || 30)) });
// Fizzl's own accounts (GET /stats and the transactions page): named accounts, agents, own payers.
const STATS_NAMED = statsAccounts(env.STATS_ACCOUNTS ?? (network.endsWith('acb') ? 'Fizzl (paid into)=45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J,Fizzl Pay (paid into; sends refunds)=3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG' : ''));
const STATS_OWN = (env.STATS_OWN_ACCOUNTS ?? (network.endsWith('acb') ? '4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq,45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J,3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G,3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG' : '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ')).split(',').map((s) => s.trim()).filter(Boolean);
const STATS_AGENTS = statsAccounts(env.STATS_AGENTS ?? (network.endsWith('acb') ? 'procurement agent=3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G' : ''));
const app = createApp({
  badgeCards: loadBadgeCards(),
  network, sponsor, node,
  sponsorSigner: buildBasicAccountSigner(key),
  sellers: (env.SELLERS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  dailyLimit: Number(env.DAILY_LIMIT || 500),
  buyerDailyLimit: Number(env.BUYER_DAILY_LIMIT ?? 10) > 0 ? Number(env.BUYER_DAILY_LIMIT ?? 10) : null,
  history: createHistory({ network, sponsor, url: env.WALLET_PROXY?.trim() || undefined }),
  explorer: createExplorer({ network, sponsor, url: env.WALLET_PROXY?.trim() || undefined, who: whoIs({ sponsor, accounts: STATS_NAMED, agents: STATS_AGENTS, own: STATS_OWN, ownName: network.endsWith('acb') ? 'Fizzl (own account)' : 'Fizzl test buyer' }) }),
  identity,
  statement: createStatement({ network, sponsor, url: env.WALLET_PROXY?.trim() || undefined, identity }),
  identityMode: ['off', 'report', 'agent', 'proof'].includes(env.IDENTITY?.trim()) ? env.IDENTITY.trim() : 'report',
  // PROOF_MEMORY (default on): a buyer who ticks "remember" pays next time with the payment approval only, on any
  // device; PROOF_MEMORY_DAYS (default 30); PROOF_MEMORY_FILE: a JSON file on a mounted volume to keep it across deploys.
  buyerProof: env.BUYER_PROOF?.trim() === 'off' ? null : createBuyerProofCheck({ network, node, memory: proofMemory }),
  crossBuyerProof: env.BUYER_PROOF?.trim() === 'off' ? null : createCrossNetworkBuyerVerifier({ network, node }),
  sponsorFirst: env.SPONSOR_FIRST?.trim() !== 'off',
  // REFUND_ACCOUNT, REFUND_KEY, REFUND_SECRET (all three, or off): POST /refund/send (src/refund-send.js).
  refund: refundConfig(env),
  // GET /stats: this facilitator's numbers from the chain (src/stats.js). STATS_ACCOUNTS ("role=address,…") are the
  // accounts whose CCD balance is shown next to the sponsor's; STATS_OWN_ACCOUNTS are Fizzl's own payers (counted apart).
  // On testnet Fizzl's own payer is the test buyer 3acK… (daily attack runs, /judge, release checks).
  // Since 1 Dec 2026 Fizzl Pay's CCD is paid into its refund account 3h5F… (FIZZL_PAY_CCD_PAY_TO); its refunds are
  // sponsored transfers from that account, so it is one of our own payers too (a refund is never an outside payment).
  stats: env.STATS?.trim() === 'off' ? null : createStats({
    network, sponsor, url: env.WALLET_PROXY?.trim() || undefined,
    accounts: STATS_NAMED,
    own: STATS_OWN,
    // STATS_AGENTS ("role=address,…"): agents that buy on their own under a mandate; the page lists their purchases.
    agents: STATS_AGENTS,
  }),
  // The agent's mandate (src/mandate.js): its owner's limits and kill switch, checked on chain; today's spending read
  // from the wallet proxy.
  ...(env.MANDATE?.trim() === 'off' ? {} : {
    mandate: createMandateCheck({ network, node, ownerProof: createBuyerProofCheck({ network, node }), exam: createExamLookup() }),
    dayTotal: createDayTotal({ network, url: env.WALLET_PROXY?.trim() || undefined }),
  }),
  // An owner's approval of one payment, an Agent OS DecisionReceipt v1 signed by the owner's Concordium account
  // (src/approval.js), as an alternative to a mandate.
  ...(env.APPROVAL?.trim() === 'off' ? {} : { approval: createApprovalCheck({ network, node, ownerProof: createBuyerProofCheck({ network, node }) }) }),
  // FEE_CREDIT=on: sellers not on SELLERS may use this facilitator too: FEE_CREDIT_FREE_PER_DAY (default 3) sponsored
  // payments a day free, after that from CCD they deposited with the sponsor (src/fees.js; GET /fees?payTo=).
  feeCredit: env.FEE_CREDIT?.trim() === 'on' ? createFeeCredit({ network, sponsor, url: env.WALLET_PROXY?.trim() || undefined, freePerDay: Math.max(0, Number(env.FEE_CREDIT_FREE_PER_DAY ?? 3) || 0) }) : null,
  // GET /payto?payTo=: can a seller's payTo be paid in each token here (allow and deny lists; src/payto.js).
  payToCheck: createPayToCheck({ node }),
  publicUrl: /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(env.PUBLIC_URL?.trim() ?? '') ? env.PUBLIC_URL.trim() : null,
  // Who runs this facilitator, in GET /supported (`operator`), with its transactions pages and sponsorship limits.
  operator: env.OPERATOR?.trim() === 'off' ? null : {
    name: env.OPERATOR_NAME?.trim() || 'Fizzl',
    contact: env.OPERATOR_CONTACT?.trim() || 'frits@fizzl.eu',
    termsUrl: /^https:\/\//.test(env.OPERATOR_TERMS_URL?.trim() ?? '') ? env.OPERATOR_TERMS_URL.trim() : 'https://fizzl.eu/terms/',
  },
  // GET /delivery/:tx, a delivery link in /transactions.json and delivery in /supported (src/delivery.js): Fizzl Pay's
  // proof of what it delivered for a CCD payment settled here. DELIVERY_PROOFS (default on mainnet: buy.fizzl.eu's
  // proof service; off), DELIVERY_PAY_TO (default on mainnet: Fizzl Pay's CCD account 3h5F…).
  delivery: (() => { const c = deliveryConfig(env, network); return c ? createDeliveryLookup(c) : null; })(),
  // The demo seller: paid at DEMO_PAY_TO (testnet agent #993's wallet), its card pinned in the Agent Registry.
  demo: env.DEMO_PAY_TO?.trim() !== 'off' && network.endsWith('0c0b3fd0f27') ? {
    payTo: env.DEMO_PAY_TO?.trim() || '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3',
    card: readFileSync(new URL('./demo/agent-card.json', import.meta.url)), // bytes, as pinned
    // The owner's zero-knowledge proof (18 or older, EU resident), made with x402 Doctor's /concordium-proof.html.
    proof: readFileSync(new URL('./demo/concordium-proof.json', import.meta.url)),
  } : null,
  // The judge's run: testnet, with the demo seller, paid from a test account this service holds the key of.
  judge: network.endsWith('0c0b3fd0f27') && /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(env.JUDGE_BUYER_ADDRESS?.trim() ?? '') && /^[0-9a-fA-F]{64}$/.test(env.JUDGE_BUYER_KEY?.trim() ?? '')
    ? { buyer: env.JUDGE_BUYER_ADDRESS.trim(), signer: buildBasicAccountSigner(env.JUDGE_BUYER_KEY.trim()) }
    : null,
});
// GET /mandate: the owner gives their agent a mandate and pulls it back (mandate/routes.js); our own node for this
// network, the other made when first used. The phone kill switch is sponsored by this facilitator's sponsor, on its
// own network only. MANDATE_PAGE=off turns the page off.
if (env.MANDATE_PAGE?.trim() !== 'off') {
  const own = network.endsWith('0c0b3fd0f27') ? 'testnet' : 'mainnet';
  const made = { [own]: node };
  const host = { testnet: 'grpc.testnet.concordium.com', mainnet: 'grpc.mainnet.concordium.software' };
  const get = (n) => (made[n] ??= createNode({ host: host[n], port: 20000 }));
  withMandatePage(app, {
    nodes: { testnet: () => get('testnet'), mainnet: () => get('mainnet') },
    walletConnect: env.WALLETCONNECT_PROJECT_ID?.trim() || '',
    sponsors: { [own]: { address: sponsor, signer: buildBasicAccountSigner(key) } },
  });
  // GET /exam-credential: Fizzl's exam credentials (exam-credential/routes.js), on the mandate page's files and nodes.
  const publicBase = [env.PUBLIC_URL, env.CANONICAL_URL].map((v) => v?.trim()).find((v) => /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(v ?? '')) ?? null;
  // Automatic issuing per network where EXAM_AUTO_ACCOUNT_<NET> and its key are set (src/exam-auto.js).
  const autos = {};
  for (const [n, c] of Object.entries(autoConfigFromEnv(env, parseRegistry))) {
    try {
      autos[n] = await createAutoIssuer({ net: n, ...c, node: get(n) });
      console.log(`[exam-credential] ${n}: automatic issuing by ${c.account}${c.registry ? ` in <${c.registry.index},${c.registry.subindex}>` : ', no EXAM_AUTO_REGISTRY yet'}`);
    } catch (err) { console.warn(`[exam-credential] ${n}: automatic issuing off: ${err.message}`); }
  }
  withExamCredentials(app, {
    nodes: { testnet: () => get('testnet'), mainnet: () => get('mainnet') },
    registries: registriesFromEnv(env),
    accepted: acceptedFromEnv(env),
    autos,
    autoPerDay: Math.max(1, Math.min(100, Number(env.EXAM_AUTO_PER_DAY ?? 10) || 10)),
    publicUrl: publicBase,
    walletConnect: env.WALLETCONNECT_PROJECT_ID?.trim() || '',
    file: env.EXAM_CREDENTIAL_FILE?.trim() || null,
    notify: createOwnerReport({ key: env.OWNER_REPORT_KEY?.trim() || '', url: env.OWNER_REPORT_URL?.trim() || undefined }),
  });
}
// Fizzl Checkout (checkout/routes.js): pay links with Verify & Pay, on this facilitator's own network.
if (env.CHECKOUT?.trim() !== 'off' && (env.CHECKOUT_SECRET?.trim().length ?? 0) >= 16) {
  withCheckout(app, {
    network, sponsor, node, secret: env.CHECKOUT_SECRET.trim(), rememberDays: proofMemory?.days ?? null,
    publicUrl: /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/.test(env.PUBLIC_URL?.trim() ?? '') ? env.PUBLIC_URL.trim() : null,
    walletConnect: env.WALLETCONNECT_PROJECT_ID?.trim() || '',
    ...(env.WALLET_PROXY?.trim() ? { proxy: env.WALLET_PROXY.trim().replace(/\/+$/, '') } : {}),
  });
}
// Security headers on every response, and browsers on the platform's default address (*.up.railway.app) sent to
// CANONICAL_URL (e.g. https://checkout.fizzl.eu); programs and the pinned agent cards keep working there
// (src/web-guard.js). Last, so it covers /mandate and Checkout too. SECURITY_HEADERS=off drops the headers.
withGzip(app);
withWebGuard(app, { canonical: env.CANONICAL_URL?.trim() || null, headers: env.SECURITY_HEADERS?.trim() !== 'off' });
app.listen(Number(env.PORT || 10000), () => console.log(`[facilitator] ${network}, sponsor ${sponsor}, port ${env.PORT || 10000}`));
