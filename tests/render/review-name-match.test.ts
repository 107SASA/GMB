/**
 * A new Google review is credited to a review request only when the
 * reviewer's name matches the customer asked. Run: npx tsx --test tests/render/review-name-match.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sameCustomerName } from '../../src/services/lifecycle/monthly';

test('same customer by name', () => {
  assert.equal(sameCustomerName('Priya Sharma', 'priya sharma'), true);
  assert.equal(sameCustomerName('Priya Sharma', 'Priya S'), true);
  assert.equal(sameCustomerName('Priya', 'Priya Sharma'), true);
  assert.equal(sameCustomerName('Rahul Das', 'Rahul Sen'), false);
  assert.equal(sameCustomerName('Al', 'Al Khan'), false); // first name too short to trust alone
  assert.equal(sameCustomerName('', 'Priya'), false);
  assert.equal(sameCustomerName('Amit Kumar', 'Sumit Kumar'), false);
});
