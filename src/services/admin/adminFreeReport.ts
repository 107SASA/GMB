import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import Audit from '@/models/Audit';
import Business from '@/models/Business';
import Organization from '@/models/Organization';
import Subscription from '@/models/Subscription';
import User from '@/models/User';
import AdminActionLog from '@/models/AdminActionLog';
import { normalizePhoneE164 } from '@/lib/phone';
import { PLACEHOLDER_PERSON_NAME, usablePersonName } from '@/lib/personName';
import { findAccountForPhone } from '@/lib/shadowAccount';
import { newBusinessReviewReplySettings } from '@/services/reviews/replyPipeline';
import { startOrReuseFreeReport } from '@/services/leads/freeReport';
import { fileFreeReportPlatformLead, linkPlatformLeadAudit } from '@/services/leads/platformProspectEntry';
import { reportShareToken } from '@/services/report/reportShareLink';

/**
 * Super admin: generate the free report for any business without the OTP the
 * public form needs — and without a number at all if the admin wants. The
 * owner's number can be added later ("Send on WhatsApp"), which turns it into
 * the same free account a website request makes, and sends the report.
 *
 * How it stays the same report: the business is created with the same fields
 * the website form saves, and the report comes from the same
 * startOrReuseFreeReport, opened on the same /free-report/result page.
 *
 * Differences from the website, on purpose:
 *  - The admin's own session is never touched (provisionShadowAccount logs the
 *    caller in, so it is NOT used here).
 *  - Until a number is added the business has no owner: it lives in its own
 *    holding organisation, and Business.adminFreeReport.sendWhatsApp=false
 *    makes the "report ready" message and the sales follow-up skip it.
 *  - The phone is never marked verified (no OTP proved it).
 */

export interface AdminBusinessInput {
  name: string;
  category?: string;
  address?: string;
  area?: string;
  city?: string;
  state?: string;
  country?: string;
  phone?: string;
  website?: string;
  googlePlaceId?: string;
  googleMapsUrl?: string;
  latitude?: number | null;
  longitude?: number | null;
  rating?: number;
  totalReviews?: number;
  editorialSummary?: string;
  photoCount?: number;
  hasHours?: boolean;
  googleTypes?: string[];
}

export interface AdminFreeReportInput {
  adminUserId: string;
  adminEmail?: string;
  /** Optional: the owner's WhatsApp. Without it the report is made with no owner yet. */
  phone?: string;
  personName?: string;
  /** Only possible with a phone. */
  sendWhatsApp: boolean;
  fresh?: boolean;
  business: AdminBusinessInput;
}

type Fail = { ok: false; error: string; status: number };
export type WhatsAppOutcome = 'will_send' | 'sent_now' | 'not_sent';

export type AdminFreeReportResult =
  | { ok: true; auditId: string; businessId: string; reused: boolean; status: string; reportUrl: string; whatsapp: WhatsAppOutcome; hasOwner: boolean }
  | Fail;

const ESTABLISHED_ERROR = 'This number already belongs to a customer account (real or paid). Open it from Admin → Customers instead.';
const PHONE_ERROR = 'Enter the owner’s WhatsApp number in international format, e.g. +919876543210.';

const str = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/$/, '');
}

async function reportLink(auditId: string): Promise<string> {
  const token = await reportShareToken(auditId, 'admin-free-report');
  return `${appBase()}/free-report/result?auditId=${token}`;
}

function shadowEmailFor(phone: string): string {
  // Same address scheme as lib/shadowAccount.ts, so a later website request finds this account.
  return `${phone.replace(/\D/g, '')}@shadow.growwmatics.internal`;
}

/** The business fields the website form saves (lib/shadowAccount.ts), from the Google pick. */
function businessFields(b: AdminBusinessInput) {
  const placeId = str(b.googlePlaceId, 200);
  const lat = num(b.latitude);
  const lng = num(b.longitude);
  return {
    name: str(b.name, 120)!,
    category: str(b.category, 120) || 'Local Business',
    description: str(b.editorialSummary, 1000),
    address: str(b.address) || 'Unknown',
    area: str(b.area, 120),
    city: str(b.city, 120) || 'Unknown',
    state: str(b.state, 120),
    country: str(b.country, 80),
    phone: str(b.phone, 40),
    website: str(b.website),
    placeId,
    googlePlaceId: placeId,
    googleMapsUrl: str(b.googleMapsUrl, 500),
    coordinates: lat !== undefined && lng !== undefined ? { lat, lng } : undefined,
    googleConnected: false,
    placesRating: num(b.rating),
    placesReviewCount: num(b.totalReviews),
    photoCount: num(b.photoCount),
    hasHours: typeof b.hasHours === 'boolean' ? b.hasHours : undefined,
    googleTypes: Array.isArray(b.googleTypes) ? b.googleTypes.filter((t) => typeof t === 'string').slice(0, 30) : undefined,
  };
}

