import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { listConversations, type ConversationFilter } from '@/services/wa/inbox';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

const FILTERS: ConversationFilter[] = ['all', 'unread', 'needs-reply', 'mine', 'unassigned', 'resolved'];

export async function GET(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const url = new URL(req.url);
  const f = url.searchParams.get('filter') as ConversationFilter;
  try {
    const conversations = await listConversations(gate.ctx.businessId, {
      filter: FILTERS.includes(f) ? f : 'all',
      q: url.searchParams.get('q') || '',
      userId: gate.ctx.actorUserId,
    });
    return NextResponse.json({ success: true, conversations });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
