/**
 * WhatsApp Marketing — bulk campaigns: one approved template to a group of
 * the workspace's contacts.
 *
 * Flow:
 *   createCampaign   → 'scheduled' (send now = scheduled for now), then the
 *                      'wa/campaign.send' event (delayed to scheduledAt)
 *   startCampaign    → 'sending'; recipients fixed: opted-in, not STOP
 *   sendCampaignBatch→ a few dozen at a time; each row claimed before its
 *                      send, so a retry never messages anyone twice
 *   pause / resume / cancel at any time
 * services/inngest/waCampaign.ts drives it; a cron picks up any scheduled
 * campaign whose event was missed.
 */
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import WaCampaign from '@/models/WaCampaign';
import WaCampaignRecipient from '@/models/WaCampaignRecipient';
import WaContact from '@/models/WaContact';
import WaMessage from '@/models/WaMessage';
import WaTemplate from '@/models/WaTemplate';
import { getSendingAccount } from '@/services/wa/account';
import { audienceCounts, cleanTags, eligibleFilter, type Audience } from '@/services/wa/contacts';
import { deliverTemplate, renderPositional } from '@/services/wa/inbox';
import { estimateCostInr, MAX_CAMPAIGN_RECIPIENTS, TIER_LIMIT } from '@/lib/wa/templateText';
import { normalizePhoneE164 } from '@/lib/phone';

const oid = (id: string) => new mongoose.Types.ObjectId(id);

export interface VariableChoice {
  index: number;
  label: string;
  source: 'contact_name' | 'text';
  text: string;
}

/** The values for {{1}}, {{2}}… for one contact. */
export function paramsFor(variables: VariableChoice[], contact: { name?: string; profileName?: string }): string[] {
  return [...variables]
    .sort((a, b) => a.index - b.index)
    .map((v) => {
      if (v.source === 'contact_name') {
        const name = (contact.name || contact.profileName || '').trim().split(/\s+/)[0];
        return name || v.text || 'there';
      }
      return v.text;
    });
}

function cleanVariables(template: any, raw: unknown): VariableChoice[] | string {
  const given = Array.isArray(raw) ? raw : [];
  const out: VariableChoice[] = [];
  for (const v of template.variables || []) {
    const g: any = given.find((x: any) => Number(x?.index) === v.index) || {};
    const source = g.source === 'contact_name' ? 'contact_name' : 'text';
    const text = String(g.text ?? '').trim().slice(0, 500);
    if (source === 'text' && !text) return `Fill in “${v.label}”.`;
    if (/[\n\t]| {4,}/.test(text)) return `“${v.label}” cannot have new lines or long spaces.`;
    out.push({ index: v.index, label: v.label, source, text });
  }
  return out;
}

function cleanAudience(raw: any): Audience {
  const tags = cleanTags(raw?.tags);
  return raw?.type === 'tags' && tags.length ? { type: 'tags', tags } : { type: 'all', tags: [] };
}

export async function previewAudience(businessId: string, raw: any, templateId?: string) {
  const audience = cleanAudience(raw);
  const counts = await audienceCounts(businessId, audience);
  let category = 'MARKETING';
  if (templateId && mongoose.isValidObjectId(templateId)) {
    const t: any = await WaTemplate.findOne({ _id: templateId, businessId }).select('category').lean();
    if (t) category = t.category;
  }
  const sending = await getSendingAccount(businessId).catch(() => null);
  const tierLimit = sending?.account?.messagingLimitTier ? TIER_LIMIT[sending.account.messagingLimitTier] ?? null : null;
  const recipients = Math.min(counts.eligible, MAX_CAMPAIGN_RECIPIENTS);
  return {
    ...counts,
    recipients,
    capped: counts.eligible > MAX_CAMPAIGN_RECIPIENTS,
    estimatedCostInr: estimateCostInr(category, recipients),
    category,
    tierLimit,
  };
}

export type CreateResult = { ok: true; campaignId: string; scheduledAt: Date } | { ok: false; error: string; status: number };

