// The statement parameters of a buyer proof (x402#4767, concordium-buyer-proof "Facts", spec head 19e9bde2) and the
// adult bound on every proof. Concordium ranges are lower <= value < upper; A(D) = the day after D, year minus 18,
// month and day kept (the SDK's addMinimumAge(18)), compared as YYYYMMDD strings. The demo seller's real proof
// (made in the wallet on 6 Nov 2026) carries upper 20081107 = A(20261106): the SDK rule is what wallets send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adultBound, factsOf } from '../src/proof.js';

const at = (day) => Date.parse(`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T12:00:00Z`);
const dob = (upper, lower = '18000101') => ({ type: 'AttributeInRange', attributeTag: 'dob', lower, upper });
const doc = (lower, upper = '99991231') => ({ type: 'AttributeInRange', attributeTag: 'idDocExpiresAt', lower, upper });
const inSet = (attributeTag, set) => ({ type: 'AttributeInSet', attributeTag, set });
const notIn = (attributeTag, set) => ({ type: 'AttributeNotInSet', attributeTag, set });
const EU = ['AT', 'BE', 'BG', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'HR']; // the SDK's order
const strict = { strict: true };

test('A(D): the same values as the vectors and the SDK, 29 February included', () => {
  assert.equal(adultBound('20261218'), '20081219');
  assert.equal(adultBound('20280228'), '20100229');
  assert.equal(adultBound('20280229'), '20100301');
  assert.equal(adultBound('20280301'), '20100302');
  assert.equal(adultBound('20260228'), '20080301');
  assert.equal(adultBound('20261106'), '20081107', 'the bound in the demo seller\'s real wallet proof');
  const real = JSON.parse(readFileSync(new URL('./fixtures/seller-proof-2026-11-06.json', import.meta.url), 'utf8'));
  const st = real.presentation.verifiableCredential[0].credentialSubject.statement;
  assert.deepEqual(factsOf(st, at('20261106'), strict), ['adult', 'eu-residence'], 'a wallet-made proof passes the strict rules on its day');
});

test('29 February: someone born on 1 March 2010 is not 18 yet (the old Date arithmetic let 20100302 through)', () => {
  const d = at('20280229');
  assert.deepEqual(factsOf([dob('20100302')], d), []);
  assert.deepEqual(factsOf([dob('20100301')], d), ['adult']);
  assert.deepEqual(factsOf([dob('20100301')], d, strict), ['adult']);
  assert.deepEqual(factsOf([dob('20100229')], at('20280228'), strict), ['adult']);
  assert.deepEqual(factsOf([dob('20100301')], at('20280228')), [], 'on 28 Feb 2028 the bound is 20100229');
});

test('strict adult: lower 18000101, A(D - 31 days) <= upper <= A(D)', () => {
  const d = at('20261218');
  assert.deepEqual(factsOf([dob('20081219')], d, strict), ['adult']);
  assert.deepEqual(factsOf([dob('20081118')], d, strict), ['adult'], 'made 31 days ago');
  assert.deepEqual(factsOf([dob('20081117')], d, strict), [], 'older than 31 days: says more than the fact');
  assert.deepEqual(factsOf([dob('20081117')], d), ['adult'], 'a seller\'s own proof keeps counting');
  assert.deepEqual(factsOf([dob('20081220')], d, strict), [], 'after A(D)');
  assert.deepEqual(factsOf([dob('20081219', '19000101')], d, strict), [], 'another lower bound');
  assert.deepEqual(factsOf([dob('20081219', '19000101')], d), ['adult']);
});

test('strict id-document-valid: upper 99991231, D <= lower <= D + 31 days', () => {
  assert.deepEqual(factsOf([doc('20261218')], at('20261218'), strict), ['id-document-valid']);
  assert.deepEqual(factsOf([doc('20270118')], at('20261218'), strict), ['id-document-valid']);
  assert.deepEqual(factsOf([doc('20270119')], at('20261218'), strict), [], 'a lower bound far ahead narrows the expiry date');
  assert.deepEqual(factsOf([doc('20280302')], at('20280131'), strict), ['id-document-valid'], 'February 2028 has 29 days');
  assert.deepEqual(factsOf([doc('20280303')], at('20280131'), strict), []);
  assert.deepEqual(factsOf([doc('20261218', '20301231')], at('20261218'), strict), [], 'another upper bound');
  assert.deepEqual(factsOf([doc('20261217')], at('20261218'), strict), [], 'expired before today');
});

test('strict sets: exactly the 27 EU member states, exactly CU, IR, KP (order and case free)', () => {
  const d = at('20261218');
  assert.deepEqual(factsOf([inSet('countryOfResidence', EU)], d, strict), ['eu-residence']);
  assert.deepEqual(factsOf([inSet('nationality', EU.map((c) => c.toLowerCase()).reverse())], d, strict), ['eu-nationality']);
  assert.deepEqual(factsOf([inSet('countryOfResidence', ['NL'])], d, strict), ['residence-in:NL'], 'another set is a fact of its own, never the EU one');
  assert.deepEqual(factsOf([inSet('countryOfResidence', ['NL'])], d), ['eu-residence'], 'a seller\'s own proof may narrow');
  assert.deepEqual(factsOf([inSet('countryOfResidence', [...EU, 'NO'])], d, strict), [`residence-in:${[...EU, 'NO'].sort()}`]);
  assert.deepEqual(factsOf([inSet('countryOfResidence', [...EU.slice(1), 'AT'])], d, strict), ['eu-residence'], 'a duplicate-free reorder');
  assert.deepEqual(factsOf([inSet('countryOfResidence', [...EU.slice(1), 'NL'])], d, strict), [`residence-in:${EU.slice(1).sort()}`], 'a duplicate in place of a member');
  assert.deepEqual(factsOf([inSet('nationality', ['NL'])], d, strict), ['nationality-in:NL'], 'nor is another set of nationalities the EU one');
  assert.deepEqual(factsOf([inSet('countryOfResidence', ['NL', 'EU'])], d, strict), [], 'EU is no country');
  const S = ['CU', 'IR', 'KP'];
  assert.deepEqual(factsOf([notIn('nationality', S), notIn('countryOfResidence', ['kp', 'cu', 'ir'])], d, strict), ['outside-embargo']);
  assert.deepEqual(factsOf([notIn('nationality', [...S, 'RU']), notIn('countryOfResidence', S)], d, strict), [], 'a longer list');
  assert.deepEqual(factsOf([notIn('nationality', [...S, 'RU']), notIn('countryOfResidence', S)], d), ['outside-embargo']);
});
