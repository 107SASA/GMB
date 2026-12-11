import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { createCampaign, listCampaigns, queueCampaign } from '@/services/wa/campaigns';

export const dynamic = 'force-dynamic';

export async function GET() {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    return NextResponse.json({ success: true, campaigns: await listCampaigns(gate.ctx.businessId) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

/** Create and queue: { name, templateId, variables, audience, scheduledAt? (blank = now) }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  try {
    const res = await createCampaign(gate.ctx.businessId, gate.ctx.actorUserId, body);
    if (!res.ok) return NextResponse.json({ success: false, error: res.error }, { status: res.status });
    await queueCampaign(res.campaignId, gate.ctx.businessId, res.scheduledAt);
    return NextResponse.json({ success: true, campaignId: res.campaignId });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
