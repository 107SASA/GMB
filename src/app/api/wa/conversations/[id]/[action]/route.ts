import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { assignConversation, sendReply, sendTemplateReply, setResolved } from '@/services/wa/inbox';
import { workspaceTeam } from '@/services/wa/team';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

export async function POST(req: Request, ctx: { params: Promise<{ id: string; action: string }> }) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const { id, action } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const { businessId, actorUserId, userId } = gate.ctx;

  try {
    const result = await (async () => {
      if (action === 'send') return sendReply(businessId, id, body, actorUserId);
      if (action === 'send-template') return sendTemplateReply(businessId, id, body, actorUserId);
      if (action === 'resolve') return setResolved(businessId, id, true);
      if (action === 'reopen') return setResolved(businessId, id, false);
      if (action === 'assign') {
        const team = await workspaceTeam(userId);
        return assignConversation(businessId, id, body.userId ? String(body.userId) : null, team.map((t) => t.id));
      }
      return { ok: false as const, error: 'Unknown action', status: 404 };
    })();
    if (!result.ok) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    return NextResponse.json({ success: true, duplicate: !!result.duplicate });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
