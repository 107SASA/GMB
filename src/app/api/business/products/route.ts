import { NextResponse } from 'next/server';
import Business from '@/models/Business';
import { requireBusinessContext } from '@/lib/tenant';
import { workspaceProducts } from '@/lib/wa/products';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/**
 * POST { add: 'gbp' } — a WhatsApp-only workspace adds the Google Business
 * tools to its dashboard (free tools + free report; the GBP plan is bought
 * from Billing as usual). Only adds: removing a product is a super admin
 * action. Owner only (lib/businessStaff.ts).
 */
export async function POST(req: Request) {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  const body = await req.json().catch(() => ({}));
  if (body?.add !== 'gbp') return NextResponse.json({ success: false, error: 'Unknown product' }, { status: 400 });
  try {
    const current = (ctx.business.productLines ?? []) as string[];
    // Unset productLines already means GBP — nothing to change.
    if (!current.length || current.includes('gbp')) {
      return NextResponse.json({ success: true, productLines: workspaceProducts(ctx.business) });
    }
    const productLines = ['gbp', ...current.filter((l) => l !== 'gbp')];
    await Business.updateOne({ _id: ctx.businessId }, { $set: { productLines } });
    return NextResponse.json({ success: true, productLines });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
