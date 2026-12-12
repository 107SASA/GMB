import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import Audit from '@/models/Audit';
import Business from '@/models/Business';
import AdminActionLog from '@/models/AdminActionLog';
import { normalizePhoneE164 } from '@/lib/phone';
import { usablePersonName } from '@/lib/personName';
import { provisionShadowAccount, findAccountForPhone, CLAIMED_OR_PAID_REUSE_ERROR } from '@/lib/shadowAccount';
import { startOrReuseFreeReport } from '@/services/leads/freeReport';
import { fileFreeReportPlatformLead, linkPlatformLeadAudit } from '@/services/leads/platformProspectEntry';
import { reportShareToken } from '@/services/report/reportShareLink';

/**
 * Super admin: generate the free report for any business without the WhatsApp
 * OTP the public form needs (the admin vouches for the number), and choose
 * whether the business hears about it on WhatsApp.
 *
 * Same engine as /free-report (shadow account + startOrReuseFreeReport + CRM
 * lead), so the report, dashboard and later claim-by-phone all behave exactly
 * like a self-served one. sendWhatsApp false stamps Business.adminFreeReport,
 * which the "report ready" message and the sales follow-up check for this
 * audit — nothing is sent. The admin always gets the report link to share.
 */

export interface AdminFreeReportInput {
  adminUserId: string;
  adminEmail?: string;
  phone: string;
  /** Owner's name if known — never the business name. */
  personName?: string;
  sendWhatsApp: boolean;
  /** Make a new report even if a recent one exists. */
  fresh?: boolean;
  business: {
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
  };
}

export type AdminFreeReportResult =
  | { ok: true; auditId: string; businessId: string; reused: boolean; status: string; reportUrl: string; whatsapp: 'will_send' | 'resent' | 'not_sent' }
  | { ok: false; error: string; status: number };

function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/$/, '');
}

async function reportLink(auditId: string): Promise<string> {
  const token = await reportShareToken(auditId, 'admin-free-report');
  return `${appBase()}/free-report/result?auditId=${token}`;
}

