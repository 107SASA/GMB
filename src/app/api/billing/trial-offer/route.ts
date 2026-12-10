import { NextResponse } from 'next/server';
import TrialClaim from '@/models/TrialClaim';
import { requireBusinessContext } from '@/lib/tenant';
import { addMonthsUtc, effectiveTrialPrice } from '@/lib/billing/billingPolicy';
import { trialPhoneHash } from '@/lib/billing/trialClaims';
import { getActivePlan } from '@/lib/billing/planCatalog';
import { getTrialPolicy } from '@/services/billing/trialPolicyStore';
import { checkTrialEligibility } from '@/services/billing/trialEligibility';
import { checkoutCreditFor } from '@/services/referrals/creditCheckout';

export const dynamic = 'force-dynamic';

/**
 * Read-only preview for the checkout page: is the free trial on, would THIS
 * customer + workspace get it, and the server-computed dates to show. Reserves
 * nothing — POST /api/billing/checkout makes the real decision.
 */
export async function GET() {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;

  const policy = await getTrialPolicy();
  if (!policy.offerEnabled) {
    return NextResponse.json({ success: true, offer: null });
  }

  const [plan, eligibility] = await Promise.all([getActivePlan(), checkTrialEligibility(ctx.userId, ctx.businessId)]);
  let eligible = eligibility.eligible;
  let reason: string | null = eligibility.eligible ? null : eligibility.reason;

  if (eligibility.eligible) {
    const claim = await TrialClaim.findOne({ phoneHash: trialPhoneHash(eligibility.phoneKey) })
      .select('status holderBusinessId reservedUntil')
      .lean<any>();
    const heldElsewhere =
      claim &&
      (claim.status === 'consumed' ||
        (claim.status === 'reserved' && String(claim.holderBusinessId) !== String(ctx.businessId)));
    if (heldElsewhere) {
      eligible = false;
      reason = 'phone_claimed';
    }
  }

  const yearly = plan.durations.find((d) => d.cycle === policy.eligibleCycle && d.enabled);
  // Free-month credit is added to the trial (a running free month goes first) —
  // the same rule POST /api/billing/checkout applies.
  const now = new Date();
  const credit = await checkoutCreditFor({ userId: ctx.userId, businessId: ctx.businessId, trialMonths: policy.trialMonths, now }).catch(() => null);
  const freeStart = credit?.runningUntil ?? now;
  const creditMonths = credit?.creditMonths ?? 0;
  const trialEndsAt = addMonthsUtc(addMonthsUtc(freeStart, policy.trialMonths), creditMonths);
  // The price after the trial applies only to a customer who will actually get
  // it (eligible, or eligible once their phone is verified). Anyone else — and
  // anyone who skips the trial — pays the standard price now.
  const willGetTrial = !!yearly && (eligible || reason === 'phone_unverified');
  const agreed = yearly && willGetTrial ? effectiveTrialPrice(policy, yearly.priceInr) : null;
  return NextResponse.json({
    success: true,
    offer: {
      months: policy.trialMonths,
      cycle: policy.eligibleCycle,
      eligible: eligible && !!yearly,
      reason: yearly ? reason : 'plan_unavailable',
      needsPhoneVerification: reason === 'phone_unverified',
      preview: yearly
        ? {
            trialEndsAt: trialEndsAt.toISOString(),
            firstChargeAt: trialEndsAt.toISOString(),
            creditMonths,
            carriesRunningFreeMonth: !!credit?.runningUntil,
            firstChargeInr: agreed ? agreed.priceInr : yearly.priceInr,
            // What paying now, without the trial, costs per year.
            standardPriceInr: yearly.priceInr,
          }
        : null,
    },
  });
}
