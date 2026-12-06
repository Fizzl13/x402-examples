// The claims of fizzl.eu/concordium/proof/, copied from its proof.js (5 Dec 2026) so this check needs nothing from
// Fizzl at run time: each transaction hash, what the chain must show for it (expect), and the checks across a claim's
// transactions (cross). self-check.mjs reads every one from a Concordium node of your choice.
//
// expect: type (SIMPLE_TRANSFER, SIMPLE_TRANSFER_WITH_MEMO, UPDATE_SMART_CONTRACT_INSTANCE,
// INITIALIZE_SMART_CONTRACT_INSTANCE), from / notFrom / to (accounts), sponsored (a sponsor paid the fee), memo (the
// memo holds this prefix and a 64-hex fingerprint), contract (index), entry (receive name), init (init name),
// ownerFree (sponsored, so the owner paid no fee). badge, cis8 and agentId are read by the proof page only.

export const SELLER = '45R4vB9JnXDUkYVNBrQE8yyg6o2qH32g7fX5N7i9yWxHxnFP7J'; // Fizzl's mainnet account: seller, owner, registrant
export const BUYER = '4qqrSf3Ca8SnbsxGDQSVritpBULxGPPRzB6bVFB3KNzLkeoVoq'; // Fizzl's own test buyer (Frits's account in the Concordium app)
export const AGENT = '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G'; // the procurement agent's own account (agents #5695, #5696)
export const FIZZL_PAY = '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG'; // Fizzl Pay's account (paid into; sends refunds)
export const TESTNET_OWNER = '3HFbRLEGSVUsebprTBmTvpdbTkHg4ncutEYWf4EEaQfgQae9v3'; // Fizzl's testnet account (agent #1516's owner)
export const FREE_OWNER = '3acKWtGJQuFqoDgt16ghwvrcEVSQygj67fynVWaAKbmnEHaWeZ'; // Fizzl's second testnet account, the owner of agent #1518 (the free route)
export const MAINSMARKER = '4J2SFgeVrLHVqPkb3dczpYKP99wFMm7FDFp3fEPwXMff3ieLi2'; // MainsMarker, agent #990 (another team)
export const MAINSMARKER_SPONSOR = '3p6DTnSwRwczJL5JxmB89jveUFJq6x6npc1azREG7bzXvQiP6c'; // its independent facilitator's sponsor account

// Who the accounts are (the proof page's names).
export const NAMES = {
  [SELLER]: 'Fizzl (seller and owner)',
  [BUYER]: 'Fizzl\'s test buyer',
  '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ': 'Our sponsor',
  [AGENT]: 'The agent\'s own account',
  [FIZZL_PAY]: 'Fizzl Pay (pays sellers on Base; sends refunds)',
  [TESTNET_OWNER]: 'Fizzl\'s testnet account',
  [MAINSMARKER]: 'MainsMarker, agent #990 (another team\'s agent)',
  [MAINSMARKER_SPONSOR]: 'MainsMarker\'s own facilitator (its fee sponsor)',
  [FREE_OWNER]: 'Fizzl\'s second testnet account (owner of agents #1518, #1692 and #1698)',
  '4nkWEqH5534jL4LkSQAuL6zZdZugaU171DXqVvWB7uHbecuYS6': 'Our testnet sponsor',
};

export const short = (h, a = 8, b = 4) => (h && h.length > a + b + 1 ? `${h.slice(0, a)}…${h.slice(-b)}` : h || '');
export const ccd = (micro) => `${(Number(micro) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} CCD`;

