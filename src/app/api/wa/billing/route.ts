import { NextResponse } from 'next/server';
import { requireBusinessContext } from '@/lib/tenant';
import { waBillingStatus } from '@/services/wa/billing';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** WhatsApp Marketing plan + this workspace's package status. ?confirm=1 after paying checks Razorpay directly. */
export async function GET(req: Request) {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  try {
    const heal = new URL(req.url).searchParams.get('confirm') === '1';
    return NextResponse.json({ success: true, ...(await waBillingStatus(ctx.businessId, { heal })) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
