import { NextResponse } from 'next/server';
import { requireBusinessContext } from '@/lib/tenant';
import { startWaCheckout, WaBillingError } from '@/services/wa/billing';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** Starts the WhatsApp Marketing monthly subscription (Razorpay autopay). Owner only. */
export async function POST() {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  try {
    const checkout = await startWaCheckout(ctx.businessId, ctx.userId);
    return NextResponse.json({ success: true, checkout });
  } catch (error: any) {
    if (error instanceof WaBillingError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    console.error('[wa-billing] checkout error:', error);
    return NextResponse.json({ success: false, error: error?.error?.description || toFriendlyMessage(error) }, { status: 500 });
  }
}
