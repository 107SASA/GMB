/**
 * WhatsApp Marketing — message templates created from our dashboard.
 *
 *  - submitTemplate: check the text (lib/wa/templateText.ts), submit to Meta
 *    on the workspace's own WABA, store it PENDING.
 *  - Status changes arrive by webhook (applyTemplateStatusWebhook); opening the
 *    Templates page also syncs anything still pending (syncTemplates), so a
 *    missed webhook never leaves a template stuck.
 *  - draftTemplateWithAi: the owner describes the message, AI writes it.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import WaTemplate from '@/models/WaTemplate';
import { getSendingAccount } from '@/services/wa/account';
import { createTemplate, deleteTemplate, listTemplates } from '@/services/wa/graph';
import {
  metaTemplateComponents,
  templateNameFrom,
  templateProblems,
  toMetaBody,
  type TemplateInput,
} from '@/lib/wa/templateText';

export interface PublicTemplate {
  id: string;
  title: string;
  name: string;
  language: string;
  category: string;
  headerText: string;
  bodyDisplay: string;
  body: string;
  variables: { index: number; label: string; example: string }[];
  footerText: string;
  buttons: { type: string; text: string; url?: string; phone?: string }[];
  status: string;
  rejectedReason: string | null;
  submittedAt: string | null;
  statusUpdatedAt: string | null;
}

export function toPublicTemplate(t: any): PublicTemplate {
  return {
    id: String(t._id),
    title: t.title,
    name: t.name,
    language: t.language,
    category: t.category,
    headerText: t.headerText || '',
    bodyDisplay: t.bodyDisplay,
    body: t.body,
    variables: (t.variables || []).map((v: any) => ({ index: v.index, label: v.label, example: v.example || '' })),
    footerText: t.footerText || '',
    buttons: (t.buttons || []).map((b: any) => ({ type: b.type, text: b.text, ...(b.url ? { url: b.url } : {}), ...(b.phone ? { phone: b.phone } : {}) })),
    status: t.status,
    rejectedReason: t.rejectedReason || null,
    submittedAt: t.submittedAt ? new Date(t.submittedAt).toISOString() : null,
    statusUpdatedAt: t.statusUpdatedAt ? new Date(t.statusUpdatedAt).toISOString() : null,
  };
}

/** Meta's rejection codes in words the owner can act on. */
const REJECTION_HELP: Record<string, string> = {
  INVALID_FORMAT: 'The format was not accepted — check the variables and buttons.',
  ABUSIVE_CONTENT: 'Meta found the wording against its rules.',
  INCORRECT_CATEGORY: 'Meta thinks this is a different kind of message — try “Offer or promotion”.',
  PROMOTIONAL: 'This reads like a promotion — choose “Offer or promotion”.',
  TAG_CONTENT_MISMATCH: 'The wording does not match the message type chosen.',
  SCAM: 'Meta flagged this as possibly misleading.',
  NONE: '',
};

export function rejectionText(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  return REJECTION_HELP[reason] ?? reason.replace(/_/g, ' ').toLowerCase();
}

export type SubmitResult = { ok: true; template: PublicTemplate } | { ok: false; error: string; problems?: string[]; status: number };

export async function submitTemplate(businessId: string, actorUserId: string, raw: any): Promise<SubmitResult> {
  const input: TemplateInput = {
    title: String(raw?.title || '').trim().slice(0, 80),
    category: raw?.category === 'UTILITY' ? 'UTILITY' : 'MARKETING',
    language: String(raw?.language || 'en'),
    headerText: typeof raw?.headerText === 'string' ? raw.headerText : '',
    bodyDisplay: String(raw?.bodyDisplay || ''),
    footerText: typeof raw?.footerText === 'string' ? raw.footerText : '',
    buttons: Array.isArray(raw?.buttons)
      ? raw.buttons.slice(0, 5).map((b: any) => ({
          type: ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'].includes(b?.type) ? b.type : 'QUICK_REPLY',
          text: String(b?.text || ''),
          url: b?.url ? String(b.url) : undefined,
          phone: b?.phone ? String(b.phone) : undefined,
        }))
      : [],
    examples: raw?.examples && typeof raw.examples === 'object' ? Object.fromEntries(Object.entries(raw.examples).map(([k, v]) => [k, String(v ?? '').slice(0, 200)])) : {},
  };
  const problems = templateProblems(input);
  if (problems.length) return { ok: false, error: problems[0], problems, status: 400 };

  const sending = await getSendingAccount(businessId);
  if (!sending) return { ok: false, error: 'Connect your WhatsApp number first.', status: 409 };

  await dbConnect();
  const name = templateNameFrom(input.title, crypto.randomBytes(3).toString('hex'));
  const { body, variables } = toMetaBody(input.bodyDisplay.trim());

  const res = await createTemplate(sending.account.wabaId, sending.token, {
    name,
    language: input.language,
    category: input.category,
    components: metaTemplateComponents(input),
  });
  if (!res.ok || !res.data?.id) {
    return { ok: false, error: `Meta did not accept the template: ${res.error || 'unknown error'}`, status: 502 };
  }

  const now = new Date();
  const status = String(res.data.status || 'PENDING').toUpperCase();
  const doc = await WaTemplate.create({
    businessId: new mongoose.Types.ObjectId(businessId),
    accountId: sending.account._id,
    wabaId: sending.account.wabaId,
    title: input.title,
    name,
    language: input.language,
    // Meta may move a "utility" message to marketing on creation.
    category: res.data.category === 'UTILITY' ? 'UTILITY' : res.data.category === 'MARKETING' ? 'MARKETING' : input.category,
    headerText: input.headerText?.trim() || undefined,
    bodyDisplay: input.bodyDisplay.trim(),
    body,
    variables: variables.map((v) => ({ index: v.index, label: v.label, example: (input.examples[v.label] || '').trim() })),
    footerText: input.footerText?.trim() || undefined,
    buttons: input.buttons.map((b) => ({ type: b.type, text: b.text.trim(), url: b.url?.trim(), phone: b.phone?.replace(/[\s-]/g, '') })),
    metaTemplateId: res.data.id,
    status: ['PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL'].includes(status) ? status : 'PENDING',
    submittedAt: now,
    statusUpdatedAt: now,
    createdBy: mongoose.isValidObjectId(actorUserId) ? actorUserId : undefined,
  });
  return { ok: true, template: toPublicTemplate(doc.toObject()) };
}

