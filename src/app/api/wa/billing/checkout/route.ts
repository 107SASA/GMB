import { NextResponse } from 'next/server';
import { requireBusinessContext } from '@/lib/tenant';
import { isWaCycle, startWaCheckout, WaBillingError } from '@/services/wa/billing';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** Starts the WhatsApp Marketing subscription (Razorpay autopay), body { cycle: 'monthly' | 'yearly' }. Owner only. */
export async function POST(req: Request) {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  const body = await req.json().catch(() => ({}));
  const cycle = isWaCycle(body?.cycle) ? body.cycle : 'monthly';
  try {
    const checkout = await startWaCheckout(ctx.businessId, ctx.userId, cycle);
    return NextResponse.json({ success: true, checkout });
  } catch (error: any) {
    if (error instanceof WaBillingError) return NextResponse.json({ success: false, error: error.message }, { status: error.status });
    console.error('[wa-billing] checkout error:', error);
    return NextResponse.json({ success: false, error: error?.error?.description || toFriendlyMessage(error) }, { status: 500 });
  }
}
