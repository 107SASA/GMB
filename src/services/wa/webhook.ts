/**
 * WhatsApp Marketing product — Meta webhook events for CUSTOMER numbers.
 *
 * Meta sends every event for every WABA our app is subscribed to to one
 * callback (src/app/api/whatsapp/webhook). That route verifies the signature,
 * then offers each change here first; anything that is not a connected
 * product number (the GrowwMatics platform line, legacy tenant numbers) is
 * left untouched for the existing pipeline.
 *
 * Fields handled (subscribe them on the Meta app's WhatsApp webhook):
 *   messages                     inbound messages + delivery statuses
 *   smb_message_echoes           Coexistence: owner replied from the app
 *   account_update               WABA / number restrictions, disconnects
 *   phone_number_quality_update  quality rating + messaging limit tier
 *   message_template_status_update  template approved / rejected / paused
 *   template_category_update     Meta moved a template to another category
 */
import dbConnect from '@/lib/mongodb';
import WaAccount from '@/models/WaAccount';
import { findAccountByPhoneNumberId, findAccountsByWabaId, forgetAccountCache } from '@/services/wa/account';
import { applyStatus, recordInbound, recordPhoneAppEcho } from '@/services/wa/inbox';
import { applyTemplateWebhook } from '@/services/wa/templates';

function messageText(message: any): string {
  const t = message?.type;
  if (t === 'text') return message.text?.body || '';
  if (t === 'button') return message.button?.text || '';
  if (t === 'interactive') return message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || '';
  if (t === 'location') {
    const l = message.location || {};
    return [l.name, l.address].filter(Boolean).join(', ') || `📍 ${l.latitude}, ${l.longitude}`;
  }
  if (t === 'reaction') return message.reaction?.emoji ? `Reacted ${message.reaction.emoji}` : '';
  return message?.[t]?.caption || '';
}

function messageAt(message: any): Date {
  const ts = Number(message?.timestamp);
  return Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date();
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'document', 'sticker']);

/**
 * Handle one webhook change if it belongs to a product number.
 * Returns true when handled — the caller must then skip it.
 */
export async function handleProductWebhookChange(entry: any, change: any): Promise<boolean> {
  const field = change?.field;
  const value = change?.value || {};

  if (field === 'messages' || field === 'smb_message_echoes') {
    const account = await findAccountByPhoneNumberId(value.metadata?.phone_number_id);
    if (!account) return false;

    for (const status of value.statuses || []) {
      try { await applyStatus(account, status); } catch (e) { console.error('[wa-webhook] status error:', e); }
    }

    for (const message of value.messages || []) {
      if (!message?.from || !message?.id) continue;
      if (message.type === 'system' || (message.type === 'unsupported' && !messageText(message))) continue;
      const contact = (value.contacts || []).find((c: any) => c.wa_id === message.from);
      try {
        await recordInbound({
          account,
          waId: String(message.from).replace(/\D/g, ''),
          profileName: contact?.profile?.name,
          wamid: message.id,
          type: message.type || 'text',
          text: messageText(message),
          mediaId: MEDIA_TYPES.has(message.type) ? message[message.type]?.id : undefined,
          mediaMime: MEDIA_TYPES.has(message.type) ? message[message.type]?.mime_type : undefined,
          at: messageAt(message),
        });
      } catch (e) {
        console.error('[wa-webhook] inbound error:', e);
      }
    }

    for (const echo of value.message_echoes || []) {
      if (!echo?.to || !echo?.id) continue;
      try {
        await recordPhoneAppEcho({
          account,
          waId: String(echo.to).replace(/\D/g, ''),
          wamid: echo.id,
          type: echo.type || 'text',
          text: messageText(echo),
          at: messageAt(echo),
        });
      } catch (e) {
        console.error('[wa-webhook] echo error:', e);
      }
    }
    return true;
  }

  if (field === 'phone_number_quality_update') {
    const display = String(value.display_phone_number || '').replace(/\D/g, '');
    const accounts = await findAccountsByWabaId(entry?.id);
    const account = accounts.find((a) => String(a.displayPhone || '').replace(/\D/g, '') === display);
    if (!account) return false;
    await dbConnect();
    const set: Record<string, unknown> = { lastSyncedAt: new Date() };
    if (value.current_limit) set.messagingLimitTier = value.current_limit;
    if (value.event) set.qualityRating = value.event; // FLAGGED / UNFLAGGED / DOWNGRADE / UPGRADE
    await WaAccount.updateOne({ _id: account._id }, { $set: set });
    return true;
  }

  if (field === 'account_update') {
    const accounts = await findAccountsByWabaId(entry?.id || value.waba_info?.waba_id);
    if (!accounts.length) return false;
    await dbConnect();
    const event = String(value.event || '');
    const ids = accounts.map((a) => a._id);
    if (event === 'PARTNER_REMOVED' || event === 'ACCOUNT_DELETED') {
      await WaAccount.updateMany({ _id: { $in: ids } }, { $set: { status: 'disconnected', disconnectedAt: new Date(), statusReason: `Meta: ${event}` } });
    } else if (event === 'DISABLED_UPDATE' || event === 'ACCOUNT_VIOLATION' || event === 'ACCOUNT_RESTRICTION') {
      await WaAccount.updateMany({ _id: { $in: ids } }, { $set: { status: 'error', statusReason: `Meta: ${event}${value.ban_info?.waba_ban_state ? ` (${value.ban_info.waba_ban_state})` : ''}` } });
    }
    for (const a of accounts) forgetAccountCache(a.phoneNumberId);
    return true;
  }

  if (field === 'message_template_status_update' || field === 'template_category_update') {
    // Only templates created from a customer's dashboard (by Meta template id);
    // the platform's own template alert keeps seeing everything else.
    return applyTemplateWebhook(field, value);
  }

  return false;
}