export async function listWorkspaceTemplates(businessId: string): Promise<PublicTemplate[]> {
  await dbConnect();
  const rows = await WaTemplate.find({ businessId, status: { $ne: 'DELETED' } }).sort({ createdAt: -1 }).limit(200).lean();
  return rows.map(toPublicTemplate);
}

/** Pull current statuses from Meta for this workspace's templates. Best-effort. */
export async function syncTemplates(businessId: string): Promise<{ updated: number }> {
  const sending = await getSendingAccount(businessId).catch(() => null);
  if (!sending) return { updated: 0 };
  const res = await listTemplates(sending.account.wabaId, sending.token);
  if (!res.ok || !res.data) return { updated: 0 };
  await dbConnect();
  const byId = new Map(res.data.map((t) => [t.id, t]));
  const mine: any[] = await WaTemplate.find({ businessId, wabaId: sending.account.wabaId, status: { $ne: 'DELETED' } })
    .select('metaTemplateId status category rejectedReason')
    .lean();
  let updated = 0;
  for (const t of mine) {
    const remote = t.metaTemplateId ? byId.get(t.metaTemplateId) : undefined;
    const set: Record<string, unknown> = {};
    if (!remote) {
      // Deleted in Meta's WhatsApp Manager.
      if (t.metaTemplateId) set.status = 'DELETED';
    } else {
      const status = String(remote.status || '').toUpperCase();
      if (status && status !== t.status) set.status = status;
      if ((remote.category === 'MARKETING' || remote.category === 'UTILITY') && remote.category !== t.category) set.category = remote.category;
      const reason = rejectionText(remote.rejected_reason);
      if (status === 'REJECTED' && reason && reason !== t.rejectedReason) set.rejectedReason = reason;
    }
    if (Object.keys(set).length) {
      set.statusUpdatedAt = new Date();
      await WaTemplate.updateOne({ _id: t._id }, { $set: set });
      updated++;
    }
  }
  return { updated };
}

export async function removeTemplate(businessId: string, templateId: string): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  if (!mongoose.isValidObjectId(templateId)) return { ok: false, error: 'Template not found.', status: 404 };
  await dbConnect();
  const t: any = await WaTemplate.findOne({ _id: templateId, businessId }).lean();
  if (!t) return { ok: false, error: 'Template not found.', status: 404 };
  const sending = await getSendingAccount(businessId);
  if (sending && t.metaTemplateId && t.status !== 'DELETED') {
    const res = await deleteTemplate(t.wabaId, sending.token, t.name, t.metaTemplateId);
    if (!res.ok) return { ok: false, error: `Meta did not delete it: ${res.error}`, status: 502 };
  }
  await WaTemplate.updateOne({ _id: t._id }, { $set: { status: 'DELETED', statusUpdatedAt: new Date() } });
  return { ok: true };
}

/** Meta's message_template_status_update / template_category_update webhooks. */
export async function applyTemplateWebhook(field: string, value: any): Promise<boolean> {
  const id = value?.message_template_id ? String(value.message_template_id) : '';
  if (!id) return false;
  await dbConnect();
  if (field === 'template_category_update') {
    const category = value.new_category;
    if (category !== 'MARKETING' && category !== 'UTILITY') return false;
    const res = await WaTemplate.updateOne({ metaTemplateId: id }, { $set: { category, statusUpdatedAt: new Date() } });
    return res.matchedCount > 0;
  }
  const event = String(value.event || '').toUpperCase();
  if (!event) return false;
  const set: Record<string, unknown> = { status: event === 'PENDING_DELETION' ? 'DELETED' : event, statusUpdatedAt: new Date() };
  const reason = rejectionText(value.reason);
  if (event === 'REJECTED' && reason) set.rejectedReason = reason;
  if (event === 'APPROVED') set.rejectedReason = undefined;
  const res = await WaTemplate.updateOne({ metaTemplateId: id }, { $set: set });
  return res.matchedCount > 0;
}

