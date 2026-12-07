/**
 * Monthly optimization / ROI / notification engine — pure rules.
 * Run: node --experimental-strip-types --test tests/integration/lifecycle.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMonthlyReport, buildWorkLog, isMeaningfulCountChange, isNoiseRow, reviewFunnelSteps, comparePerformance, composeMonthlyWhatsApp, diffGbpSnapshots, type ExecutionRecords } from '../../src/services/lifecycle/monthly.ts';
import { deriveActionStatus } from '../../src/services/lifecycle/actions.ts';
import { buildWeeklySummary, isoWeekKey, type WeeklyInput } from '../../src/services/lifecycle/weekly.ts';
import { lifecycleOf, monthKey } from '../../src/services/lifecycle/period.ts';
import { compareAudits } from '../../src/services/audit/optimizationPlan.ts';

const noEx = (): ExecutionRecords => ({ profileEdits: [], photos: [], posts: [], replies: [], reviewRequests: { sent: 0, failed: 0, sentAt: [] }, newReviews: [] });

// ── Idempotency keys ───────────────────────────────────────────────────────

test('lifecycle: one baseline per business, one monthly per calendar month (IST)', () => {
  assert.deepEqual(lifecycleOf(true), { auditKind: 'free_report' });
  assert.deepEqual(lifecycleOf(false, 'audit-autopilot-first-run'), { auditKind: 'connected_baseline', period: 'baseline' });
  assert.deepEqual(lifecycleOf(false, 'audit-autopilot-monthly', new Date('2026-09-15T10:00:00Z')), { auditKind: 'monthly', period: '2026-09' });
  assert.equal(monthKey(new Date('2026-09-30T19:00:00Z')), '2026-10', 'IST month boundary (00:30 IST on 1 Oct)');
  assert.deepEqual(lifecycleOf(false, 'report-live-check'), { auditKind: 'dashboard' }, 'dashboard audits never take a monthly slot');
});

// ── GBP changes with actor attribution ─────────────────────────────────────

test('changes: actor only from an execution record whose live write applied', () => {
  const prev = { description: 'Old text', primaryPhone: '', website: 'https://a.test' };
  const cur = { description: 'New text', primaryPhone: '+91 98765 43210', website: 'https://a.test' };
  const edits: ExecutionRecords['profileEdits'] = [
    { at: '2026-09-10T00:00:00Z', fields: ['description'], liveWriteApplied: true, actor: 'owner', by: 'Asha' },
    { at: '2026-09-11T00:00:00Z', fields: ['primaryPhone'], liveWriteApplied: false, actor: 'owner' },
  ];
  const ch = diffGbpSnapshots(prev, cur, edits, '2026-09-30T00:00:00Z');
  assert.equal(ch.length, 2);
  const desc = ch.find((c) => c.what === 'Description')!;
  assert.equal(desc.actor, 'Owner');
  assert.equal(desc.previous, 'Old text');
  const phone = ch.find((c) => c.what === 'Phone')!;
  assert.equal(phone.actor, 'Unknown', 'a dry-run edit (live write off) is not an execution');
  assert.equal(phone.previous, '(empty)');
  assert.deepEqual(diffGbpSnapshots(null, cur, edits, null), [], 'no previous GBP read → no claimed changes');
});

// ── Performance / ROI ───────────────────────────────────────────────────────

test('performance: compared only when both periods were measured; never revenue', () => {
  assert.equal(comparePerformance(null, { status: 'unavailable' }).status, 'unavailable');
  const cur = { status: 'verified', periodStart: '2026-09-01', periodEnd: '2026-09-28', calls: 18, websiteClicks: 31, directionRequests: 11, profileViews: 900 };
  const first = comparePerformance({ status: 'unavailable' }, cur);
  assert.equal(first.status, 'current_only');
  assert.ok(first.rows.every((r) => r.previous === null && r.pctChange === null), 'no fake previous period');
  const cmp = comparePerformance({ ...cur, periodStart: '2026-08-01', periodEnd: '2026-08-28', calls: 12, websiteClicks: 20, directionRequests: 7, profileViews: 900 }, cur);
  assert.equal(cmp.status, 'compared');
  assert.deepEqual(cmp.rows.find((r) => r.metric === 'Calls'), { metric: 'Calls', previous: 12, current: 18, change: 6, pctChange: 50 });
  assert.equal(cmp.rows.find((r) => r.metric === 'Website clicks')!.pctChange, 55);
  const zeroBase = comparePerformance({ ...cur, calls: 0 }, cur);
  assert.equal(zeroBase.rows.find((r) => r.metric === 'Calls')!.pctChange, null, 'no % from a zero baseline');
});

// ── Monthly report ─────────────────────────────────────────────────────────

const auditData = (o: any = {}) => ({
  facts: { reviews: { lifetime: { status: 'verified', totalCount: 3, rating: 5 } }, gbpProfile: { fields: { description: 'A' }, readAt: '2026-09-01T00:00:00Z' }, ...o.facts },
  profileCompletion: { completionPercentage: 67, completionScope: 'full', checklist: [{ field: 'Phone', status: 'Missing' }, { field: 'Name', status: 'Complete' }, { field: 'Videos', status: 'Unknown' }] },
  performanceBaseline: o.perf ?? { status: 'unavailable' },
  comparison: o.comparison ?? { rows: [] },
  findings: o.findings ?? [{ id: 'profile.phone.missing', category: 'profile', title: 'No phone number on the Google listing' }, { id: 'website.x', category: 'website', title: 'Check X', verificationOnly: true }],
});

test('monthly report: Growwmatics AI credit only with execution records; ranking only when comparable', () => {
  const ex = noEx();
  ex.posts = [{ at: '2026-09-05T00:00:00Z', autopilot: true }, { at: '2026-09-06T00:00:00Z', autopilot: false }];
  ex.replies = [{ at: '2026-09-07T00:00:00Z', by: 'growwmatics_auto' }, { at: '2026-09-08T00:00:00Z', by: 'external' }];
  ex.newReviews = [{ at: '2026-09-07T00:00:00Z', rating: 5, replied: true }, { at: '2026-09-09T00:00:00Z', rating: 4, replied: false }];
  const cur = auditData({
    facts: { reviews: { lifetime: { status: 'verified', totalCount: 5, rating: 4.8 } }, gbpProfile: { fields: { description: 'B' }, readAt: '2026-10-01T00:00:00Z' } },
    comparison: { rows: [
      { metric: 'Searches where you appear in the top 20', before: '6 of 45', after: '9 of 45', change: 'better' },
      { metric: 'Average position where found', before: '#4', after: '#6', change: 'not_comparable', note: 'Different searches were measured' },
    ] },
  });
  const m = buildMonthlyReport({ periodStart: '2026-09-01T00:00:00Z', periodEnd: '2026-10-01T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: auditData(), curData: cur, executions: ex, actions: [
    { findingId: 'f1', action: 'Add phone', status: 'EXECUTED', executor: 'growwmatics:update_phone' },
    { findingId: 'f2', action: 'Confirm services', status: 'PLANNED', executor: 'owner' },
  ] });
  assert.deepEqual(m.growwmaticsOptimized.map((x) => [x.what, x.count]), [['Google posts published automatically', 1], ['Review replies posted automatically', 1]]);
  assert.deepEqual(m.ownerOptimized.map((x) => x.count), [1]);
  assert.equal(m.changes.find((c) => c.what === 'Description')!.actor, 'Unknown', 'no edit record → not attributed to anyone');
  assert.equal(m.reviews.newReviews, 2);
  assert.equal(m.reviews.unanswered, 1);
  assert.equal(m.reviews.repliedOnGoogleDirectly, 1);
  assert.equal(m.ranking.find((r) => r.metric.startsWith('Average'))!.change, 'Not directly comparable');
  assert.ok(m.improved.some((l) => l.startsWith('Searches where you appear')), 'a comparable improvement is reported');
  assert.ok(!m.improved.concat(m.declined).some((l) => l.startsWith('Average')), 'no trend from non-comparable searches');
  assert.deepEqual(m.remainingIssues, ['No phone number on the Google listing'], 'verification steps are not remaining issues');
  assert.equal(m.performance.status, 'unavailable');
  assert.deepEqual(m.planCompleted.map((a) => a.findingId), ['f1']);
  assert.deepEqual(m.planPending.map((a) => a.findingId), ['f2']);
});

test('monthly WhatsApp: verified values only, unavailable stated, no revenue', () => {
  const m = buildMonthlyReport({ periodStart: '2026-09-01T00:00:00Z', periodEnd: '2026-10-01T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: auditData(), curData: auditData(), executions: noEx(), actions: [] });
  const text = composeMonthlyWhatsApp(m, 'Mulsetu', 'https://app.test/r/1');
  assert.match(text, /Google performance data: unavailable for this period/);
  assert.match(text, /New Google reviews: 0/);
  assert.ok(!/₹|revenue|\bleads?\b|more calls/i.test(text), 'no ROI/revenue language');
  assert.match(text, /https:\/\/app\.test\/r\/1/);
});

// ── Action lifecycle ───────────────────────────────────────────────────────

const ex0 = { posts: 0, repliesByGrowwMatics: 0, reviewRequestsSent: 0, photos: 0, appliedEdits: [] as Array<{ at: string; fields: string[] }> };
const base = { gbpConnected: true, liveWritesEnabled: true, executions: ex0, findingStillPresent: null as boolean | null, remeasuredAt: null as string | null };

test('actions: PLANNED → READY → EXECUTED → VERIFIED only with evidence', () => {
  const a = { findingId: 'profile.description.missing', capability: 'update_description', requiresGbpConnection: true, plannedAt: '2026-09-01T00:00:00Z' };
  assert.equal(deriveActionStatus(a, base).status, 'READY');
  assert.equal(deriveActionStatus(a, { ...base, gbpConnected: false }).status, 'BLOCKED');
  assert.match(deriveActionStatus(a, { ...base, liveWritesEnabled: false }).statusReason, /turned off/);
  const executed = deriveActionStatus(a, { ...base, executions: { ...ex0, appliedEdits: [{ at: '2026-09-03T00:00:00Z', fields: ['description'] }] } });
  assert.equal(executed.status, 'EXECUTED', 'an applied write is executed, not verified');
  assert.equal(executed.executedAt, '2026-09-03T00:00:00Z');
  const verified = deriveActionStatus(a, { ...base, executions: { ...ex0, appliedEdits: [{ at: '2026-09-03T00:00:00Z', fields: ['description'] }] }, findingStillPresent: false, remeasuredAt: '2026-10-01T00:00:00Z' });
  assert.equal(verified.status, 'VERIFIED');
  assert.match(verified.verificationResult!, /re-read/);
  const stillThere = deriveActionStatus(a, { ...base, executions: { ...ex0, appliedEdits: [{ at: '2026-09-03T00:00:00Z', fields: ['description'] }] }, findingStillPresent: true, remeasuredAt: '2026-10-01T00:00:00Z' });
  assert.equal(stillThere.status, 'EXECUTED');
  const wrongField = deriveActionStatus(a, { ...base, executions: { ...ex0, appliedEdits: [{ at: '2026-09-03T00:00:00Z', fields: ['website'] }] } });
  assert.equal(wrongField.status, 'READY', 'an edit to a different field is not this action');
});

test('actions: owner-only actions are never claimed by Growwmatics AI', () => {
  const a = { findingId: 'profile.categories', capability: null, requiresGbpConnection: false, plannedAt: '2026-09-01T00:00:00Z' };
  assert.equal(deriveActionStatus(a, base).status, 'PLANNED');
  const done = deriveActionStatus(a, { ...base, findingStillPresent: false, remeasuredAt: '2026-10-01T00:00:00Z' });
  assert.equal(done.status, 'VERIFIED');
  assert.match(done.verificationResult!, /outside Growwmatics AI/);
  assert.equal(done.executedAt, undefined);
  const posts = deriveActionStatus({ ...a, capability: 'google_posts', requiresGbpConnection: true }, { ...base, executions: { ...ex0, posts: 3 } });
  assert.equal(posts.status, 'EXECUTED');
  assert.match(posts.executionResult!, /3 Google post/);
});

test('actions: approved Profile optimization changes execute services, categories, hours, attributes and booking link', () => {
  const at = '2026-09-03T00:00:00Z';
  const edits = (fields: string[]) => ({ ...base, executions: { ...ex0, appliedEdits: [{ at, fields }] } });
  const action = (capability: string) => ({ findingId: `x.${capability}`, capability, requiresGbpConnection: true, plannedAt: '2026-09-01T00:00:00Z' });
  // Fields exactly as store.ts ACTIVITY_FIELDS / noteVerifiedEdit log them.
  assert.equal(deriveActionStatus(action('update_services'), edits(['services'])).status, 'EXECUTED');
  assert.equal(deriveActionStatus(action('update_categories'), edits(['additionalCategories'])).status, 'EXECUTED');
  assert.equal(deriveActionStatus(action('update_categories'), edits(['primaryCategory', 'additionalCategories'])).status, 'EXECUTED', 'a primary-category change also counts');
  assert.equal(deriveActionStatus(action('update_hours'), edits(['regularHours', 'specialHours'])).status, 'EXECUTED');
  assert.equal(deriveActionStatus(action('update_attributes'), edits(['attribute:has_wheelchair_accessible_entrance'])).status, 'EXECUTED');
  assert.equal(deriveActionStatus(action('update_booking_link'), edits(['attribute:url_appointment'])).status, 'EXECUTED');
  assert.equal(deriveActionStatus(action('update_booking_link'), edits(['attribute:has_wifi'])).status, 'READY', 'another attribute is not the booking link');
  assert.equal(deriveActionStatus(action('update_attributes'), edits(['attribute:url_appointment'])).status, 'READY', 'the booking link is not an attribute fix');
  assert.equal(deriveActionStatus(action('update_services'), edits(['additionalCategories'])).status, 'READY', 'an edit to a different field is not this action');
  assert.match(deriveActionStatus(action('update_services'), { ...base, liveWritesEnabled: false }).statusReason, /turned off/);
});

// ── Weekly monitoring ──────────────────────────────────────────────────────

const week = (o: Partial<WeeklyInput> = {}): WeeklyInput => ({
  weekKey: '2026-W40',
  reviews: { newCount: 0, newAverageRating: null, unanswered: 0, ratingNow: 4.5, ratingWeekAgo: 4.5, syncedThisWeek: true, requestsSent: null, ...(o.reviews || {}) },
  activity: { postsPublished: 0, photosPublished: 0, profileEditsApplied: 0, repliesPosted: 0, ...(o.activity || {}) },
  ranking: o.ranking ?? null,
  plan: { blocked: 0, awaitingOwner: 0, overdue: 0, ...(o.plan || {}) },
  performance: o.performance === undefined ? null : o.performance,
});

test('weekly: new reviews notify; zero reviews is stated, not blamed', () => {
  const s = buildWeeklySummary(week({ reviews: { newCount: 3, newAverageRating: 4.7 } as any }));
  assert.ok(s.meaningful);
  assert.equal(s.notifications[0].body, '3 new Google reviews were detected this week.');
  const zero = buildWeeklySummary(week());
  assert.ok(zero.lines.some((l) => /no new Google reviews were detected this week/.test(l)));
  assert.ok(!zero.lines.some((l) => /fail|didn.t request|did not request/i.test(l)), 'never blames the owner without a record');
  assert.equal(zero.meaningful, false, 'nothing new → no WhatsApp');
  // Content spec §16/§17: the in-app notice states the stored fact, nothing more.
  assert.deepEqual(zero.notifications.map((n) => [n.type, n.body]), [['weekly_no_new_reviews', 'No new Google reviews were detected this week.']]);
  const noRequests = buildWeeklySummary(week({ reviews: { requestsSent: 0 } as any }));
  assert.ok(noRequests.lines.some((l) => /No review requests were sent through Growwmatics AI/.test(l)), 'only stated when the record shows 0');
});

test('weekly: unanswered reviews, action required, unavailable data', () => {
  const s = buildWeeklySummary(week({ reviews: { unanswered: 2 } as any, plan: { awaitingOwner: 1, blocked: 0, overdue: 0 } }));
  assert.ok(s.notifications.some((n) => n.body === '2 Google reviews are still waiting for a response.'));
  const action = s.notifications.find((n) => n.type === 'weekly_action_required');
  assert.equal(action?.body, '1 fix from your report is waiting for your approval or action.');
  assert.equal(action?.link, '/dashboard', 'opens the checklist, not the SEO plan');
  const notSynced = buildWeeklySummary(week({ reviews: { syncedThisWeek: false, unanswered: 5 } as any }));
  assert.ok(notSynced.lines[0].includes('not checked this week'));
  assert.equal(notSynced.notifications.length, 0, 'no review claims from a sync that did not run');
  assert.ok(buildWeeklySummary(week()).lines.includes('Google performance: unavailable for this week.'));
});

test('weekly: performance and comparable ranking only', () => {
  const s = buildWeeklySummary(week({ performance: { calls: [12, 18], websiteClicks: [20, 31], directionRequests: [7, 7] }, ranking: { improved: 3, declined: 0, comparable: 5 } }));
  assert.ok(s.notifications.some((n) => n.body === 'Your Google Business Profile received 18 calls this week, up from 12.'));
  assert.ok(s.notifications.some((n) => n.body === 'Your visibility improved for 3 tracked searches.'));
  assert.match(s.whatsappText, /^Here is your weekly Growwmatics AI update:/);
  assert.equal(buildWeeklySummary(week({ ranking: { improved: 0, declined: 0, comparable: 0 } })).lines.some((l) => l.startsWith('Ranking')), false);
});

test('weekly: ISO week key', () => {
  assert.equal(isoWeekKey(new Date('2026-09-29T00:00:00Z')), '2026-W40');
  assert.equal(isoWeekKey(new Date('2027-01-01T00:00:00Z')), '2026-W53');
});

test('comparison: ranking improvement only on identical searches', () => {
  const b = { auditId: 'a', kind: 'connected_baseline' as const, at: '2026-09-01', keywords: ['k1', 'k2'], searches: 45, foundCount: 20, top3Count: 5, averageObservedRank: 6, reviewCount: 3, rating: 5, completionPercentage: 67, completionScope: 'full' };
  const better = compareAudits(b, { ...b, auditId: 'b', kind: 'monthly', foundCount: 30, top3Count: 9, averageObservedRank: 4 });
  assert.deepEqual(better.rows.slice(0, 3).map((r) => r.change), ['better', 'better', 'better']);
  const changed = compareAudits(b, { ...b, auditId: 'c', kind: 'monthly', keywords: ['k1', 'k3'] });
  assert.ok(changed.rows.slice(0, 3).every((r) => r.change === 'not_comparable'));
});

// ── Work log: everything done this month, item by item ─────────────────────
test('work log lists every post, profile change, photo, reply and request with its result', () => {
  const ex: ExecutionRecords = {
    ...noEx(),
    reviewRequests: { sent: 3, failed: 1, sentAt: ['2026-11-20T10:00:00Z', '2026-11-22T10:00:00Z', '2026-11-21T10:00:00Z'] },
    detail: {
      posts: [
        { at: '2026-11-06T07:00:00Z', title: 'PHP development', keyword: 'php development kolkata', status: 'published', liveWriteApplied: true },
        { at: '2026-11-25T07:00:00Z', title: 'Local partner', status: 'failed', liveWriteApplied: null, reason: 'fetch failed' },
        { at: '2026-11-12T07:00:00Z', title: 'This week', status: 'draft', liveWriteApplied: null },
      ],
      profileChanges: [
        { at: '2026-11-06T10:00:00Z', what: 'Business description', before: 'Old', after: 'New', status: 'BLOCKED', reason: 'Promotional language is not allowed.', byOwner: false },
        { at: '2026-11-19T10:00:00Z', what: 'Services', before: '• A', after: '• A\n• B', status: 'BLOCKED', reason: 'Discarded by you. Nothing was sent to Google.', byOwner: false },
        { at: '2026-11-20T10:00:00Z', what: 'Opening hours', before: 'Mon 9–6', after: 'Mon 9–8', status: 'VERIFIED', byOwner: true },
        { at: '2026-11-21T10:00:00Z', what: 'Additional categories', before: 'x', after: 'y', status: 'PROPOSED', byOwner: false },
      ],
      photos: [{ at: '2026-11-15T10:00:00Z', category: 'COVER' }],
      replies: [{ at: '2026-11-16T10:00:00Z', rating: 5, by: 'growwmatics_auto' }],
    },
  };
  const log = buildWorkLog(ex)!;
  assert.equal(log.items.length, 10);
  assert.deepEqual(log.counts, { live: 5, waiting: 2, not_live: 2, discarded: 1 });
  // Dated, oldest first.
  assert.deepEqual(log.items.map((i) => i.at!.slice(0, 10)), [...log.items.map((i) => i.at!.slice(0, 10))].sort());
  const desc = log.items.find((i) => i.title === 'Business description')!;
  assert.equal(desc.outcome, 'not_live');
  assert.match(desc.outcomeText, /Promotional language/);
  assert.equal(desc.before, 'Old');
  assert.equal(log.items.find((i) => i.title === 'Services')!.outcome, 'discarded');
  assert.equal(log.items.find((i) => i.title === 'Opening hours')!.outcomeText, 'Live on Google');
  assert.match(log.items.find((i) => i.title === 'Local partner')!.outcomeText, /fetch failed/);
  assert.equal(log.items.find((i) => i.type === 'photo')!.title, 'Cover photo');
  const req = log.items.find((i) => i.type === 'review_request')!;
  assert.equal(req.title, '3 review requests sent on WhatsApp');
  assert.equal(req.at, '2026-11-22T10:00:00Z');
});

test('work log is absent for records collected before item details existed', () => {
  assert.equal(buildWorkLog(noEx()), null);
  const m = buildMonthlyReport({ periodStart: '2026-09-01T00:00:00Z', periodEnd: '2026-10-01T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: {}, curData: {}, executions: noEx(), actions: [] });
  assert.equal(m.workLog, null);
});

// ── Month summary: small changes are "about the same", real ones are shown ─
test('meaningful change needs 5+ and 15%+', () => {
  assert.equal(isMeaningfulCountChange(10, 9), false);
  assert.equal(isMeaningfulCountChange(54, 47), false); // -13%
  assert.equal(isMeaningfulCountChange(440, 513), true); // +17%
  assert.equal(isMeaningfulCountChange(0, 6), true);
  assert.equal(isMeaningfulCountChange(2, 4), false);
  assert.equal(isNoiseRow({ metric: 'Average position where found', before: '#11.5', after: '#12' }), true);
  assert.equal(isNoiseRow({ metric: 'Average position where found', before: '#11', after: '#14' }), false);
  assert.equal(isNoiseRow({ metric: 'Google rating', before: '3.7★', after: '3.6★' }), true);
});

test('month summary: what we did, results wins-first, next steps', () => {
  const prev = { performanceBaseline: { status: 'verified', periodStart: '2026-10-05', periodEnd: '2026-11-01', calls: 10, websiteClicks: 21, directionRequests: 54, profileViews: 440 } };
  const cur = { performanceBaseline: { status: 'verified', periodStart: '2026-11-04', periodEnd: '2026-12-01', calls: 9, websiteClicks: 19, directionRequests: 30, profileViews: 513 } };
  const ex: ExecutionRecords = {
    ...noEx(),
    detail: {
      posts: [
        { at: '2026-11-06T07:00:00Z', title: 'A', status: 'published', liveWriteApplied: true },
        { at: '2026-11-08T07:00:00Z', title: 'B', status: 'published', liveWriteApplied: true },
        { at: '2026-11-12T07:00:00Z', title: 'C', status: 'draft', liveWriteApplied: null },
      ],
      profileChanges: [{ at: '2026-11-20T10:00:00Z', what: 'Services', before: 'x', after: 'y', status: 'PROPOSED', byOwner: false }],
      photos: [],
      replies: [],
    },
  };
  const m = buildMonthlyReport({ periodStart: '2026-11-04T00:00:00Z', periodEnd: '2026-12-04T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: prev, curData: cur, executions: ex, actions: [] });
  const sm = m.summary!;
  assert.ok(sm.did.includes('2 Google posts published on your profile'));
  assert.ok(sm.did.includes('1 more profile improvement prepared for you'));
  const tones = sm.results.map((r) => r.tone);
  assert.deepEqual(tones, [...tones].sort((a, b) => ({ up: 0, steady: 1, down: 2 }[a] - { up: 0, steady: 1, down: 2 }[b])));
  assert.ok(sm.results.some((r) => r.tone === 'up' && /Profile views: 440 → 513/.test(r.text)));
  assert.ok(sm.results.some((r) => r.tone === 'steady' && /^Calls: 9 — about the same/.test(r.text)));
  assert.ok(sm.results.some((r) => r.tone === 'down' && /Direction requests: 54 → 30/.test(r.text)));
  assert.ok(sm.next[0].startsWith('Approve 1 suggested improvement'));
  assert.ok(sm.next.some((x) => /review requests/.test(x)));
  // Calls 10 → 9 is not listed as a decline any more.
  assert.ok(!m.declined.some((l) => l.startsWith('Calls')));
  assert.ok(m.declined.some((l) => l.startsWith('Direction requests')));
});

test('owner side: what they did and what held results back', () => {
  const ex: ExecutionRecords = {
    ...noEx(),
    newReviews: [{ at: '2026-11-10T00:00:00Z', rating: 4, replied: false }],
    detail: {
      posts: [{ at: '2026-11-12T07:00:00Z', title: 'Draft', status: 'draft', liveWriteApplied: null }],
      profileChanges: [
        { at: '2026-11-05T10:00:00Z', what: 'Services', before: 'a', after: 'b', status: 'BLOCKED', reason: 'Discarded by you. Nothing was sent to Google.', byOwner: false },
        { at: '2026-11-06T10:00:00Z', what: 'Opening hours', before: 'a', after: 'b', status: 'VERIFIED', byOwner: false },
        { at: '2026-11-10T10:00:00Z', what: 'Additional categories', before: 'a', after: 'b', status: 'PROPOSED', byOwner: false },
      ],
      photos: [],
      replies: [],
    },
  };
  const m = buildMonthlyReport({ periodStart: '2026-11-04T00:00:00Z', periodEnd: '2026-12-04T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: {}, curData: {}, executions: ex, actions: [] });
  const owner = m.summary!.owner!;
  const text = owner.map((x) => `${x.tone}:${x.text}`);
  // Done first, then missed.
  assert.equal(owner[0].tone, 'done');
  assert.ok(text.includes('done:You approved 1 profile improvement — now live on Google'));
  assert.ok(text.some((t) => t.startsWith('missed:No review requests were sent through Growwmatics AI')));
  assert.ok(text.includes('missed:1 new review still without a reply'));
  assert.ok(text.includes('missed:You chose not to apply one of our improvements (services)'));
  assert.ok(text.includes('missed:1 improvement still waiting for your approval (the oldest for 23 days)'));
  assert.ok(text.includes('missed:1 post waiting for your review'));
  assert.ok(text.includes('missed:No new photos were added through Growwmatics AI this month'));
  assert.ok(owner.filter((x) => x.tone === 'missed').every((x) => x.why));
  // And it reaches the WhatsApp.
  assert.match(composeMonthlyWhatsApp(m, 'Test Biz', 'https://x.y/r'), /Needs you: no review requests were sent/);
});

test('review funnel: steps, owner side and WhatsApp line', () => {
  const funnel = { customersAdded: 20, asked: 17, delivered: 16, read: 13, clicked: 7, starsTapped: 2, privateNotes: 1, failed: 1, matched: [{ at: '2026-11-20T00:00:00Z', rating: 5, name: 'Priya S' }] };
  const ex: ExecutionRecords = { ...noEx(), reviewFunnel: funnel, newReviews: [{ at: '2026-11-20T00:00:00Z', rating: 5, replied: true }, { at: '2026-11-25T00:00:00Z', rating: 4, replied: true }] };
  const m = buildMonthlyReport({ periodStart: '2026-11-04T00:00:00Z', periodEnd: '2026-12-04T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: {}, curData: {}, executions: ex, actions: [] });
  assert.equal(m.reviewFunnel!.newReviewsOnGoogle, 2);
  assert.deepEqual(reviewFunnelSteps(m.reviewFunnel).map((s) => s.count), [20, 17, 16, 13, 7, 1]);
  assert.ok(m.summary!.results.some((r) => /2 new Google reviews \(average 4.5★\) — 1 from customers you asked/.test(r.text)));
  assert.ok(m.summary!.owner!.some((x) => x.tone === 'done' && x.text === 'You asked 17 customers for a review — 7 opened the review link, 1 wrote one on Google'));
  assert.match(composeMonthlyWhatsApp(m, 'Biz', 'https://x.y/r'), /Review requests: 17 customers asked → 7 opened the link → 1 wrote a review/);
  // Nobody asked: said plainly.
  const none = buildMonthlyReport({ periodStart: '2026-11-04T00:00:00Z', periodEnd: '2026-12-04T00:00:00Z', previousAuditId: 'a1', baselineAuditId: 'a0', prevData: {}, curData: {}, executions: { ...noEx(), reviewFunnel: { ...funnel, customersAdded: 0, asked: 0, delivered: 0, read: 0, clicked: 0, starsTapped: 0, privateNotes: 0, failed: 0, matched: [] } }, actions: [] });
  assert.ok(none.summary!.owner!.some((x) => x.tone === 'missed' && x.text.startsWith('No customers were added and no one was asked for a review this month')));
});
