import { z } from 'zod';
import { api } from '../client';

/**
 * Refer & Earn (owner only — staff get 403 OWNER_ONLY). Same data as the
 * website's Dashboard → Refer & Earn: code, link, free-month credit balance,
 * history, and the active workspace's credit status. Rules live on the
 * server (src/lib/referralCredits.ts in the web repo).
 */

const historyRowSchema = z.object({
  id: z.string(),
  kind: z.enum(['referral', 'admin', 'used']).catch('admin'),
  status: z.enum(['pending', 'earned', 'void']).catch('earned'),
  months: z.number().catch(0),
  referredName: z.string().nullable().catch(null),
  joinedAt: z.string().nullable().catch(null),
  earnedAt: z.string().nullable().catch(null),
  reason: z.string().nullable().catch(null),
  businessName: z.string().nullable().catch(null),
  accessUntil: z.string().nullable().catch(null),
  startedBy: z.string().nullable().catch(null),
  waitingForAutopay: z.boolean().optional().catch(false),
  createdAt: z.string().catch(''),
});
export type ReferralHistoryRow = z.infer<typeof historyRowSchema>;

export const referralSummarySchema = z.object({
  code: z.string(),
  linkPath: z.string(),
  balanceMonths: z.number().catch(0),
  joined: z.number().catch(0),
  paid: z.number().catch(0),
  history: z.array(historyRowSchema).catch([]),
  workspace: z
    .object({
      businessId: z.string(),
      name: z.string().catch('Workspace'),
      paying: z.boolean().catch(false),
      creditAccessUntil: z.string().nullable().catch(null),
      autopayStartsAt: z.string().nullable().optional().catch(null),
    })
    .nullable()
    .catch(null),
});
export type ReferralSummary = z.infer<typeof referralSummarySchema>;

/** GET /api/referral — the owner's Refer & Earn summary for the active workspace. */
export async function fetchReferralSummary(): Promise<ReferralSummary> {
  const { data } = await api.get('/api/referral');
  return referralSummarySchema.parse(data);
}
