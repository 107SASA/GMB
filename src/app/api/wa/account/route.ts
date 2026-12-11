import { NextResponse } from 'next/server';
import { requireWaWorkspace } from '@/lib/wa/guard';
import {
  connectWhatsAppAccount,
  disconnectWhatsAppAccount,
  getWorkspaceAccount,
  toPublicAccount,
} from '@/services/wa/account';
import { embeddedSignupConfig } from '@/services/wa/graph';
import { toFriendlyMessage } from '@/lib/errors/friendlyMessage';

export const dynamic = 'force-dynamic';

/** The workspace's connected WhatsApp number + what the browser needs to run Embedded Signup. */
export async function GET() {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    const account = await getWorkspaceAccount(gate.ctx.businessId);
    return NextResponse.json({
      success: true,
      account: account ? toPublicAccount(account) : null,
      signup: embeddedSignupConfig(),
    });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

/** Finish Embedded Signup: { code, wabaId, phoneNumberId, coexistence?, metaBusinessId? }. Owner only (lib/businessStaff.ts). */
export async function POST(req: Request) {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  const body = await req.json().catch(() => ({}));
  try {
    const result = await connectWhatsAppAccount({
      businessId: gate.ctx.businessId,
      ownerUserId: gate.ctx.userId,
      actorUserId: gate.ctx.actorUserId,
      code: String(body.code || ''),
      wabaId: String(body.wabaId || ''),
      phoneNumberId: String(body.phoneNumberId || ''),
      coexistence: body.coexistence === true,
      metaBusinessId: body.metaBusinessId ? String(body.metaBusinessId) : undefined,
    });
    if (!result.ok) return NextResponse.json({ success: false, error: result.error }, { status: result.status });
    return NextResponse.json({ success: true, account: result.account, warning: result.warning || null });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}

/** Disconnect the number from this workspace. Owner only. */
export async function DELETE() {
  const gate = await requireWaWorkspace();
  if (!gate.ok) return gate.response;
  try {
    const done = await disconnectWhatsAppAccount(gate.ctx.businessId);
    return NextResponse.json({ success: true, disconnected: done });
  } catch (error) {
    return NextResponse.json({ success: false, error: toFriendlyMessage(error) }, { status: 500 });
  }
}