export async function createCampaign(businessId: string, actorUserId: string, raw: any): Promise<CreateResult> {
  const name = String(raw?.name || '').trim().slice(0, 80);
  if (!name) return { ok: false, error: 'Give the campaign a name.', status: 400 };
  const templateId = String(raw?.templateId || '');
  if (!mongoose.isValidObjectId(templateId)) return { ok: false, error: 'Choose a template.', status: 400 };

  await dbConnect();
  const template: any = await WaTemplate.findOne({ _id: templateId, businessId }).lean();
  if (!template) return { ok: false, error: 'Template not found.', status: 404 };
  if (template.status !== 'APPROVED') return { ok: false, error: 'This template is not approved by WhatsApp yet.', status: 409 };

  const variables = cleanVariables(template, raw?.variables);
  if (typeof variables === 'string') return { ok: false, error: variables, status: 400 };

  const audience = cleanAudience(raw?.audience);
  const counts = await audienceCounts(businessId, audience);
  if (!counts.eligible) return { ok: false, error: 'Nobody in this group can be messaged yet. Add contacts who agreed to get WhatsApp messages.', status: 400 };

  const sending = await getSendingAccount(businessId);
  if (!sending) return { ok: false, error: 'Connect your WhatsApp number first.', status: 409 };

  let scheduledAt = new Date();
  if (raw?.scheduledAt) {
    const when = new Date(raw.scheduledAt);
    if (Number.isNaN(when.getTime())) return { ok: false, error: 'Pick a valid date and time.', status: 400 };
    if (when.getTime() < Date.now() - 60_000) return { ok: false, error: 'The scheduled time is in the past.', status: 400 };
    if (when.getTime() > Date.now() + 60 * 24 * 60 * 60 * 1000) return { ok: false, error: 'Schedule at most 60 days ahead.', status: 400 };
    scheduledAt = when;
  }

  const campaign = await WaCampaign.create({
    businessId: oid(businessId),
    accountId: sending.account._id,
    name,
    templateId: template._id,
    templateName: template.name,
    templateTitle: template.title,
    templateLanguage: template.language,
    templateCategory: template.category,
    templateBody: [template.headerText ? `*${template.headerText}*` : '', template.body].filter(Boolean).join('\n'),
    variables,
    audience,
    status: 'scheduled',
    scheduledAt,
    estimatedCostInr: estimateCostInr(template.category, Math.min(counts.eligible, MAX_CAMPAIGN_RECIPIENTS)),
    createdBy: mongoose.isValidObjectId(actorUserId) ? actorUserId : undefined,
  });
  return { ok: true, campaignId: String(campaign._id), scheduledAt };
}

/** Ask the background worker to run this campaign at its scheduled time. Best-effort: the cron catches misses. */
export async function queueCampaign(campaignId: string, businessId: string, scheduledAt: Date): Promise<void> {
  try {
    const { inngest } = await import('@/services/inngest/client');
    await inngest.send({
      name: 'wa/campaign.send',
      data: { campaignId, businessId },
      ...(scheduledAt.getTime() > Date.now() + 5000 ? { ts: scheduledAt.getTime() } : {}),
    });
  } catch (err: any) {
    console.error('[wa-campaign] could not queue — the scheduler cron will pick it up:', err?.message);
  }
}

/**
 * Move a due campaign to 'sending' and fix its recipient list. Returns false
 * when it is not due (rescheduled, paused, cancelled, or already started).
 */
export async function startCampaign(campaignId: string): Promise<boolean> {
  await dbConnect();
  const campaign: any = await WaCampaign.findOneAndUpdate(
    { _id: campaignId, status: 'scheduled', scheduledAt: { $lte: new Date(Date.now() + 5000) } },
    { $set: { status: 'sending', startedAt: new Date() } },
    { new: true }
  ).lean();
  if (!campaign) {
    // A retry of a start that already happened: carry on sending.
    const existing: any = await WaCampaign.findById(campaignId).select('status').lean();
    return existing?.status === 'sending';
  }

  const filter = eligibleFilter(String(campaign.businessId), campaign.audience);
  const cursor = WaContact.find(filter).select('_id phone name profileName').sort({ _id: 1 }).limit(MAX_CAMPAIGN_RECIPIENTS).lean().cursor();
  let batch: any[] = [];
  const flush = async () => {
    if (!batch.length) return;
    await WaCampaignRecipient.insertMany(batch, { ordered: false }).catch((err: any) => {
      if (err?.code !== 11000 && !err?.writeErrors) throw err; // duplicates on a retried start are fine
    });
    batch = [];
  };
  for await (const c of cursor) {
    batch.push({ campaignId: campaign._id, businessId: campaign.businessId, contactId: c._id, phone: c.phone, name: c.name || c.profileName || '' });
    if (batch.length >= 500) await flush();
  }
  await flush();
  const total = await WaCampaignRecipient.countDocuments({ campaignId: campaign._id });
  await WaCampaign.updateOne({ _id: campaign._id }, { $set: { 'counts.total': total } });
  if (!total) await WaCampaign.updateOne({ _id: campaign._id }, { $set: { status: 'completed', finishedAt: new Date(), statusReason: 'Nobody in the group could be messaged.' } });
  return total > 0;
}

