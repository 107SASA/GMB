import mongoose from 'mongoose';
import { addMonths } from 'date-fns';
import dbConnect from '@/lib/mongodb';
import Business from '@/models/Business';
import User from '@/models/User';
import ReferralCredit from '@/models/ReferralCredit';
import { BALANCE_ROW_FILTER, creditBalance } from '@/lib/referralCredits';
import { creditAccessActive } from '@/lib/billing/entitlements';
import { isWorkspaceUnlocked } from '@/lib/workspaceAccess';

/**
 * Free months WITHOUT autopay (Business.creditAccessUntil): the full plan for
 * N calendar months; nothing is charged and nothing renews — when the date
 * passes it locks again like any free account. Used in two cases only:
 *  - a paid plan ended without renewing and the owner was holding credit
 *    (openFreeMonthsFromHeldCredit — automatic);
 *  - a super admin's "start now without autopay" override.
 * The normal way to use credit is at checkout, with autopay
 * (services/referrals/creditCheckout.ts). Rules: src/lib/referralCredits.ts.
 */

export type WorkspaceCreditStatus = {
  businessId: string;
  name: string;
  /** Paid plan, trial or payment grace (credit is held, not used). */
  paying: boolean;
  /** Free month running until (null = none). */
  creditAccessUntil: Date | null;
  /** Autopay set up and the first charge is later (free trial / credit at checkout): free until then. */
  autopayStartsAt: Date | null;
};

const BIZ_FIELDS = 'name userId isDeleted createdAt subscriptionStatus trialEndsAt trialCancelledAt paymentGraceEndsAt paymentAccessHold creditAccessUntil';

/** Paying = has access WITHOUT counting credits (or is in a payment problem). */
export function isPayingWorkspace(b: any, ownerPlan?: string | null, now = new Date()): boolean {
  if (b?.subscriptionStatus === 'past_due') return true;
  return isWorkspaceUnlocked({
    subscriptionStatus: b?.subscriptionStatus,
    userSubscriptionPlan: ownerPlan,
    businessCreatedAt: b?.createdAt,
    trialEndsAt: b?.trialEndsAt,
    trialCancelledAt: b?.trialCancelledAt,
    paymentGraceEndsAt: b?.paymentGraceEndsAt,
    paymentAccessHold: b?.paymentAccessHold,
    creditAccessUntil: null,
    now,
  });
}

function statusOf(b: any, ownerPlan?: string | null, now = new Date()): WorkspaceCreditStatus {
  return {
    businessId: String(b._id),
    name: b.name || 'Workspace',
    paying: isPayingWorkspace(b, ownerPlan, now),
    creditAccessUntil: creditAccessActive(b, now) ? new Date(b.creditAccessUntil) : null,
    autopayStartsAt:
      b.subscriptionStatus === 'trial_active' && !b.trialCancelledAt && b.trialEndsAt && new Date(b.trialEndsAt) > now
        ? new Date(b.trialEndsAt)
        : null,
  };
}

/** Every workspace of an owner with its credit status (oldest first). */
export async function workspaceCreditStatuses(userId: string): Promise<WorkspaceCreditStatus[]> {
  await dbConnect();
  const [owner, businesses] = await Promise.all([
    User.findById(userId).select('subscriptionPlan').lean<any>(),
    Business.find({ userId, isDeleted: { $ne: true } }).select(BIZ_FIELDS).sort({ createdAt: 1 }).lean<any[]>(),
  ]);
  return businesses.map((b) => statusOf(b, owner?.subscriptionPlan));
}

export async function workspaceCreditStatus(userId: string, businessId: string): Promise<WorkspaceCreditStatus | null> {
  if (!mongoose.Types.ObjectId.isValid(businessId)) return null;
  await dbConnect();
  const [owner, b] = await Promise.all([
    User.findById(userId).select('subscriptionPlan').lean<any>(),
    Business.findOne({ _id: businessId, userId, isDeleted: { $ne: true } }).select(BIZ_FIELDS).lean<any>(),
  ]);
  return b ? statusOf(b, owner?.subscriptionPlan) : null;
}

export async function creditBalanceFor(userId: string): Promise<number> {
  await dbConnect();
  const rows = await ReferralCredit.find({ userId, ...BALANCE_ROW_FILTER }).select('kind status months').lean();
  return creditBalance(rows as any[]);
}

export type StartFreeMonthsResult =
  | { ok: true; accessUntil: Date; balanceMonths: number }
  | { ok: false; code: 'NOT_FOUND' | 'PAYING' | 'HELD' | 'NO_CREDIT'; error: string };

/**
 * Spends `months` of the owner's credit on one of their workspaces. A free
 * month already running is extended (back to back). Safe against two taps at
 * once: the spend row is written first and taken back if it overdraws.
 */
