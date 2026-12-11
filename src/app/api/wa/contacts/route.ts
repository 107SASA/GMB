import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';
import { listContacts, upsertContacts } from '@/services/wa/contacts';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const url = new URL(req.url);
  try {
    const result = await listContacts(gate.ctx.businessId, {
      q: url.searchParams.get('q') || '',
      tag: url.searchParams.get('tag') || '',
      filter: url.searchParams.get('filter') || '',
      page: Number(url.searchParams.get('page')) || 1,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

/** Add one contact: { name, phone, tags, consent }. */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  try {
    const res = await upsertContacts(gate.ctx.businessId, [{ name: body.name, phone: body.phone, tags: body.tags }], { consent: body.consent === true, source: 'manual' });
    if (res.invalid) return NextResponse.json({ success: false, error: 'Enter a valid mobile number (with country code if outside India).' }, { status: 400 });
    return NextResponse.json({ success: true, added: res.added, updated: res.updated });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
