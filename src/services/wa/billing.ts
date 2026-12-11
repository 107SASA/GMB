import dbConnect from '@/lib/mongodb';
import Business from '@/models/Business';
import User from '@/models/User';
import WaPlan from '@/models/WaPlan';
import { getRazorpay, getRazorpayKeyId, getRazorpayMode } from '@/lib/billing/razorpay';
import { isPlanIdUsable, savedModeUsable } from '@/lib/billing/razorpayMode';
import { decideWaEvent, fromUnix, linesAfterWaPurchase } from '@/lib/wa/billingRules';
import { whatsappAccessActive } from '@/lib/wa/products';

/**
 * WhatsApp Marketing package subscription: one plan, billed monthly or
 * (when the super admin sets a yearly price) yearly, paid by Razorpay autopay, kept entirely apart from the GBP billing (its own plan document,
 * its own fields on Business.whatsappProduct, its own webhook branch).
 * Meta's message charges are not billed here — customers pay Meta directly.
 */

export const WA_PLAN_FALLBACK = {
  displayName: 'WhatsApp Marketing',
  description: 'Your own WhatsApp number with a team inbox, bulk campaigns and approved templates.',
  priceInr: 999,
  features: [
    'Connect your own WhatsApp Business number',
    'Shared team inbox for customer chats',
    'Bulk campaigns with delivery and read reports',
    'Template builder with AI writing and WhatsApp approval',
    'Contacts import with tags and opt-out handling',
  ],
};

export type WaCycle = 'monthly' | 'yearly';

/** Razorpay bills this many cycles before the subscription ends (10 years either way). */
const TOTAL_CYCLES: Record<WaCycle, number> = { monthly: 120, yearly: 10 };

export interface WaPlanView {
  displayName: string;
  description: string;
  /** Monthly price. */
  priceInr: number;
  /** Yearly price; null = no yearly option. */
  yearlyPriceInr: number | null;
  features: string[];
  enabled: boolean;
}

export function isWaCycle(v: unknown): v is WaCycle {
  return v === 'monthly' || v === 'yearly';
}

type StoredWaPlan = WaPlanView & {
  razorpayPlanId?: string;
  razorpayPlanPriceInr?: number;
  razorpayPlanMode?: string;
  razorpayYearlyPlanId?: string;
  razorpayYearlyPlanPriceInr?: number;
  razorpayYearlyPlanMode?: string;
};

export async function getWaPlan(): Promise<StoredWaPlan> {
  await dbConnect();
  const doc = await WaPlan.findOne({ key: 'whatsapp' }).lean<any>();
  if (!doc) return { ...WA_PLAN_FALLBACK, yearlyPriceInr: null, enabled: false };
  return {
    displayName: doc.displayName,
    description: doc.description || '',
    priceInr: doc.priceInr,
    yearlyPriceInr: Number.isInteger(doc.yearlyPriceInr) && doc.yearlyPriceInr > 0 ? doc.yearlyPriceInr : null,
    features: doc.features?.length ? doc.features : WA_PLAN_FALLBACK.features,
    enabled: !!doc.enabled,
    razorpayPlanId: doc.razorpayPlanId,
    razorpayPlanPriceInr: doc.razorpayPlanPriceInr,
    razorpayPlanMode: doc.razorpayPlanMode,
    razorpayYearlyPlanId: doc.razorpayYearlyPlanId,
    razorpayYearlyPlanPriceInr: doc.razorpayYearlyPlanPriceInr,
    razorpayYearlyPlanMode: doc.razorpayYearlyPlanMode,
  };
}

export function publicWaPlan(p: WaPlanView): WaPlanView {
  return {
    displayName: p.displayName,
    description: p.description,
    priceInr: p.priceInr,
    yearlyPriceInr: p.yearlyPriceInr ?? null,
    features: p.features,
    enabled: p.enabled,
  };
}

/** The price charged for one cycle, or null when that cycle isn't offered. */
export function waCyclePrice(p: WaPlanView, cycle: WaCycle): number | null {
  return cycle === 'yearly' ? p.yearlyPriceInr ?? null : p.priceInr;
}