/** Sends the "report ready" message (and the sales follow-up) for a report that already finished. */
async function sendForFinishedReport(businessId: unknown, auditId: string): Promise<void> {
  await Business.updateOne({ _id: businessId }, { $unset: { reportReadySentAt: 1 } });
  const { inngest } = await import('@/services/inngest/client');
  await inngest.send([
    { name: 'report/ready.requested', data: { auditId } },
    { name: 'sales/nurture.requested', data: { auditId } },
  ]);
}

/**
 * Gives an owner-less admin report its owner: the free (shadow) account on
 * this number, created if missing. If that account already has the same
 * business, the report moves to it and the admin copy is retired.
 */
async function attachOwner(
  business: any,
  auditId: string,
  phone: string,
  personName: string | undefined
): Promise<{ ok: true; businessId: string } | Fail> {
  const account = await findAccountForPhone(phone);
  if (account.user && account.established) return { ok: false, error: ESTABLISHED_ERROR, status: 409 };

  const name = usablePersonName(personName, business.name);
  let user: any = account.user;

  if (user) {
    // An existing free account: does it already have this business?
    const theirs: any[] = user.businessIds?.length
      ? await Business.find({ _id: { $in: user.businessIds }, isDeleted: { $ne: true } }).select('googlePlaceId name organizationId').lean()
      : [];
    const same = theirs.find((c) =>
      business.googlePlaceId && c.googlePlaceId ? c.googlePlaceId === business.googlePlaceId : !c.googlePlaceId && c.name?.trim().toLowerCase() === business.name?.trim().toLowerCase()
    );
    if (same) {
      await Audit.updateOne(
        { _id: auditId },
        { $set: { businessId: same._id, userId: String(user._id), organizationId: String(same.organizationId), tenantId: String(same.organizationId) } }
      );
      await Business.updateOne({ _id: same._id }, { $set: { adminFreeReport: { ...(business.adminFreeReport || {}), auditId } } });
      await Business.updateOne({ _id: business._id }, { $set: { isDeleted: true }, $unset: { adminFreeReport: 1 } });
      if (name && !usablePersonName(user.fullName)) await User.updateOne({ _id: user._id }, { $set: { fullName: name } });
      return { ok: true, businessId: String(same._id) };
    }
  } else {
    user = await User.create({
      fullName: name || PLACEHOLDER_PERSON_NAME,
      email: shadowEmailFor(phone),
      phone,
      role: 'CLIENT',
      isShadowAccount: true,
      shadowSource: 'admin-free-report',
      isEmailVerified: false,
      onboardingCompleted: false,
    });
  }

  // The holding organisation becomes theirs unless they already have one.
  const orgId = user.organizationId || business.organizationId;
  if (!user.organizationId) await Organization.updateOne({ _id: orgId }, { $set: { ownerId: user._id } });
  await Business.updateOne({ _id: business._id }, { $set: { userId: user._id, organizationId: orgId } });
  await User.updateOne(
    { _id: user._id },
    { $set: { organizationId: orgId, activeBusinessId: business._id }, $addToSet: { businessIds: business._id } }
  );
  if (name && !usablePersonName(user.fullName)) await User.updateOne({ _id: user._id }, { $set: { fullName: name } });
  await Audit.updateMany({ businessId: business._id }, { $set: { userId: String(user._id), organizationId: String(orgId), tenantId: String(orgId) } });
  if (!(await Subscription.exists({ userId: user._id }))) {
    await Subscription.create({ userId: user._id, planType: 'Free', billingStatus: 'Active', trialStatus: { isActive: false } });
  }
  return { ok: true, businessId: String(business._id) };
}

