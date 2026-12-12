import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { getWorkspaceStanding } from '@/services/wa/account';

export const dynamic = 'force-dynamic';

/** Business verification + daily messaging limit for the connected number, read live from Meta. */
export async function GET() {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    const standing = await getWorkspaceStanding(gate.ctx.businessId);
    return NextResponse.json({ success: true, standing });
  } catch {
    return NextResponse.json({ success: true, standing: null });
  }
}
