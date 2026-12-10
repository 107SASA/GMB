import { NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import User from '@/models/User';
import Subscription from '@/models/Subscription';
import { requireClient } from '@/lib/auth';

const SAFE_FIELDS = 'fullName email phone role organizationId activeBusinessId businessIds freemiumAuditGate productTourCompletedAt';

export async function GET() {
  const auth = await requireClient();
  if (!auth.ok) return auth.response;

  await dbConnect();

  const user = await User.findById(auth.userId, SAFE_FIELDS).lean();
  if (!user) {
    return NextResponse.json({ success: false, error: 'User not found' }, { status: 404 });
  }

  const subscription = await Subscription.findOne(
    { userId: auth.userId },
    'planType billingStatus trialStatus trialSource modules paymentGraceEndsAt restrictedModules accessHold'
  ).lean();

  // A business staff login (lib/businessStaff.ts) shows the staff member's
  // own name and number; workspaces and plan below are the owner's.
  const staff = auth.staff;
  const staffSaved = staff
    ? ((await User.findById(staff.id).select('activeBusinessId').lean()) as any)
    : null;

  return NextResponse.json({
    success: true,
    user: {
      id: staff ? staff.id : (user._id as any).toString(),
      name: staff ? staff.fullName : (user as any).fullName,
      email: staff ? null : (user as any).email,
      // The login identity (phone + WhatsApp OTP) — shown instead of a placeholder email.
      phone: staff ? staff.phone : (user as any).phone ?? null,
      role: staff ? 'BUSINESS_STAFF' : (user as any).role,
      isStaff: !!staff,
      organizationId: (user as any).organizationId?.toString() ?? null,
      activeBusinessId: (staff ? staffSaved?.activeBusinessId : (user as any).activeBusinessId)?.toString() ?? null,
      businessIds: ((user as any).businessIds ?? []).map((id: any) => id.toString()),
      freemiumAuditGate: (user as any).freemiumAuditGate
        ? {
            active: !!(user as any).freemiumAuditGate.active,
            auditUsed: !!(user as any).freemiumAuditGate.auditUsed,
          }
        : null,
      hasCompletedProductTour: !!(user as any).productTourCompletedAt,
      subscription: subscription
        ? {
            planType: (subscription as any).planType,
            billingStatus: (subscription as any).billingStatus,
            trialStatus: (subscription as any).trialStatus,
            // 'offer' only for an authorized free trial — the mobile app must
            // not treat any other 'Trialing' record as a trial (requireModule doesn't).
            trialSource: (subscription as any).trialSource ?? null,
            // Payment failure (PastDue): grace end + locked modules after it; the
            // mobile app mirrors requireModule with these (lib/billing/entitlements.ts).
            paymentGraceEndsAt: (subscription as any).paymentGraceEndsAt ?? null,
            restrictedModules: (subscription as any).restrictedModules ?? null,
            accessHold: (subscription as any).accessHold === true,
            modules: (subscription as any).modules,
          }
        : null,
    },
  });
}
