/**
 * WhatsApp Marketing product — connecting and loading a workspace's number.
 *
 * Connect (after the customer finishes Embedded Signup in the browser):
 *   1. swap the signup code for the customer's business token
 *   2. prove the token really controls the phone number id the browser sent
 *      (the browser's ids are never trusted on their own)
 *   3. subscribe our app to the customer's WABA webhooks
 *   4. register the number on Cloud API — skipped for Coexistence numbers,
 *      which stay registered on the WhatsApp Business app
 *   5. save the WaAccount (token and PIN encrypted)
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import { encrypt, decrypt } from '@/lib/crypto';
import WaAccount from '@/models/WaAccount';
import {
  exchangeSignupCode,
  getPhoneNumberInfo,
  registerPhoneNumber,
  subscribeAppToWaba,
  unsubscribeAppFromWaba,
  getAccountStanding,
} from '@/services/wa/graph';
import {
  dailyLimitFromTier,
  metaVerifyUrl,
  normaliseQuality,
  normaliseVerification,
  type WaStanding,
} from '@/lib/wa/standing';

export interface ConnectInput {
  businessId: string;
  ownerUserId: string;
  actorUserId: string;
  code: string;
  wabaId: string;
  phoneNumberId: string;
  coexistence: boolean;
  metaBusinessId?: string;
}

export type ConnectResult =
  | { ok: true; account: PublicWaAccount; warning?: string }
  | { ok: false; error: string; status: number };

export interface PublicWaAccount {
  id: string;
  displayPhone: string;
  verifiedName: string;
  status: string;
  statusReason: string | null;
  coexistence: boolean;
  qualityRating: string | null;
  messagingLimitTier: string | null;
  nameStatus: string | null;
  connectedAt: string | null;
}

export function toPublicAccount(a: any): PublicWaAccount {
  return {
    id: String(a._id),
    displayPhone: a.displayPhone || '',
    verifiedName: a.verifiedName || '',
    status: a.status,
    statusReason: a.statusReason || null,
    coexistence: !!a.coexistence,
    qualityRating: a.qualityRating || null,
    messagingLimitTier: a.messagingLimitTier || null,
    nameStatus: a.nameStatus || null,
    connectedAt: a.connectedAt ? new Date(a.connectedAt).toISOString() : null,
  };
}

const ID_RE = /^\d{5,30}$/;

export async function connectWhatsAppAccount(input: ConnectInput): Promise<ConnectResult> {
  if (!input.code || typeof input.code !== 'string') return { ok: false, error: 'Signup did not finish — please try again.', status: 400 };
  if (!ID_RE.test(input.wabaId) || !ID_RE.test(input.phoneNumberId)) {
    return { ok: false, error: 'Meta did not return the WhatsApp account details — please try again.', status: 400 };
  }

  // The GrowwMatics platform number (review requests, sales agents) must never
  // become a customer number: its inbound messages would move to this inbox and
  // registering it would replace its PIN.
  const platformNumberId = (process.env.META_WHATSAPP_PHONE_NUMBER_ID || '').trim();
  if (platformNumberId && input.phoneNumberId === platformNumberId) {
    return { ok: false, error: 'This is the GrowwMatics platform number and cannot be connected here. Please use a different number.', status: 409 };
  }

  await dbConnect();

  const existing: any = await WaAccount.findOne({ phoneNumberId: input.phoneNumberId }).lean();
  if (existing && existing.status !== 'disconnected' && String(existing.businessId) !== input.businessId) {
    return { ok: false, error: 'This WhatsApp number is already connected to another workspace.', status: 409 };
  }

  const exchanged = await exchangeSignupCode(input.code);
  if (!exchanged.ok || !exchanged.data) {
    return { ok: false, error: `Could not finish the Meta connection: ${exchanged.error}`, status: 502 };
  }
  const token = exchanged.data.access_token;

  const info = await getPhoneNumberInfo(input.phoneNumberId, token);
  if (!info.ok || !info.data) {
    return { ok: false, error: `Meta did not give access to this number: ${info.error}`, status: 403 };
  }

  const sub = await subscribeAppToWaba(input.wabaId, token);
  if (!sub.ok) {
    return { ok: false, error: `Could not subscribe to this WhatsApp account's messages: ${sub.error}`, status: 502 };
  }

  let warning: string | undefined;
  let status: 'connected' | 'error' = 'connected';
  let statusReason: string | undefined;
  let pin: string | undefined;
  if (!input.coexistence) {
    pin = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const reg = await registerPhoneNumber(input.phoneNumberId, token, pin);
    if (!reg.ok) {
      status = 'error';
      statusReason = `Number registration failed: ${reg.error}`;
      warning = 'Connected, but Meta did not finish registering the number. Our team has been notified.';
      pin = undefined;
    }
  }

  const set: Record<string, unknown> = {
    businessId: new mongoose.Types.ObjectId(input.businessId),
    userId: new mongoose.Types.ObjectId(input.ownerUserId),
    wabaId: input.wabaId,
    displayPhone: info.data.display_phone_number || '',
    verifiedName: info.data.verified_name || '',
    accessTokenEnc: encrypt(token),
    coexistence: input.coexistence,
    status,
    qualityRating: info.data.quality_rating,
    messagingLimitTier: info.data.messaging_limit_tier,
    nameStatus: info.data.name_status,
    connectedAt: new Date(),
    connectedBy: new mongoose.Types.ObjectId(input.actorUserId),
    lastSyncedAt: new Date(),
  };
  if (pin) set.pinEnc = encrypt(pin);
  if (input.metaBusinessId && ID_RE.test(input.metaBusinessId)) set.metaBusinessId = input.metaBusinessId;
  const unset: Record<string, 1> = { disconnectedAt: 1 };
  if (statusReason) set.statusReason = statusReason;
  else unset.statusReason = 1;

  // One live number per workspace: any other number this workspace had is retired.
  await WaAccount.updateMany(
    { businessId: input.businessId, phoneNumberId: { $ne: input.phoneNumberId }, status: { $ne: 'disconnected' } },
    { $set: { status: 'disconnected', disconnectedAt: new Date(), statusReason: 'Replaced by a new number' } }
  );

  const account = await WaAccount.findOneAndUpdate(
    { phoneNumberId: input.phoneNumberId },
    { $set: set, $unset: unset },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  forgetAccountCache(input.phoneNumberId);
  if (statusReason) console.error(`[wa] ${input.businessId} number ${input.phoneNumberId}: ${statusReason}`);
  return { ok: true, account: toPublicAccount(account), warning };
}

/** The workspace's live number (connected or in error), or null. */
export async function getWorkspaceAccount(businessId: string): Promise<any | null> {
  await dbConnect();
  return WaAccount.findOne({ businessId, status: { $in: ['connected', 'error', 'pending'] } })
    .sort({ connectedAt: -1 })
    .lean();
}

