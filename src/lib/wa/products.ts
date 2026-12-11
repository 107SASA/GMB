/**
 * Product lines — which products a workspace shows, and WhatsApp Marketing
 * access. Pure functions (no DB, no Node APIs) so the sidebar, the proxy,
 * page gates and API routes all read the same rules.
 *
 * One login, one dashboard; the sidebar shows tabs by product:
 *  - GBP only (every workspace before the launch, productLines unset)
 *  - WhatsApp only → WhatsApp tabs + account pages, GBP tabs hidden
 *  - both → everything
 *
 * WhatsApp access is its own status (Business.whatsappProduct) and never
 * follows the GBP plan: paying for GBP does not unlock WhatsApp, and the
 * reverse.
 */

export type ProductLine = 'gbp' | 'whatsapp';

export interface ProductFacts {
  productLines?: ProductLine[] | string[] | null;
  whatsappProduct?: {
    status?: string | null;
    accessUntil?: Date | string | null;
  } | null;
}

/** Products this workspace shows. Unset / empty = the original GBP product. */
export function workspaceProducts(ws: ProductFacts | null | undefined): ProductLine[] {
  const lines = (ws?.productLines ?? []).filter((p): p is ProductLine => p === 'gbp' || p === 'whatsapp');
  return lines.length ? [...new Set(lines)] : ['gbp'];
}

export function showsGbp(ws: ProductFacts | null | undefined): boolean {
  return workspaceProducts(ws).includes('gbp');
}

export function showsWhatsApp(ws: ProductFacts | null | undefined): boolean {
  return workspaceProducts(ws).includes('whatsapp');
}

/** WhatsApp Marketing is usable now: trial or paid, and not past its end. */
export function whatsappAccessActive(ws: ProductFacts | null | undefined, now: Date = new Date()): boolean {
  const p = ws?.whatsappProduct;
  if (!p || (p.status !== 'trial' && p.status !== 'active')) return false;
  if (!p.accessUntil) return true;
  const until = new Date(p.accessUntil);
  return !Number.isNaN(until.getTime()) && until.getTime() > now.getTime();
}

/** Dashboard area that belongs to the WhatsApp product. */
export const WA_DASHBOARD_PREFIX = '/dashboard/wa';

/**
 * Pages a WhatsApp-only workspace may open outside the WhatsApp area —
 * account pages that are not part of the GBP product. Billing and Refer &
 * Earn sell / credit the GBP plan today, so they join this list once the
 * WhatsApp package has its own checkout.
 */
const WA_ONLY_SHARED_PREFIXES = ['/dashboard/settings', '/dashboard/profile'];

function underPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isWhatsAppPage(pathname: string): boolean {
  return underPrefix(pathname, WA_DASHBOARD_PREFIX);
}

/**
 * For a workspace without the GBP product: true when this dashboard page is a
 * GBP page it should not see (the proxy sends it to the WhatsApp area).
 */
export function isGbpOnlyPage(pathname: string): boolean {
  if (!underPrefix(pathname, '/dashboard')) return false;
  if (isWhatsAppPage(pathname)) return false;
  return !WA_ONLY_SHARED_PREFIXES.some((p) => underPrefix(pathname, p));
}
