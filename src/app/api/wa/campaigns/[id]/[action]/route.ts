import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { controlCampaign, queueCampaign } from '@/services/wa/campaigns';

export const dynamic = 'force-dynamic';

/** pause | resume | cancel */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string; action: string }> }) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const { id, action } = await ctx.params;
  try {
    const res = await controlCampaign(gate.ctx.businessId, id, action);
    if (!res.ok) return NextResponse.json({ success: false, error: res.error }, { status: res.status });
    if (res.queue) await queueCampaign(id, gate.ctx.businessId, res.queue.scheduledAt);
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