export async function saveWaPlan(input: Partial<WaPlanView>, adminId: string): Promise<WaPlanView> {
  const displayName = String(input.displayName ?? '').trim().slice(0, 80);
  const description = String(input.description ?? '').trim().slice(0, 300);
  const priceInr = Number(input.priceInr);
  if (!displayName) throw new Error('Plan name is required');
  if (!Number.isInteger(priceInr) || priceInr < 1 || priceInr > 1_000_000) throw new Error('Price must be a whole number of rupees');
  // Yearly is optional: empty / 0 removes the yearly option.
  const rawYearly = input.yearlyPriceInr;
  const yearlyPriceInr = rawYearly === null || rawYearly === undefined || Number(rawYearly) === 0 ? null : Number(rawYearly);
  if (yearlyPriceInr !== null && (!Number.isInteger(yearlyPriceInr) || yearlyPriceInr < 1 || yearlyPriceInr > 10_000_000)) {
    throw new Error('Yearly price must be a whole number of rupees (or empty for no yearly option)');
  }
  const features = (Array.isArray(input.features) ? input.features : [])
    .map((f) => String(f).trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 12);

  await dbConnect();
  await WaPlan.updateOne(
    { key: 'whatsapp' },
    { $set: { displayName, description, priceInr, yearlyPriceInr, features, enabled: !!input.enabled, updatedBy: adminId } },
    { upsert: true }
  );
  return publicWaPlan(await getWaPlan());
}

/** The Razorpay plan for this cycle's current price and key mode, created when missing. */
async function ensureWaRazorpayPlan(cycle: WaCycle): Promise<string> {
  const plan = await getWaPlan();
  const mode = getRazorpayMode();
  const razorpay = getRazorpay();
  if (!mode || !razorpay) throw new WaBillingError('Payments are not set up yet. Please try again later.', 503);
  const priceInr = waCyclePrice(plan, cycle);
  if (!priceInr) throw new WaBillingError('The yearly plan isn’t available right now.', 409);
  const yearly = cycle === 'yearly';
  const stored = yearly
    ? { planId: plan.razorpayYearlyPlanId, planPriceInr: plan.razorpayYearlyPlanPriceInr, planMode: plan.razorpayYearlyPlanMode }
    : { planId: plan.razorpayPlanId, planPriceInr: plan.razorpayPlanPriceInr, planMode: plan.razorpayPlanMode };
  if (isPlanIdUsable(stored, { priceInr, mode })) return stored.planId!;

  const rp = (await razorpay.plans.create({
    period: yearly ? 'yearly' : 'monthly',
    interval: 1,
    item: {
      name: `${plan.displayName} (${yearly ? 'Yearly' : 'Monthly'})`,
      amount: priceInr * 100,
      currency: 'INR',
      description: plan.description || undefined,
    },
  })) as { id: string };
  // Attach only if the price didn't change meanwhile; otherwise the next checkout creates its own.
  await WaPlan.updateOne(
    yearly ? { key: 'whatsapp', yearlyPriceInr: priceInr } : { key: 'whatsapp', priceInr },
    {
      $set: yearly
        ? { razorpayYearlyPlanId: rp.id, razorpayYearlyPlanPriceInr: priceInr, razorpayYearlyPlanMode: mode }
        : { razorpayPlanId: rp.id, razorpayPlanPriceInr: priceInr, razorpayPlanMode: mode },
    }
  );
  return rp.id;
}

export class WaBillingError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