/** Files the CRM lead for an owner number (same as a website request). */
async function fileLead(phone: string, businessName: string, personName: string | undefined, auditId: string) {
  const lead = await fileFreeReportPlatformLead({
    name: usablePersonName(personName, businessName) || businessName,
    phone,
    businessName,
    channel: 'website',
  }).catch((err) => {
    console.warn('[admin-free-report] CRM lead failed:', (err as Error)?.message);
    return null;
  });
  if (lead?.leadId) await linkPlatformLeadAudit(lead.leadId, auditId).catch(() => {});
}

export async function generateAdminFreeReport(input: AdminFreeReportInput): Promise<AdminFreeReportResult> {
  await dbConnect();
  const fields = businessFields(input.business || ({} as AdminBusinessInput));
  if (!fields.name) return { ok: false, error: 'Pick the business from the Google search first.', status: 400 };

  const rawPhone = String(input.phone || '').trim();
  const phone = rawPhone ? normalizePhoneE164(rawPhone) : null;
  if (rawPhone && !phone) return { ok: false, error: PHONE_ERROR, status: 400 };
  if (input.sendWhatsApp && !phone) return { ok: false, error: 'Add the owner’s WhatsApp number to send the report.', status: 400 };
  if (phone) {
    const account = await findAccountForPhone(phone);
    if (account.user && account.established) return { ok: false, error: ESTABLISHED_ERROR, status: 409 };
  }

  const adminId = new mongoose.Types.ObjectId(input.adminUserId);

  // Same business generated here before and still without an owner: reuse it.
  let business: any = fields.googlePlaceId
    ? await Business.findOne({ googlePlaceId: fields.googlePlaceId, provisionedVia: 'admin-free-report', userId: { $exists: false }, isDeleted: { $ne: true } })
    : null;
  let organization: any = business ? await Organization.findById(business.organizationId) : null;
  const reusedBusiness = !!(business && organization);

  if (!reusedBusiness) {
    organization = await Organization.create({ name: fields.name, ownerId: adminId, subscriptionPlan: 'Free' });
    business = await Business.create({
      ...fields,
      reviewReplySettings: newBusinessReviewReplySettings(),
      organizationId: organization._id,
      provisionedVia: 'admin-free-report',
      onboardingCompleted: false,
    });
  }

  // Stamp "don't send" before the report can finish; the owner step below may flip it.
  await Business.updateOne(
    { _id: business._id },
    { $set: { adminFreeReport: { createdBy: adminId, createdAt: new Date(), sendWhatsApp: false } } }
  );

  // The report runs under the holding organisation; audit.userId only records who asked (AI cost log).
  const started = await startOrReuseFreeReport(business, organization, { _id: adminId }, { reuse: reusedBusiness && !input.fresh });
  if (!started.ok) return { ok: false, error: started.error, status: 429 };
  await Business.updateOne({ _id: business._id }, { $set: { 'adminFreeReport.auditId': started.auditId } });

  let businessId = String(business._id);
  let whatsapp: WhatsAppOutcome = 'not_sent';
  if (phone) {
    const attached = await addOwnerAndMaybeSend({
      businessId,
      phone,
      personName: input.personName,
      send: input.sendWhatsApp,
      adminUserId: input.adminUserId,
      adminEmail: input.adminEmail,
      log: false,
    });
    if (!attached.ok) return attached;
    businessId = attached.businessId;
    whatsapp = attached.whatsapp;
  }

  const audit: any = await Audit.findById(started.auditId).select('status').lean();
  await AdminActionLog.create({
    adminUserId: input.adminUserId,
    adminEmail: input.adminEmail,
    action: 'free_report.generate',
    metadata: { businessId, auditId: started.auditId, businessName: fields.name, withNumber: !!phone, sendWhatsApp: input.sendWhatsApp, reused: started.reused },
  }).catch(() => {});

  return {
    ok: true,
    auditId: started.auditId,
    businessId,
    reused: started.reused,
    status: audit?.status || 'PENDING',
    reportUrl: await reportLink(started.auditId),
    whatsapp,
    hasOwner: !!phone,
  };
}

/**
 * Add the owner's number to an admin report (made with or without one) and,
 * if asked, send it on WhatsApp — now if the report is finished, otherwise the
 * moment it finishes.
 */
