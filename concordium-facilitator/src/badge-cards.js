// Agent Cards of the Agent Wallet's own-badge test on testnet (26 Nov 2026), served again byte for byte.
//
// The preview that ran /try/badge hosted these cards at <this host>/a/<id>/agent-card.json from memory; when this host
// became the mainnet facilitator the cards went away and Concordium's check_badge called the agents' badges invalid
// (card 404, hash mismatch). The card bytes are deterministic: they were rebuilt with Concordium's own registry tools
// (build_agent_card with the preview's inputs, then build_agent_badge) and their SHA-256 equals the metadata_hash the
// registry holds on chain, so the badges check again exactly as they did on 26 Nov. A file is served only when its
// SHA-256 is the one listed here (the hash on chain), never anything else.
import crypto from 'node:crypto';
import fs from 'node:fs';

// id -> the metadata_hash on chain (testnet CIS-8004 <12802,0>).
export const BADGE_CARDS = {
  '5jPVocboGQncDbpE': 'c7d8f13ea3745366511c3a669c4cc14e6fc380eb0db1a986eae99af23feca398', // agent #1516
  // agent #1518 (the free route): its 26 Nov card can't be rebuilt (the name typed then is unknown), so this is a new
  // card from the same registry tools (name "Fizzl preview agent (free route)"), at the same URL. It checks once the
  // owner (3acK…aWeZ) pins this hash with setAgentURI; until then the chain still holds 0d5a2848….
  'fy2YzocvUqxSOm1M': '9b298bb003f4b12d3ef9a96b149919b62e5a787313c84198209d39f198d4aed0', // agent #1518
};

export function loadBadgeCards(dir = new URL('../badge-cards/', import.meta.url), list = BADGE_CARDS) {
  const cards = new Map();
  for (const [id, hash] of Object.entries(list)) {
    let bytes;
    try { bytes = fs.readFileSync(new URL(`${id}.json`, dir)); } catch { continue; }
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== hash) { console.warn(`[badge-cards] ${id}: bytes don't match the hash on chain; not served`); continue; }
    cards.set(id, bytes);
  }
  return cards;
}

export const BADGE_CARD_PATH = /^\/a\/([A-Za-z0-9_-]{16})\/agent-card\.json$/;
