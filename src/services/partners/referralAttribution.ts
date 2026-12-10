import { cookies } from 'next/headers';
import type { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import GrowthPartner from '@/models/GrowthPartner';
import Lead from '@/models/Lead';
import Business from '@/models/Business';
import { logLeadEvent } from '@/services/leadEvents';
import {
  REF_COOKIE,
  REF_MAX_AGE_SECONDS,
  createdAfterClick,
  encodeRef,
  normalizePartnerCode,
  parseRef,
  shouldSetRef,
} from '@/lib/partners/referral';

/**
 * Referral-link attribution (see lib/partners/referral.ts for the rules).
 * Every function here is best-effort: a failure is logged and never breaks
 * the form or sign-up that called it.
 */

/** An active partner for this code, or null. */
export async function findActivePartnerByCode(codeRaw: unknown): Promise<{ _id: mongoose.Types.ObjectId; partnerCode: string } | null> {
  const code = normalizePartnerCode(codeRaw);
  if (!code) return null;
  await dbConnect();
  return GrowthPartner.findOne({ partnerCode: code, status: 'active' }).select('_id partnerCode').lean<any>();
}

/**
 * Records a click on a partner's link: sets the cookie on `res` unless the
 * browser already carries a valid one (first partner wins). Returns whether
 * the cookie was set.
 */
export async function recordReferralClick(codeRaw: unknown, existingCookie: string | undefined, res: NextResponse): Promise<boolean> {
  try {
    if (!shouldSetRef(existingCookie)) return false;
    const partner = await findActivePartnerByCode(codeRaw);
    if (!partner) {
      // Not a partner — maybe a customer's Refer & Earn code (GM-…).
      const { recordCustomerReferralClick } = await import('@/services/referrals/customerReferral');
      return recordCustomerReferralClick(codeRaw, res);
    }
    res.cookies.set(REF_COOKIE, encodeRef(partner.partnerCode, Date.now()), {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: REF_MAX_AGE_SECONDS,
    });
    await GrowthPartner.updateOne({ _id: partner._id }, { $inc: { referralClicks: 1 } });
    return true;
  } catch (err: any) {
    console.warn('[referral] click not recorded:', err?.message);
    return false;
  }
}

/**
 * A referral code typed into a form (free report, demo, sign-up). `since` is
 * when that request started: only records it creates count as new business.
 */
export interface TypedReferral {
  code: unknown;
  since: Date;
}

/**
 * The referral the current request carries, resolved to an active partner:
 * the cookie from a partner link first (first click wins), else a partner
 * code typed into the form.
 */
export async function currentReferral(typed?: TypedReferral): Promise<{ partnerId: mongoose.Types.ObjectId; clickedAt: Date } | null> {
  try {
    const store = await cookies();
    const ref = parseRef(store.get(REF_COOKIE)?.value);
    const fromCookie = ref ? await findActivePartnerByCode(ref.code) : null;
    if (fromCookie && ref) return { partnerId: fromCookie._id, clickedAt: ref.clickedAt };
    if (typed) {
      const partner = await findActivePartnerByCode(typed.code);
      if (partner) return { partnerId: partner._id, clickedAt: typed.since };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Credits a platform lead to the referring partner — only when it has no
 * partner yet and was created after the click. Keeps our normal funnel
 * (partnerSource 'referral'), so the AI keeps helping this lead.
 */
export async function attributeLeadFromReferral(leadId: unknown, typed?: TypedReferral): Promise<boolean> {
  try {
    if (!leadId || !mongoose.Types.ObjectId.isValid(String(leadId))) return false;
    const ref = await currentReferral(typed);
    if (!ref) return false;
    const lead: any = await Lead.findById(leadId).select('partnerId createdAt phone tenantId').lean();
    if (!lead || lead.tenantId !== 'gmbboost-internal' || lead.partnerId) return false;
    if (!createdAfterClick(lead.createdAt, ref.clickedAt)) return false;
    const res = await Lead.updateOne(
      { _id: lead._id, partnerId: null },
      { $set: { partnerId: ref.partnerId, partnerSource: 'referral' } }
    );
    if (!res.modifiedCount) return false;
    await logLeadEvent('LEAD_UPDATED', { fields: ['partner'], by: 'referral-link', partnerId: String(ref.partnerId) }, 'referral-link', { leadId: lead._id, phone: lead.phone });
    return true;
  } catch (err: any) {
    console.warn('[referral] lead attribution failed:', err?.message);
    return false;
  }
}

/** Credits a workspace created after the click (sign-up / free report) to the referring partner. */
export async function attributeBusinessFromReferral(businessId: unknown, typed?: TypedReferral): Promise<boolean> {
  try {
    if (!businessId || !mongoose.Types.ObjectId.isValid(String(businessId))) return false;
    const ref = await currentReferral(typed);
    if (!ref) return false;
    const business: any = await Business.findById(businessId).select('partnerId createdAt').lean();
    if (!business || business.partnerId) return false;
    if (!createdAfterClick(business.createdAt, ref.clickedAt)) return false;
    const res = await Business.updateOne(
      { _id: business._id, partnerId: null },
      { $set: { partnerId: ref.partnerId, partnerAttributedAt: new Date() } }
    );
    return res.modifiedCount > 0;
  } catch (err: any) {
    console.warn('[referral] business attribution failed:', err?.message);
    return false;
  }
}
