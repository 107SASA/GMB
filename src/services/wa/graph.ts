/**
 * WhatsApp Marketing product — Meta Graph API calls for CUSTOMER numbers.
 *
 * Unlike services/whatsapp/meta.ts (the single GrowwMatics platform number
 * from .env), every call here takes the customer's own phone number id and
 * token from their WaAccount. The Tech Provider (Embedded Signup) app can be
 * a different Meta app from the one that sends review requests:
 *   META_ES_APP_ID                Tech Provider app id
 *   META_ES_APP_SECRET            Tech Provider app secret (also accepted on webhooks)
 *   META_ES_CONFIG_ID             Embedded Signup configuration id
 * When META_ES_APP_ID / META_ES_APP_SECRET are unset, META_APP_ID /
 * META_APP_SECRET are used (single-app setups).
 *   META_GRAPH_API_VERSION        optional, defaults to v23.0
 * Message sends obey lib/outboundSuppression.ts like every other sender.
 */
import { outboundSuppressed } from '@/lib/outboundSuppression';

export interface GraphResult<T = any> {
  ok: boolean;
  data?: T;
  error?: string;
  errorCode?: number;
}

export function graphVersion(): string {
  return process.env.META_GRAPH_API_VERSION || 'v23.0';
}

function signupAppId(): string | undefined {
  return process.env.META_ES_APP_ID || process.env.META_APP_ID;
}

function signupAppSecret(): string | undefined {
  return process.env.META_ES_APP_SECRET || process.env.META_APP_SECRET;
}

/** Public Embedded Signup settings for the browser, or null when not set up. */
export function embeddedSignupConfig(): { appId: string; configId: string; graphVersion: string } | null {
  const appId = signupAppId();
  const configId = process.env.META_ES_CONFIG_ID;
  if (!appId || !configId) return null;
  return { appId, configId, graphVersion: graphVersion() };
}

async function graph<T = any>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  token: string | null,
  body?: Record<string, unknown>,
  query?: Record<string, string>
): Promise<GraphResult<T>> {
  const url = new URL(`https://graph.facebook.com/${graphVersion()}/${path.replace(/^\//, '')}`);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      const err = data?.error || {};
      return {
        ok: false,
        error: err.error_user_msg || err.message || `Meta API HTTP ${res.status}`,
        errorCode: typeof err.code === 'number' ? err.code : undefined,
      };
    }
    return { ok: true, data };
  } catch (e: any) {
    return { ok: false, error: e?.name === 'AbortError' ? 'Meta API timeout' : e?.message || 'Meta API request failed' };
  } finally {
    clearTimeout(timer);
  }
}

// ── Embedded Signup ─────────────────────────────────────────────────────────

/** Swap the Embedded Signup code for the customer's business token. */
export async function exchangeSignupCode(code: string): Promise<GraphResult<{ access_token: string }>> {
  const appId = signupAppId();
  const appSecret = signupAppSecret();
  if (!appId || !appSecret) return { ok: false, error: 'META_ES_APP_ID / META_ES_APP_SECRET are not set' };
  const res = await graph<{ access_token: string }>('GET', 'oauth/access_token', null, undefined, {
    client_id: appId,
    client_secret: appSecret,
    code,
  });
  if (res.ok && !res.data?.access_token) return { ok: false, error: 'Meta returned no access token' };
  return res;
}

/** Point the customer's WABA webhooks at our app. */
export function subscribeAppToWaba(wabaId: string, token: string) {
  return graph('POST', `${wabaId}/subscribed_apps`, token);
}

export function unsubscribeAppFromWaba(wabaId: string, token: string) {
  return graph('DELETE', `${wabaId}/subscribed_apps`, token);
}

/**
 * Register a NEW Cloud API number (not used for Coexistence numbers, which
 * stay registered on the WhatsApp Business app). `pin` becomes the number's
 * two-step verification PIN.
 */
export function registerPhoneNumber(phoneNumberId: string, token: string, pin: string) {
  return graph('POST', `${phoneNumberId}/register`, token, { messaging_product: 'whatsapp', pin });
}

export interface PhoneNumberInfo {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  name_status?: string;
  messaging_limit_tier?: string;
  code_verification_status?: string;
}

export function getPhoneNumberInfo(phoneNumberId: string, token: string) {
  return graph<PhoneNumberInfo>('GET', phoneNumberId, token, undefined, {
    fields: 'display_phone_number,verified_name,quality_rating,name_status,messaging_limit_tier,code_verification_status',
  });
}

// ── Messages ────────────────────────────────────────────────────────────────

export interface WaSendResult {
  ok: boolean;
  wamid?: string;
  error?: string;
  errorCode?: number;
}

/** Meta wants bare digits with country code. */
export function toWaId(phone: string): string {
  return phone.replace(/[^\d]/g, '');
}