/** The workspace's live number with its decrypted token, ready to send. */
export async function getSendingAccount(businessId: string): Promise<{ account: any; token: string } | null> {
  await dbConnect();
  const account: any = await WaAccount.findOne({ businessId, status: 'connected' })
    .select('+accessTokenEnc')
    .sort({ connectedAt: -1 })
    .lean();
  if (!account?.accessTokenEnc) return null;
  return { account, token: decrypt(account.accessTokenEnc) };
}

export async function disconnectWhatsAppAccount(businessId: string): Promise<boolean> {
  await dbConnect();
  const account: any = await WaAccount.findOne({ businessId, status: { $ne: 'disconnected' } })
    .select('+accessTokenEnc')
    .lean();
  if (!account) return false;
  try {
    await unsubscribeAppFromWaba(account.wabaId, decrypt(account.accessTokenEnc));
  } catch (e: any) {
    console.warn('[wa] unsubscribe on disconnect failed:', e?.message);
  }
  await WaAccount.updateOne(
    { _id: account._id },
    { $set: { status: 'disconnected', disconnectedAt: new Date(), statusReason: 'Disconnected by the workspace' } }
  );
  forgetAccountCache(account.phoneNumberId);
  return true;
}

// ── Webhook lookup ──────────────────────────────────────────────────────────
// Every Meta webhook delivery asks "is this a customer product number?", so
// the answer is cached briefly per process (misses included).

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; account: any | null }>();

export function forgetAccountCache(phoneNumberId: string): void {
  cache.delete(phoneNumberId);
}

/** The product account for this Meta phone number id, or null (platform / legacy numbers). */
export async function findAccountByPhoneNumberId(phoneNumberId: string | undefined): Promise<any | null> {
  if (!phoneNumberId) return null;
  const hit = cache.get(phoneNumberId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.account;
  await dbConnect();
  const account = await WaAccount.findOne({ phoneNumberId, status: { $ne: 'disconnected' } })
    .select('+accessTokenEnc')
    .lean();
  cache.set(phoneNumberId, { at: Date.now(), account: account || null });
  return account || null;
}

/** Accounts on this WABA (template / account webhooks carry the WABA id, not a number). */
export async function findAccountsByWabaId(wabaId: string | undefined): Promise<any[]> {
  if (!wabaId) return [];
  await dbConnect();
  return WaAccount.find({ wabaId, status: { $ne: 'disconnected' } }).lean();
}

/**
 * Verification status and daily limit straight from Meta, for the WhatsApp
 * Number tab. Null when no number is connected or Meta can't be reached.
 */
export async function getWorkspaceStanding(businessId: string): Promise<WaStanding | null> {
  const sending = await getSendingAccount(businessId).catch(() => null);
  if (!sending) return null;
  const raw = await getAccountStanding(sending.account.wabaId, sending.account.phoneNumberId, sending.token).catch(() => null);
  if (!raw) return null;
  const ownerId = raw.ownerBusinessId || sending.account.metaBusinessId || null;
  return {
    verification: normaliseVerification(raw.verification),
    ownerBusinessId: ownerId,
    ownerBusinessName: raw.ownerBusinessName || null,
    dailyLimit: dailyLimitFromTier(raw.limitTier),
    quality: normaliseQuality(raw.quality),
    verifyUrl: metaVerifyUrl(ownerId),
  };
}
