import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { upsertContacts } from '@/services/wa/contacts';

export const dynamic = 'force-dynamic';

/** Save previewed rows: { rows: [{name, phone, tags}], tags, consent }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 1000) : [];
  if (!rows.length) return NextResponse.json({ success: false, error: 'Nothing to import.' }, { status: 400 });
  try {
    const summary = await upsertContacts(gate.ctx.businessId, rows, { tags: body.tags, consent: body.consent === true, source: 'import' });
    return NextResponse.json({ success: true, ...summary });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