/** Errors that stop the whole campaign (sending more would only fail too). */
const STOP_CODES = new Set([132001, 132015, 132016, 131031, 132000, 131048]);
/** Errors that mean "slow down and retry this person". */
const RETRY_CODES = new Set([130429, 131056, 80007]);

export const CAMPAIGN_BATCH_SIZE = 40;

export async function sendCampaignBatch(campaignId: string, batchSize = CAMPAIGN_BATCH_SIZE): Promise<{ remaining: number; stopped: boolean; slowDown: boolean }> {
  await dbConnect();
  const campaign: any = await WaCampaign.findById(campaignId).lean();
  if (!campaign || campaign.status !== 'sending') return { remaining: 0, stopped: true, slowDown: false };

  const sending = await getSendingAccount(String(campaign.businessId));
  if (!sending) {
    await WaCampaign.updateOne({ _id: campaignId }, { $set: { status: 'paused', statusReason: 'Your WhatsApp number is disconnected. Reconnect it, then resume.' } });
    return { remaining: 0, stopped: true, slowDown: false };
  }
  const template = { name: campaign.templateName, language: campaign.templateLanguage, body: campaign.templateBody };
  // templateBody may carry a bold header line; the API body is what Meta fills.
  const metaTemplate: any = await WaTemplate.findById(campaign.templateId).select('status body headerText').lean();
  if (!metaTemplate || metaTemplate.status !== 'APPROVED') {
    await WaCampaign.updateOne({ _id: campaignId }, { $set: { status: 'paused', statusReason: 'The template is no longer approved by WhatsApp (paused, disabled or deleted).' } });
    return { remaining: 0, stopped: true, slowDown: false };
  }
  template.body = metaTemplate.body;
  const headerText = metaTemplate.headerText;

  const rows: any[] = await WaCampaignRecipient.find({ campaignId, status: 'queued' }).sort({ _id: 1 }).limit(batchSize).lean();
  let slowDown = false;
  for (const row of rows) {
    const claimed = await WaCampaignRecipient.updateOne({ _id: row._id, status: 'queued' }, { $set: { status: 'sending' } });
    if (!claimed.modifiedCount) continue;
    const finish = async (status: 'sent' | 'failed' | 'skipped', extra: Record<string, unknown> = {}) => {
      await WaCampaignRecipient.updateOne({ _id: row._id }, { $set: { status, ...extra } });
      await WaCampaign.updateOne({ _id: campaignId }, { $inc: { [`counts.${status}`]: 1 } });
    };

    const contact: any = await WaContact.findById(row.contactId).lean();
    if (!contact) { await finish('skipped', { reason: 'Contact was deleted.' }); continue; }
    if (contact.optedOutAt) { await finish('skipped', { reason: 'Replied STOP.' }); continue; }

    const params = paramsFor(campaign.variables, contact);
    const res = await deliverTemplate({
      sending,
      contact,
      template: { ...template, headerText },
      params,
      sender: 'campaign',
      sentByUserId: campaign.createdBy ? String(campaign.createdBy) : undefined,
      campaignId: campaign._id,
    }).catch((err: any) => ({ ok: false as const, error: err?.message || 'send failed', errorCode: undefined as number | undefined }));

    if (res.ok) {
      await finish('sent', { wamid: res.wamid, messageId: res.messageId, sentAt: new Date() });
      continue;
    }
    if (res.errorCode !== undefined && RETRY_CODES.has(res.errorCode)) {
      await WaCampaignRecipient.updateOne({ _id: row._id }, { $set: { status: 'queued' } });
      slowDown = true;
      break;
    }
    await finish('failed', { reason: String(res.error || 'Failed').slice(0, 300) });
    if (res.errorCode !== undefined && STOP_CODES.has(res.errorCode)) {
      await WaCampaign.updateOne({ _id: campaignId, status: 'sending' }, { $set: { status: 'paused', statusReason: res.error } });
      return { remaining: 0, stopped: true, slowDown: false };
    }
  }

  const remaining = await WaCampaignRecipient.countDocuments({ campaignId, status: 'queued' });
  if (!remaining) await finishCampaign(campaignId);
  return { remaining, stopped: false, slowDown };
}

