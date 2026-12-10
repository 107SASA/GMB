import { cookies } from 'next/headers';
import type { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import User from '@/models/User';
import Business from '@/models/Business';
import Lead from '@/models/Lead';
import ReferralCredit from '@/models/ReferralCredit';
import { phoneDedupeKey } from '@/lib/phone';
import {
  MONTHS_PER_PAID_REFERRAL,
  creditBalance,
  generateCustomerCode,
  normalizeCustomerCode,
} from '@/lib/referralCredits';
import {
  REF_COOKIE,
  REF_MAX_AGE_SECONDS,
  createdAfterClick,
  encodeRef,
  parseRef,
  referralLinkPath,
} from '@/lib/partners/referral';

/**
 * Customer Refer & Earn (rules: src/lib/referralCredits.ts). Attribution and
 * crediting are best-effort: a failure is logged and never breaks the form,
 * sign-up or payment that called it.
 */

const idOk = (v: unknown) => !!v && mongoose.Types.ObjectId.isValid(String(v));

// ── Codes ────────────────────────────────────────────────────────────────

/** The owner's code, created on first use. */
export async function getOrCreateReferralCode(userId: string): Promise<string> {
  await dbConnect();
  const user: any = await User.findById(userId).select('referralCode').lean();
  if (user?.referralCode) return user.referralCode;
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = generateCustomerCode();
    if (await User.exists({ referralCode: code })) continue;
    try {
      const res = await User.updateOne(
        { _id: userId, referralCode: { $exists: false } },
        { $set: { referralCode: code } }
      );
      if (res.modifiedCount) return code;
      // Another request set it first — use theirs.
      const again: any = await User.findById(userId).select('referralCode').lean();
      if (again?.referralCode) return again.referralCode;
    } catch (err: any) {
      if (err?.code !== 11000) throw err;
    }
  }
  throw new Error('Could not create a referral code');
}

export function referralLinkFor(code: string): string {
  return referralLinkPath(code);
}

/** An active business owner for this code, or null. */
export async function findReferrerByCode(codeRaw: unknown): Promise<{ _id: mongoose.Types.ObjectId; phone?: string; referralCode: string } | null> {
  const code = normalizeCustomerCode(codeRaw);
  if (!code) return null;
  await dbConnect();
  return User.findOne({ referralCode: code, role: 'CLIENT', isDeleted: { $ne: true } })
    .select('_id phone referralCode')
    .lean<any>();
}

/** Sets the shared referral cookie for a customer code (the caller checked first-click-wins). */
export async function recordCustomerReferralClick(codeRaw: unknown, res: NextResponse): Promise<boolean> {
  const referrer = await findReferrerByCode(codeRaw);
  if (!referrer) return false;
  res.cookies.set(REF_COOKIE, encodeRef(referrer.referralCode, Date.now()), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: REF_MAX_AGE_SECONDS,
  });
  return true;
}

/**
 * Which customer referred this request: a code typed into the form wins (the
 * person said so explicitly), else the cookie from a customer's link. A
 * Growth Partner's link or code is handled first by the partner attribution
 * and then this one skips the lead (it already has a partner).
 */
async function currentCustomerReferral(typed?: { code: unknown; since: Date }) {
  try {
    if (typed && normalizeCustomerCode(typed.code)) {
      const referrer = await findReferrerByCode(typed.code);
      if (referrer) return { referrer, clickedAt: typed.since };
    }
    const store = await cookies();
    const ref = parseRef(store.get(REF_COOKIE)?.value);
    if (!ref || !normalizeCustomerCode(ref.code)) return null;
    const referrer = await findReferrerByCode(ref.code);
    return referrer ? { referrer, clickedAt: ref.clickedAt } : null;
  } catch {
    return null;
  }
}

/**
 * Credits whatever a form just created to its referrer — Growth Partner
 * first (link cookie, else a typed GP- code), then a customer (typed GM-
 * code, else link cookie). `since` = when the request started.
 */
export async function attributeFormReferral(input: {
  leadId?: unknown;
  businessId?: unknown;
  typedCode?: unknown;
  since: Date;
}): Promise<void> {
  const typed = typeof input.typedCode === 'string' && input.typedCode.trim()
    ? { code: input.typedCode.trim().toUpperCase(), since: input.since }
    : undefined;
  const { attributeLeadFromReferral, attributeBusinessFromReferral } = await import('@/services/partners/referralAttribution');
  await Promise.all([
    input.leadId ? attributeLeadFromReferral(input.leadId, typed) : Promise.resolve(false),
    input.businessId ? attributeBusinessFromReferral(input.businessId, typed) : Promise.resolve(false),
  ]);
  await attributeCustomerReferral({ leadId: input.leadId, businessId: input.businessId, typed });
}

