import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { listWorkspaceTemplates, submitTemplate, syncTemplates } from '@/services/wa/templates';

export const dynamic = 'force-dynamic';

/** Templates of this workspace. ?sync=1 first pulls current statuses from Meta. */
export async function GET(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    if (new URL(req.url).searchParams.get('sync') === '1') await syncTemplates(gate.ctx.businessId);
    return NextResponse.json({ success: true, templates: await listWorkspaceTemplates(gate.ctx.businessId) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

/** Create a template and submit it to Meta for approval. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  try {
    const res = await submitTemplate(gate.ctx.businessId, gate.ctx.actorUserId, body);
    if (!res.ok) return NextResponse.json({ success: false, error: res.error, problems: res.problems || [] }, { status: res.status });
    return NextResponse.json({ success: true, template: res.template });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
