/**
 * WhatsApp Marketing package subscription: what each Razorpay event does.
 * Pure rules — no database, no Razorpay.
 * Run: node --experimental-strip-types --test tests/integration/wa-billing-rules.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideWaEvent, linesAfterWaPurchase, WA_RENEWAL_GRACE_DAYS } from '../../src/lib/wa/billingRules.ts';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-12-11T10:00:00Z');
const periodEnd = new Date('2027-01-11T10:00:00Z');
const ev = (type: string, subscriptionId: string, extra: Partial<{ currentEnd: Date | null; eventAt: Date }> = {}) => ({
  type,
  subscriptionId,
  currentEnd: extra.currentEnd === undefined ? periodEnd : extra.currentEnd,
  eventAt: extra.eventAt ?? now,
  now,
});

test('paying the checkout activates the package until period end + grace and adds the WhatsApp tabs', () => {
  const d = decideWaEvent({ status: 'none', pendingSubscriptionId: 'sub_new' }, ev('subscription.activated', 'sub_new'));
  assert.equal(d.action, 'apply');
  if (d.action !== 'apply') return;
  assert.equal(d.set['whatsappProduct.status'], 'active');
  assert.equal(d.set['whatsappProduct.source'], 'razorpay');
  assert.equal(d.set['whatsappProduct.razorpaySubscriptionId'], 'sub_new');
  assert.equal((d.set['whatsappProduct.accessUntil'] as Date).getTime(), periodEnd.getTime() + WA_RENEWAL_GRACE_DAYS * DAY);
  assert.deepEqual(d.unset, ['whatsappProduct.pendingSubscriptionId']);
  assert.equal(d.addWhatsAppLine, true);
});

test('a subscription that is not this workspace’s is ignored', () => {
  const d = decideWaEvent({ status: 'active', razorpaySubscriptionId: 'sub_mine' }, ev('subscription.cancelled', 'sub_other'));
  assert.equal(d.action, 'ignore');
});

test('monthly renewal extends access and keeps a cancel-at-period-end choice', () => {
  const d = decideWaEvent(
    { status: 'active', razorpaySubscriptionId: 'sub_1', cancelAtPeriodEnd: true },
    ev('subscription.charged', 'sub_1')
  );
  assert.equal(d.action, 'apply');
  if (d.action !== 'apply') return;
  assert.equal(d.set['whatsappProduct.cancelAtPeriodEnd'], true);
  assert.deepEqual(d.unset, []);
});

test('failed renewal: past due, access continues; all retries failed: access ends now', () => {
  const state = { status: 'active', razorpaySubscriptionId: 'sub_1' };
  const pending = decideWaEvent(state, ev('subscription.pending', 'sub_1'));
  assert.equal(pending.action, 'apply');
  if (pending.action === 'apply') {
    assert.equal(pending.set['whatsappProduct.status'], 'past_due');
    assert.equal('whatsappProduct.accessUntil' in pending.set, false);
  }
  const halted = decideWaEvent(state, ev('subscription.halted', 'sub_1'));
  assert.equal(halted.action, 'apply');
  if (halted.action === 'apply') {
    assert.equal(halted.set['whatsappProduct.status'], 'cancelled');
    assert.equal((halted.set['whatsappProduct.accessUntil'] as Date).getTime(), now.getTime());
  }
});

test('cancelling keeps access to the end of the paid period', () => {
  const d = decideWaEvent({ status: 'active', razorpaySubscriptionId: 'sub_1' }, ev('subscription.cancelled', 'sub_1'));
  assert.equal(d.action, 'apply');
  if (d.action === 'apply') {
    assert.equal(d.set['whatsappProduct.status'], 'cancelled');
    assert.equal((d.set['whatsappProduct.accessUntil'] as Date).getTime(), periodEnd.getTime());
  }
});

test('an older event delivered late does not undo a newer one', () => {
  const d = decideWaEvent(
    { status: 'active', razorpaySubscriptionId: 'sub_1', lastEventAt: now },
    ev('subscription.cancelled', 'sub_1', { eventAt: new Date(now.getTime() - 60_000) })
  );
  assert.equal(d.action, 'ignore');
});

test('an unpaid checkout that expires only clears the pending checkout, never the paying plan', () => {
  const d = decideWaEvent(
    { status: 'active', razorpaySubscriptionId: 'sub_paying', pendingSubscriptionId: 'sub_abandoned' },
    ev('subscription.cancelled', 'sub_abandoned')
  );
  assert.equal(d.action, 'apply');
  if (d.action === 'apply') {
    assert.deepEqual(d.set, {});
    assert.deepEqual(d.unset, ['whatsappProduct.pendingSubscriptionId']);
  }
  const charged = decideWaEvent({ pendingSubscriptionId: 'sub_x' }, ev('subscription.pending', 'sub_x'));
  assert.equal(charged.action, 'ignore');
});

test('buying WhatsApp adds it and never hides what the workspace already had', () => {
  assert.deepEqual(linesAfterWaPurchase(undefined), ['gbp', 'whatsapp']);
  assert.deepEqual(linesAfterWaPurchase(['gbp']), ['gbp', 'whatsapp']);
  assert.deepEqual(linesAfterWaPurchase(['whatsapp']), ['whatsapp']);
  assert.deepEqual(linesAfterWaPurchase(['gbp', 'whatsapp']), ['gbp', 'whatsapp']);
});