/** What the referral-code box shows: who a code belongs to, or null if unknown. */
export async function describeReferralCode(codeRaw: unknown): Promise<{ code: string; label: string } | null> {
  const code = typeof codeRaw === 'string' ? codeRaw.trim().toUpperCase() : '';
  if (normalizeCustomerCode(code)) {
    const referrer = await findReferrerByCode(code);
    if (!referrer) return null;
    const biz: any = await Business.findOne({ userId: referrer._id, isDeleted: { $ne: true } }).sort({ createdAt: 1 }).select('name').lean();
    return { code, label: biz?.name ? `Referred by ${biz.name}` : 'Referred by a Growwmatics customer' };
  }
  const { findActivePartnerByCode } = await import('@/services/partners/referralAttribution');
  const partner = await findActivePartnerByCode(code);
  return partner ? { code: partner.partnerCode, label: 'Referred by a Growwmatics Growth Partner' } : null;
}

/** The code the visitor's referral-link cookie holds, if it is still valid. */
export async function cookieReferralCode(): Promise<string | null> {
  try {
    const store = await cookies();
    return parseRef(store.get(REF_COOKIE)?.value)?.code ?? null;
  } catch {
    return null;
  }
}

// ── Attribution: "Joined" ────────────────────────────────────────────────

/**
 * Records that a business joined through a customer's referral link, as a
 * pending line on the referrer's Refer & Earn page. Call with whatever the
 * form created (free report: both; demo booking: lead; sign-up: business).
 * One line per person: a workspace joins the line of its lead if one exists.
 */
export async function attributeCustomerReferral(input: {
  leadId?: unknown;
  businessId?: unknown;
  typed?: { code: unknown; since: Date };
}): Promise<boolean> {
  try {
    const ref = await currentCustomerReferral(input.typed);
    if (!ref) return false;
    await dbConnect();
    const referrerId = String(ref.referrer._id);
    const referrerKey = phoneDedupeKey(ref.referrer.phone ?? null);

    const business: any = idOk(input.businessId)
      ? await Business.findById(input.businessId).select('_id name userId partnerId createdAt').lean()
      : null;
    let lead: any = idOk(input.leadId)
      ? await Lead.findById(input.leadId).select('_id name businessType phone partnerId createdAt tenantId').lean()
      : null;
    if (lead && lead.tenantId !== 'gmbboost-internal') lead = null;

    // A sign-up's workspace: find the platform lead it belongs to, if any.
    if (business && !lead && business.userId) {
      const { resolveLeadForPayment } = await import('@/services/billing/customerActivation');
      lead = await resolveLeadForPayment(String(business.userId), String(business._id)).catch(() => null);
    }

    // Only new business since the click; never a Growth Partner's lead.
    const businessOk = business && !business.partnerId && createdAfterClick(business.createdAt, ref.clickedAt);
    const leadOk = lead && !lead.partnerId && createdAfterClick(lead.createdAt, ref.clickedAt);
    if (!businessOk && !leadOk) return false;

    // Not yourself.
    if (business && String(business.userId) === referrerId) return false;
    if (lead && referrerKey && phoneDedupeKey(lead.phone) === referrerKey) return false;
    if (business?.userId) {
      const owner: any = await User.findById(business.userId).select('phone').lean();
      if (referrerKey && owner?.phone && phoneDedupeKey(owner.phone) === referrerKey) return false;
    }

    const bizId = businessOk ? business._id : null;
    const leadId = leadOk ? lead._id : null;
    const name = (business?.name || lead?.businessType || lead?.name || '').trim() || 'A business';

    // Already on someone's list (by either id)? Fill in the missing id only.
    const existing: any = await ReferralCredit.findOne({
      $or: [...(bizId ? [{ referredBusinessId: bizId }] : []), ...(leadId ? [{ referredLeadId: leadId }] : [])],
    }).lean();
    if (existing) {
      if (String(existing.userId) !== referrerId) return false;
      const set: Record<string, unknown> = {};
      if (bizId && !existing.referredBusinessId) set.referredBusinessId = bizId;
      if (leadId && !existing.referredLeadId) set.referredLeadId = leadId;
      if (business?.name && existing.referredName === 'A business') set.referredName = name;
      if (Object.keys(set).length) await ReferralCredit.updateOne({ _id: existing._id }, { $set: set });
      return true;
    }

    await ReferralCredit.create({
      userId: referrerId,
      kind: 'referral',
      status: 'pending',
      months: 0,
      referredBusinessId: bizId,
      referredLeadId: leadId,
      referredName: name,
      joinedAt: new Date(),
    });
    return true;
  } catch (err: any) {
    if (err?.code === 11000) return false;
    console.warn('[customerReferral] attribution failed:', err?.message);
    return false;
  }
}