/** Opens a Razorpay subscription for this workspace and returns the widget settings. */
export async function startWaCheckout(businessId: string, userId: string, cycle: WaCycle = 'monthly') {
  await dbConnect();
  const plan = await getWaPlan();
  if (!plan.enabled) throw new WaBillingError('The WhatsApp package can’t be bought online yet. Please contact us.', 409);
  const priceInr = waCyclePrice(plan, cycle);
  if (!priceInr) throw new WaBillingError('The yearly plan isn’t available right now. Please choose monthly.', 409);

  const b: any = await Business.findById(businessId).select('name whatsappProduct').lean();
  if (!b) throw new WaBillingError('Workspace not found', 404);
  const wp = b.whatsappProduct || {};
  if (wp.source === 'razorpay' && wp.status === 'active' && !wp.cancelAtPeriodEnd && whatsappAccessActive(b)) {
    throw new WaBillingError('This workspace already has an active WhatsApp plan.', 409);
  }

  const razorpay = getRazorpay();
  const mode = getRazorpayMode();
  if (!razorpay || !mode) throw new WaBillingError('Payments are not set up yet. Please try again later.', 503);
  const planId = await ensureWaRazorpayPlan(cycle);

  const sub = (await razorpay.subscriptions.create({
    plan_id: planId,
    customer_notify: 1,
    total_count: TOTAL_CYCLES[cycle],
    // cycle: read back on activation (applyWaRazorpayEvent) to record monthly / yearly.
    notes: { product: 'whatsapp', businessId, userId, cycle },
  })) as { id: string };

  await Business.updateOne(
    { _id: businessId },
    { $set: { 'whatsappProduct.pendingSubscriptionId': sub.id, 'whatsappProduct.razorpayMode': mode } }
  );

  const user: any = await User.findById(userId).select('name email phone').lean();
  return {
    key: getRazorpayKeyId(),
    subscriptionId: sub.id,
    name: 'Growwmatics AI',
    description: `${plan.displayName} — ₹${priceInr} / ${cycle === 'yearly' ? 'year' : 'month'}`,
    prefill: { name: user?.name || '', email: user?.email || '', contact: user?.phone || '' },
  };
}

/** Cancels at the end of the paid period (month or year): access continues until then. */
export async function cancelWaSubscription(businessId: string) {
  await dbConnect();
  const b: any = await Business.findById(businessId).select('whatsappProduct').lean();
  const wp = b?.whatsappProduct || {};
  if (wp.source !== 'razorpay' || !wp.razorpaySubscriptionId) throw new WaBillingError('There is no paid WhatsApp plan to cancel.', 409);
  if (wp.cancelAtPeriodEnd) return { cancelAtPeriodEnd: true };
  const razorpay = getRazorpay();
  if (!razorpay || !savedModeUsable(wp.razorpayMode, getRazorpayMode())) {
    throw new WaBillingError('This plan can’t be changed here right now. Please contact support.', 409);
  }
  await razorpay.subscriptions.cancel(wp.razorpaySubscriptionId, true);
  await Business.updateOne({ _id: businessId }, { $set: { 'whatsappProduct.cancelAtPeriodEnd': true } });
  return { cancelAtPeriodEnd: true };
}

// ── Razorpay events ────────────────────────────────────────────────────────

/** True when a Razorpay webhook belongs to the WhatsApp package (never the GBP plan). */
export async function isWaRazorpayEvent(subEntity: any, paymentEntity: any): Promise<boolean> {
  if (subEntity?.notes?.product === 'whatsapp' || paymentEntity?.notes?.product === 'whatsapp') return true;
  const id = subEntity?.id;
  if (typeof id !== 'string' || !id) return false;
  await dbConnect();
  return !!(await Business.exists({
    $or: [{ 'whatsappProduct.razorpaySubscriptionId': id }, { 'whatsappProduct.pendingSubscriptionId': id }],
  }));
}

/**
 * Applies one Razorpay subscription event to the workspace that owns it.
 * `keepEventOrder: false` is for the self-heal, which reads Razorpay's current
 * state instead of an event and must not block later webhook deliveries.
 */
