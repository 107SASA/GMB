/**
 * Business staff — a business owner's own team logins (role BUSINESS_STAFF).
 *
 * How it works:
 *   - The owner adds a staff member (name + mobile number) in Dashboard →
 *     Settings → Team. Nothing is sent to the staff member: the owner tells
 *     them to open the app / website and log in with their number.
 *   - Staff log in with phone + WhatsApp OTP only (the code goes out only when
 *     they ask for it on the login screen).
 *   - Once signed in, requireClient() (src/lib/auth.ts) resolves a staff
 *     session to the OWNER's identity, so every dashboard page and API works
 *     on the owner's workspaces, plan and data exactly as it does for the
 *     owner. `actorUserId` on that result is the staff member's own id.
 *   - Owner-only actions (billing, account and password, creating / deleting
 *     workspaces, connecting / disconnecting Google, managing the team) are
 *     refused for staff in src/proxy.ts — see isOwnerOnlyForStaff().
 *   - Staff never receive WhatsApp alerts, reports or nurture messages: those
 *     go to the business owner, and staff are a separate account area
 *     ('business-staff'), so customer lookups by phone never match them.
 *   - Removing a staff member deletes their login; any open session stops
 *     working at once (the user record is gone).
 */

export const BUSINESS_STAFF_ROLE = 'BUSINESS_STAFF';

/** Most staff logins one owner can add. */
export const MAX_STAFF_PER_OWNER = 10;

export function isBusinessStaffRole(role: unknown): boolean {
  return role === BUSINESS_STAFF_ROLE;
}

/** Required-but-unused email for a phone-only staff login (unique per role). */
export function staffPlaceholderEmail(normalizedPhone: string): string {
  return `${normalizedPhone.replace(/\D/g, '')}@staff.growwmatics.internal`;
}

/** Dashboard pages a staff login is sent away from (to /dashboard). */
const OWNER_ONLY_PAGES = ['/dashboard/billing', '/dashboard/upgrade', '/dashboard/refer'];

export function isOwnerOnlyPageForStaff(pathname: string): boolean {
  return OWNER_ONLY_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

const READS = new Set(['GET', 'HEAD']);

function under(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * API calls a staff login may not make. Everything else (reviews, posts, CRM,
 * inbox, keywords, reports, profile of the business, …) stays open to staff.
 */
export function isOwnerOnlyForStaff(pathname: string, method: string): boolean {
  const read = READS.has(method.toUpperCase());

  // Managing the team itself.
  if (under(pathname, '/api/team')) return true;
  // The owner's Refer & Earn credits.
  if (under(pathname, '/api/referral')) return true;

  // Billing: staff may see plan status (the lock screen needs it), never pay,
  // cancel, start a trial or read invoices.
  if (under(pathname, '/api/billing')) {
    if (under(pathname, '/api/billing/invoices')) return true;
    return !read;
  }

  // The owner's own account: profile, password, delete account, WhatsApp
  // notification settings. (Push tokens are handled separately in proxy.ts —
  // a staff device must never receive the owner's notifications.)
  if (under(pathname, '/api/user') && !read && !under(pathname, '/api/user/product-tour')) return true;

  // Connecting / disconnecting the workspace's WhatsApp number (WhatsApp
  // Marketing). Staff still use the WhatsApp inbox.
  if (under(pathname, '/api/wa/account') && !read) return true;
  // Buying / cancelling the WhatsApp Marketing plan.
  if (under(pathname, '/api/wa/billing') && !read) return true;
  // Adding a product (e.g. the GBP tools) to the workspace.
  if (under(pathname, '/api/business/products') && !read) return true;

  // Creating / deleting workspaces.
  if (under(pathname, '/api/business/add-workspace')) return true;
  if (under(pathname, '/api/business/delete-workspace')) return true;
  if (pathname === '/api/business' && !read) return true;
  if (pathname === '/api/onboarding' && !read) return true;

  // Connecting / disconnecting the owner's Google Business Profile.
  if (pathname === '/api/auth/google') return true;
  if (pathname === '/api/auth/google/mobile-handoff') return true;
  if (under(pathname, '/api/gbp/disconnect')) return true;
  if (under(pathname, '/api/gbp/select-location')) return true;

  return false;
}

/** The push-token API: answered "ok" for staff without saving anything. */
export function isPushTokenPath(pathname: string): boolean {
  return under(pathname, '/api/user/push-token');
}