const PAY = { type: 'SIMPLE_TRANSFER_WITH_MEMO', to: SELLER, sponsored: true };
export const CLAIMS = [
  {
    id: 'pay', net: 'mainnet', title: 'Real CCD, paid on mainnet, the fee paid by our sponsor',
    txs: [
      { h: 'c5984d956e46d7da4dbe10df7ec81055312f33db5fd8b9c15ef7ad9024649a5b', what: 'A real identity proof first, then paid (Concordium Wallet for Web)', expect: { ...PAY, memo: 'x402:' } },
      { h: '60d661e8538f564ed4743030176f16271b1e6b6797a924043d7ff51f84dac815', what: 'Paid from the Concordium app on an iPhone (WalletConnect)', expect: { ...PAY, from: BUYER, memo: 'x402:' } },
      { h: 'a75fee15808afc195a0cf4d448c57ce667f4b0c33dd2aeea0ee3800ecbd50a02', what: 'A provable receipt: the memo is the SHA-256 of the receipt, paid from the same iPhone', expect: { ...PAY, from: BUYER, memo: 'x402r:' } },
      { h: '73bab29fef8203036157f570e1d1c8a387be7463fc5dcf9924834f53f1392062', what: 'Fizzl Checkout (29 Nov): a zero-knowledge 18+ proof, then 1 CCD from the Concordium app on an iPhone. In this test Fizzl\'s main account was the buyer and the link paid our test account, so the two names are the other way round from the payments above', expect: { type: 'SIMPLE_TRANSFER_WITH_MEMO', from: SELLER, to: BUYER, toLabel: 'Paid to the account the pay link named (our test account, the seller in this test)', sponsored: true, memo: 'x402r:' } },
      { h: 'b0909b0f3e421e198b97b35e65ccdfe9152da678ad1570f129eaff3b4cc25770', what: 'After the release (28 Nov): x402 Doctor\'s fix bought for 20 CCD from the Fizzl Agent Wallet, approved on a phone', expect: { ...PAY, from: BUYER, memo: 'x402r:' } },
    ],
  },
  {
    id: 'refund', net: 'mainnet', summary: ['chain'], title: 'A refund, matched to its payment by the memo',
    txs: [
      { h: 'a5b1a6170e3e1ae01f9e8413ad2760ba2daac682e6a434697b4403b33a947ecf', what: 'The payment, with its receipt fingerprint (x402r:…)', expect: { ...PAY, memo: 'x402r:' } },
      { h: 'd402cd484c183f16bf761e62e643008847b115460092eeba3740e6eb3c78d052', what: 'The refund, with the same fingerprint (x402refund:…)', expect: { type: 'SIMPLE_TRANSFER_WITH_MEMO', from: SELLER, memo: 'x402refund:' } },
    ],
    cross: ([pay, ref]) => {
      const fp = (t, p) => { const m = new RegExp(`${p}([0-9a-f]{64})`).exec(t.memo || ''); return m ? m[1] : null; }; // the fingerprint, in an old memo or a readable line
      const a = fp(pay, 'x402r:'), b = fp(ref, 'x402refund:');
      return [
        [!!a && a === b, `Same receipt fingerprint in both memos (${(a || '?').slice(0, 12)}…)`],
        [ref.from === pay.to, 'The refund comes from the account that was paid'],
        [ref.to === pay.from, 'The refund goes back to the account that paid'],
        [ref.amount === pay.amount, `The full amount goes back (${ccd(pay.amount)})`],
        [Date.parse(ref.time) > Date.parse(pay.time), 'The refund comes after the payment'],
      ];
    },
  },
  {
    id: 'mandate', net: 'mainnet', summary: ['chain', 'sponsored'], title: 'An agent paid on its own, then its owner pulled the plug from a phone',
    txs: [
      { h: '5b52288e002f5b3b5473886f09c7820f254f6d481a7a792f86dbd617d82d3f1e', what: 'The owner\'s mandate registry is made on Concordium\'s credential_registry contract (<10110,0>), the owner named as its issuer; our sponsor sends it, since the Concordium iPhone app can\'t deploy a contract', expect: { type: 'INITIALIZE_SMART_CONTRACT_INSTANCE', init: 'init_credential_registry' } },
      { h: '18e75886808868e5027b3c332e62d8d7c1d0361ec618f0abc66ad766ea12b403', what: 'The owner writes the agent\'s mandate into it (at most 20 CCD a payment, 50 a day), approved in the Concordium app', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10110, entry: 'credential_registry.registerCredential' } },
      { h: '3fc860fd4e4d5fed2847f5565375103e3c5b8fe198104a76c022aaf3102a00f7', what: 'The agent pays from its own account, under its owner\'s mandate', expect: { ...PAY, memo: 'x402r:', notFrom: SELLER } },
      { h: '7f27f1e17a2f5dab3ec2dbbf7ccc940faa291722012b561ea242cb5c94879e85', what: 'The agent pays a second time, still under the mandate', expect: { ...PAY, memo: 'x402r:', notFrom: SELLER } },
      { h: 'b81efdbd186d614b7662d13c25717d731c32a319dc01953171ff786f1db567af', what: 'The owner revokes the mandate (the kill switch), approved in the Concordium app', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10110, entry: 'credential_registry.revokeCredentialIssuer' } },
    ],
    cross: ([init, reg, pay, pay2, rev]) => [
      [pay.from !== rev.from && pay2.from === pay.from, `The agent paid from its own account (${short(pay.from)}), not its owner's`],
      [Date.parse(init.time) < Date.parse(reg.time) && Date.parse(reg.time) < Date.parse(pay.time) && Date.parse(pay.time) < Date.parse(pay2.time) && Date.parse(pay2.time) < Date.parse(rev.time), 'In order on chain: registry made, mandate written, two payments, mandate revoked'],
      [Date.parse(rev.time) > Date.parse(pay2.time), `The revocation came ${Math.round((Date.parse(rev.time) - Date.parse(pay2.time)) / 60000)} minutes after the last payment`],
    ],
  },
  {
    id: 'procure', net: 'mainnet', summary: ['chain', 'sponsored'], title: 'An agent bought a service on its own, under a mandate',
    txs: [
      { h: '893ad031cdaf884011deee4a021bc28cc033cc12884039387112d0766ab24856', what: 'The owner writes the agent\'s mandate (at most 25 CCD a payment, 50 a day, until 31 Jan 2027) into the owner\'s registry on Concordium\'s credential_registry contract', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10114, entry: 'credential_registry.registerCredential', sponsored: true } },
      { h: '9d4d19e95f36e846b48ff9b6baac99ce0cda8f4da46eba2ac2917e20d95b33f2', what: 'The agent pays 20 CCD from its own account for the signal, through Fizzl Pay; no person approved it', expect: { ...PAY, memo: 'x402r:', from: '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G' } },
    ],
    cross: ([reg, pay]) => [
      [Date.parse(reg.time) < Date.parse(pay.time), 'In order on chain: the mandate was written before the agent paid'],
      [pay.from !== reg.from, `The agent paid from its own account (${short(pay.from)}), not its owner's`],
      [Number(pay.amount) <= 25e6, `Within the mandate: ${ccd(pay.amount)}, at most 25 CCD a payment`],
    ],
  },
  {
    id: 'registry', net: 'mainnet', summary: ['chain', 'contract'], title: 'The owner\'s mandate registry, made with Concordium\'s own contract',
    txs: [
      { h: 'a261e892e3816c6708c3db35cf76b7e6beda22df0f9e96dce6c5c9c951793e4b', what: 'The registry is made (Concordium Wallet for Web)', expect: { type: 'INITIALIZE_SMART_CONTRACT_INSTANCE', from: SELLER, init: 'init_credential_registry' } },
      { h: '3e03bde4f1dd212ea89f35c65ab90711e140c9b1f7fe70853e6fe91ad4d39a74', what: 'A mandate is written into it', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10109, entry: 'credential_registry.registerCredential' } },
      { h: 'c513cbe8f8eed8491b28618a052f648bc6d2ed5d51dc83395ca6f6fcce665f24', what: 'The kill switch from a phone (WalletConnect)', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10109, entry: 'credential_registry.revokeCredentialIssuer' } },
    ],
    cross: ([init, reg, rev]) => [
      [init.contract === reg.contract && reg.contract === rev.contract, `All three act on the same contract, <${init.contract},0>`],
      [Date.parse(init.time) < Date.parse(reg.time) && Date.parse(reg.time) < Date.parse(rev.time), 'In order: made, mandate written, revoked'],
    ],
  },
  {
    id: 'agent', net: 'mainnet', summary: ['chain', 'contract'], title: 'x402 Doctor is a registered agent in Concordium\'s Agent Registry',
    txs: [
      { h: 'e86da1f3f49daf1898a488b7f2532b00793b5990f3b6bc826f339959015234d6', what: 'Registered in the Agent Registry (CIS-8004)', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.register' } },
      { h: 'c900d51b95be9808466009462462558218f3468d17f536b4b0a57f5750b4ee00', what: 'Its Agent Card pinned (4 Nov)', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.setAgentURI' } },
      { h: 'dd44ccdd8ab64668bd6a7533577dbab0a38ecdb276772e863409d4c6d65e1a8e', what: 'Its Agent Card pinned again (18 Nov)', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.setAgentURI' } },
      { h: 'a4e17dbf944cfe857650951254724c3f07a5401c28803eadef517a374663ea52', what: 'Its Agent Card pinned again (3 Dec, now with A2A): the card served today, the one Concordium\'s badge check compares', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.setAgentURI' } },
      { h: '6ba997caf1691b4511d254cead6461f2fae5f011f93155315ae8758052ea4ae3', what: 'Its Base payout key bound (CIS-8)', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.setExternalReference' } },
    ],
    badge: true,
  },
  {
    id: 'stellar', net: 'mainnet', summary: ['chain', 'contract'], title: 'A Stellar key bound to the owner\'s Concordium account (CIS-8)',
    txs: [
      { h: '51eef89e3e697d8e3888b14af6aff3b371c532c2932d7e47f61ae30224613b00', what: 'The binding, sent from the owner\'s Concordium Wallet for Web', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10081, entry: 'CIS-8.registerExternalKey' } },
    ],
    cis8: { namespace: 'stellar:pubnet', key: 'b02544164c154537d90c672d519d3b71c6b3f65476f385996b7435c46aa28ad3', address: 'GCYCKRAWJQKUKN6ZBRTS2UM5HNY4NM7WKR3PHBMZNN2DLRDKUKFNGDVJ' },
  },
  {
    id: 'badge', net: 'testnet', summary: ['chain', 'contract', 'ownerFree'], title: 'An agent\'s own badge, made from a real Concordium wallet, also for free',
    txs: [
      { h: 'fc2c2e11dd24e990d2cac7a035426127da6603fe38011bd765b341e11d58ffab', what: 'Agent #1516 registered, the owner pays the fee', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: TESTNET_OWNER, contract: 12802, entry: 'CIS-8004.register' } },
      { h: 'f57b7b955e5192aab702dd725e3ef032b201bb34b2fcdf7a278bf6d6d99236b0', what: 'Its Agent Card pinned with the badge', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: TESTNET_OWNER, contract: 12802, entry: 'CIS-8004.setAgentURI' } },
      { h: '374f605462b6d451ab23bbc75184236b9390a8f9ed616e31c7be66e0a03ff85a', what: 'Agent #1518 registered, free for the owner', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: FREE_OWNER, contract: 12802, entry: 'CIS-8004.register', ownerFree: true } },
      { h: '06ecb5c07d1334284c0a8394d35ce5f8b59a57d6618e3d63e1d97a7ab5385693', what: 'Its Agent Card pinned with the badge, free for the owner', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: FREE_OWNER, contract: 12802, entry: 'CIS-8004.setAgentURI', ownerFree: true } },
    ],
    cross: ([r1, p1, r2, p2]) => [
      [Date.parse(r1.time) < Date.parse(p1.time) && Date.parse(r2.time) < Date.parse(p2.time), 'Each agent was registered before its card was pinned'],
      [r1.contract === r2.contract && p1.contract === p2.contract && r1.contract === p1.contract, `All four act on Concordium's testnet Agent Registry, <${r1.contract},0>`],
    ],
  },
  {
    id: 'kitbuy', net: 'mainnet', summary: ['chain', 'contract', 'sponsored'], title: 'On mainnet our agent found a seller outside Fizzl by itself and paid it in CCD, within the owner\'s pinned limit',
    txs: [
      { h: '59d1e7d1758c77e0e7c0ce1de5a5581fad417124174a7b82686b59d0f5b41e04', what: 'Agent #5696 registered by its owner in Concordium\'s Agent Registry', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.register' } },
      { h: 'ccb7897ed3a9307e7d61be44b82908902937c7dacf44d89748aee8b3c5f6058b', what: 'Its Agent Card pinned by hash, with the owner\'s spending rules in it', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.setAgentURI' } },
      { h: '21225a509aae23efdad4d82aaedf57683fb48e0cb31e02c33c0e1f7270acb0a5', what: 'The agent pays 20 CCD for a seller it found itself, through Fizzl Pay; signed by ccd-signer, the fee on our sponsor', expect: { type: 'SIMPLE_TRANSFER_WITH_MEMO', from: AGENT, to: FIZZL_PAY, toLabel: 'Paid to Fizzl Pay, which paid the seller on Base', sponsored: true, memo: 'x402r:' } },
    ],
    cross: ([reg, pin, pay]) => [
      [Date.parse(reg.time) < Date.parse(pin.time) && Date.parse(pin.time) < Date.parse(pay.time), 'In order on chain: registered, rules pinned, then the payment'],
      [Number(pay.amount) <= 30000000, `Within the pinned limit: ${ccd(pay.amount)}, at most 30 CCD a payment`],
    ],
    badge: 'Mf22phvvH5cEYsP691C2H', agentId: 5696,
  },
  {
    id: 'kitmain', net: 'mainnet', summary: ['chain', 'contract'], title: 'The same on mainnet, with real CCD: ccd-agent-kit paid within the owner\'s pinned limit; above it, nothing was signed',
    txs: [
      { h: '223db953b1f02a0c7be5efc395ab3e278a695ee43fae0775f82354c1245fa346', what: 'Agent #5695 registered by its owner in Concordium\'s Agent Registry', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.register' } },
      { h: '8256a54a0b9b08ce34eb623be6cbdd581367abf911dbbf7571f7ba5dd55692a9', what: 'Its Agent Card pinned by hash, with the owner\'s spending rules in it', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: SELLER, contract: 10082, entry: 'CIS-8004.setAgentURI' } },
      { h: 'e406bc469a619fccb4974e3cc1697def8e9503b5066b056c7b812337f182fa6c', what: 'The agent pays 0.001 CCD from its own account, signed by ccd-signer and submitted by ccd-chain-client', expect: { type: 'SIMPLE_TRANSFER', from: '3h7BKArA3F2ywwqaPTjifcbjNB7KijVyBJpQtLdMTLrqE1yq1G', to: SELLER, toLabel: 'Paid to the owner\'s account, the one payee the owner pinned' } },
    ],
    cross: ([reg, pin, pay]) => [
      [Date.parse(reg.time) < Date.parse(pin.time) && Date.parse(pin.time) < Date.parse(pay.time), 'In order on chain: registered, rules pinned, then the payment'],
      [Number(pay.amount) <= 10000, `Within the pinned limit: ${ccd(pay.amount)}, at most 0.01 CCD a payment`],
    ],
    badge: 'Mf22pgqSM47Jik9LCEXJi', agentId: 5695,
  },
  {
    id: 'kitfind', net: 'testnet', summary: ['chain', 'contract'], title: 'Our agent found another team\'s agent in Concordium\'s Agent Registry and paid it, within the owner\'s pinned limit',
    txs: [
      { h: '20776300f36ba3c02c7021f4c01d1d62740511edb83f538e1aa9f5b242401c09', what: 'Agent #1698 registered by its owner in Concordium\'s Agent Registry', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: FREE_OWNER, contract: 12802, entry: 'CIS-8004.register' } },
      { h: 'f48345fb9b045926ce14a90bf562f4a0f305b1590c1defa8981db73fada10f3d', what: 'Its Agent Card pinned by hash, with the owner\'s spending rules in it', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: FREE_OWNER, contract: 12802, entry: 'CIS-8004.setAgentURI' } },
      { h: 'd62c0656f6b372939d43eebd17a1ec6ace4759ed0a924c7d2dca01d9bca3ab92', what: 'The agent pays MainsMarker 0.5 CCD for a review: signed by ccd-signer, sponsored and submitted by MainsMarker\'s own facilitator', expect: { type: 'SIMPLE_TRANSFER', from: FREE_OWNER, to: MAINSMARKER, toLabel: 'Paid to MainsMarker (agent #990), another team\'s agent the buyer found in the registry' } },
    ],
    cross: ([reg, pin, pay]) => [
      [Date.parse(reg.time) < Date.parse(pin.time) && Date.parse(pin.time) < Date.parse(pay.time), 'In order on chain: registered, rules pinned, then the payment'],
      [Number(pay.amount) <= 1000000, `Within the pinned limit: ${ccd(pay.amount)}, at most 1 CCD a payment`],
      [pay.sponsor === MAINSMARKER_SPONSOR, 'The fee paid by MainsMarker\'s own facilitator (3p6D…), not by us or the buyer'],
    ],
    badge: 'JyP9WwjhEbHGSQoD13Voc', agentId: 1698,
  },
  {
    id: 'kit', net: 'testnet', summary: ['chain', 'contract'], title: 'Concordium\'s own ccd-agent-kit paid within the owner\'s pinned limit; above it, nothing was signed',
    txs: [
      { h: '11e43e6ec4295636bcf236a6965b0fcf03a06ee151a0f1fbee897c46eceaaaf9', what: 'Agent #1692 registered by its owner in Concordium\'s Agent Registry', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: FREE_OWNER, contract: 12802, entry: 'CIS-8004.register' } },
      { h: '6439b6a1750a43bc51847f6fa702c83460a64301909d047aba27d627bbfe3b20', what: 'Its Agent Card pinned by hash, with the owner\'s spending rules in it', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', from: FREE_OWNER, contract: 12802, entry: 'CIS-8004.setAgentURI' } },
      { h: 'f96cd3481e9ef2c6de7da3090a6593e502f77d130f95bef74892a972811e010a', what: 'The agent pays 0.001 CCD, signed by ccd-signer and submitted by ccd-chain-client', expect: { type: 'SIMPLE_TRANSFER', from: FREE_OWNER, to: TESTNET_OWNER, toLabel: 'Paid to the testnet demo seller, the one payee the owner pinned' } },
    ],
    cross: ([reg, pin, pay]) => [
      [Date.parse(reg.time) < Date.parse(pin.time) && Date.parse(pin.time) < Date.parse(pay.time), 'In order on chain: registered, rules pinned, then the payment'],
      [Number(pay.amount) <= 10000, `Within the pinned limit: ${ccd(pay.amount)}, at most 0.01 CCD a payment`],
    ],
    badge: 'JyP9WqAoeSHhTfNZRW9EL', agentId: 1692,
  },
  {
    id: 'testnet', net: 'testnet', collapsed: true, title: 'Also on testnet: the first steps, and another team\'s check',
    txs: [
      { h: '1b2edc98d09914df0df49a96ff3371cdd6edbdf4c9390ce5d9e522b093254c98', what: 'First sponsored x402 payment', expect: {} },
      { h: '9738ee11db6dd405502a774d3073269fefc5ff7775871d464dbe37f4e935d335', what: 'Buyer proof, then paid (real wallet, sponsor first)', expect: {} },
      { h: '49f6a9dbc78cf113d156e9718907381ecafe437ea890db10d3bfb7f362cdabe3', what: 'Paid with x402\'s own client (@x402/concordium 2.30.0, unmodified)', expect: {} },
      { h: 'cc82c764e3eccb457283caa8f547dceae46923550d3758646027cd4ab91758d8', what: 'A token with an allow-list (EUDemo), verified by another team: 10/10 checks', expect: {} },
      { h: 'f7957cba63e040c365e5e00a1fb1329d7b7df2cd89d137b48f57a326fc1b658d', what: 'The owner\'s mandate registry', expect: { type: 'INITIALIZE_SMART_CONTRACT_INSTANCE', init: 'init_credential_registry' } },
      { h: '05de39663b374bb768db8f98c1174f6c49b1e87f4e6c0be44402466ddb56954d', what: 'A mandate given: 20 CCD per payment, 50 per day', expect: {} },
      { h: '24fa20a9bca78e322dcd89b142d1c9958220517023813cacff08b4bd92bb6920', what: 'The kill switch: the owner revoked it', expect: { type: 'UPDATE_SMART_CONTRACT_INSTANCE', entry: 'credential_registry.revokeCredentialIssuer' } },
      { h: '41723b1cf206dc4eb0e230f861fa1afa5b214af08f16413fe9200008ea41d803', what: 'A new mandate for an agent account of its own', expect: {} },
      { h: 'c5cec1be8153c270fc91f4503de0f74c7d58a77f54c356413036d87e9077f4bf', what: 'The agent pays on its own with that mandate', expect: {} },
      { h: '2054996180359e6bc0caa95559e8eb4629f3914f8dcb3c3dd186c30f235920c5', what: 'Paid in VCHF, VNX\'s Swiss franc token, through a Fizzl Checkout pay link (6 Dec): 1 VCHF from a real Concordium wallet, the fee paid by our sponsor', expect: { sponsored: true } },
      { h: 'c3c0d174b6386cea5b9b6640787bf780d197851b07d57ccee7a4a171075ef930', what: 'VCHF again, after the memo change (6 Dec): the memo of a token payment now reads as text on the explorers, {"Fizzl Checkout":"payment","fee":"paid by Fizzl","receipt":"x402r:…"}, like a CCD payment\'s', expect: { sponsored: true } },
    ],
  },
];
