import { NextResponse } from 'next/server';
import { requireClient } from '@/lib/auth';
import { referralSummaryFor } from '@/services/referrals/customerReferral';

export const dynamic = 'force-dynamic';

/**
 * Dashboard → Refer & Earn: the owner's code, link, free-month credit balance
 * and history (src/lib/referralCredits.ts). Owner only — staff are refused
 * here and in src/proxy.ts.
 */
export async function GET() {
  const auth = await requireClient();
  if (!auth.ok) return auth.response;
  if (auth.staff || (auth.user as any).role !== 'CLIENT') {
    return NextResponse.json({ success: false, error: 'Only the business owner can see Refer & Earn.', code: 'OWNER_ONLY' }, { status: 403 });
  }
  try {
    const data = await referralSummaryFor(auth.userId);
    return NextResponse.json({ success: true, ...data });
  } catch (error: any) {
    console.error('[referral] GET failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Could not load Refer & Earn. Please try again.' }, { status: 500 });
  }
}
