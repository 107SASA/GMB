/**
 * WhatsApp account standing — Meta business verification and the daily
 * messaging limit — turned into plain words for the WhatsApp Number tab.
 * Pure (no DB, no network) so it can be tested and used on both sides.
 *
 * Meta's rules (as published, Dec 2026):
 *  - Replies inside 24 hours of a customer's message: no daily limit.
 *  - Conversations the business starts (templates, campaigns) are capped per
 *    day by unique people: 250 until the business is verified, then 1K, 10K,
 *    100K and unlimited as volume and quality allow.
 *  - Verification is done by the business on Meta (documents upload); no API
 *    can submit it for them.
 */

export type VerificationStatus = 'verified' | 'pending' | 'not_verified' | 'rejected' | 'unknown';

export interface WaStanding {
  verification: VerificationStatus;
  /** Meta business portfolio that owns the number (for the verify link). */
  ownerBusinessId: string | null;
  ownerBusinessName: string | null;
  /** People the business can start conversations with per day; null = unlimited, undefined = unknown. */
  dailyLimit: number | null | undefined;
  quality: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN';
  verifyUrl: string | null;
}

const TIER_PEOPLE: Record<string, number | null> = {
  TIER_50: 50,
  TIER_250: 250,
  TIER_1K: 1_000,
  TIER_2K: 2_000,
  TIER_10K: 10_000,
  TIER_100K: 100_000,
  TIER_UNLIMITED: null,
};

/** Meta's limit tier → people per day (null = unlimited, undefined = not known). */
export function dailyLimitFromTier(tier: unknown): number | null | undefined {
  if (typeof tier !== 'string') return undefined;
  const key = tier.toUpperCase();
  return key in TIER_PEOPLE ? TIER_PEOPLE[key] : undefined;
}

export function normaliseVerification(raw: unknown): VerificationStatus {
  const v = String(raw || '').toLowerCase();
  if (v === 'verified') return 'verified';
  if (v === 'pending' || v === 'pending_submission' || v === 'pending_need_more_info') return 'pending';
  if (v === 'rejected' || v === 'failed' || v === 'revoked') return 'rejected';
  if (v === 'not_verified' || v === 'unverified') return 'not_verified';
  return 'unknown';
}

export function normaliseQuality(raw: unknown): WaStanding['quality'] {
  const q = String(raw || '').toUpperCase();
  return q === 'GREEN' || q === 'YELLOW' || q === 'RED' ? q : 'UNKNOWN';
}

/** The owner's own Security Centre page in Meta Business Settings (where verification starts). */
export function metaVerifyUrl(businessId: string | null | undefined): string | null {
  if (!businessId || !/^\d{5,25}$/.test(businessId)) return null;
  return `https://business.facebook.com/settings/security/?business_id=${businessId}`;
}

export function formatDailyLimit(limit: number | null | undefined): string {
  if (limit === null) return 'Unlimited';
  if (limit === undefined) return 'Not known yet';
  return `${limit.toLocaleString('en-IN')} people / day`;
}
