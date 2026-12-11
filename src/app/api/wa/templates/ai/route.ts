import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { checkDurableRateLimit } from '@/lib/durableRateLimit';
import { draftTemplateWithAi } from '@/services/wa/templates';

export const dynamic = 'force-dynamic';

/** AI writes a template from the owner's description: { goal, language }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  const goal = String(body.goal || '').trim();
  if (goal.length < 5) return NextResponse.json({ success: false, error: 'Tell us in a few words what you want to send.' }, { status: 400 });
  const limit = await checkDurableRateLimit(`wa-template-ai:${gate.ctx.businessId}`, 30, 60 * 60 * 1000);
  if (!limit.allowed) return NextResponse.json({ success: false, error: 'You have used AI writing a lot this hour. Please try again a little later.' }, { status: 429 });
  try {
    const draft = await draftTemplateWithAi(
      { goal, language: String(body.language || 'en'), businessName: String(gate.ctx.business?.name || '') },
      { userId: gate.ctx.actorUserId, businessId: gate.ctx.businessId }
    );
    if (!draft.bodyDisplay) return NextResponse.json({ success: false, error: 'AI could not write this one. Try describing it differently.' }, { status: 502 });
    return NextResponse.json({ success: true, draft });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
