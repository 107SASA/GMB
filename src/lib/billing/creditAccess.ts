import dbConnect from '@/lib/mongodb';
import Business from '@/models/Business';
import { creditAccessActive } from './entitlements';

/**
 * DB lookup for "is a free month from credits running on this workspace?"
 * (src/lib/referralCredits.ts). The pure rule is creditAccessActive() in
 * entitlements.ts; this is for the user-level gates (module access, usage
 * limits) that otherwise only read the account's own Subscription.
 */
export async function workspaceCreditActive(businessId: unknown, now = new Date()): Promise<boolean> {
  if (!businessId) return false;
  try {
    await dbConnect();
    const b = await Business.findOne({ _id: businessId, isDeleted: { $ne: true } })
      .select('creditAccessUntil paymentAccessHold')
      .lean<{ creditAccessUntil?: Date; paymentAccessHold?: boolean }>();
    return creditAccessActive(b, now);
  } catch {
    return false;
  }
}
