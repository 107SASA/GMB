import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import Business from '@/models/Business';
import ReferralCredit from '@/models/ReferralCredit';
import CreditCheckout from '@/models/CreditCheckout';
import { creditMonthsForCheckout } from '@/lib/referralCredits';
import { creditAccessActive } from '@/lib/billing/entitlements';
import {
  TRIAL_RESERVATION_MS,
  attachSubscriptionToClaim,
  consumeTrialClaim,
  releaseClaimForReplacedCheckout,
  settleTrialReservation,
} from '@/lib/billing/trialClaims';
import { razorpaySettleDeps } from '@/services/billing/trialEligibility';
import { creditBalanceFor } from './freeMonths';

/**
 * Free-month credit used at checkout. The customer sets up autopay now; the
 * first charge (Razorpay start_at) moves back by the credit months, and by a
 * free month that is already running. The months are held on a 'used' row in
 * 'pending' while the checkout waits for authorization:
 *   authorized → the row is 'earned' (credit spent)
 *   never authorized (Razorpay confirms) → the row is 'void' (credit back)
 * Access during the free period comes from the subscription itself (trial
 * state), exactly like the yearly free trial — see models/CreditCheckout.ts.
 */

export type CheckoutCredit = {
  balance: number;
  /** Credit months this checkout uses (all the balance, within the cap). */
  creditMonths: number;
  /** A free month already running ends here (null = none): the paid plan starts after it. */
  runningUntil: Date | null;
};

export async function checkoutCreditFor(input: { userId: string; businessId: string; trialMonths: number; now?: Date }): Promise<CheckoutCredit> {
  await dbConnect();
  const now = input.now ?? new Date();
  const [balance, ws] = await Promise.all([
    creditBalanceFor(input.userId),
    Business.findById(input.businessId).select('creditAccessUntil paymentAccessHold').lean<{ creditAccessUntil?: Date; paymentAccessHold?: boolean }>(),
  ]);
  return {
    balance,
    creditMonths: creditMonthsForCheckout(balance, input.trialMonths),
    runningUntil: ws && creditAccessActive(ws, now) ? new Date(ws.creditAccessUntil!) : null,
  };
}

/**
 * Holds `creditMonths` for a checkout that is about to be created. Spend first,
 * then check the balance did not go below zero (two checkouts at once can't
 * both use the same month). Returns null when the credit is no longer there.
 */
export async function reserveCheckoutCredit(input: {
  userId: string;
  businessId: string;
  businessName?: string;
  creditMonths: number;
  withTrialClaim: boolean;
  now: Date;
}): Promise<any | null> {
  await dbConnect();
  let rowId: mongoose.Types.ObjectId | null = null;
  if (input.creditMonths > 0) {
    const row = await ReferralCredit.create({
      userId: input.userId,
      kind: 'used',
      status: 'pending',
      months: -input.creditMonths,
      businessId: input.businessId,
      businessName: input.businessName,
      startedBy: 'checkout',
    });
    if ((await creditBalanceFor(input.userId)) < 0) {
      await ReferralCredit.deleteOne({ _id: row._id });
      return null;
    }
    rowId = row._id as mongoose.Types.ObjectId;
  }
  const doc = await CreditCheckout.create({
    status: 'reserved',
    userId: input.userId,
    businessId: input.businessId,
    holderBusinessId: input.businessId,
    withTrialClaim: input.withTrialClaim,
    creditRowId: rowId,
    creditMonths: input.creditMonths,
    reservedAt: input.now,
    reservedUntil: new Date(input.now.getTime() + TRIAL_RESERVATION_MS),
    history: [{ at: input.now, status: 'reserved', reason: 'checkout', businessId: input.businessId }],
  });
  return doc.toObject();
}

/** Links the Razorpay subscription and the frozen terms (once). Null = lost a race / window closed. */
export async function attachCheckoutCredit(input: {
  checkoutId: unknown;
  businessId: string;
  razorpaySubscriptionId: string;
  offer: Record<string, unknown>;
  now: Date;
}): Promise<any | null> {
  const doc = await attachSubscriptionToClaim(CreditCheckout, {
    claimId: input.checkoutId,
    businessId: new mongoose.Types.ObjectId(input.businessId),
    razorpaySubscriptionId: input.razorpaySubscriptionId,
    now: input.now,
    offer: input.offer,
  });
  if (doc?.creditRowId) {
    await ReferralCredit.updateOne({ _id: doc.creditRowId }, { $set: { razorpaySubscriptionId: input.razorpaySubscriptionId } });
  }
  return doc;
}

