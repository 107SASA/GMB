/**
 * Weekly "collect reviews" WhatsApp and the monthly report's review gap:
 * the owner sees, in numbers, how missing reviews hold their profile back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewCollectionText } from '../../src/services/lifecycle/weekly.ts';
import { buildMonthlyReport, composeMonthlyWhatsApp, reviewGapOf, type ExecutionRecords } from '../../src/services/lifecycle/monthly.ts';
import { ownerWhatsAppDelivery } from '../../src/services/ownerNotifyEligibility.ts';

test('weekly: nobody asked → the gap and why it matters, with the link', () => {
  const t = reviewCollectionText({ businessName: "Michelle's Foods", askedThisWeek: 0, newReviewsThisWeek: 0, totalReviews: 28, gap: { yours: 28, competitorsMedian: 81 }, postsThisWeek: 3, link: 'https://app.test/dashboard/review-requests' });
  assert.match(t, /\*⭐ Your Google reviews this week\*/);
  assert.match(t, /• Customers asked for a review: 0/);
  assert.match(t, /• Your Google reviews: 28 — businesses ranking around you have about 81/);
  assert.match(t, /No customer was asked .* biggest reasons Google shows a business higher .* you stay 53 behind/);
  assert.match(t, /This week we published 3 posts on your Google profile for you\./);
  assert.match(t, /👉 Add this week's customers .*: https:\/\/app\.test\/dashboard\/review-requests/);
});

test('weekly: asked but no review / reviews came in — honest wording, no comparison when unmeasured', () => {
  const asked = reviewCollectionText({ businessName: 'Desun', askedThisWeek: 4, newReviewsThisWeek: 0, totalReviews: 76, gap: null, postsThisWeek: 0, link: null });
  assert.match(asked, /4 customers were asked, but no new review came in yet/);
  assert.ok(!/businesses ranking around you/.test(asked));
  assert.ok(!/published/.test(asked));
  const good = reviewCollectionText({ businessName: 'X', askedThisWeek: 10, newReviewsThisWeek: 2, totalReviews: 40, gap: { yours: 40, competitorsMedian: 60 }, postsThisWeek: 1, link: null });
  assert.match(good, /Good work — 2 new reviews this week\. .*\(20 more to match the businesses around you\)/);
});

test('weekly review messages share the once-a-week review slot', () => {
  assert.equal(ownerWhatsAppDelivery('review_reminder'), 'weekly');
  assert.equal(ownerWhatsAppDelivery('review_attention'), 'weekly');
});

const noEx = (): ExecutionRecords => ({ profileEdits: [], photos: [], posts: [], replies: [], reviewRequests: { sent: 0, failed: 0, sentAt: [] }, newReviews: [] });
const facts = (yours: number, median: number, compared = 10) => ({ competitorComparison: { competitorsCompared: compared, medianReviewCount: median, target: { reviewCount: yours } } });

test('monthly: the review gap leads what holds the profile back, and reaches the WhatsApp', () => {
  assert.equal(reviewGapOf(facts(28, 81, 2)), undefined, 'too few compared');
  const m = buildMonthlyReport({ periodStart: '2026-11-06T00:00:00Z', periodEnd: '2026-12-06T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0',
    prevData: {}, curData: { facts: facts(28, 81) }, executions: noEx(), actions: [] });
  const missed = m.summary!.owner!.filter((x) => x.tone === 'missed');
  assert.match(missed[0].text, /^This is hurting your Google profile: businesses ranking around you have about 81 reviews — you have 28 \(53 behind\)/);
  assert.match(missed[0].why!, /With no new reviews this month the gap is not closing/);
  assert.match(composeMonthlyWhatsApp(m, "Michelle's Foods", 'https://app.test/r'), /• ⚠ Reviews: you 28, businesses around you ~81 — holding your profile back\n/);
  const ahead = buildMonthlyReport({ periodStart: '2026-11-06T00:00:00Z', periodEnd: '2026-12-06T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0',
    prevData: {}, curData: { facts: facts(120, 81) }, executions: noEx(), actions: [] });
  assert.ok(ahead.summary!.owner!.some((x) => x.tone === 'done' && /more than most businesses ranking around you/.test(x.text)));
});
