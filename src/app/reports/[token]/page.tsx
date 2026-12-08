import { redirect } from 'next/navigation';
import { isReportShareToken } from '@/lib/reportShareToken';

/**
 * Old public report link (/reports/<token>). It used to render its own,
 * older layout, so a shared report looked different from the free report a
 * lead opens after entering their mobile number. Every report now has one
 * public page — /free-report/result?auditId=<share token> — and old links
 * land there. ?app=1 (opened from the mobile app: no prices) is kept.
 */
export default async function SharedReportRedirect({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await params;
  const { app } = await searchParams;
  if (!isReportShareToken(token)) redirect('/free-report');
  redirect(`/free-report/result?auditId=${token}${app === '1' ? '&app=1' : ''}`);
}