async function sendMessage(phoneNumberId: string, token: string, payload: Record<string, unknown>): Promise<WaSendResult> {
  if (outboundSuppressed('whatsapp')) {
    console.info(`[wa][suppressed] ${String(payload.type)} to ${String(payload.to)} — not sent`);
    return { ok: true, wamid: `qa_wa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` };
  }
  const res = await graph<{ messages?: { id: string }[] }>('POST', `${phoneNumberId}/messages`, token, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    ...payload,
  });
  if (!res.ok) return { ok: false, error: res.error, errorCode: res.errorCode };
  return { ok: true, wamid: res.data?.messages?.[0]?.id };
}

export function sendText(phoneNumberId: string, token: string, to: string, body: string) {
  return sendMessage(phoneNumberId, token, { to: toWaId(to), type: 'text', text: { preview_url: true, body } });
}

/** Send an approved template; bodyParams fill {{1}}, {{2}}, … in order. */
export function sendTemplate(
  phoneNumberId: string,
  token: string,
  to: string,
  name: string,
  languageCode: string,
  bodyParams: string[] = []
) {
  const components = bodyParams.length
    ? [{ type: 'body', parameters: bodyParams.map((text) => ({ type: 'text', text: text.replace(/\s+/g, ' ').trim().slice(0, 1024) })) }]
    : undefined;
  return sendMessage(phoneNumberId, token, {
    to: toWaId(to),
    type: 'template',
    template: { name, language: { code: languageCode }, ...(components ? { components } : {}) },
  });
}

/** Blue ticks for an inbound message once the team opens the chat. Best-effort. */
export async function markRead(phoneNumberId: string, token: string, wamid: string): Promise<void> {
  if (outboundSuppressed('whatsapp')) return;
  await graph('POST', `${phoneNumberId}/messages`, token, { messaging_product: 'whatsapp', status: 'read', message_id: wamid }).catch(() => undefined);
}

/** Error codes meaning "outside the 24h window — a template is required". */
const REENGAGEMENT_ERROR_CODES = new Set([131047, 131026, 470]);
export function isWindowClosedError(code?: number): boolean {
  return code !== undefined && REENGAGEMENT_ERROR_CODES.has(code);
}

// ── Message templates ───────────────────────────────────────────────────────

export interface MetaTemplate {
  id: string;
  name: string;
  language: string;
  status: string;
  category: string;
  rejected_reason?: string;
}

/** Submit a template for Meta's review. Returns its id and first status. */
export function createTemplate(wabaId: string, token: string, payload: Record<string, unknown>) {
  return graph<{ id: string; status: string; category: string }>('POST', `${wabaId}/message_templates`, token, payload);
}

/** Every template on the WABA (follows paging; capped at 1,000). */
export async function listTemplates(wabaId: string, token: string): Promise<GraphResult<MetaTemplate[]>> {
  const all: MetaTemplate[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const res = await graph<{ data: MetaTemplate[]; paging?: { cursors?: { after?: string }; next?: string } }>(
      'GET',
      `${wabaId}/message_templates`,
      token,
      undefined,
      { fields: 'id,name,language,status,category,rejected_reason', limit: '100', ...(after ? { after } : {}) }
    );
    if (!res.ok) return { ok: false, error: res.error, errorCode: res.errorCode };
    all.push(...(res.data?.data || []));
    after = res.data?.paging?.next ? res.data?.paging?.cursors?.after : undefined;
    if (!after) break;
  }
  return { ok: true, data: all };
}

/** Delete one language version of a template (hsm_id pins the exact one). */
export function deleteTemplate(wabaId: string, token: string, name: string, metaTemplateId?: string) {
  return graph('DELETE', `${wabaId}/message_templates`, token, undefined, { name, ...(metaTemplateId ? { hsm_id: metaTemplateId } : {}) });
}

// ── Account standing (verification + daily limit) ─────────────────────────────

export interface RawStanding {
  verification?: string;
  ownerBusinessId?: string;
  ownerBusinessName?: string;
  limitTier?: string;
  quality?: string;
}

/**
 * Business verification (on the WABA) and the number's daily messaging limit
 * and quality. Each read is separate so one missing field never hides the rest.
 */
export async function getAccountStanding(wabaId: string, phoneNumberId: string, token: string): Promise<RawStanding> {
  const [waba, phone] = await Promise.all([
    graph<any>('GET', wabaId, token, undefined, { fields: 'business_verification_status,owner_business_info' }),
    graph<any>('GET', phoneNumberId, token, undefined, { fields: 'whatsapp_business_manager_messaging_limit,messaging_limit_tier,quality_rating' }),
  ]);
  // Older Graph versions only know messaging_limit_tier.
  const phoneData = phone.ok
    ? phone.data
    : (await graph<any>('GET', phoneNumberId, token, undefined, { fields: 'messaging_limit_tier,quality_rating' })).data;
  return {
    verification: waba.data?.business_verification_status,
    ownerBusinessId: waba.data?.owner_business_info?.id,
    ownerBusinessName: waba.data?.owner_business_info?.name,
    limitTier: phoneData?.whatsapp_business_manager_messaging_limit || phoneData?.messaging_limit_tier,
    quality: phoneData?.quality_rating,
  };
}