export async function addOwnerAndMaybeSend(input: {
  businessId: string;
  phone: string;
  personName?: string;
  send: boolean;
  adminUserId: string;
  adminEmail?: string;
  log?: boolean;
}): Promise<{ ok: true; businessId: string; whatsapp: WhatsAppOutcome } | Fail> {
  await dbConnect();
  if (!mongoose.isValidObjectId(input.businessId)) return { ok: false, error: 'Report not found', status: 404 };
  const phone = normalizePhoneE164(String(input.phone || ''));
  if (!phone) return { ok: false, error: PHONE_ERROR, status: 400 };

  const business: any = await Business.findOne({ _id: input.businessId, isDeleted: { $ne: true }, 'adminFreeReport.auditId': { $exists: true } }).lean();
  if (!business) return { ok: false, error: 'Report not found', status: 404 };
  const auditId = String(business.adminFreeReport.auditId);

  let businessId = String(business._id);
  if (!business.userId) {
    const attached = await attachOwner(business, auditId, phone, input.personName);
    if (!attached.ok) return attached;
    businessId = attached.businessId;
  } else {
    // Already has an owner: only the same number may be used to send.
    const owner: any = await User.findById(business.userId).select('phone').lean();
    if (owner?.phone && owner.phone !== phone) {
      return { ok: false, error: 'This report already belongs to another number. Generate a new report for a different owner.', status: 409 };
    }
  }

  await fileLead(phone, business.name, input.personName, auditId);

  let whatsapp: WhatsAppOutcome = 'not_sent';
  if (input.send) {
    await Business.updateOne({ _id: businessId }, { $set: { 'adminFreeReport.sendWhatsApp': true } });
    const audit: any = await Audit.findById(auditId).select('status').lean();
    if (audit?.status === 'COMPLETED') {
      await sendForFinishedReport(businessId, auditId);
      whatsapp = 'sent_now';
    } else {
      whatsapp = 'will_send';
    }
  }

  if (input.log !== false) {
    await AdminActionLog.create({
      adminUserId: input.adminUserId,
      adminEmail: input.adminEmail,
      action: 'free_report.send_whatsapp',
      metadata: { businessId, auditId, send: input.send },
    }).catch(() => {});
  }
  return { ok: true, businessId, whatsapp };
}

/** Progress of a report the admin started (the page polls this). */
export async function adminFreeReportStatus(auditId: string): Promise<{ status: string; reportUrl: string; businessName: string } | null> {
  if (!mongoose.isValidObjectId(auditId)) return null;
  await dbConnect();
  const audit: any = await Audit.findById(auditId).select('status businessId').lean();
  if (!audit) return null;
  const business: any = await Business.findById(audit.businessId).select('name').lean();
  return { status: audit.status, reportUrl: await reportLink(auditId), businessName: business?.name || '' };
}

/** The most recent admin-generated reports, for the page's history list. */
export async function recentAdminFreeReports(limit = 25) {
  await dbConnect();
  const rows: any[] = await Business.find({ 'adminFreeReport.createdAt': { $exists: true }, isDeleted: { $ne: true } })
    .sort({ 'adminFreeReport.createdAt': -1 })
    .limit(limit)
    .select('name city userId adminFreeReport reportReadySentAt')
    .lean();
  const auditIds = rows.map((r) => r.adminFreeReport?.auditId).filter((id) => mongoose.isValidObjectId(id));
  const audits: any[] = auditIds.length ? await Audit.find({ _id: { $in: auditIds } }).select('status').lean() : [];
  const statusById = new Map(audits.map((a) => [String(a._id), a.status]));
  const ownerIds = rows.map((r) => r.userId).filter(Boolean);
  const owners: any[] = ownerIds.length ? await User.find({ _id: { $in: ownerIds } }).select('phone').lean() : [];
  const phoneById = new Map(owners.map((o) => [String(o._id), o.phone as string]));
  return Promise.all(
    rows.map(async (r) => {
      const auditId = r.adminFreeReport?.auditId || null;
      return {
        businessId: String(r._id),
        businessName: r.name,
        city: r.city && r.city !== 'Unknown' ? r.city : '',
        auditId,
        status: statusById.get(String(auditId)) || 'UNKNOWN',
        ownerPhone: r.userId ? phoneById.get(String(r.userId)) || null : null,
        sendWhatsApp: r.adminFreeReport?.sendWhatsApp === true,
        whatsappSentAt: r.reportReadySentAt ? new Date(r.reportReadySentAt).toISOString() : null,
        createdAt: r.adminFreeReport?.createdAt ? new Date(r.adminFreeReport.createdAt).toISOString() : null,
        reportUrl: auditId && statusById.has(String(auditId)) ? await reportLink(String(auditId)) : null,
      };
    })
  );
}
