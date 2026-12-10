import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import User from '@/models/User';
import UserLimitOverride from '@/models/UserLimitOverride';
import SubscriptionUsage from '@/models/SubscriptionUsage';
import AIUsageLog from '@/models/AIUsageLog';
import PlanConfig from '@/models/PlanConfig';
import Post from '@/models/Post';
import Subscription from '@/models/Subscription';
import { defaultActiveLeads, defaultCardScans, getPlanDefaults, type PlanLimits } from '@/lib/planDefaults';
import { limitsPlanFor } from '@/lib/billing/entitlements';

export async function getPlanLimitsFromDB(planName: string): Promise<PlanLimits> {
  if (planName === 'Enterprise') planName = 'Pro'; // legacy paid tier → THE paid plan
  try {
    const config = await PlanConfig.findOne({ plan: planName }).lean() as any;
    if (config) {
      return {
        maxAuditsPerBusiness:      config.maxAuditsPerBusiness,
        maxPostsPerMonth:          config.maxPostsPerMonth,
        postLimitFrequency:        config.postLimitFrequency ?? 'monthly',
        maxWhatsAppMessagesPerDay: config.maxWhatsAppMessagesPerDay,
        reviewRequestCooldownDays: config.reviewRequestCooldownDays,
        maxAIGenerations:          config.maxAIGenerations,
        maxCardScansPerMonth:      config.maxCardScansPerMonth ?? defaultCardScans(planName),
        maxActiveLeads:            config.maxActiveLeads ?? defaultActiveLeads(planName),
      };
    }
  } catch { /* fall through to hardcoded */ }
  return getPlanDefaults(planName);
}

/** Start of the current Monday-based calendar week, UTC. */
function startOfWeekUTC(): Date {
  const now = new Date();
  const day = now.getUTCDay(); // 0 = Sunday
  const diffToMonday = day === 0 ? 6 : day - 1;
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - diffToMonday));
  return start;
}

export async function resolveUserLimits(
  userId: string | mongoose.Types.ObjectId,
  planName: string
): Promise<PlanLimits> {
  const [planLimits, override] = await Promise.all([
    getPlanLimitsFromDB(planName),
    UserLimitOverride.findOne({ userId }).lean() as any,
  ]);

  if (!override) return planLimits;

  return {
    maxAuditsPerBusiness:      override.maxAuditsPerBusiness      ?? planLimits.maxAuditsPerBusiness,
    maxPostsPerMonth:          override.maxPostsPerMonth          ?? planLimits.maxPostsPerMonth,
    // Frequency is a plan-level policy — UserLimitOverride never carries it.
    postLimitFrequency:        planLimits.postLimitFrequency,
    maxWhatsAppMessagesPerDay: override.maxWhatsAppMessagesPerDay ?? planLimits.maxWhatsAppMessagesPerDay,
    reviewRequestCooldownDays: override.reviewRequestCooldownDays ?? planLimits.reviewRequestCooldownDays,
    maxAIGenerations:          override.maxAIGenerations          ?? planLimits.maxAIGenerations,
    maxCardScansPerMonth:      override.maxCardScansPerMonth      ?? planLimits.maxCardScansPerMonth,
    maxActiveLeads:            override.maxActiveLeads            ?? planLimits.maxActiveLeads,
  };
}

function metricLabel(metric: string): string {
  switch (metric) {
    case 'posts':           return 'post generations';
    case 'audits':          return 'audit reports';
    case 'aiGenerations':   return 'AI generations';
    case 'whatsappMessages':return 'WhatsApp messages';
    case 'cardScans':       return 'visiting card scans';
    default:                return 'actions';
  }
}

export type UsageMetric = 'posts' | 'audits' | 'aiGenerations' | 'whatsappMessages' | 'cardScans';

