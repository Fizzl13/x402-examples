import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BADGE_CARDS, BADGE_CARD_PATH, loadBadgeCards } from '../src/badge-cards.js';
import { createApp } from '../src/app.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('the shipped card of agent #1516 hashes to the metadata_hash on chain', () => {
  const cards = loadBadgeCards();
  const bytes = cards.get('5jPVocboGQncDbpE');
  assert.ok(bytes, 'card loaded');
  assert.equal(sha(bytes), BADGE_CARDS['5jPVocboGQncDbpE']);
  const card = JSON.parse(bytes);
  assert.equal(card.url, 'https://concordium-preview-mainnet-production.up.railway.app/a/5jPVocboGQncDbpE/agent-card.json');
});

test('a file whose hash differs from the one on chain is never served', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-'));
  fs.writeFileSync(path.join(dir, 'AAAAAAAAAAAAAAAA.json'), '{"changed":true}');
  const cards = loadBadgeCards(pathToFileURL(dir + '/'), { AAAAAAAAAAAAAAAA: 'f'.repeat(64) });
  assert.equal(cards.size, 0);
});

test('the path pattern takes only a 16-character card id', () => {
  assert.equal(BADGE_CARD_PATH.exec('/a/5jPVocboGQncDbpE/agent-card.json')?.[1], '5jPVocboGQncDbpE');
  assert.equal(BADGE_CARD_PATH.exec('/a/../agent-card.json'), null);
  assert.equal(BADGE_CARD_PATH.exec('/a/5jPVocboGQncDbpE/other.json'), null);
});

test('GET /a/<id>/agent-card.json serves the exact bytes; unknown ids stay 404', async () => {
  const badgeCards = loadBadgeCards();
  const srv = createApp({ network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27', sponsor: null, sponsorSigner: null, node: null, badgeCards, log: { info() {}, warn() {}, error() {} } });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const got = await fetch(`${base}/a/5jPVocboGQncDbpE/agent-card.json`);
    assert.equal(got.status, 200);
    assert.equal(sha(Buffer.from(await got.arrayBuffer())), BADGE_CARDS['5jPVocboGQncDbpE']);
    assert.equal(got.headers.get('access-control-allow-origin'), '*');
    const missing = await fetch(`${base}/a/fy2YzocvUqxSOm1M/agent-card.json`);
    assert.equal(missing.status, 404);
  } finally { await new Promise((r) => srv.close(r)); }
});
