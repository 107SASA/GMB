import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import Business from '@/models/Business';
import AdminActionLog from '@/models/AdminActionLog';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import { workspaceProducts, whatsappAccessActive, type ProductLine } from '@/lib/wa/products';
import { getWorkspaceAccount, toPublicAccount } from '@/services/wa/account';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/**
 * Super admin: a workspace's products and WhatsApp Marketing package.
 * Customers can also subscribe themselves (services/wa/billing.ts); this
 * switches it on by hand (trials, offline payments) and never removes a
 * paying customer's Razorpay link.
 *
 * GET  ?businessId=
 * PUT  { businessId, productLines: ['gbp'|'whatsapp', ...], status, accessUntil?, note? }
 */
const STATUSES = ['none', 'trial', 'active', 'past_due', 'cancelled'] as const;

function view(b: any, account: any) {
  return {
    productLines: workspaceProducts(b),
    whatsappProduct: {
      status: b.whatsappProduct?.status || 'none',
      accessUntil: b.whatsappProduct?.accessUntil ? new Date(b.whatsappProduct.accessUntil).toISOString() : null,
      note: b.whatsappProduct?.note || '',
      activatedAt: b.whatsappProduct?.activatedAt ? new Date(b.whatsappProduct.activatedAt).toISOString() : null,
      source: b.whatsappProduct?.source || null,
      razorpaySubscriptionId: b.whatsappProduct?.razorpaySubscriptionId || null,
      cancelAtPeriodEnd: !!b.whatsappProduct?.cancelAtPeriodEnd,
    },
    accessActive: whatsappAccessActive(b),
    account: account ? toPublicAccount(account) : null,
  };
}

export async function GET(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  const businessId = new URL(req.url).searchParams.get('businessId') || '';
  if (!mongoose.isValidObjectId(businessId)) return NextResponse.json({ success: false, error: 'businessId required' }, { status: 400 });
  try {
    await dbConnect();
    const b = await Business.findById(businessId).select('productLines whatsappProduct').lean();
    if (!b) return NextResponse.json({ success: false, error: 'Workspace not found' }, { status: 404 });
    return NextResponse.json({ success: true, ...view(b, await getWorkspaceAccount(businessId)) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const auth = await requireSuperAdmin();
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => ({}));
  const businessId = String(body.businessId || '');
  if (!mongoose.isValidObjectId(businessId)) return NextResponse.json({ success: false, error: 'businessId required' }, { status: 400 });

  const lines = (Array.isArray(body.productLines) ? body.productLines : []).filter((p: unknown): p is ProductLine => p === 'gbp' || p === 'whatsapp');
  if (!lines.length) return NextResponse.json({ success: false, error: 'Pick at least one product' }, { status: 400 });
  const status = STATUSES.includes(body.status) ? body.status : null;
  if (!status) return NextResponse.json({ success: false, error: 'Invalid status' }, { status: 400 });
  let accessUntil: Date | undefined;
  if (body.accessUntil) {
    accessUntil = new Date(body.accessUntil);
    if (Number.isNaN(accessUntil.getTime())) return NextResponse.json({ success: false, error: 'Invalid end date' }, { status: 400 });
  }

  try {
    await dbConnect();
    const before: any = await Business.findById(businessId).select('productLines whatsappProduct').lean();
    if (!before) return NextResponse.json({ success: false, error: 'Workspace not found' }, { status: 404 });

    const turningOn = (status === 'trial' || status === 'active') && !['trial', 'active'].includes(before.whatsappProduct?.status);
    // Field by field, so a paying customer's Razorpay link (services/wa/billing.ts) survives.
    const whatsappProduct: Record<string, unknown> = {
      'whatsappProduct.status': status,
      'whatsappProduct.note': typeof body.note === 'string' ? body.note.slice(0, 300) : before.whatsappProduct?.note,
    };
    if (turningOn) {
      whatsappProduct['whatsappProduct.activatedAt'] = new Date();
      whatsappProduct['whatsappProduct.activatedBy'] = auth.userId;
      if (before.whatsappProduct?.source !== 'razorpay') whatsappProduct['whatsappProduct.source'] = 'manual';
    }
    if (accessUntil) whatsappProduct['whatsappProduct.accessUntil'] = accessUntil;

    // GBP-only stays "unset" so the workspace reads exactly as before the launch.
    const unsetLines = lines.length === 1 && lines[0] === 'gbp';
    const after: any = await Business.findByIdAndUpdate(
      businessId,
      {
        $set: { ...whatsappProduct, ...(unsetLines ? {} : { productLines: [...new Set(lines)] }) },
        ...(unsetLines ? { $unset: { productLines: 1 } } : {}),
      },
      { new: true }
    ).select('productLines whatsappProduct').lean();

    await AdminActionLog.create({
      adminUserId: auth.userId,
      adminEmail: auth.user?.email,
      action: 'wa_product.update',
      targetBusinessId: businessId,
      metadata: {
        before: { productLines: before.productLines ?? null, status: before.whatsappProduct?.status ?? null },
        after: { productLines: after.productLines ?? null, status, accessUntil: accessUntil?.toISOString() ?? null },
      },
    });

    return NextResponse.json({ success: true, ...view(after, await getWorkspaceAccount(businessId)) });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
