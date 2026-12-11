import { inngest } from '@/services/inngest/client';

/**
 * WhatsApp Marketing campaigns (services/wa/campaigns.ts).
 *
 * waCampaignSend: 'wa/campaign.send' — sent when a campaign is created
 * (delayed to its scheduled time) or resumed. Starts it if due, then sends in
 * batches with a short pause; each batch is its own durable step, so a retry
 * resumes with the rows still queued and never re-sends one. One campaign
 * per workspace at a time.
 *
 * waCampaignScheduler: every 15 minutes, re-queues scheduled campaigns that
 * are due but never started (the event was lost or Inngest was down).
 */
export const waCampaignSend = inngest.createFunction(
  {
    id: 'wa-campaign-send',
    retries: 3,
    concurrency: [{ key: 'event.data.businessId', limit: 1 }],
    triggers: [{ event: 'wa/campaign.send' }],
  },
  async ({ event, step }) => {
    const { campaignId } = event.data as { campaignId: string };
    const started = await step.run('start', async () => {
      const { startCampaign } = await import('@/services/wa/campaigns');
      return startCampaign(campaignId);
    });
    if (!started) return { success: true, skipped: 'not due or not sending' };

    // 10,000 recipients / 40 per batch = 250 batches; the cap is a guard.
    for (let batch = 0; batch < 300; batch++) {
      const res = await step.run(`batch-${batch}`, async () => {
        const { sendCampaignBatch } = await import('@/services/wa/campaigns');
        return sendCampaignBatch(campaignId);
      });
      if (res.stopped || !res.remaining) return { success: true, batches: batch + 1, stopped: res.stopped };
      await step.sleep(`pause-${batch}`, res.slowDown ? '30s' : '2s');
    }
    return { success: false, reason: 'batch limit reached' };
  }
);

export const waCampaignScheduler = inngest.createFunction(
  { id: 'wa-campaign-scheduler', triggers: [{ cron: '*/15 * * * *' }] },
  async ({ step }) => {
    const due = await step.run('find-due', async () => {
      const { dueCampaignIds } = await import('@/services/wa/campaigns');
      return dueCampaignIds();
    });
    if (due.length) {
      await step.sendEvent('queue-due', due.map((d) => ({ name: 'wa/campaign.send', data: d })));
    }
    return { queued: due.length };
  }
);
