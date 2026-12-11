import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { bulkTag, deleteContacts } from '@/services/wa/contacts';

export const dynamic = 'force-dynamic';

/** { action: 'delete' | 'tag' | 'untag', ids: string[], tag? } */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
  if (!ids.length) return NextResponse.json({ success: false, error: 'Select some contacts first.' }, { status: 400 });
  try {
    if (body.action === 'delete') return NextResponse.json({ success: true, ...(await deleteContacts(gate.ctx.businessId, ids)) });
    if (body.action === 'tag' || body.action === 'untag') {
      const changed = await bulkTag(gate.ctx.businessId, ids, String(body.tag || ''), body.action === 'untag');
      return NextResponse.json({ success: true, changed });
    }
    return NextResponse.json({ success: false, error: 'Unknown action' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
