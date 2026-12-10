/**
 * Customer "Refer & Earn" — pure rules, so tests load them directly.
 *
 * Every business owner gets a code like GM-7K2QXA and a link
 * growwmatics.ai/p/GM-7K2QXA (the same /p/ link and 30-day cookie Growth
 * Partners use — one cookie, so the FIRST link clicked wins and a business is
 * never credited twice).
 *
 * A business that joins after the click (free report, demo booking, sign-up)
 * shows on the referrer's Refer & Earn page as "Joined" (pending). When that
 * business makes its first real payment, the referrer earns 1 month of free
 * credit. Super admins can add or remove months by hand (Admin → Credits).
 *
 * How a credit becomes a free month is decided later; credits are only
 * recorded and shown for now. Every change is its own ReferralCredit row, so
 * the balance is always the sum of the history.
 */

export const CUSTOMER_CODE_PREFIX = 'GM-';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CUSTOMER_CODE_RE = /^GM-[A-HJKMNP-Z2-9]{6}$/;

/** Months a referrer earns when the business they referred first pays. */
export const MONTHS_PER_PAID_REFERRAL = 1;

/** Largest single manual change a super admin can make, in months. */
export const MAX_ADMIN_ADJUST_MONTHS = 24;

export function normalizeCustomerCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return CUSTOMER_CODE_RE.test(code) ? code : null;
}

export function generateCustomerCode(random: () => number = Math.random): string {
  let s = '';
  for (let i = 0; i < 6; i++) s += ALPHABET[Math.floor(random() * ALPHABET.length)];
  return `${CUSTOMER_CODE_PREFIX}${s}`;
}

/** Credit rows that count toward the balance. */
export function countsTowardBalance(row: { status?: string }): boolean {
  return row.status === 'earned';
}

export function creditBalance(rows: { status?: string; months?: number }[]): number {
  return rows.reduce((sum, r) => (countsTowardBalance(r) ? sum + (Number(r.months) || 0) : sum), 0);
}
