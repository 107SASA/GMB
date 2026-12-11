/**
 * WhatsApp Marketing product — the customer workspace's inbox.
 *
 *  - Webhook side: recordInbound (contact wrote in), recordPhoneAppEcho (owner
 *    replied from the WhatsApp Business app on a Coexistence number),
 *    applyStatus (sent / delivered / read / failed ticks).
 *  - Dashboard side: listConversations, getConversation, sendReply,
 *    setResolved, assignConversation.
 *
 * Everything is scoped by businessId: a query never reads another
 * workspace's chats.
 */
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import WaContact from '@/models/WaContact';
import WaConversation from '@/models/WaConversation';
import WaMessage from '@/models/WaMessage';
import { isOptOutKeyword } from '@/services/messaging/inboundOptOut';
import { getSendingAccount } from '@/services/wa/account';
import { isWindowClosedError, markRead, sendTemplate, sendText } from '@/services/wa/graph';
import WaTemplate from '@/models/WaTemplate';

const DAY_MS = 24 * 60 * 60 * 1000;

export function windowOpen(lastInboundAt: Date | string | null | undefined, now: Date = new Date()): boolean {
  if (!lastInboundAt) return false;
  return now.getTime() - new Date(lastInboundAt).getTime() < DAY_MS;
}

/** Text shown for a message that is not plain text. */
export function messagePreview(type: string, text: string): string {
  if (text) return text;
  const labels: Record<string, string> = {
    image: '📷 Photo', video: '🎥 Video', audio: '🎤 Voice message', document: '📄 Document',
    sticker: 'Sticker', location: '📍 Location', contacts: '👤 Contact', reaction: 'Reaction',
  };
  return labels[type] || `[${type}]`;
}

