import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import User from '@/models/User';
import { requireClient } from '@/lib/auth';
import { areaFilter } from '@/lib/accountArea';
import { normalizePhoneE164, phoneDedupeKey } from '@/lib/phone';
import {
  BUSINESS_STAFF_ROLE,
  MAX_STAFF_PER_OWNER,
  staffPlaceholderEmail,
} from '@/lib/businessStaff';

export const dynamic = 'force-dynamic';

/**
 * Dashboard → Settings → Team: the business owner's staff logins
 * (see src/lib/businessStaff.ts). Owner only — staff are refused here and in
 * src/proxy.ts. Adding someone sends them nothing; the owner tells them to
 * log in with their number.
 */
async function requireOwner() {
  const auth = await requireClient();
  if (!auth.ok) return auth;
  if (auth.staff || (auth.user as any).role !== 'CLIENT') {
    return {
      ok: false as const,
      response: NextResponse.json(
        { success: false, error: 'Only the business owner can manage the team.', code: 'OWNER_ONLY' },
        { status: 403 }
      ),
    };
  }
  return auth;
}

function toMember(u: any) {
  return {
    id: String(u._id),
    fullName: u.fullName,
    phone: u.phone,
    addedAt: u.createdAt,
    lastLoginAt: u.lastLoginAt ?? null,
  };
}

export async function GET() {
  const auth = await requireOwner();
  if (!auth.ok) return auth.response;
  try {
    await dbConnect();
    const members = await User.find({ staffOwnerId: auth.userId, ...areaFilter('business-staff') })
      .select('fullName phone createdAt lastLoginAt')
      .sort({ createdAt: 1 })
      .lean();
    return NextResponse.json({ success: true, members: members.map(toMember), max: MAX_STAFF_PER_OWNER });
  } catch (error: any) {
    console.error('[team] GET failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Could not load your team. Please try again.' }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const auth = await requireOwner();
  if (!auth.ok) return auth.response;
  try {
    await dbConnect();
    const body = await req.json().catch(() => ({}));
    const fullName = typeof body?.fullName === 'string' ? body.fullName.trim().slice(0, 80) : '';
    const phone = normalizePhoneE164(String(body?.phone ?? ''));

    if (!fullName) {
      return NextResponse.json({ success: false, error: "Please enter your staff member's name." }, { status: 400 });
    }
    if (!phone) {
      return NextResponse.json({ success: false, error: 'Please enter a valid mobile number.' }, { status: 400 });
    }

    const count = await User.countDocuments({ staffOwnerId: auth.userId, ...areaFilter('business-staff') });
    if (count >= MAX_STAFF_PER_OWNER) {
      return NextResponse.json(
        { success: false, error: `You can add up to ${MAX_STAFF_PER_OWNER} team members. Remove someone to add another.` },
        { status: 400 }
      );
    }

    // Same matching as phone login (exact, then last-10-digits), so the number
    // can never log in to two different places.
    const key = phoneDedupeKey(phone);
    const sameNumber = (area: 'customer' | 'business-staff') =>
      User.findOne({
        $or: [{ phone }, ...(key ? [{ phone: { $regex: `${key}$` } }] : [])],
        ...areaFilter(area),
      })
        .select('_id staffOwnerId')
        .lean<{ _id: unknown; staffOwnerId?: unknown }>();

    const [customer, staff] = await Promise.all([sameNumber('customer'), sameNumber('business-staff')]);
    if (customer) {
      const own = String(customer._id) === auth.userId;
      return NextResponse.json(
        {
          success: false,
          error: own
            ? 'This is your own number. Add a different number for your staff member.'
            : 'This number already has its own Growwmatics account, so it cannot be added as staff. Please use a different number.',
        },
        { status: 409 }
      );
    }
    if (staff) {
      const mine = String(staff.staffOwnerId) === auth.userId;
      return NextResponse.json(
        {
          success: false,
          error: mine
            ? 'This person is already in your team.'
            : 'This number is already a team member of another business. Please use a different number.',
        },
        { status: 409 }
      );
    }

    const created = await User.create({
      fullName,
      phone,
      email: staffPlaceholderEmail(phone),
      role: BUSINESS_STAFF_ROLE,
      staffOwnerId: auth.userId,
      isEmailVerified: false,
      onboardingCompleted: true,
    });

    return NextResponse.json({ success: true, member: toMember(created.toObject()) }, { status: 201 });
  } catch (error: any) {
    if (error?.code === 11000) {
      return NextResponse.json(
        { success: false, error: 'This number is already a team member. Please use a different number.' },
        { status: 409 }
      );
    }
    console.error('[team] POST failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Could not add this team member. Please try again.' }, { status: 500 });
  }
}

/** Remove a staff member: their login is deleted and they are signed out at once. */
export async function DELETE(req: Request) {
  const auth = await requireOwner();
  if (!auth.ok) return auth.response;
  try {
    await dbConnect();
    const id = new URL(req.url).searchParams.get('id');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: 'Team member not found.' }, { status: 400 });
    }
    const result = await User.deleteOne({ _id: id, staffOwnerId: auth.userId, ...areaFilter('business-staff') });
    if (result.deletedCount === 0) {
      return NextResponse.json({ success: false, error: 'Team member not found.' }, { status: 404 });
    }
    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('[team] DELETE failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Could not remove this team member. Please try again.' }, { status: 500 });
  }
}
