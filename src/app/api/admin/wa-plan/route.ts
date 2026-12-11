import { NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import AdminActionLog from '@/models/AdminActionLog';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import { getWaPlan, publicWaPlan, saveWaPlan } from '@/services/wa/billing';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** Super admin: the WhatsApp Marketing package's plan (name, monthly + yearly price, features, on sale or not). */
export async function GET() {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json({ success: true, plan: publicWaPlan(await getWaPlan()) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  try {
    const before = publicWaPlan(await getWaPlan());
    const plan = await saveWaPlan(body, String(auth.userId));
    await dbConnect();
    await AdminActionLog.create({
      adminUserId: auth.userId,
      adminEmail: auth.user?.email,
      action: 'wa_plan.update',
      metadata: { before, after: plan },
    });
    return NextResponse.json({ success: true, plan });
  } catch (error: any) {
    return NextResponse.json({ success: false, error: error?.message || toFriendlyMessage(error) }, { status: 400 });
  }
}
