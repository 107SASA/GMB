/**
 * Free-month credit used at checkout (services/referrals/creditCheckout.ts):
 * autopay now, first charge after the free months. Pure rules + the
 * subscription machine (a credit checkout is a future-start "trial") + the
 * CreditCheckout lifecycle against a REAL MongoDB (MONGODB_TEST_URI, or an
 * in-memory server; skipped when neither is available).
 * Run: node --experimental-strip-types --test tests/integration/credit-checkout.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CreditCheckout from '../../src/models/CreditCheckout.ts';
import {
  creditBalance,
  creditMonthsForCheckout,
  MAX_FREE_MONTHS_PER_CHECKOUT,
} from '../../src/lib/referralCredits.ts';
import { decideBillingEvent } from '../../src/lib/billing/subscriptionMachine.ts';
import {
  attachSubscriptionToClaim,
  consumeTrialClaim,
  releaseClaimForReplacedCheckout,
  settleTrialReservation,
  TRIAL_RESERVATION_MS,
} from '../../src/lib/billing/trialClaims.ts';

// ── Pure rules ─────────────────────────────────────────────────────────────

test('checkout uses all the credit, within the free-months cap', () => {
  assert.equal(MAX_FREE_MONTHS_PER_CHECKOUT, 6);
  assert.equal(creditMonthsForCheckout(1, 0), 1);
  assert.equal(creditMonthsForCheckout(3, 0), 3);
  assert.equal(creditMonthsForCheckout(9, 0), 6);
  // With the 3-month yearly trial: 3 + credit, at most 6 in total.
  assert.equal(creditMonthsForCheckout(1, 3), 1);
  assert.equal(creditMonthsForCheckout(5, 3), 3);
  assert.equal(creditMonthsForCheckout(2, 6), 0);
  assert.equal(creditMonthsForCheckout(0, 0), 0);
  assert.equal(creditMonthsForCheckout(-2, 0), 0);
});

test('months held by a checkout waiting for autopay count as spent; given back when void', () => {
  const earned = { kind: 'admin', status: 'earned', months: 3 };
  assert.equal(creditBalance([earned, { kind: 'used', status: 'pending', months: -3 }]), 0);
  assert.equal(creditBalance([earned, { kind: 'used', status: 'void', months: -3 }]), 3);
  assert.equal(creditBalance([earned, { kind: 'used', status: 'earned', months: -3 }]), 0);
  // A referral that only joined still never counts.
  assert.equal(creditBalance([earned, { kind: 'referral', status: 'pending', months: 1 }]), 3);
});

// ── Subscription machine: a credit checkout follows the trial rules ─────────

const T0 = new Date('2026-12-10T10:00:00.000Z');
const FREE_UNTIL = new Date('2027-03-10T10:00:00.000Z');
const offer = { razorpayPlanId: 'plan_monthly', amountPaise: 99_900, currency: 'INR', trialEndsAt: FREE_UNTIL };
const sub = (over: Record<string, unknown> = {}) => ({
  id: 'sub_credit',
  status: 'authenticated',
  planId: 'plan_monthly',
  startAt: Math.floor(FREE_UNTIL.getTime() / 1000),
  currentEnd: null,
  paidCount: 0,
  isTrial: true,
  ...over,
});
const ws = (over: Record<string, unknown> = {}) => ({
  id: 'biz1',
  subscriptionStatus: 'trialing',
  billingSubscriptionId: null,
  razorpaySubscriptionId: 'sub_credit',
  trialEndsAt: null,
  trialCancelledAt: null,
  billingLastEventAt: null,
  ...over,
});
const claim = (over: Record<string, unknown> = {}) => ({
  status: 'reserved' as const,
  businessId: 'biz1',
  attachedSubscriptionId: 'sub_credit',
  offer,
  ...over,
});

test('autopay authorized → free until the credit end date (no charge yet)', () => {
  const d = decideBillingEvent({ type: 'subscription.authenticated', eventAt: T0, sub: sub(), payment: null, workspace: ws(), claim: claim(), expectedPaidAmountPaise: null });
  assert.deepEqual(d.actions.map((a) => a.kind), ['consume_claim', 'start_trial']);
  const start = d.actions[1] as any;
  assert.equal(start.trialEndsAt.getTime(), FREE_UNTIL.getTime());
});

test('a subscription whose start date differs from the frozen terms gets nothing', () => {
  const d = decideBillingEvent({
    type: 'subscription.authenticated', eventAt: T0,
    sub: sub({ startAt: Math.floor(FREE_UNTIL.getTime() / 1000) + 86_400 }),
    payment: null, workspace: ws(), claim: claim(), expectedPaidAmountPaise: null,
  });
  assert.deepEqual(d.actions.map((a) => a.kind), ['reject_trial']);
});

test('first charge after the free months must match the frozen amount', () => {
  const running = ws({ subscriptionStatus: 'trial_active', billingSubscriptionId: 'sub_credit', trialEndsAt: FREE_UNTIL });
  const consumed = claim({ status: 'consumed' });
  const ok = decideBillingEvent({
    type: 'subscription.charged', eventAt: FREE_UNTIL, sub: sub({ status: 'active', paidCount: 1 }),
    payment: { amount: 99_900, currency: 'INR', status: 'captured' }, workspace: running, claim: consumed, expectedPaidAmountPaise: null,
  });
  assert.deepEqual(ok.actions.map((a) => a.kind), ['activate_paid']);
  const wrong = decideBillingEvent({
    type: 'subscription.charged', eventAt: FREE_UNTIL, sub: sub({ status: 'active', paidCount: 1 }),
    payment: { amount: 50_000, currency: 'INR', status: 'captured' }, workspace: running, claim: consumed, expectedPaidAmountPaise: null,
  });
  assert.deepEqual(wrong.actions.map((a) => a.kind), ['flag_payment_review']);
});

test('cancelling autopay during the free months keeps access until the end date', () => {
  const d = decideBillingEvent({
    type: 'subscription.cancelled', eventAt: T0, sub: sub({ status: 'cancelled' }), payment: null,
    workspace: ws({ subscriptionStatus: 'trial_active', billingSubscriptionId: 'sub_credit', trialEndsAt: FREE_UNTIL }),
    claim: claim({ status: 'consumed' }), expectedPaidAmountPaise: null,
  });
  assert.deepEqual(d.actions.map((a) => a.kind), ['trial_cancelled']);
});

test('an abandoned checkout is settled with Razorpay (credit given back only if never authorized)', () => {
  const d = decideBillingEvent({
    type: 'subscription.expired', eventAt: T0, sub: sub({ status: 'expired' }), payment: null,
    workspace: ws(), claim: claim(), expectedPaidAmountPaise: null,
  });
  assert.deepEqual(d.actions.map((a) => a.kind), ['record_trial_subscription_ended', 'settle_claim']);
});

// ── CreditCheckout lifecycle on a real MongoDB ──────────────────────────────

let memoryServer: any = null;
let skipReason: string | null = null;

before(async () => {
  let uri = process.env.MONGODB_TEST_URI;
  if (!uri) {
    try {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      memoryServer = await MongoMemoryServer.create();
      uri = memoryServer.getUri();
    } catch (err: any) {
      skipReason = `no MONGODB_TEST_URI and mongodb-memory-server unavailable (${err?.message})`;
      return;
    }
  }
  await mongoose.connect(uri!, { dbName: `gm_creditcheckout_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` });
  await CreditCheckout.syncIndexes();
});

after(async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  if (memoryServer) await memoryServer.stop();
});

const oid = () => new mongoose.Types.ObjectId();
let subSeq = 0;
async function reserved(businessId = oid()) {
  const doc = await CreditCheckout.create({
    status: 'reserved', userId: oid(), businessId, holderBusinessId: businessId, creditMonths: 2,
    reservedAt: T0, reservedUntil: new Date(T0.getTime() + TRIAL_RESERVATION_MS),
    history: [{ at: T0, status: 'reserved', reason: 'checkout' }],
  });
  return { doc: doc.toObject(), businessId, subId: `sub_cc_${subSeq++}` };
}
const fullOffer = { ...offer, trialMonths: 0, creditMonths: 2, billingCycle: 'monthly', policyVersion: 1, decidedAt: T0, razorpayMode: 'test' };

test('attach once → authorized → consumed (replays harmless)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { doc, businessId, subId } = await reserved();
  const a = await attachSubscriptionToClaim(CreditCheckout, { claimId: doc._id, businessId, razorpaySubscriptionId: subId, now: T0, offer: fullOffer });
  assert.equal(a?.razorpaySubscriptionId, subId);
  // A second tab can't attach another subscription to the same hold.
  const b = await attachSubscriptionToClaim(CreditCheckout, { claimId: doc._id, businessId, razorpaySubscriptionId: `${subId}_x`, now: T0, offer: fullOffer });
  assert.equal(b, null);
  const c1 = await consumeTrialClaim(CreditCheckout, { razorpaySubscriptionId: subId, now: T0 });
  assert.equal(c1.ok && !c1.alreadyConsumed, true);
  const c2 = await consumeTrialClaim(CreditCheckout, { razorpaySubscriptionId: subId, now: T0 });
  assert.equal(c2.ok && c2.alreadyConsumed, true);
});

test('replaced before authorization → released (credit comes back)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { doc, businessId, subId } = await reserved();
  await attachSubscriptionToClaim(CreditCheckout, { claimId: doc._id, businessId, razorpaySubscriptionId: subId, now: T0, offer: fullOffer });
  const r = await releaseClaimForReplacedCheckout(CreditCheckout, { razorpaySubscriptionId: subId, now: T0 });
  assert.equal(r?.status, 'released');
});

test('window passed: Razorpay decides — expired is released, authorized is consumed', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const later = new Date(T0.getTime() + TRIAL_RESERVATION_MS + 3_600_000);
  const one = await reserved();
  const two = await reserved();
  for (const x of [one, two]) {
    await attachSubscriptionToClaim(CreditCheckout, { claimId: x.doc._id, businessId: x.businessId, razorpaySubscriptionId: x.subId, now: T0, offer: fullOffer });
  }
  const statuses: Record<string, any> = { [one.subId]: { status: 'expired' }, [two.subId]: { status: 'authenticated' } };
  const deps = { fetchSubscription: async (id: string) => statuses[id] ?? 'unavailable', cancelSubscription: async () => {} };
  for (const x of [one, two]) {
    const fresh = await CreditCheckout.findOne({ razorpaySubscriptionId: x.subId }).lean();
    await settleTrialReservation(CreditCheckout, fresh, deps, later);
  }
  assert.equal((await CreditCheckout.findOne({ razorpaySubscriptionId: one.subId }).lean())?.status, 'released');
  assert.equal((await CreditCheckout.findOne({ razorpaySubscriptionId: two.subId }).lean())?.status, 'consumed');
});

test('one subscription id belongs to one credit checkout', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const one = await reserved();
  const two = await reserved();
  await attachSubscriptionToClaim(CreditCheckout, { claimId: one.doc._id, businessId: one.businessId, razorpaySubscriptionId: 'sub_dupe', now: T0, offer: fullOffer });
  await assert.rejects(
    attachSubscriptionToClaim(CreditCheckout, { claimId: two.doc._id, businessId: two.businessId, razorpaySubscriptionId: 'sub_dupe', now: T0, offer: fullOffer }),
    (err: any) => err?.code === 11000
  );
});