// ── Crediting: first real payment ────────────────────────────────────────

/**
 * Earns the referrer their month when the referred business pays (called
 * once per company invoice, i.e. per captured charge). Only the first payment
 * flips a line from pending to earned; any later call is a no-op.
 */
export async function creditReferralForInvoice(invoiceId: string): Promise<{ credited: boolean; reason?: string }> {
  await dbConnect();
  const { default: CompanyInvoice } = await import('@/models/CompanyInvoice');
  const inv: any = await CompanyInvoice.findById(invoiceId).select('businessId userId razorpayPaymentId paidAt').lean();
  if (!inv) return { credited: false, reason: 'no-invoice' };

  let row: any = await ReferralCredit.findOne({ kind: 'referral', referredBusinessId: inv.businessId }).lean();
  if (!row && inv.userId) {
    const { resolveLeadForPayment } = await import('@/services/billing/customerActivation');
    const lead = await resolveLeadForPayment(String(inv.userId), String(inv.businessId)).catch(() => null);
    if (lead?._id) row = await ReferralCredit.findOne({ kind: 'referral', referredLeadId: lead._id }).lean();
  }
  if (!row) return { credited: false, reason: 'not-referred' };
  if (row.status !== 'pending') return { credited: false, reason: row.status };

  // A business can't earn its own owner a credit.
  if (inv.userId && String(inv.userId) === String(row.userId)) return { credited: false, reason: 'self' };

  const res = await ReferralCredit.updateOne(
    { _id: row._id, status: 'pending' },
    {
      $set: {
        status: 'earned',
        months: MONTHS_PER_PAID_REFERRAL,
        earnedAt: new Date(inv.paidAt || Date.now()),
        paymentKey: inv.razorpayPaymentId,
        invoiceId: inv._id,
        ...(row.referredBusinessId ? {} : { referredBusinessId: inv.businessId }),
      },
    }
  );
  return { credited: res.modifiedCount > 0 };
}

/** Daily safety net: paid invoices of the last `days` days whose referral is still pending. */
export async function sweepReferralCredits(days = 7): Promise<{ checked: number; credited: number }> {
  await dbConnect();
  const pending = await ReferralCredit.countDocuments({ kind: 'referral', status: 'pending' });
  if (!pending) return { checked: 0, credited: 0 };
  const { default: CompanyInvoice } = await import('@/models/CompanyInvoice');
  const since = new Date(Date.now() - days * 86_400_000);
  const invoices: any[] = await CompanyInvoice.find({ paidAt: { $gte: since } }).select('_id').sort({ paidAt: 1 }).limit(2000).lean();
  let credited = 0;
  for (const inv of invoices) {
    try {
      if ((await creditReferralForInvoice(String(inv._id))).credited) credited++;
    } catch (err: any) {
      console.error('[customerReferral] sweep failed for invoice', String(inv._id), err?.message);
    }
  }
  return { checked: invoices.length, credited };
}

// ── Views ────────────────────────────────────────────────────────────────

export function creditRowView(r: any) {
  return {
    id: String(r._id),
    kind: r.kind,
    status: r.status,
    months: r.months,
    referredName: r.referredName ?? null,
    joinedAt: r.joinedAt ?? null,
    earnedAt: r.earnedAt ?? null,
    reason: r.kind === 'admin' ? r.reason ?? null : null,
    businessName: r.kind === 'used' ? r.businessName ?? null : null,
    accessUntil: r.kind === 'used' ? r.accessUntil ?? null : null,
    startedBy: r.kind === 'used' ? r.startedBy ?? null : null,
    /** kind 'used' + pending: months held by a checkout waiting for autopay. */
    waitingForAutopay: r.kind === 'used' && r.status === 'pending',
    createdAt: r.createdAt,
  };
}

/** Everything the owner's Refer & Earn page shows. */
export async function referralSummaryFor(userId: string) {
  await dbConnect();
  const code = await getOrCreateReferralCode(userId);
  const rows: any[] = await ReferralCredit.find({ userId, status: { $ne: 'void' } }).sort({ createdAt: -1 }).lean();
  return {
    code,
    linkPath: referralLinkFor(code),
    balanceMonths: creditBalance(rows),
    joined: rows.filter((r) => r.kind === 'referral').length,
    paid: rows.filter((r) => r.kind === 'referral' && r.status === 'earned').length,
    history: rows.map(creditRowView),
  };
}
