import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { getConversation } from '@/services/wa/inbox';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  try {
    const conversation = await getConversation(gate.ctx.businessId, id);
    if (!conversation) return NextResponse.json({ success: false, error: 'Conversation not found.' }, { status: 404 });
    return NextResponse.json({ success: true, conversation });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
