/**
 * WhatsApp account standing in plain words (lib/wa/standing.ts): Meta's limit
 * tiers, verification states and the verify link.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dailyLimitFromTier, formatDailyLimit, metaVerifyUrl, normaliseQuality, normaliseVerification } from '../../src/lib/wa/standing.ts';

test('Meta limit tiers become people per day', () => {
  assert.equal(dailyLimitFromTier('TIER_250'), 250);
  assert.equal(dailyLimitFromTier('tier_1k'), 1000);
  assert.equal(dailyLimitFromTier('TIER_100K'), 100000);
  assert.equal(dailyLimitFromTier('TIER_UNLIMITED'), null);
  assert.equal(dailyLimitFromTier('SOMETHING_NEW'), undefined);
  assert.equal(dailyLimitFromTier(undefined), undefined);
  assert.equal(formatDailyLimit(250), '250 people / day');
  assert.equal(formatDailyLimit(null), 'Unlimited');
});

test('verification and quality states are normalised', () => {
  assert.equal(normaliseVerification('verified'), 'verified');
  assert.equal(normaliseVerification('not_verified'), 'not_verified');
  assert.equal(normaliseVerification('pending_need_more_info'), 'pending');
  assert.equal(normaliseVerification('rejected'), 'rejected');
  assert.equal(normaliseVerification(undefined), 'unknown');
  assert.equal(normaliseQuality('green'), 'GREEN');
  assert.equal(normaliseQuality('UNKNOWN'), 'UNKNOWN');
});

test('the verify link opens the owner’s own portfolio, and only for a real id', () => {
  assert.equal(metaVerifyUrl('1541410280604230'), 'https://business.facebook.com/settings/security/?business_id=1541410280604230');
  assert.equal(metaVerifyUrl(null), null);
  assert.equal(metaVerifyUrl('abc"><script>'), null);
});
