import { NextResponse } from 'next/server';
import { requireBusinessContext } from '@/lib/tenant';
import { cancelWaSubscription, WaBillingError } from '@/services/wa/billing';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** Cancels the WhatsApp plan at the end of the paid month. Owner only. */
export async function POST() {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  try {
    return NextResponse.json({ success: true, ...(await cancelWaSubscription(ctx.businessId)) });
  } catch (error: any) {
    if (error instanceof WaBillingError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    console.error('[wa-billing] cancel error:', error);
    return NextResponse.json({ success: false, error: error?.error?.description || toFriendlyMessage(error) }, { status: 500 });
  }
}