async function upsertContact(businessId: unknown, waId: string, profileName?: string): Promise<any> {
  const write = () => WaContact.findOneAndUpdate(
    { businessId, waId },
    {
      // Someone who writes to the business may get campaigns until they reply STOP.
      $setOnInsert: { phone: `+${waId}`, name: profileName || '', source: 'inbound', optIn: true, optInSource: 'messaged_you', optInAt: new Date() },
      ...(profileName ? { $set: { profileName } } : {}),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  // Two messages from a new number at once: one insert wins, the other reads it.
  return write().catch((err: any) => (err?.code === 11000 ? write() : Promise.reject(err)));
}

export async function upsertConversation(account: any, contact: any): Promise<any> {
  const write = () => WaConversation.findOneAndUpdate(
    { accountId: account._id, contactId: contact._id },
    {
      $setOnInsert: {
        businessId: account.businessId,
        phone: contact.phone,
        name: contact.name || contact.profileName || '',
        lastMessageAt: new Date(),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return write().catch((err: any) => (err?.code === 11000 ? write() : Promise.reject(err)));
}

/** Store the message once: a redelivered webhook hits the unique wamid and is skipped. */
async function insertOnce(doc: Record<string, unknown>): Promise<any | null> {
  try {
    return await WaMessage.create(doc);
  } catch (err: any) {
    if (err?.code === 11000) return null;
    throw err;
  }
}

export interface InboundInput {
  account: any;
  waId: string;
  profileName?: string;
  wamid: string;
  type: string;
  text: string;
  mediaId?: string;
  mediaMime?: string;
  at: Date;
}

export async function recordInbound(input: InboundInput): Promise<void> {
  await dbConnect();
  const { account } = input;
  const contact = await upsertContact(account.businessId, input.waId, input.profileName);
  const conversation = await upsertConversation(account, contact);

  const saved = await insertOnce({
    businessId: account.businessId,
    accountId: account._id,
    conversationId: conversation._id,
    contactId: contact._id,
    direction: 'in',
    sender: 'contact',
    type: input.type,
    text: input.text,
    mediaId: input.mediaId,
    mediaMime: input.mediaMime,
    wamid: input.wamid,
    at: input.at,
  });
  if (!saved) return; // duplicate delivery

  const contactSet: Record<string, unknown> = { lastInboundAt: input.at };
  if (isOptOutKeyword(input.text)) contactSet.optedOutAt = input.at;
  await WaContact.updateOne({ _id: contact._id }, { $set: contactSet });

  await WaConversation.updateOne(
    { _id: conversation._id },
    {
      $set: {
        lastMessageAt: input.at,
        lastMessageText: messagePreview(input.type, input.text).slice(0, 300),
        lastDirection: 'in',
        lastInboundAt: input.at,
        status: 'open', // a new message reopens a resolved chat
      },
      $unset: { resolvedAt: 1 },
      $inc: { unreadCount: 1 },
    }
  );
}

/** A message the owner sent from the WhatsApp Business app (Coexistence echo). */
export async function recordPhoneAppEcho(input: Omit<InboundInput, 'profileName'>): Promise<void> {
  await dbConnect();
  const { account } = input;
  const contact = await upsertContact(account.businessId, input.waId);
  const conversation = await upsertConversation(account, contact);
  const saved = await insertOnce({
    businessId: account.businessId,
    accountId: account._id,
    conversationId: conversation._id,
    contactId: contact._id,
    direction: 'out',
    sender: 'phone_app',
    type: input.type,
    text: input.text,
    wamid: input.wamid,
    status: 'sent',
    at: input.at,
  });
  if (!saved) return;
  await WaConversation.updateOne(
    { _id: conversation._id },
    { $set: { lastMessageAt: input.at, lastMessageText: messagePreview(input.type, input.text).slice(0, 300), lastDirection: 'out' } }
  );
}

const STATUS_RANK: Record<string, number> = { queued: 0, sent: 1, delivered: 2, read: 3 };

/** Delivery ticks. Never moves a message backwards (Meta can deliver them out of order). */
export async function applyStatus(account: any, status: any): Promise<void> {
  const wamid = status?.id;
  const state = status?.status;
  if (!wamid || !state) return;
  await dbConnect();
  const at = status.timestamp ? new Date(Number(status.timestamp) * 1000) : new Date();

  if (state === 'failed') {
    const err = status.errors?.[0] || {};
    await WaMessage.updateOne(
      { wamid, accountId: account._id },
      { $set: { status: 'failed', errorCode: typeof err.code === 'number' ? err.code : undefined, errorMessage: err.error_data?.details || err.title || err.message || 'Failed' } }
    );
    return;
  }
  if (!(state in STATUS_RANK)) return;
  const lower = Object.keys(STATUS_RANK).filter((s) => STATUS_RANK[s] < STATUS_RANK[state]);
  const set: Record<string, unknown> = { status: state };
  if (state === 'delivered') set.deliveredAt = at;
  if (state === 'read') set.readAt = at;
  await WaMessage.updateOne(
    { wamid, accountId: account._id, $or: [{ status: { $in: lower } }, { status: { $exists: false } }] },
    { $set: set }
  );
}

// ── Dashboard ───────────────────────────────────────────────────────────────

export type ConversationFilter = 'all' | 'unread' | 'needs-reply' | 'mine' | 'unassigned' | 'resolved';

export async function listConversations(
  businessId: string,
  opts: { filter?: ConversationFilter; q?: string; userId?: string; limit?: number } = {}
) {
  await dbConnect();
  const query: Record<string, unknown> = { businessId: new mongoose.Types.ObjectId(businessId) };
  const filter = opts.filter || 'all';
  if (filter === 'resolved') query.status = 'resolved';
  else query.status = 'open';
  if (filter === 'unread') query.unreadCount = { $gt: 0 };
  if (filter === 'needs-reply') query.lastDirection = 'in';
  if (filter === 'mine' && opts.userId && mongoose.isValidObjectId(opts.userId)) query.assignedUserId = new mongoose.Types.ObjectId(opts.userId);
  if (filter === 'unassigned') query.assignedUserId = { $exists: false };
  const q = (opts.q || '').trim().slice(0, 60);
  if (q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [{ name: { $regex: safe, $options: 'i' } }, { phone: { $regex: safe.replace(/\D/g, '') || safe } }];
  }
  const rows: any[] = await WaConversation.find(query)
    .sort({ lastMessageAt: -1 })
    .limit(Math.min(opts.limit || 100, 200))
    .lean();
  const now = new Date();
  return rows.map((c) => ({
    id: String(c._id),
    name: c.name || c.phone,
    phone: c.phone,
    preview: c.lastMessageText || '',
    lastDirection: c.lastDirection,
    updatedAt: new Date(c.lastMessageAt).toISOString(),
    unreadCount: c.unreadCount || 0,
    status: c.status,
    assignedUserId: c.assignedUserId ? String(c.assignedUserId) : null,
    windowOpen: windowOpen(c.lastInboundAt, now),
  }));
}

async function ownConversation(businessId: string, conversationId: string): Promise<any | null> {
  if (!mongoose.isValidObjectId(conversationId)) return null;
  return WaConversation.findOne({ _id: conversationId, businessId }).lean();
}

/** The chat with its messages. Opening it clears unread and sends blue ticks. */
export async function getConversation(businessId: string, conversationId: string) {
  await dbConnect();
  const conversation: any = await ownConversation(businessId, conversationId);
  if (!conversation) return null;
  const [contact, messages]: [any, any[]] = await Promise.all([
    WaContact.findById(conversation.contactId).lean(),
    WaMessage.find({ conversationId: conversation._id }).sort({ at: -1 }).limit(300).lean(),
  ]);
  messages.reverse();

  if (conversation.unreadCount > 0) {
    await WaConversation.updateOne({ _id: conversation._id }, { $set: { unreadCount: 0 } });
    const lastIn = [...messages].reverse().find((m) => m.direction === 'in' && m.wamid);
    if (lastIn) {
      const sending = await getSendingAccount(businessId).catch(() => null);
      if (sending) void markRead(sending.account.phoneNumberId, sending.token, lastIn.wamid);
    }
  }

  return {
    id: String(conversation._id),
    status: conversation.status,
    assignedUserId: conversation.assignedUserId ? String(conversation.assignedUserId) : null,
    windowOpen: windowOpen(conversation.lastInboundAt),
    windowClosesAt: conversation.lastInboundAt ? new Date(new Date(conversation.lastInboundAt).getTime() + DAY_MS).toISOString() : null,
    contact: {
      id: String(contact?._id || conversation.contactId),
      name: contact?.name || contact?.profileName || conversation.phone,
      phone: conversation.phone,
      tags: contact?.tags || [],
      optedOut: !!contact?.optedOutAt,
    },
    messages: messages.map((m) => ({
      id: String(m._id),
      direction: m.direction,
      sender: m.sender,
      type: m.type,
      text: messagePreview(m.type, m.text),
      templateName: m.templateName || null,
      status: m.status || null,
      error: m.status === 'failed' ? m.errorMessage || 'Failed' : null,
      at: new Date(m.at).toISOString(),
    })),
  };
}

export type ActionResult = { ok: true; duplicate?: boolean } | { ok: false; error: string; status: number };

export async function sendReply(
  businessId: string,
  conversationId: string,
  input: { text?: unknown; clientKey?: unknown },
  actorUserId: string
): Promise<ActionResult> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) return { ok: false, error: 'Type a message first.', status: 400 };
  if (text.length > 4096) return { ok: false, error: 'Message is too long (4096 characters max).', status: 400 };
  const clientKey = typeof input.clientKey === 'string' && input.clientKey.length <= 80 ? input.clientKey : undefined;

  await dbConnect();
  const conversation: any = await ownConversation(businessId, conversationId);
  if (!conversation) return { ok: false, error: 'Conversation not found.', status: 404 };
  if (!windowOpen(conversation.lastInboundAt)) {
    return { ok: false, error: 'The 24-hour reply window is closed. Send an approved template to restart the chat.', status: 409 };
  }
  const contact: any = await WaContact.findById(conversation.contactId).select('optedOutAt').lean();
  if (contact?.optedOutAt) return { ok: false, error: 'This contact replied STOP and cannot be messaged.', status: 409 };

  const sending = await getSendingAccount(businessId);
  if (!sending) return { ok: false, error: 'Connect your WhatsApp number first.', status: 409 };

  const now = new Date();
  let message: any;
  try {
    message = await WaMessage.create({
      businessId: conversation.businessId,
      accountId: sending.account._id,
      conversationId: conversation._id,
      contactId: conversation.contactId,
      direction: 'out',
      sender: 'team',
      type: 'text',
      text,
      status: 'queued',
      sentByUserId: mongoose.isValidObjectId(actorUserId) ? actorUserId : undefined,
      clientKey,
      at: now,
    });
  } catch (err: any) {
    if (err?.code === 11000) return { ok: true, duplicate: true }; // same clientKey: already sent
    throw err;
  }

  const result = await sendText(sending.account.phoneNumberId, sending.token, conversation.phone, text);
  if (!result.ok) {
    await WaMessage.updateOne({ _id: message._id }, { $set: { status: 'failed', errorCode: result.errorCode, errorMessage: result.error } });
    const error = isWindowClosedError(result.errorCode)
      ? 'The 24-hour reply window is closed. Send an approved template to restart the chat.'
      : `WhatsApp did not accept the message: ${result.error}`;
    return { ok: false, error, status: 502 };
  }
  await WaMessage.updateOne({ _id: message._id }, { $set: { status: 'sent', wamid: result.wamid } });
  await WaConversation.updateOne(
    { _id: conversation._id },
    { $set: { lastMessageAt: now, lastMessageText: text.slice(0, 300), lastDirection: 'out', unreadCount: 0 } }
  );
  return { ok: true };
}

export async function setResolved(businessId: string, conversationId: string, resolved: boolean): Promise<ActionResult> {
  await dbConnect();
  const res = await WaConversation.updateOne(
    { _id: mongoose.isValidObjectId(conversationId) ? conversationId : null, businessId },
    resolved ? { $set: { status: 'resolved', resolvedAt: new Date() } } : { $set: { status: 'open' }, $unset: { resolvedAt: 1 } }
  );
  return res.matchedCount ? { ok: true } : { ok: false, error: 'Conversation not found.', status: 404 };
}

export async function assignConversation(
  businessId: string,
  conversationId: string,
  userId: string | null,
  allowedUserIds: string[]
): Promise<ActionResult> {
  if (userId && !allowedUserIds.includes(userId)) return { ok: false, error: 'That person is not on this workspace team.', status: 400 };
  await dbConnect();
  const res = await WaConversation.updateOne(
    { _id: mongoose.isValidObjectId(conversationId) ? conversationId : null, businessId },
    userId ? { $set: { assignedUserId: new mongoose.Types.ObjectId(userId) } } : { $unset: { assignedUserId: 1 } }
  );
  return res.matchedCount ? { ok: true } : { ok: false, error: 'Conversation not found.', status: 404 };
}

// ── Templates (inbox + campaigns) ───────────────────────────────────────────

/** Meta send errors in words the owner understands. */
export function friendlySendError(code: number | undefined, fallback?: string): string {
  switch (code) {
    case 131026: return 'This number is not on WhatsApp or cannot receive messages.';
    case 131047: return 'The 24-hour reply window is closed — send a template instead.';
    case 131049: return 'Meta held it back: this person already got many business messages recently.';
    case 131050: return 'This person turned off marketing messages from businesses.';
    case 131048: return 'Meta slowed down sending because many people blocked or reported your messages.';
    case 130429: case 131056: case 80007: return 'Sending too fast — it will be retried.';
    case 132000: return 'The template details did not match — check its variables.';
    case 132001: return 'Template not found on WhatsApp (it may have been deleted).';
    case 132015: return 'The template is paused by Meta because of low quality.';
    case 132016: return 'The template was disabled by Meta.';
    case 131031: return 'Your WhatsApp account is locked by Meta.';
    default: return fallback ? `WhatsApp did not accept it: ${fallback}` : 'WhatsApp did not accept the message.';
  }
}

/** Fill a positional body ("Hi {{1}}") with params for the chat record. */
export function renderPositional(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (m, n: string) => params[Number(n) - 1] ?? m);
}

export interface DeliverResult {
  ok: boolean;
  wamid?: string;
  messageId?: string;
  error?: string;
  errorCode?: number;
}

/**
 * Send an approved template to one contact and record it in their chat
 * (so replies land in the right conversation). Used by the inbox and by
 * campaigns. The caller has already checked opt-out.
 */
export async function deliverTemplate(input: {
  sending: { account: any; token: string };
  contact: any;
  template: { name: string; language: string; body: string; headerText?: string };
  params: string[];
  sender: 'team' | 'campaign';
  sentByUserId?: string;
  campaignId?: unknown;
}): Promise<DeliverResult> {
  const { sending, contact, template, params } = input;
  const res = await sendTemplate(sending.account.phoneNumberId, sending.token, contact.phone, template.name, template.language, params);
  if (!res.ok) return { ok: false, error: friendlySendError(res.errorCode, res.error), errorCode: res.errorCode };

  const now = new Date();
  const conversation = await upsertConversation(sending.account, contact);
  const text = [template.headerText ? `*${template.headerText}*` : '', renderPositional(template.body, params)].filter(Boolean).join('\n');
  const message = await WaMessage.create({
    businessId: sending.account.businessId,
    accountId: sending.account._id,
    conversationId: conversation._id,
    contactId: contact._id,
    direction: 'out',
    sender: input.sender,
    type: 'template',
    text,
    templateName: template.name,
    wamid: res.wamid,
    status: 'sent',
    sentByUserId: input.sentByUserId && mongoose.isValidObjectId(input.sentByUserId) ? input.sentByUserId : undefined,
    campaignId: input.campaignId || undefined,
    at: now,
  });
  await WaConversation.updateOne(
    { _id: conversation._id },
    { $set: { lastMessageAt: now, lastMessageText: text.slice(0, 300), lastDirection: 'out' } }
  );
  return { ok: true, wamid: res.wamid, messageId: String(message._id) };
}

/** Inbox: send an approved template (works outside the 24-hour window). */
export async function sendTemplateReply(
  businessId: string,
  conversationId: string,
  input: { templateId?: unknown; values?: unknown },
  actorUserId: string
): Promise<ActionResult> {
  await dbConnect();
  const conversation: any = await ownConversation(businessId, conversationId);
  if (!conversation) return { ok: false, error: 'Conversation not found.', status: 404 };
  const templateId = String(input.templateId || '');
  if (!mongoose.isValidObjectId(templateId)) return { ok: false, error: 'Choose a template.', status: 400 };
  const template: any = await WaTemplate.findOne({ _id: templateId, businessId }).lean();
  if (!template || template.status !== 'APPROVED') return { ok: false, error: 'This template is not approved yet.', status: 409 };
  const contact: any = await WaContact.findById(conversation.contactId).lean();
  if (!contact) return { ok: false, error: 'Contact not found.', status: 404 };
  if (contact.optedOutAt) return { ok: false, error: 'This contact replied STOP and cannot be messaged.', status: 409 };
  const values = Array.isArray(input.values) ? input.values.map((v) => String(v ?? '').trim().slice(0, 500)) : [];
  const params = (template.variables || []).map((_: any, i: number) => values[i] || '');
  if (params.some((p: string) => !p)) return { ok: false, error: 'Fill in every blank in the template.', status: 400 };

  const sending = await getSendingAccount(businessId);
  if (!sending) return { ok: false, error: 'Connect your WhatsApp number first.', status: 409 };
  const res = await deliverTemplate({ sending, contact, template, params, sender: 'team', sentByUserId: actorUserId });
  if (!res.ok) return { ok: false, error: res.error || 'WhatsApp did not accept the message.', status: 502 };
  return { ok: true };
}