export async function checkUsageLimit(
  userId: string | mongoose.Types.ObjectId,
  businessId: string | mongoose.Types.ObjectId,
  metric: UsageMetric,
  amount: number = 1
): Promise<{ allowed: boolean; reason?: string; code?: string; limit?: number; used?: number }> {
  await dbConnect();

  const [user, subscription] = await Promise.all([
    User.findById(userId).select('subscriptionPlan').lean() as any,
    Subscription.findOne({ userId }).select('billingStatus trialSource trialStatus').lean() as any,
  ]);
  // An authorized free trial — or a free month from credits on this
  // workspace — gets the paid plan's (finite) limits.
  const { workspaceCreditActive } = await import('@/lib/billing/creditAccess');
  const planName = limitsPlanFor(user?.subscriptionPlan, subscription, new Date(), await workspaceCreditActive(businessId));

  const limits = await resolveUserLimits(userId, planName);
  const month = new Date().toISOString().slice(0, 7); // YYYY-MM
  const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

  let limit = -1;
  let currentUsage = 0;

  switch (metric) {
    case 'audits': {
      limit = limits.maxAuditsPerBusiness;
      const usage = await SubscriptionUsage.findOne({ businessId, month }).lean() as any;
      currentUsage = usage?.auditsUsed ?? 0;
      break;
    }
    case 'posts': {
      limit = limits.maxPostsPerMonth;
      if (limits.postLimitFrequency === 'weekly') {
        // SubscriptionUsage only buckets by month, so a weekly cap can't
        // reuse that counter — count actual posts created since the start
        // of this calendar week instead. Only AI posts count — posts the
        // owner writes by hand are not limited. Deleted AI posts still count.
        currentUsage = await Post.countDocuments({ businessId, aiGenerated: true, createdAt: { $gte: startOfWeekUTC() } });
      } else {
        const usage = await SubscriptionUsage.findOne({ businessId, month }).lean() as any;
        currentUsage = usage?.postsUsed ?? 0;
      }
      break;
    }
    case 'aiGenerations': {
      limit = limits.maxAIGenerations;
      const startOfMonth = new Date(`${month}-01T00:00:00.000Z`);
      const endOfMonth = new Date(startOfMonth);
      endOfMonth.setUTCMonth(endOfMonth.getUTCMonth() + 1);
      currentUsage = await AIUsageLog.countDocuments({
        userId: userId.toString(),
        status: 'success',
        // Card scans have their own cap (cardScans) — they must not use up
        // the content-generation quota.
        promptType: { $nin: ['business_card_scan', 'business_card_scan_retry'] },
        createdAt: { $gte: startOfMonth, $lt: endOfMonth },
      });
      break;
    }
    case 'cardScans': {
      // One scan = one card read for the owner. The stronger-model retry is
      // logged as 'business_card_scan_retry' — our cost, not the customer's.
      limit = limits.maxCardScansPerMonth;
      const startOfMonth = new Date(`${month}-01T00:00:00.000Z`);
      currentUsage = await AIUsageLog.countDocuments({
        businessId,
        promptType: 'business_card_scan',
        status: { $in: ['success', 'partial'] },
        createdAt: { $gte: startOfMonth },
      });
      break;
    }
    case 'whatsappMessages': {
      // maxWhatsAppMessagesPerDay is, per its own name, a DAILY cap — but
      // this used to read the same month-bucketed SubscriptionUsage
      // document `posts`/`audits` use, so a business would blow through a
      // "per day" limit's worth of cumulative sends within the first
      // day or two of any month and then read as permanently over-limit for
      // the rest of it. Bucketed by day (see incrementUsage below) instead,
      // same fix shape as `posts`' own weekly-vs-monthly special case above.
      limit = limits.maxWhatsAppMessagesPerDay;
      const usage = await SubscriptionUsage.findOne({ businessId, month: day }).lean() as any;
      currentUsage = usage?.whatsappMessagesUsed ?? 0;
      break;
    }
    default:
      return { allowed: false, reason: 'Unknown metric.' };
  }

  if (limit === -1) return { allowed: true, limit, used: currentUsage };

  if (currentUsage + amount > limit) {
    return {
      allowed: false,
      reason: `You are out of your ${metricLabel(metric)} limit (${currentUsage}/${limit} used). Upgrade your plan to get more.`,
      code: 'UPGRADE_REQUIRED',
      limit,
      used: currentUsage,
    };
  }

  return { allowed: true, limit, used: currentUsage };
}

export async function incrementUsage(
  businessId: string | mongoose.Types.ObjectId,
  metric: UsageMetric,
  amount: number = 1
) {
  // whatsappMessages is bucketed by DAY (see the matching comment in
  // checkUsageLimit above) — everything else stays monthly. `month` here is
  // just the document's bucket key, reused as a day-string for this one
  // metric; posts/audits documents (month-keyed) and whatsapp documents
  // (day-keyed) never collide since the key strings have different lengths.
  const month = metric === 'whatsappMessages'
    ? new Date().toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 7);

  const updateObj: Record<string, number> = {};
  if (metric === 'posts')            updateObj.postsUsed            = amount;
  else if (metric === 'audits')      updateObj.auditsUsed           = amount;
  else if (metric === 'whatsappMessages') updateObj.whatsappMessagesUsed = amount;
  // aiGenerations are tracked implicitly via AIUsageLog — no SubscriptionUsage counter

  if (Object.keys(updateObj).length === 0) return;

  await SubscriptionUsage.findOneAndUpdate(
    { businessId, month },
    { $inc: updateObj },
    { upsert: true }
  );
}
