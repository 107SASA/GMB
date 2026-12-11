import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { campaignDetail } from '@/services/wa/campaigns';

export const dynamic = 'force-dynamic';

/** Campaign report + recipients (?status=sent|failed|skipped|queued&page=). */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  const url = new URL(req.url);
  try {
    const detail = await campaignDetail(gate.ctx.businessId, id, { status: url.searchParams.get('status') || '', page: Number(url.searchParams.get('page')) || 1 });
    if (!detail) return NextResponse.json({ success: false, error: 'Campaign not found.' }, { status: 404 });
    return NextResponse.json({ success: true, ...detail });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
