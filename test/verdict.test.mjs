import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STALE_BANNER, STALE_VERDICT, bannerText, verdictText } from '../src/verdict.js';

test('an unconfirmed answer is labelled a local check in the headline', () => {
  for (const state of ['local', 'silent', 'differs']) {
    assert.equal(verdictText('Valid', state), 'Gate open (local check only)');
    assert.match(verdictText('NotInPool', state), /\(local check only\)$/);
    assert.ok(bannerText(state).length > 0, state);
  }
  assert.match(bannerText('silent'), /No BNB Chain node answered.*not confirmed on chain/);
});

test('only a node-confirmed answer is plain, with no banner', () => {
  assert.equal(verdictText('Valid', 'confirmed'), 'Gate open');
  assert.equal(verdictText('AlreadyUsed', 'confirmed'), 'Gate shut: receipt already used');
  assert.equal(bannerText('confirmed'), '');
});

test('a stale result is cleared, not left standing for a new address', () => {
  assert.match(STALE_VERDICT, /Result cleared/);
  assert.ok(!STALE_VERDICT.includes('Gate open'));
  assert.match(STALE_BANNER, /previous address/);
});
