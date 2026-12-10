import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import User from '@/models/User';
import Business from '@/models/Business';
import ReferralCredit from '@/models/ReferralCredit';
import AdminActionLog from '@/models/AdminActionLog';
import { MAX_ADMIN_ADJUST_MONTHS } from '@/lib/referralCredits';

export const dynamic = 'force-dynamic';

/**
 * Admin → Credits: which customer holds how many free months, and manual
 * add / remove (src/lib/referralCredits.ts). Super Admin only.
 *
 * GET           customers with any credit history, highest balance first
 * GET ?q=…      search customers by name / phone / email (to add credit to anyone)
 * POST          { userId, months (+/-), reason, startNow?, businessId? } — one
 *               history row + admin log. startNow (adding only): if that
 *               workspace is not paying, the months are used right away and
 *               it opens at once; a paying workspace just keeps the credit.
 */

async function balancesFor(userIds: mongoose.Types.ObjectId[]) {
  const rows = await ReferralCredit.aggregate([
    { $match: { userId: { $in: userIds }, status: { $ne: 'void' } } },
    {
      $group: {
        _id: '$userId',
        // Same rule as countsTowardBalance(): earned rows + months held by a checkout waiting for autopay.
        balance: { $sum: { $cond: [{ $or: [{ $eq: ['$status', 'earned'] }, { $and: [{ $eq: ['$kind', 'used'] }, { $eq: ['$status', 'pending'] }] }] }, '$months', 0] } },
        joined: { $sum: { $cond: [{ $eq: ['$kind', 'referral'] }, 1, 0] } },
        paid: { $sum: { $cond: [{ $and: [{ $eq: ['$kind', 'referral'] }, { $eq: ['$status', 'earned'] }] }, 1, 0] } },
        lastAt: { $max: '$updatedAt' },
      },
    },
  ]);
  return new Map(rows.map((r: any) => [String(r._id), r]));
}

async function describe(users: any[]) {
  const ids = users.map((u) => u._id);
  const [stats, businesses] = await Promise.all([
    balancesFor(ids),
    Business.find({ userId: { $in: ids }, isDeleted: { $ne: true } }).select('userId name createdAt').sort({ createdAt: 1 }).lean(),
  ]);
  const firstBusiness = new Map<string, string>();
  for (const b of businesses as any[]) if (!firstBusiness.has(String(b.userId))) firstBusiness.set(String(b.userId), b.name);
  return users.map((u) => {
    const s: any = stats.get(String(u._id));
    return {
      userId: String(u._id),
      name: u.fullName,
      phone: u.phone ?? null,
      businessName: firstBusiness.get(String(u._id)) ?? null,
      referralCode: u.referralCode ?? null,
      balanceMonths: s?.balance ?? 0,
      joined: s?.joined ?? 0,
      paid: s?.paid ?? 0,
      lastAt: s?.lastAt ?? null,
    };
  });
}

export async function GET(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  try {
    await dbConnect();
    const q = (new URL(req.url).searchParams.get('q') || '').trim().slice(0, 60);
    let users: any[];
    if (q) {
      const rx = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
      users = await User.find({ role: 'CLIENT', isDeleted: { $ne: true }, $or: [{ fullName: rx }, { phone: rx }, { email: rx }, { referralCode: rx }] })
        .select('fullName phone referralCode')
        .limit(25)
        .lean();
    } else {
      const holderIds = await ReferralCredit.distinct('userId', { status: { $ne: 'void' } });
      users = await User.find({ _id: { $in: holderIds } }).select('fullName phone referralCode').lean();
    }
    const customers = (await describe(users)).sort(
      (a, b) => b.balanceMonths - a.balanceMonths || b.joined - a.joined || a.name.localeCompare(b.name)
    );
    const totals = {
      customersWithCredit: customers.filter((c) => c.balanceMonths > 0).length,
      monthsOutstanding: customers.reduce((s, c) => s + Math.max(0, c.balanceMonths), 0),
      referralsJoined: customers.reduce((s, c) => s + c.joined, 0),
      referralsPaid: customers.reduce((s, c) => s + c.paid, 0),
    };
    return NextResponse.json({ success: true, customers, totals: q ? null : totals });
  } catch (error: any) {
    console.error('[admin/credits] GET failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load credits' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  try {
    await dbConnect();
    const body = await req.json().catch(() => ({}));
    const userId = body?.userId;
    const months = Number(body?.months);
    const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
    if (typeof userId !== 'string' || !mongoose.Types.ObjectId.isValid(userId)) {
      return NextResponse.json({ success: false, error: 'Choose a customer.' }, { status: 400 });
    }
    if (!Number.isInteger(months) || months === 0 || Math.abs(months) > MAX_ADMIN_ADJUST_MONTHS) {
      return NextResponse.json({ success: false, error: `Months must be a whole number from -${MAX_ADMIN_ADJUST_MONTHS} to ${MAX_ADMIN_ADJUST_MONTHS}, not 0.` }, { status: 400 });
    }
    if (reason.length < 3) {
      return NextResponse.json({ success: false, error: 'Please write a reason.' }, { status: 400 });
    }
    const customer: any = await User.findOne({ _id: userId, role: 'CLIENT', isDeleted: { $ne: true } }).select('fullName').lean();
    if (!customer) return NextResponse.json({ success: false, error: 'Customer not found.' }, { status: 404 });

    if (months < 0) {
      const [s] = [...(await balancesFor([new mongoose.Types.ObjectId(userId)])).values()] as any[];
      const balance = s?.balance ?? 0;
      if (balance + months < 0) {
        return NextResponse.json({ success: false, error: `This customer has only ${balance} month(s) of credit.` }, { status: 400 });
      }
    }

    const admin: any = await User.findById(auth.userId).select('email').lean();
    const row = await ReferralCredit.create({
      userId,
      kind: 'admin',
      status: 'earned',
      months,
      reason,
      adminUserId: auth.userId,
      adminEmail: admin?.email,
    });
    await AdminActionLog.create({
      adminUserId: auth.userId,
      adminEmail: admin?.email,
      action: months > 0 ? 'credits.add' : 'credits.remove',
      targetUserId: userId,
      metadata: { months, reason, creditId: String(row._id), customerName: customer.fullName },
    }).catch((err: any) => console.error('[admin/credits] action log failed:', err?.message));

    // "Start it now": open the chosen (not paying) workspace with these months.
    let started: { accessUntil: Date } | null = null;
    let note: string | null = null;
    if (months > 0 && body?.startNow === true) {
      const { startFreeMonths, workspaceCreditStatuses } = await import('@/services/referrals/freeMonths');
      let businessId = typeof body?.businessId === 'string' ? body.businessId : '';
      if (!businessId) businessId = (await workspaceCreditStatuses(userId)).find((w) => !w.paying)?.businessId ?? '';
      if (!businessId) {
        note = 'Credit added. Not started — this customer has no workspace without a paid plan.';
      } else {
        const r = await startFreeMonths({ userId, businessId, months, startedBy: 'admin', adminUserId: auth.userId, adminEmail: admin?.email });
        if (r.ok) started = { accessUntil: r.accessUntil };
        else note = `Credit added. Not started — ${r.error}`;
      }
    }

    return NextResponse.json({ success: true, started, note });
  } catch (error: any) {
    console.error('[admin/credits] POST failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to update credit' }, { status: 500 });
  }
}
