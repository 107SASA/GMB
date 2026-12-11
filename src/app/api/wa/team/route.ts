import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { workspaceTeam } from '@/services/wa/team';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** People a chat can be assigned to: the owner and their staff logins. */
export async function GET() {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    const team = await workspaceTeam(gate.ctx.userId);
    return NextResponse.json({ success: true, team, me: gate.ctx.actorUserId });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