/** Keeps the credit row in step with its checkout: spent when consumed, given back when released. */
async function syncRow(doc: any) {
  if (!doc?.creditRowId) return;
  if (doc.status === 'consumed') {
    await ReferralCredit.updateOne(
      { _id: doc.creditRowId, status: 'pending' },
      { $set: { status: 'earned', ...(doc.offer?.trialEndsAt && { accessUntil: doc.offer.trialEndsAt }) } }
    );
  } else if (doc.status === 'released') {
    await ReferralCredit.updateOne({ _id: doc.creditRowId, status: 'pending' }, { $set: { status: 'void' } });
  }
}

async function syncBySubscription(subscriptionId: string) {
  const doc = await CreditCheckout.findOne({ razorpaySubscriptionId: subscriptionId }).lean<any>();
  if (doc) await syncRow(doc);
  return doc;
}

/**
 * Gives the credit back for a checkout that never reached the customer
 * (Razorpay create failed, or another tab attached first). Only while no
 * subscription is attached — nothing can have been authorized.
 */
export async function releaseUnattachedCheckoutCredit(checkoutId: unknown, reason: string): Promise<void> {
  const now = new Date();
  const doc = await CreditCheckout.findOneAndUpdate(
    { _id: checkoutId as mongoose.Types.ObjectId, status: 'reserved', razorpaySubscriptionId: { $exists: false } },
    {
      $set: { status: 'released', releasedAt: now, releaseReason: reason },
      $unset: { holderBusinessId: '' },
      $push: { history: { at: now, status: 'released', reason } },
    },
    { returnDocument: 'after' }
  ).lean<any>();
  if (doc) await syncRow(doc);
}

/** A verified authorization of this subscription: the credit is spent. */
export async function consumeCheckoutCredit(subscriptionId: string): Promise<void> {
  await consumeTrialClaim(CreditCheckout, { razorpaySubscriptionId: subscriptionId, now: new Date() });
  await syncBySubscription(subscriptionId);
}

/** The subscription ended: ask Razorpay before giving the credit back (same rules as the trial claim). */
export async function settleCheckoutCredit(subscriptionId: string): Promise<void> {
  const doc = await CreditCheckout.findOne({ razorpaySubscriptionId: subscriptionId }).lean<any>();
  if (!doc) return;
  if (doc.status === 'reserved') await settleTrialReservation(CreditCheckout, doc, razorpaySettleDeps, new Date());
  await syncBySubscription(subscriptionId);
}

/** Order safety: remember that this subscription ended (a late authorization then starts already cancelled). */
export async function recordCheckoutCreditEnded(subscriptionId: string, at: Date): Promise<void> {
  await CreditCheckout.updateOne({ razorpaySubscriptionId: subscriptionId, subscriptionEndedAt: { $exists: false } }, { $set: { subscriptionEndedAt: at } });
}

/** checkoutGuard confirmed the replaced checkout was never authorized and cancelled it. */
export async function releaseReplacedCheckoutCredit(subscriptionId: string): Promise<void> {
  await releaseClaimForReplacedCheckout(CreditCheckout, { razorpaySubscriptionId: subscriptionId, now: new Date() });
  await syncBySubscription(subscriptionId);
}

/**
 * A credit checkout our rules refused (and cancelled on Razorpay, confirmed by
 * the caller): it granted nothing, so the credit comes back at once.
 */
export async function releaseRejectedCheckoutCredit(subscriptionId: string): Promise<void> {
  const now = new Date();
  await CreditCheckout.updateOne(
    { razorpaySubscriptionId: subscriptionId, status: 'reserved' },
    {
      $set: { status: 'released', releasedAt: now, releaseReason: 'checkout_rejected' },
      $unset: { holderBusinessId: '' },
      $push: { history: { at: now, status: 'released', reason: 'checkout_rejected', razorpaySubscriptionId: subscriptionId } },
    }
  );
  await syncBySubscription(subscriptionId);
}

/**
 * Daily: checkouts whose 24-hour window passed are settled against Razorpay
 * (abandoned → credit back; authorized but the webhook was lost → spent).
 */
export async function sweepCheckoutCredits(now = new Date()): Promise<{ checked: number; released: number }> {
  await dbConnect();
  const due: any[] = await CreditCheckout.find({ status: 'reserved', reservedUntil: { $lte: now } }).limit(200).lean();
  let released = 0;
  for (const doc of due) {
    try {
      if (!doc.razorpaySubscriptionId) {
        await releaseUnattachedCheckoutCredit(doc._id, 'expired_without_subscription');
        released++;
        continue;
      }
      const action = await settleTrialReservation(CreditCheckout, doc, razorpaySettleDeps, now);
      await syncBySubscription(doc.razorpaySubscriptionId);
      if (action === 'release') released++;
    } catch (err: any) {
      console.error('[creditCheckout] sweep failed for', String(doc._id), err?.message);
    }
  }
  return { checked: due.length, released };
}
