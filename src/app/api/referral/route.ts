import { NextResponse } from 'next/server';
import { requireClient } from '@/lib/auth';
import { cookies, headers } from 'next/headers';
import { referralSummaryFor } from '@/services/referrals/customerReferral';
import { workspaceCreditStatus } from '@/services/referrals/freeMonths';

export const dynamic = 'force-dynamic';

/**
 * Dashboard → Refer & Earn: the owner's code, link, free-month credit balance
 * and history (src/lib/referralCredits.ts). Owner only — staff are refused
 * here and in src/proxy.ts. Credit is used at checkout, with autopay
 * (POST /api/billing/checkout) — never opened from here.
 */
/** The workspace the dashboard / app is on (app header, else the web cookie). */
async function activeWorkspaceId(): Promise<string | null> {
  return (await headers()).get('x-business-id') || (await cookies()).get('activeBusinessId')?.value || null;
}

async function requireOwner() {
  const auth = await requireClient();
  if (!auth.ok) return auth;
  if (auth.staff || (auth.user as any).role !== 'CLIENT') {
    return {
      ok: false as const,
      response: NextResponse.json({ success: false, error: 'Only the business owner can see Refer & Earn.', code: 'OWNER_ONLY' }, { status: 403 }),
    };
  }
  return auth;
}

export async function GET() {
  const auth = await requireOwner();
  if (!auth.ok) return auth.response;
  try {
    const data = await referralSummaryFor(auth.userId);
    const wsId = await activeWorkspaceId();
    // This workspace: paying (credit is held) or free (credit can open it).
    const workspace = wsId ? await workspaceCreditStatus(auth.userId, wsId) : null;
    return NextResponse.json({ success: true, ...data, workspace });
  } catch (error: any) {
    console.error('[referral] GET failed:', error?.message);
    return NextResponse.json({ success: false, error: 'Could not load Refer & Earn. Please try again.' }, { status: 500 });
  }
}