// ── AI writer ───────────────────────────────────────────────────────────────

export interface AiDraft {
  title: string;
  category: 'MARKETING' | 'UTILITY';
  headerText: string;
  bodyDisplay: string;
  footerText: string;
  buttons: { type: 'QUICK_REPLY'; text: string }[];
  examples: Record<string, string>;
}

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', hi: 'Hindi', mr: 'Marathi', gu: 'Gujarati', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', bn: 'Bengali', ml: 'Malayalam', pa: 'Punjabi',
};

export async function draftTemplateWithAi(
  input: { goal: string; language: string; businessName: string; category?: string },
  log: { userId: string; businessId: string }
): Promise<AiDraft> {
  const goal = input.goal.trim().slice(0, 500);
  const language = LANGUAGE_NAMES[input.language] || 'English';
  const { createAiClient } = await import('@/lib/aiClient');
  const { GROQ_MODEL } = await import('@/lib/aiModel');
  const { logAIUsage } = await import('@/lib/logAIUsage');
  const started = Date.now();

  const prompt = `Write ONE WhatsApp Business message template for "${input.businessName || 'a local business'}".
What the owner wants to send: ${goal}
Language: ${language} (write the whole message in ${language}; keep variable labels in English).

Rules (Meta rejects templates that break them):
- Friendly, short, clear. 2–4 short lines, at most 400 characters. 1–2 emojis at most.
- Use variables only in double curly braces with an English label, e.g. {{Customer name}}, {{Offer}}, {{Last date}}. At most 3 variables.
- Start with a greeting that uses {{Customer name}}, but never start or end the message with a variable, and never put two variables next to each other.
- No fake urgency, no ALL CAPS, no links in the text, no promises you cannot know.
- category: "MARKETING" for offers/promotions/wishes, "UTILITY" only for reminders/updates about something the customer already booked or bought.

Reply with JSON only:
{"title": "short name for this template (max 40 chars)", "category": "MARKETING" | "UTILITY", "headerText": "optional heading, max 50 chars, no variables, or empty", "bodyDisplay": "the message", "footerText": "for MARKETING: a short line like 'Reply STOP to stop offers' in ${language}; otherwise empty", "buttons": ["up to 2 short quick-reply button labels, max 20 chars each"], "examples": {"<each variable label>": "a realistic example value"}}`;

  let response: any;
  try {
    response = await createAiClient().chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: 'You write WhatsApp Business message templates that Meta approves. Respond with valid JSON only.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.7,
      max_tokens: 700,
      response_format: { type: 'json_object' },
    });
  } catch (err: any) {
    void logAIUsage({ userId: log.userId, businessId: log.businessId, promptType: 'wa_template_draft', status: 'failed', errorMessage: err?.message, durationMs: Date.now() - started });
    throw err;
  }
  void logAIUsage({
    userId: log.userId,
    businessId: log.businessId,
    promptType: 'wa_template_draft',
    promptTokens: response?.usage?.prompt_tokens,
    completionTokens: response?.usage?.completion_tokens,
    tokensUsed: response?.usage?.total_tokens,
    status: 'success',
    durationMs: Date.now() - started,
  });

  let data: any = {};
  try {
    data = JSON.parse(String(response?.choices?.[0]?.message?.content || '{}').replace(/^```(json)?|```$/g, '').trim());
  } catch {
    data = {};
  }
  const category = data.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';
  const buttons = (Array.isArray(data.buttons) ? data.buttons : [])
    .map((b: unknown) => String(b || '').trim().slice(0, 25))
    .filter(Boolean)
    .slice(0, 2)
    .map((text: string) => ({ type: 'QUICK_REPLY' as const, text }));
  const bodyDisplay = String(data.bodyDisplay || '').trim().slice(0, 1000);
  const examples: Record<string, string> = {};
  for (const v of toMetaBody(bodyDisplay).variables) {
    const given = data.examples && typeof data.examples === 'object' ? data.examples[v.label] : undefined;
    examples[v.label] = String(given || (/name/i.test(v.label) ? 'Rahul' : '')).slice(0, 100);
  }
  return {
    title: String(data.title || goal).trim().slice(0, 40),
    category,
    headerText: String(data.headerText || '').replace(/\{\{[^}]*\}\}/g, '').trim().slice(0, 60),
    bodyDisplay,
    footerText: category === 'MARKETING' ? String(data.footerText || 'Reply STOP to stop offers').trim().slice(0, 60) : '',
    buttons,
    examples,
  };
}