export async function startFreeMonths(input: {
  userId: string;
  businessId: string;
  months: number;
  startedBy: 'owner' | 'admin' | 'auto';
  adminUserId?: string;
  adminEmail?: string;
}): Promise<StartFreeMonthsResult> {
  await dbConnect();
  const months = Math.floor(input.months);
  if (!(months >= 1)) return { ok: false, code: 'NO_CREDIT', error: 'Choose at least 1 month.' };
  if (!mongoose.Types.ObjectId.isValid(input.businessId)) return { ok: false, code: 'NOT_FOUND', error: 'Workspace not found.' };

  const [owner, b] = await Promise.all([
    User.findById(input.userId).select('subscriptionPlan role isDeleted').lean<any>(),
    Business.findOne({ _id: input.businessId, userId: input.userId, isDeleted: { $ne: true } }).select(BIZ_FIELDS).lean<any>(),
  ]);
  if (!owner || owner.isDeleted || owner.role !== 'CLIENT' || !b) return { ok: false, code: 'NOT_FOUND', error: 'Workspace not found.' };
  if (b.paymentAccessHold === true) return { ok: false, code: 'HELD', error: 'This workspace is on hold. Please contact support.' };
  if (isPayingWorkspace(b, owner.subscriptionPlan)) {
    return { ok: false, code: 'PAYING', error: 'This workspace already has a paid plan. Your credit stays saved for later.' };
  }
  if ((await creditBalanceFor(input.userId)) < months) {
    return { ok: false, code: 'NO_CREDIT', error: months === 1 ? 'You have no free month credit left.' : `You have less than ${months} months of credit.` };
  }

  // 1) Spend first, then check the balance did not go below zero.
  const spend = await ReferralCredit.create({
    userId: input.userId,
    kind: 'used',
    status: 'earned',
    months: -months,
    businessId: b._id,
    businessName: b.name,
    startedBy: input.startedBy,
    adminUserId: input.adminUserId ?? null,
    adminEmail: input.adminEmail,
  });
  if ((await creditBalanceFor(input.userId)) < 0) {
    await ReferralCredit.deleteOne({ _id: spend._id });
    return { ok: false, code: 'NO_CREDIT', error: 'You have no free month credit left.' };
  }

  // 2) Open the workspace: from now, or after a free month already running.
  let accessUntil: Date | null = null;
  for (let attempt = 0; attempt < 5 && !accessUntil; attempt++) {
    const cur = await Business.findById(b._id).select('creditAccessUntil').lean<{ creditAccessUntil?: Date }>();
    const now = new Date();
    const base = cur?.creditAccessUntil && new Date(cur.creditAccessUntil) > now ? new Date(cur.creditAccessUntil) : now;
    const next = addMonths(base, months);
    const res = await Business.updateOne(
      { _id: b._id, creditAccessUntil: cur?.creditAccessUntil ?? null },
      { $set: { creditAccessUntil: next } }
    );
    if (res.modifiedCount) accessUntil = next;
  }
  if (!accessUntil) {
    await ReferralCredit.deleteOne({ _id: spend._id });
    throw new Error('Could not start the free month — please try again');
  }
  await ReferralCredit.updateOne({ _id: spend._id }, { $set: { accessUntil } });

  // 3) Work held while it was unpaid (recent reviews' AI replies) resumes.
  try {
    const { resumeHeldWork } = await import('@/services/billing/planAccess');
    await resumeHeldWork(String(b._id));
  } catch (err: any) {
    console.warn('[freeMonths] resumeHeldWork failed:', err?.message);
  }

  return { ok: true, accessUntil, balanceMonths: await creditBalanceFor(input.userId) };
}

/**
 * A workspace's paid plan (or free trial) ended without renewing: all the
 * credit the owner was holding opens free months on it right away. Never
 * throws — billing state is already applied by the caller.
 */
export async function openFreeMonthsFromHeldCredit(businessId: string): Promise<StartFreeMonthsResult | null> {
  try {
    await dbConnect();
    const b = await Business.findById(businessId).select('userId isDeleted').lean<{ userId?: unknown; isDeleted?: boolean }>();
    if (!b?.userId || b.isDeleted) return null;
    const userId = String(b.userId);
    const balance = await creditBalanceFor(userId);
    if (balance < 1) return null;
    const result = await startFreeMonths({ userId, businessId, months: balance, startedBy: 'auto' });
    if (result.ok) console.log(`[freeMonths] plan ended for ${businessId}: ${balance} held month(s) opened, free until ${result.accessUntil.toISOString()}`);
    return result;
  } catch (err: any) {
    console.error('[freeMonths] opening held credit failed for', businessId, err?.message);
    return null;
  }
}

/**
 * Daily backup for openFreeMonthsFromHeldCredit: workspaces whose plan ended
 * in the last few days (a missed hook) and whose owner still holds credit.
 */
export async function sweepHeldCreditForEndedPlans(days = 3, now = new Date()): Promise<{ checked: number; opened: number }> {
  await dbConnect();
  const ended: any[] = await Business.find({
    subscriptionStatus: 'canceled',
    subscriptionCanceledAt: { $gte: new Date(now.getTime() - days * 86_400_000) },
    isDeleted: { $ne: true },
    paymentAccessHold: { $ne: true },
    $or: [{ creditAccessUntil: null }, { creditAccessUntil: { $lte: now } }],
  }).select('_id').limit(500).lean();
  let opened = 0;
  for (const b of ended) if ((await openFreeMonthsFromHeldCredit(String(b._id)))?.ok) opened++;
  return { checked: ended.length, opened };
}
