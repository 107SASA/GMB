import { NextResponse } from 'next/server';
import { addMonthsUtc } from '@/lib/billing/billingPolicy';
import { requireBusinessContext } from '@/lib/tenant';
import { checkoutCreditFor } from '@/services/referrals/creditCheckout';

export const dynamic = 'force-dynamic';

/**
 * Read-only preview for the checkout page: free-month credit the next
 * checkout of THIS workspace would use (without the yearly trial — the trial
 * preview in /api/billing/trial-offer already includes it), and the date of
 * the first charge. Reserves nothing — POST /api/billing/checkout decides.
 */
export async function GET() {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  try {
    const now = new Date();
    const credit = await checkoutCreditFor({ userId: ctx.userId, businessId: ctx.businessId, trialMonths: 0, now });
    const applies = credit.creditMonths > 0 || !!credit.runningUntil;
    return NextResponse.json({
      success: true,
      credit: applies
        ? {
            balanceMonths: credit.balance,
            creditMonths: credit.creditMonths,
            runningUntil: credit.runningUntil?.toISOString() ?? null,
            firstChargeAt: addMonthsUtc(credit.runningUntil ?? now, credit.creditMonths).toISOString(),
          }
        : null,
    });
  } catch (error: any) {
    console.error('[billing/credit-preview] failed:', error?.message);
    return NextResponse.json({ success: true, credit: null });
  }
}