export async function applyWaRazorpayEvent(input: {
  type: string;
  subEntity: any;
  eventAt: Date;
  keepEventOrder?: boolean;
}): Promise<{ applied: boolean; reason?: string; businessId?: string }> {
  const subId = input.subEntity?.id;
  if (typeof subId !== 'string' || !subId) return { applied: false, reason: 'no subscription' };
  await dbConnect();

  const b: any = await Business.findOne({
    $or: [{ 'whatsappProduct.razorpaySubscriptionId': subId }, { 'whatsappProduct.pendingSubscriptionId': subId }],
  })
    .select('productLines whatsappProduct')
    .lean();
  if (!b) return { applied: false, reason: 'no workspace for this subscription' };

  const decision = decideWaEvent(b.whatsappProduct || {}, {
    type: input.type,
    subscriptionId: subId,
    currentEnd: fromUnix(input.subEntity?.current_end),
    eventAt: input.eventAt,
    now: new Date(),
  });
  if (decision.action === 'ignore') {
    console.info(`[wa-billing] ${input.type} ${subId} ignored: ${decision.reason}`);
    return { applied: false, reason: decision.reason, businessId: String(b._id) };
  }

  const set = { ...decision.set };
  if (input.keepEventOrder === false) delete set['whatsappProduct.lastEventAt'];
  if (decision.addWhatsAppLine) {
    const next = linesAfterWaPurchase(b.productLines);
    if (next.join(',') !== (b.productLines ?? []).join(',')) set.productLines = next;
    // The subscription's own notes say monthly or yearly (set at checkout).
    set['whatsappProduct.billingCycle'] = input.subEntity?.notes?.cycle === 'yearly' ? 'yearly' : 'monthly';
  }
  const update: Record<string, unknown> = {};
  if (Object.keys(set).length) update.$set = set;
  if (decision.unset.length) update.$unset = Object.fromEntries(decision.unset.map((k) => [k, 1]));
  if (Object.keys(update).length) await Business.updateOne({ _id: b._id }, update);
  console.info(`[wa-billing] ${input.type} ${subId} applied to workspace ${b._id}`);
  return { applied: true, businessId: String(b._id) };
}

/**
 * After the customer pays, the page polls status. If the webhook hasn't
 * arrived yet, read the subscription from Razorpay and apply what it says.
 */
export async function healPendingWaCheckout(businessId: string): Promise<void> {
  const b: any = await Business.findById(businessId).select('whatsappProduct').lean();
  const pending = b?.whatsappProduct?.pendingSubscriptionId;
  if (!pending) return;
  const razorpay = getRazorpay();
  if (!razorpay || !savedModeUsable(b.whatsappProduct.razorpayMode, getRazorpayMode())) return;
  try {
    const sub: any = await razorpay.subscriptions.fetch(pending);
    if (sub?.status === 'active') {
      await applyWaRazorpayEvent({ type: 'subscription.activated', subEntity: sub, eventAt: new Date(), keepEventOrder: false });
    }
  } catch (err: any) {
    console.warn('[wa-billing] could not check pending checkout:', err?.error?.description || err?.message);
  }
}

/** What the WhatsApp Plan page shows. */
export async function waBillingStatus(businessId: string, opts: { heal?: boolean } = {}) {
  await dbConnect();
  if (opts.heal) await healPendingWaCheckout(businessId);
  const [plan, b] = await Promise.all([
    getWaPlan(),
    Business.findById(businessId).select('productLines whatsappProduct').lean<any>(),
  ]);
  const wp = b?.whatsappProduct || {};
  const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
  return {
    plan: publicWaPlan(plan),
    canBuy: plan.enabled && !!getRazorpayMode(),
    accessActive: whatsappAccessActive(b),
    product: {
      status: wp.status || 'none',
      source: wp.source || null,
      accessUntil: iso(wp.accessUntil),
      currentPeriodEnd: iso(wp.currentPeriodEnd),
      billingCycle: (wp.billingCycle === 'yearly' ? 'yearly' : 'monthly') as WaCycle,
      cancelAtPeriodEnd: !!wp.cancelAtPeriodEnd,
      subscriptionStatus: wp.subscriptionStatus || null,
      checkoutPending: !!wp.pendingSubscriptionId,
    },
  };
}
