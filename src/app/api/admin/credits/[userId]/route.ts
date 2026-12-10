import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import User from '@/models/User';
import ReferralCredit from '@/models/ReferralCredit';
import { creditBalance } from '@/lib/referralCredits';
import { creditRowView } from '@/services/referrals/customerReferral';
import { workspaceCreditStatuses } from '@/services/referrals/freeMonths';

export const dynamic = 'force-dynamic';

/** Admin → Credits → one customer's full credit history (incl. who added what). */
export async function GET(_req: Request, ctx: { params: Promise<{ userId: string }> }) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  const { userId } = await ctx.params;
  if (!mongoose.Types.ObjectId.isValid(userId)) {
    return NextResponse.json({ success: false, error: 'Customer not found' }, { status: 400 });
  }
  try {
    await dbConnect();
    const [user, rows] = await Promise.all([
      User.findById(userId).select('fullName phone referralCode').lean<any>(),
      ReferralCredit.find({ userId }).sort({ createdAt: -1 }).lean<any[]>(),
    ]);
    if (!user) return NextResponse.json({ success: false, error: 'Customer not found' }, { status: 404 });
    const workspaces = await workspaceCreditStatuses(userId);
    return NextResponse.json({
      success: true,
      customer: { userId, name: user.fullName, phone: user.phone ?? null, referralCode: user.referralCode ?? null },
      balanceMonths: creditBalance(rows),
      workspaces,
      history: rows.map((r) => ({ ...creditRowView(r), reason: r.kind === 'used' ? null : r.reason ?? null, adminEmail: r.adminEmail ?? null })),
    });
  } catch (error: any) {
    console.error('[admin/credits/:id] GET failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load history' }, { status: 500 });
  }
}
