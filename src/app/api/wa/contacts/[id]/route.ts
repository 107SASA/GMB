import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { updateContact } from '@/services/wa/contacts';

export const dynamic = 'force-dynamic';

/** Rename, change tags, or mark "do not message": { name?, tags?, optedOut?: true }. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const { id } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  try {
    const contact = await updateContact(gate.ctx.businessId, id, body);
    if (!contact) return NextResponse.json({ success: false, error: 'Contact not found.' }, { status: 404 });
    return NextResponse.json({ success: true, contact });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
