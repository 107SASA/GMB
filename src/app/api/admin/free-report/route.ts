import { NextResponse } from 'next/server';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import { adminFreeReportStatus, generateAdminFreeReport, recentAdminFreeReports } from '@/services/admin/adminFreeReport';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** Super admin: GET ?auditId= → that report's progress; GET → recent admin-generated reports. */
export async function GET(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  try {
    const auditId = new URL(req.url).searchParams.get('auditId');
    if (auditId) {
      const report = await adminFreeReportStatus(auditId);
      if (!report) return NextResponse.json({ success: false, error: 'Report not found' }, { status: 404 });
      return NextResponse.json({ success: true, report });
    }
    return NextResponse.json({ success: true, reports: await recentAdminFreeReports() });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

/**
 * Super admin: generate a free report without OTP.
 * Body: { business: SelectedBusiness, phone, personName?, sendWhatsApp: boolean, fresh?: boolean }
 */
export async function POST(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  if (typeof body.sendWhatsApp !== 'boolean') {
    return NextResponse.json({ success: false, error: 'Choose whether to send the report on WhatsApp.' }, { status: 400 });
  }
  try {
    const result = await generateAdminFreeReport({
      adminUserId: String(auth.userId),
      adminEmail: auth.user?.email,
      phone: String(body.phone || ''),
      personName: typeof body.personName === 'string' ? body.personName : undefined,
      sendWhatsApp: body.sendWhatsApp,
      fresh: body.fresh === true,
      business: body.business || {},
    });
    if (!result.ok) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    console.error('[admin-free-report] error:', error);
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