async function finishCampaign(campaignId: string): Promise<void> {
  // A row left 'sending' (server stopped mid-send) is not re-sent: it may have gone out.
  const interrupted = await WaCampaignRecipient.updateMany(
    { campaignId, status: 'sending' },
    { $set: { status: 'failed', reason: 'Interrupted while sending — not re-sent, it may have been delivered.' } }
  );
  await WaCampaign.updateOne(
    { _id: campaignId, status: 'sending' },
    { $set: { status: 'completed', finishedAt: new Date() }, ...(interrupted.modifiedCount ? { $inc: { 'counts.failed': interrupted.modifiedCount } } : {}) }
  );
}

/** Scheduled campaigns that are due but never started (missed event). */
export async function dueCampaignIds(): Promise<{ campaignId: string; businessId: string }[]> {
  await dbConnect();
  const rows: any[] = await WaCampaign.find({ status: 'scheduled', scheduledAt: { $lte: new Date() } }).select('_id businessId').limit(50).lean();
  return rows.map((r) => ({ campaignId: String(r._id), businessId: String(r.businessId) }));
}

export type ControlResult = { ok: true; queue?: { scheduledAt: Date } } | { ok: false; error: string; status: number };

export async function controlCampaign(businessId: string, id: string, action: string): Promise<ControlResult> {
  if (!mongoose.isValidObjectId(id)) return { ok: false, error: 'Campaign not found.', status: 404 };
  await dbConnect();
  const c: any = await WaCampaign.findOne({ _id: id, businessId }).lean();
  if (!c) return { ok: false, error: 'Campaign not found.', status: 404 };

  if (action === 'pause') {
    const res = await WaCampaign.updateOne({ _id: id, status: 'sending' }, { $set: { status: 'paused', statusReason: 'Paused by you.' } });
    return res.modifiedCount ? { ok: true } : { ok: false, error: 'Only a campaign that is sending can be paused.', status: 409 };
  }
  if (action === 'resume') {
    const res = await WaCampaign.updateOne({ _id: id, status: 'paused' }, { $set: { status: 'sending' }, $unset: { statusReason: 1 } });
    if (!res.modifiedCount) return { ok: false, error: 'Only a paused campaign can be resumed.', status: 409 };
    return { ok: true, queue: { scheduledAt: new Date() } };
  }
  if (action === 'cancel') {
    const res = await WaCampaign.updateOne(
      { _id: id, status: { $in: ['scheduled', 'sending', 'paused'] } },
      { $set: { status: 'cancelled', finishedAt: new Date(), statusReason: 'Cancelled by you.' } }
    );
    if (!res.modifiedCount) return { ok: false, error: 'This campaign has already finished.', status: 409 };
    await WaCampaignRecipient.updateMany({ campaignId: id, status: 'queued' }, { $set: { status: 'skipped', reason: 'Campaign cancelled.' } });
    return { ok: true };
  }
  return { ok: false, error: 'Unknown action', status: 404 };
}

async function stats(c: any) {
  const [delivered, read, failedLater, sentContacts] = await Promise.all([
    WaMessage.countDocuments({ campaignId: c._id, status: { $in: ['delivered', 'read'] } }),
    WaMessage.countDocuments({ campaignId: c._id, status: 'read' }),
    WaMessage.countDocuments({ campaignId: c._id, status: 'failed' }),
    c.startedAt ? WaCampaignRecipient.distinct('contactId', { campaignId: c._id, status: 'sent' }) : Promise.resolve([]),
  ]);
  const replied = c.startedAt && sentContacts.length
    ? await WaContact.countDocuments({ _id: { $in: sentContacts }, lastInboundAt: { $gt: c.startedAt } })
    : 0;
  return {
    total: c.counts?.total || 0,
    sent: c.counts?.sent || 0,
    delivered,
    read,
    replied,
    failed: (c.counts?.failed || 0) + failedLater,
    skipped: c.counts?.skipped || 0,
  };
}

