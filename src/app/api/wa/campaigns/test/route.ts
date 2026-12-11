import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { checkDurableRateLimit } from '@/lib/durableRateLimit';
import { sendTestMessage } from '@/services/wa/campaigns';

export const dynamic = 'force-dynamic';

/** Send the campaign message to one number first: { templateId, variables, phone }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  const limit = await checkDurableRateLimit(`wa-campaign-test:${gate.ctx.businessId}`, 20, 60 * 60 * 1000);
  if (!limit.allowed) return NextResponse.json({ success: false, error: 'Too many test messages this hour. Please try later.' }, { status: 429 });
  try {
    const res = await sendTestMessage(gate.ctx.businessId, body);
    if (!res.ok) return NextResponse.json({ success: false, error: res.error }, { status: res.status });
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
