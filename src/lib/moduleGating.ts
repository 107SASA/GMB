import { NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import Subscription, { type ModuleKey } from '@/models/Subscription';
import User from '@/models/User';
import { userCanUseModule } from '@/lib/billing/entitlements';
import { ALWAYS_FREE_MODULE } from '@/lib/billing/billingPolicy';
import { requireWorkspacePlan } from '@/lib/planGate';

/**
 * Server-side module entitlement check — the real enforcer behind the
 * mobile app's presentation-only locks. Returns the guard-style
 * discriminated union used everywhere else.
 *
 * SUPER_ADMIN is always allowed; everyone else follows userCanUseModule()
 * (lib/billing/entitlements.ts — the same rules the mobile app mirrors):
 *  - no Subscription doc (legacy, pre-billing account) → allowed
 *  - the always-free module → allowed
 *  - authorized free trial (trialSource 'offer', not expired) → allowed. A
 *    'Trialing' record WITHOUT trialSource is the old 14-day schema default —
 *    never a real trial — and falls through to the modules map.
 *  - paid again but held for a super-admin release → locked
 *  - payment failure (PastDue): allowed during the grace period frozen at
 *    Day 0; afterwards the frozen restricted modules are locked (all paid
 *    modules when the list is missing)
 *  - otherwise → modules[module].enabled, else 403 { error: "MODULE_LOCKED", module }
 */
export async function requireModule(
  userId: string,
  module: ModuleKey,
  /** The workspace the route acts on. Paid modules also need THIS workspace
   *  to have plan access (lib/planGate.ts) — the user-level check alone let
   *  one paid workspace unlock every other workspace of the same owner. */
  businessId?: string
): Promise<{ ok: true } | { ok: false; response: NextResponse }> {
  await dbConnect();

  const [user, subscription] = await Promise.all([
    User.findById(userId).select('role').lean() as Promise<any>,
    Subscription.findOne({ userId })
      .select('billingStatus trialStatus trialSource modules paymentGraceEndsAt restrictedModules accessHold')
      .lean() as Promise<any>,
  ]);

  if (user?.role === 'SUPER_ADMIN') return { ok: true };
  if (userCanUseModule(subscription, module)) {
    if (!businessId || module === ALWAYS_FREE_MODULE) return { ok: true };
    return requireWorkspacePlan(userId, businessId, module);
  }

  // A free month from credits on THIS workspace opens every paid module,
  // even though the account itself never paid (lib/referralCredits.ts).
  if (businessId) {
    const { workspaceCreditActive } = await import('@/lib/billing/creditAccess');
    if (await workspaceCreditActive(businessId)) return requireWorkspacePlan(userId, businessId, module);
  }

  return {
    ok: false,
    response: NextResponse.json({ error: 'MODULE_LOCKED', module }, { status: 403 }),
  };
}

/**
 * CRM routes (leads, follow-ups, calls, card scan): the paid sales_agent
 * check first; an unpaid workspace then gets the Free CRM tier (lib/freeCrm.ts)
 * — CRM + visiting-card scan, within the Free plan's limits. The WhatsApp
 * inbox (same module) keeps using requireModule and stays paid-only.
 */
export async function requireCrmModule(
  userId: string,
  businessId: string
): Promise<{ ok: true; free?: boolean } | { ok: false; response: NextResponse }> {
  const paid = await requireModule(userId, 'sales_agent', businessId);
  if (paid.ok) return paid;
  const { freeCrmAllowed } = await import('@/lib/freeCrm');
  if (await freeCrmAllowed(userId, businessId)) return { ok: true, free: true };
  return paid;
}