function toPublic(c: any, s: Awaited<ReturnType<typeof stats>>) {
  return {
    id: String(c._id),
    name: c.name,
    templateTitle: c.templateTitle || c.templateName,
    templateCategory: c.templateCategory,
    status: c.status,
    statusReason: c.statusReason || null,
    audience: c.audience,
    scheduledAt: c.scheduledAt ? new Date(c.scheduledAt).toISOString() : null,
    startedAt: c.startedAt ? new Date(c.startedAt).toISOString() : null,
    finishedAt: c.finishedAt ? new Date(c.finishedAt).toISOString() : null,
    createdAt: new Date(c.createdAt).toISOString(),
    estimatedCostInr: c.estimatedCostInr ?? null,
    stats: s,
  };
}

export async function listCampaigns(businessId: string) {
  await dbConnect();
  const rows: any[] = await WaCampaign.find({ businessId }).sort({ createdAt: -1 }).limit(100).lean();
  return Promise.all(rows.map(async (c) => toPublic(c, await stats(c))));
}

export async function campaignDetail(businessId: string, id: string, opts: { status?: string; page?: number } = {}) {
  if (!mongoose.isValidObjectId(id)) return null;
  await dbConnect();
  const c: any = await WaCampaign.findOne({ _id: id, businessId }).lean();
  if (!c) return null;
  const q: Record<string, unknown> = { campaignId: c._id };
  if (opts.status && ['queued', 'sent', 'failed', 'skipped'].includes(opts.status)) q.status = opts.status;
  const page = Math.max(opts.page || 1, 1);
  const [recipients, recipientTotal] = await Promise.all([
    WaCampaignRecipient.find(q).sort({ _id: 1 }).skip((page - 1) * 50).limit(50).lean(),
    WaCampaignRecipient.countDocuments(q),
  ]);
  const messageIds = recipients.map((r: any) => r.messageId).filter(Boolean);
  const msgs: any[] = messageIds.length ? await WaMessage.find({ _id: { $in: messageIds } }).select('status errorMessage').lean() : [];
  const msgById = new Map(msgs.map((m) => [String(m._id), m]));
  const sample = renderPositional(c.templateBody, paramsFor(c.variables, { name: 'Rahul' }));
  return {
    campaign: toPublic(c, await stats(c)),
    preview: sample,
    variables: c.variables,
    recipients: recipients.map((r: any) => {
      const m = r.messageId ? msgById.get(String(r.messageId)) : null;
      return {
        id: String(r._id),
        name: r.name,
        phone: r.phone,
        status: m?.status === 'failed' ? 'failed' : m?.status || r.status,
        reason: m?.status === 'failed' ? m.errorMessage || 'Failed' : r.reason || null,
        sentAt: r.sentAt ? new Date(r.sentAt).toISOString() : null,
      };
    }),
    recipientTotal,
    page,
    pages: Math.max(1, Math.ceil(recipientTotal / 50)),
  };
}

/** Send the campaign message to one number (usually the owner's own) before the real send. */
export async function sendTestMessage(businessId: string, raw: any): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const templateId = String(raw?.templateId || '');
  if (!mongoose.isValidObjectId(templateId)) return { ok: false, error: 'Choose a template.', status: 400 };
  const phone = normalizePhoneE164(String(raw?.phone || ''));
  if (!phone) return { ok: false, error: 'Enter a valid mobile number.', status: 400 };
  await dbConnect();
  const template: any = await WaTemplate.findOne({ _id: templateId, businessId }).lean();
  if (!template || template.status !== 'APPROVED') return { ok: false, error: 'This template is not approved yet.', status: 409 };
  const variables = cleanVariables(template, raw?.variables);
  if (typeof variables === 'string') return { ok: false, error: variables, status: 400 };
  const sending = await getSendingAccount(businessId);
  if (!sending) return { ok: false, error: 'Connect your WhatsApp number first.', status: 409 };

  const waId = phone.replace(/\D/g, '');
  const contact: any = await WaContact.findOneAndUpdate(
    { businessId: oid(businessId), waId },
    { $setOnInsert: { phone, source: 'manual', name: '' } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  if (contact.optedOutAt) return { ok: false, error: 'This number replied STOP earlier and cannot be messaged.', status: 409 };
  const res = await deliverTemplate({
    sending,
    contact,
    template: { name: template.name, language: template.language, body: template.body, headerText: template.headerText },
    params: paramsFor(variables, { name: String(raw?.testName || contact.name || 'Rahul') }),
    sender: 'team',
  });
  return res.ok ? { ok: true } : { ok: false, error: res.error || 'Test message failed.', status: 502 };
}
