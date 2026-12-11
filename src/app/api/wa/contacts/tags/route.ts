import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { tagSummary } from '@/services/wa/contacts';

export const dynamic = 'force-dynamic';

export async function GET() {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    return NextResponse.json({ success: true, tags: await tagSummary(gate.ctx.businessId) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
