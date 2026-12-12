import { NextResponse } from 'next/server';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import { addOwnerAndMaybeSend } from '@/services/admin/adminFreeReport';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/**
 * Super admin: add the owner's number to a report made here (with or without
 * one) and send it on WhatsApp. Body: { businessId, phone, personName? }
 */
export async function POST(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  try {
    const result = await addOwnerAndMaybeSend({
      businessId: String(body.businessId || ''),
      phone: String(body.phone || ''),
      personName: typeof body.personName === 'string' ? body.personName : undefined,
      send: true,
      adminUserId: String(auth.userId),
      adminEmail: auth.user?.email,
    });
    if (!result.ok) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error('[admin-free-report] send error:', error);
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
