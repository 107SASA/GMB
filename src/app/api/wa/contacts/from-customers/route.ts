import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { importExistingCustomers } from '@/services/wa/contacts';

export const dynamic = 'force-dynamic';

/** Copy the workspace's existing customers (with a phone) into contacts: { tags, consent }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  try {
    const summary = await importExistingCustomers(gate.ctx.businessId, { tags: body.tags, consent: body.consent === true });
    return NextResponse.json({ success: true, ...summary });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
