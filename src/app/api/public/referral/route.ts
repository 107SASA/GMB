import { NextRequest, NextResponse } from 'next/server';
import { checkRateLimit, getClientIp } from '@/lib/rateLimit';
import { REF_COOKIE } from '@/lib/partners/referral';
import { recordReferralClick } from '@/services/partners/referralAttribution';

/**
 * ?ref=GP-XXXXXX on any page: the page's ReferralCapture posts the code here
 * and we set the same cookie as /p/[code]. Always answers 204 so it reveals
 * nothing about which codes exist.
 */
export async function POST(req: NextRequest) {
  const res = new NextResponse(null, { status: 204 });
  const rl = checkRateLimit(`referral-capture:${getClientIp(req)}`, 30, 15 * 60 * 1000);
  if (!rl.allowed) return res;
  const body = await req.json().catch(() => ({}));
  await recordReferralClick(body?.code, req.cookies.get(REF_COOKIE)?.value, res);
  return res;
}

/**
 * The referral-code box on the free report / demo / sign-up forms:
 *   GET            → the code the visitor's referral link left (to prefill), if any
 *   GET ?code=…    → whether a typed code is real, and whose it is
 * Customer codes show the referrer's business name ("Referred by Sharma
 * Dental"); partner codes only a generic label. Rate-limited per IP.
 */
export async function GET(req: NextRequest) {
  const rl = checkRateLimit(`referral-check:${getClientIp(req)}`, 40, 15 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json({ success: false, error: 'Too many checks. Please try again in a few minutes.' }, { status: 429 });
  }
  const { describeReferralCode, cookieReferralCode } = await import('@/services/referrals/customerReferral');
  const typed = req.nextUrl.searchParams.get('code');
  const code = typed ?? (await cookieReferralCode());
  if (!code) return NextResponse.json({ success: true, referral: null });
  const referral = await describeReferralCode(code.slice(0, 20)).catch(() => null);
  return NextResponse.json(
    { success: true, referral, fromLink: typed === null && !!referral },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
