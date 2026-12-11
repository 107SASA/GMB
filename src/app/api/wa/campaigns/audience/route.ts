import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { previewAudience } from '@/services/wa/campaigns';

export const dynamic = 'force-dynamic';

/** How many people a campaign would reach, and the estimated Meta cost: { audience, templateId? }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  try {
    return NextResponse.json({ success: true, ...(await previewAudience(gate.ctx.businessId, body.audience, body.templateId)) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
