import { NextResponse } from 'next/server';
import { requireBusinessContext, type BusinessContext } from '@/lib/tenant';
import { whatsappAccessActive } from '@/lib/wa/products';

/**
 * Guard for every WhatsApp Marketing API route: signed in, the workspace is
 * the caller's (owner or staff), and the workspace has the WhatsApp package.
 * A super admin passes the package check (support / "Login as customer").
 *
 * Refuses with 403 { error: 'WHATSAPP_LOCKED' } — the dashboard shows the
 * package's upgrade screen on it.
 */
export async function requireWaWorkspace(): Promise<
  { ok: true; ctx: BusinessContext & { actorUserId: string } } | { ok: false; response: NextResponse }
> {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx;
  const actorUserId = ctx.actorUserId || ctx.userId;

  if (!whatsappAccessActive(ctx.business)) {
    const { default: User } = await import('@/models/User');
    const caller = await User.findById(actorUserId).select('role').lean<{ role?: string }>();
    if (caller?.role !== 'SUPER_ADMIN') {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, error: 'WHATSAPP_LOCKED', message: 'This workspace does not have the WhatsApp Marketing package.' },
          { status: 403 }
        ),
      };
    }
  }
  return { ok: true, ctx: { ...ctx, actorUserId } };
}
