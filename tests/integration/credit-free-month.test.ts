/**
 * Free month from credits (Business.creditAccessUntil, src/lib/referralCredits.ts):
 * opens a workspace with no paid plan until the date, never past a payment
 * hold, and runs out on its own. Pure, fixed clock.
 * Run: node --experimental-strip-types --test tests/integration/credit-free-month.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  creditAccessActive,
  workspaceHasPlanAccess,
  workspaceAccessState,
  planAccessWorkspaceFilter,
  limitsPlanFor,
} from '../../src/lib/billing/entitlements.ts';
import { isWorkspaceUnlocked } from '../../src/lib/workspaceAccess.ts';
import { creditBalance } from '../../src/lib/referralCredits.ts';

const NOW = new Date('2026-12-10T10:00:00.000Z');
const LATER = new Date('2027-01-10T10:00:00.000Z');
const EARLIER = new Date('2026-12-01T10:00:00.000Z');
const NEW_WS = new Date('2026-11-01T00:00:00.000Z'); // after per-workspace billing

test('a running free month opens a never-paid workspace', () => {
  const ws = { subscriptionStatus: 'trialing', creditAccessUntil: LATER };
  assert.equal(creditAccessActive(ws, NOW), true);
  assert.equal(workspaceHasPlanAccess(ws, NOW), true);
  assert.equal(workspaceAccessState(ws, NOW).mode, 'full');
  assert.equal(isWorkspaceUnlocked({ ...ws, businessCreatedAt: NEW_WS, now: NOW }), true);
});

test('it runs out on its own date', () => {
  const ws = { subscriptionStatus: 'trialing', creditAccessUntil: EARLIER };
  assert.equal(creditAccessActive(ws, NOW), false);
  assert.equal(workspaceHasPlanAccess(ws, NOW), false);
  assert.equal(workspaceAccessState(ws, NOW).mode, 'none');
  assert.equal(isWorkspaceUnlocked({ ...ws, businessCreatedAt: NEW_WS, now: NOW }), false);
});

test('a cancelled ex-customer can use a free month too', () => {
  assert.equal(isWorkspaceUnlocked({ subscriptionStatus: 'canceled', creditAccessUntil: LATER, businessCreatedAt: NEW_WS, now: NOW }), true);
});

test('a payment hold always wins over a free month', () => {
  const ws = { subscriptionStatus: 'active', paymentAccessHold: true, creditAccessUntil: LATER };
  assert.equal(creditAccessActive(ws, NOW), false);
  assert.equal(workspaceHasPlanAccess(ws, NOW), false);
  assert.equal(workspaceAccessState(ws, NOW).mode, 'held');
});

test('no free month: nothing changes for existing rules', () => {
  assert.equal(workspaceHasPlanAccess({ subscriptionStatus: 'active' }, NOW), true);
  assert.equal(workspaceHasPlanAccess({ subscriptionStatus: 'trialing' }, NOW), false);
  assert.equal(workspaceHasPlanAccess({ subscriptionStatus: 'past_due', paymentGraceEndsAt: EARLIER }, NOW), false);
});

test('background jobs see free-month workspaces (cron filter)', () => {
  const f: any = planAccessWorkspaceFilter(NOW);
  assert.ok(f.$or.some((c: any) => c.creditAccessUntil?.$gt?.getTime() === NOW.getTime() && c.paymentAccessHold?.$ne === true));
});

test('usage limits: free month gets the paid plan limits', () => {
  assert.equal(limitsPlanFor('Free', null, NOW, true), 'Pro');
  assert.equal(limitsPlanFor('Free', null, NOW, false), 'Free');
  assert.equal(limitsPlanFor('Free', null, NOW), 'Free');
});

test('balance counts earned, added and used months; pending never counts', () => {
  assert.equal(
    creditBalance([
      { status: 'earned', months: 1 }, // referral paid
      { status: 'pending', months: 0 }, // referral joined only
      { status: 'earned', months: 2 }, // admin added
      { status: 'earned', months: -1 }, // used
      { status: 'void', months: 5 },
    ]),
    2
  );
});