const str = (v: unknown, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export async function generateAdminFreeReport(input: AdminFreeReportInput): Promise<AdminFreeReportResult> {
  await dbConnect();
  const phone = normalizePhoneE164(String(input.phone || ''));
  if (!phone) return { ok: false, error: 'Enter the owner’s WhatsApp number in international format, e.g. +919876543210.', status: 400 };
  const b = input.business || ({} as AdminFreeReportInput['business']);
  const businessName = str(b.name, 120);
  if (!businessName) return { ok: false, error: 'Pick the business from the Google search first.', status: 400 };

  // A real or paying account already owns this number: its reports live in its dashboard.
  const account = await findAccountForPhone(phone);
  if (account.user && account.established) {
    return {
      ok: false,
      error: 'This number already belongs to a customer account (real or paid). Open it from Admin → Customers instead.',
      status: 409,
    };
  }

  let provisioned;
  try {
    provisioned = await provisionShadowAccount({
      phone,
      source: 'admin-free-report',
      personName: usablePersonName(input.personName, businessName) || undefined,
      businessData: {
        name: businessName,
        category: str(b.category, 120),
        address: str(b.address),
        area: str(b.area, 120),
        city: str(b.city, 120),
        state: str(b.state, 120),
        country: str(b.country, 80),
        phone: str(b.phone, 40),
        website: str(b.website),
        googlePlaceId: str(b.googlePlaceId, 200),
        googleMapsUrl: str(b.googleMapsUrl, 500),
        coordinates: num(b.latitude) !== undefined && num(b.longitude) !== undefined ? { lat: b.latitude as number, lng: b.longitude as number } : undefined,
        placesRating: num(b.rating),
        placesReviewCount: num(b.totalReviews),
        editorialSummary: str(b.editorialSummary, 1000),
        photoCount: num(b.photoCount),
        hasHours: typeof b.hasHours === 'boolean' ? b.hasHours : undefined,
        googleTypes: Array.isArray(b.googleTypes) ? b.googleTypes.filter((t) => typeof t === 'string').slice(0, 30) : undefined,
      },
    });
  } catch (err: any) {
    if (err?.message === CLAIMED_OR_PAID_REUSE_ERROR) {
      return { ok: false, error: 'This number already belongs to a customer account. Open it from Admin → Customers instead.', status: 409 };
    }
    throw err;
  }
  const { user, business, organization, reused } = provisioned;

  // Stamp the choice before the report can finish, so the WhatsApp jobs see it.
  await Business.updateOne(
    { _id: business._id },
    { $set: { adminFreeReport: { createdBy: new mongoose.Types.ObjectId(input.adminUserId), createdAt: new Date(), sendWhatsApp: input.sendWhatsApp } } }
  );

  // CRM: same Platform Lead as a website request, so sales sees it.
  const lead = await fileFreeReportPlatformLead({
    name: usablePersonName(user.fullName) || businessName,
    phone,
    businessName,
    channel: 'website',
  }).catch((err) => {
    console.warn('[admin-free-report] CRM lead failed (report still started):', (err as Error)?.message);
    return null;
  });

  const started = await startOrReuseFreeReport(business, organization, user, { reuse: reused && !input.fresh });
  if (!started.ok) return { ok: false, error: started.error, status: 429 };

  await Business.updateOne({ _id: business._id }, { $set: { 'adminFreeReport.auditId': started.auditId } });
  if (lead?.leadId) await linkPlatformLeadAudit(lead.leadId, started.auditId).catch(() => {});

  const audit: any = await Audit.findById(started.auditId).select('status').lean();
  const status = audit?.status || 'PENDING';

  // A finished report was reused: no "report finished" event will come, so
  // send the WhatsApp message now if the admin asked for it.
  let whatsapp: 'will_send' | 'resent' | 'not_sent' = input.sendWhatsApp ? 'will_send' : 'not_sent';
  if (input.sendWhatsApp && status === 'COMPLETED') {
    await Business.updateOne({ _id: business._id }, { $unset: { reportReadySentAt: 1 } });
    const { inngest } = await import('@/services/inngest/client');
    await inngest.send({ name: 'report/ready.requested', data: { auditId: started.auditId } });
    whatsapp = 'resent';
  }

  await AdminActionLog.create({
    adminUserId: input.adminUserId,
    adminEmail: input.adminEmail,
    action: 'free_report.generate',
    metadata: { businessId: String(business._id), auditId: started.auditId, businessName, sendWhatsApp: input.sendWhatsApp, reused: started.reused },
  }).catch(() => {});

  return {
    ok: true,
    auditId: started.auditId,
    businessId: String(business._id),
    reused: started.reused,
    status,
    reportUrl: await reportLink(started.auditId),
    whatsapp,
  };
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
export async function recentAdminFreeReports(limit = 20) {
  await dbConnect();
  const rows: any[] = await Business.find({ 'adminFreeReport.createdAt': { $exists: true } })
    .sort({ 'adminFreeReport.createdAt': -1 })
    .limit(limit)
    .select('name city adminFreeReport reportReadySentAt')
    .lean();
  const auditIds = rows.map((r) => r.adminFreeReport?.auditId).filter((id) => mongoose.isValidObjectId(id));
  const audits: any[] = auditIds.length ? await Audit.find({ _id: { $in: auditIds } }).select('status').lean() : [];
  const statusById = new Map(audits.map((a) => [String(a._id), a.status]));
  return rows.map((r) => ({
    businessId: String(r._id),
    businessName: r.name,
    city: r.city || '',
    auditId: r.adminFreeReport?.auditId || null,
    status: statusById.get(String(r.adminFreeReport?.auditId)) || 'UNKNOWN',
    sendWhatsApp: r.adminFreeReport?.sendWhatsApp !== false,
    whatsappSentAt: r.reportReadySentAt ? new Date(r.reportReadySentAt).toISOString() : null,
    createdAt: r.adminFreeReport?.createdAt ? new Date(r.adminFreeReport.createdAt).toISOString() : null,
  }));
}
