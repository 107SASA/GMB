/**
 * Monthly keyword rankings for display: every keyword × location, last month
 * vs now, places moved, status and comparable history — and the one-line
 * WhatsApp summary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildKeywordRankingReport, buildMonthlyReport, composeMonthlyWhatsApp, keywordRankingSummary, type ExecutionRecords } from '../../src/services/lifecycle/monthly.ts';

const row = (keyword: string, change: string, extra: any = {}) => ({
  id: keyword, keyword, serviceId: 's', service: 'Website Development', areaId: 'area:address', area: 'Around your address',
  change, before: '#3', after: '#2', beforeRank: 3, afterRank: 2, positionsGained: 1, history: [], ...extra,
});

const tracking = {
  changes: [
    row('website development ojhar', 'improved', { beforeRank: 3, afterRank: 1, positionsGained: 2, history: [{ at: '2026-11-28T06:00:00Z', rank: 3 }, { at: '2026-12-28T06:00:00Z', rank: 2 }, { at: '2027-01-28T06:00:00Z', rank: 1 }] }),
    row('website development near me', 'declined', { beforeRank: 4.1, afterRank: 5.6, positionsGained: -1.5 }),
    row('best website development ojhar', 'stable', { beforeRank: 1.6, afterRank: 1.6, positionsGained: 0 }),
    row('ai and automation ojhar', 'improved', { before: 'not in top 20 (3 searches)', beforeRank: null, afterRank: 6, positionsGained: null, note: 'Now in the top 20' }),
    row('mvp development ojhar', 'new', { before: 'not measured', beforeRank: null, afterRank: 4, positionsGained: null }),
    row('saas development ojhar', 'not_comparable', { beforeRank: 2, afterRank: 3, positionsGained: null, note: 'Searched from a different location or grid' }),
    row('Website Development Ojhar', 'declined', { areaId: 'area:ojhar', area: 'Ojhar', beforeRank: 2, afterRank: null, after: 'not in top 20 (1 search)', positionsGained: null, note: 'No longer in the top 20' }),
  ],
};

test('rows: last month, now, places moved, status, history — address first, then by change', () => {
  const r = buildKeywordRankingReport(tracking)!;
  assert.deepEqual(r.counts, { improved: 2, declined: 2, stable: 1, new: 1, not_comparable: 1 });
  assert.deepEqual(r.rows.map((x) => [x.keyword, x.area]), [
    ['ai and automation ojhar', 'Around your address'],
    ['website development ojhar', 'Around your address'],
    ['website development near me', 'Around your address'],
    ['best website development ojhar', 'Around your address'],
    ['mvp development ojhar', 'Around your address'],
    ['saas development ojhar', 'Around your address'],
    ['Website Development Ojhar', 'Ojhar'],
  ]);
  const by = (k: string, area = 'Around your address') => r.rows.find((x) => x.keyword === k && x.area === area)!;
  assert.deepEqual([by('website development ojhar').previous, by('website development ojhar').current, by('website development ojhar').movement, by('website development ojhar').status], ['#3', '#1', '▲ 2', 'Improved']);
  assert.equal(by('website development ojhar').history, 'Nov #3 → Dec #2 → Jan #1');
  assert.deepEqual([by('website development near me').movement, by('website development near me').status], ['▼ 1.5', 'Declined']);
  assert.deepEqual([by('best website development ojhar').movement, by('best website development ojhar').status], ['', 'Unchanged']);
  assert.deepEqual([by('ai and automation ojhar').previous, by('ai and automation ojhar').movement], ['Not in top 20 (3 spots)', 'Entered top 20']);
  assert.deepEqual([by('mvp development ojhar').previous, by('mvp development ojhar').status], ['—', 'New this month']);
  assert.equal(by('saas development ojhar').status, 'Not comparable — searched from a different location or grid');
  assert.equal(by('saas development ojhar').movement, '', 'no number for a non-comparable pair');
  assert.deepEqual([by('Website Development Ojhar', 'Ojhar').current, by('Website Development Ojhar', 'Ojhar').movement], ['Not in top 20', 'Left top 20']);
  assert.equal(by('mvp development ojhar').history, null, 'one month is not a history');
});

test('summary line and absence before tracking existed', () => {
  assert.equal(keywordRankingSummary(buildKeywordRankingReport(tracking)!), '2 up, 2 down, 1 unchanged, 1 new, 1 not comparable');
  assert.equal(buildKeywordRankingReport(null), undefined);
  assert.equal(buildKeywordRankingReport({ changes: [] }), undefined);
});

const noEx = (): ExecutionRecords => ({ profileEdits: [], photos: [], posts: [], replies: [], reviewRequests: { sent: 0, failed: 0, sentAt: [] }, newReviews: [] });

test('monthly report and WhatsApp carry the rankings line; older reports unchanged', () => {
  const m = buildMonthlyReport({
    periodStart: '2026-12-28T00:00:00Z', periodEnd: '2027-01-28T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0',
    prevData: {}, curData: { facts: { tracking } }, executions: noEx(), actions: [],
  });
  assert.equal(m.keywordRankings?.rows.length, 7);
  assert.match(composeMonthlyWhatsApp(m, 'Mulsetu', 'https://app.test/r'), /• Keyword rankings: 2 up, 2 down, 1 unchanged, 1 new, 1 not comparable/);
  const old = buildMonthlyReport({ periodStart: '2026-12-28T00:00:00Z', periodEnd: '2027-01-28T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0', prevData: {}, curData: {}, executions: noEx(), actions: [] });
  assert.equal(old.keywordRankings, undefined);
  assert.ok(!/Keyword rankings/.test(composeMonthlyWhatsApp(old, 'Mulsetu', 'https://app.test/r')));
});

test('rows carry spot counts and monthly searches; not-comparable never reads like a move', () => {
  const changes = [
    { id: 'kw:a', keyword: 'top technology company near me bidhannagar', areaId: 'area:address', area: 'Around your address', change: 'not_comparable',
      before: '#14 avg, top 20 in 1 of 9', after: '#20 avg, top 20 in 1 of 9', beforeRank: 14, afterRank: 20, positionsGained: null, note: 'The earlier search location was not recorded', history: [] },
    { id: 'kw:b', keyword: 'bakery kolkata', areaId: 'area:address', area: 'Around your address', change: 'improved',
      before: '#12.3 avg, top 20 in 4 of 9', after: '#9 avg, top 20 in 4 of 9', beforeRank: 12.3, afterRank: 9, positionsGained: 3.3, history: [] },
  ];
  const measurements = [
    { id: 'kw:a', areaId: 'area:address', searchVolume: null },
    { id: 'kw:b', areaId: 'area:address', searchVolume: 1900 },
  ];
  const r = buildKeywordRankingReport({ changes, measurements })!;
  assert.equal(r.rows[0].keyword, 'bakery kolkata', 'most-searched first');
  assert.deepEqual([r.rows[0].previous, r.rows[0].current, r.rows[0].searchesText], ['#12.3 at 4 of 9 spots', '#9 at 4 of 9 spots', '1,900 / month']);
  const nc = r.rows[1];
  assert.deepEqual([nc.previous, nc.current, nc.movement, nc.searches, nc.searchesText], ['#14 at 1 of 9 spots (not compared)', '#20 at 1 of 9 spots', '', null, 'Too few searches']);
});

test('summary: searches people use lead; less-searched moves are still shown after them', () => {
  const ch = (id: string, change: string, gained: number) => ({ id, keyword: id, areaId: 'area:address', area: 'Around your address', change,
    before: '#8 avg, top 20 in 3 of 3', after: '#5 avg, top 20 in 3 of 3', beforeRank: 8, afterRank: 5, positionsGained: gained, history: [] });
  const build = (vols: Record<string, number | null>) => buildMonthlyReport({
    periodStart: '2026-12-28T00:00:00Z', periodEnd: '2027-01-28T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0', prevData: {},
    curData: { facts: { tracking: { changes: [ch('savoury bakes kolkata', 'improved', 3), ch('cupcakes kolkata', 'improved', 3), ch('desserts kolkata', 'declined', -3)],
      measurements: Object.entries(vols).map(([id, v]) => ({ id, areaId: 'area:address', searchVolume: v })) } } },
    executions: noEx(), actions: [],
  });
  const m = build({ 'cupcakes kolkata': 30, 'savoury bakes kolkata': null, 'desserts kolkata': null });
  const res = m.summary!.results.map((x) => `${x.tone}:${x.text}`);
  const iTop = res.findIndex((t) => /^up:1 search people search for moved up .*"cupcakes kolkata".*30 searches a month/.test(t));
  const iOther = res.findIndex((t) => /^up:Also moved up: 1 less-searched keyword — e.g. "savoury bakes kolkata"/.test(t));
  assert.ok(iTop >= 0 && iOther > iTop, res.join('\n'));
  assert.ok(res.some((t) => /^down:1 less-searched keyword slipped — e.g. "desserts kolkata"/.test(t)), res.join('\n'));
  assert.ok(res.some((t) => /^steady:1 of 3 tracked searches is searched enough/.test(t)), res.join('\n'));
  assert.deepEqual(m.keywordRankings!.rows.map((r) => [r.keyword, r.priority]), [['cupcakes kolkata', true], ['savoury bakes kolkata', false], ['desserts kolkata', false]]);
  assert.ok(m.improved[0].startsWith('"cupcakes kolkata" (30 / month)'), m.improved.join('\n'));
  const none = build({ 'cupcakes kolkata': null, 'savoury bakes kolkata': null, 'desserts kolkata': 0 });
  assert.ok(none.summary!.results.some((x) => x.tone === 'down' && /^None of the 3 tracked searches is searched much/.test(x.text)));
});

test('reach: the most-searched map keywords say how many spots around the shop they show at', () => {
  const ch = (id: string, change: string, before: string, after: string) => ({ id, keyword: id, areaId: 'area:address', area: 'Around your address', change,
    before, after, beforeRank: 1, afterRank: 1, positionsGained: 0, history: [] });
  const m = buildMonthlyReport({
    periodStart: '2026-12-28T00:00:00Z', periodEnd: '2027-01-28T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0', prevData: {},
    curData: { facts: { tracking: {
      changes: [
        ch('bakery near me', 'improved', '#1 avg, top 20 in 1 of 9', '#2 avg, top 20 in 4 of 9'),
        ch('bakery kolkata', 'stable', '#12 avg, top 20 in 4 of 9', '#12 avg, top 20 in 4 of 9'),
        ch('cupcakes kolkata', 'stable', '#1 avg, top 20 in 1 of 3', '#1 avg, top 20 in 1 of 3'),
      ],
      measurements: [
        { id: 'bakery near me', areaId: 'area:address', searchVolume: 550000 },
        { id: 'bakery kolkata', areaId: 'area:address', searchVolume: 1900 },
        { id: 'cupcakes kolkata', areaId: 'area:address', searchVolume: 30 },
      ],
    } } },
    executions: noEx(), actions: [],
  });
  const res = m.summary!.results.map((x) => `${x.tone}:${x.text}`);
  assert.ok(res.includes('up:Reach for "bakery near me" (5,50,000 searches a month): shows at 4 of 9 spots around your business (was 1)'), res.join('\n'));
  assert.ok(res.includes('steady:Reach for "bakery kolkata" (1,900 searches a month): shows at 4 of 9 spots around your business — showing at more spots is the next goal'), res.join('\n'));
  assert.ok(!res.some((t) => /Reach for "cupcakes/.test(t)), 'only the 9-spot map keywords, top 2');
});

test('held at the top at every spot both months is a win ("held", never "moved up")', () => {
  const ch = (id: string, change: string, before: string, after: string, b: number | null, a: number | null) => ({ id, keyword: id, areaId: 'area:address', area: 'Around your address', change,
    before, after, beforeRank: b, afterRank: a, positionsGained: 0, history: [] });
  const m = buildMonthlyReport({
    periodStart: '2026-11-09T00:00:00Z', periodEnd: '2026-12-09T00:00:00Z', previousAuditId: 'a0', baselineAuditId: 'a0', prevData: {},
    curData: { facts: { tracking: {
      changes: [
        ch('business networking kolkata', 'not_comparable', '#1.4 avg, top 20 in 9 of 9', '#1.4 avg, top 20 in 9 of 9', 1.4, 1.4),
        ch('business networking', 'stable', '#1.3 avg, top 20 in 3 of 3', '#1 avg, top 20 in 3 of 3', 1.3, 1),
        ch('bni meetings gariahat', 'stable', '#1 avg, top 20 in 3 of 3', '#1 avg, top 20 in 3 of 3', 1, 1),
        ch('south company near me', 'stable', '#6.5 avg, top 20 in 8 of 9', '#6 avg, top 20 in 8 of 9', 6.5, 6),
      ],
      measurements: [
        { id: 'business networking kolkata', areaId: 'area:address', searchVolume: null },
        { id: 'business networking', areaId: 'area:address', searchVolume: 880 },
      ],
    } } },
    executions: noEx(), actions: [],
  });
  const res = m.summary!.results.map((x) => `${x.tone}:${x.text}`);
  assert.ok(res.includes('up:Held the top 2 (average #1.4) for "business networking kolkata" at all 9 spots around your business — kept there all month, plus 2 more searches kept in the top 3 everywhere'), res.join('\n'));
});
