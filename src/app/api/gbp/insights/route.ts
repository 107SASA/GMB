import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { requireBusinessContext } from '@/lib/tenant';
import { requireModule } from '@/lib/moduleGating';
import GBPToken from '@/models/GBPToken';
import GBPInsights from '@/models/GBPInsights';
import GBPKeyword from '@/models/GBPKeyword';

const VALID_RANGES = [7, 14, 28, 90] as const;

// Google's "Profile interactions": every action a viewer took on the profile.
const INTERACTION_FIELDS = ['callClicks', 'conversations', 'bookings', 'directionRequests', 'websiteClicks', 'foodOrders', 'menuClicks'] as const;

function pctChange(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

const DAY_MS = 86_400_000;
/** How far behind Google usually is, when no reported day can be found. */
const FALLBACK_LAG_DAYS = 3;

const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** A newest day under this share of the usual daily views is still being counted. */
const PARTIAL_DAY_SHARE = 0.5;
/** Below this many views a day, day-to-day noise is too big to tell. */
const MIN_USUAL_VIEWS = 5;

/**
 * The latest day Google has fully reported (stored rows are UTC midnight).
 * Days not counted yet come back as zeros, and the newest counted day is
 * often only partly counted (prod, Dec 2026: 4 views against ~30 a day), so
 * up to 3 such days at the end are skipped too. If nothing is found (new or
 * quiet profile), assumes the usual lag. Never later than yesterday.
 */
async function lastReportedDay(businessId: string, now: Date): Promise<Date> {
  const yesterday = new Date(utcDay(now).getTime() - DAY_MS);
  const rows = await GBPInsights.find({
    businessId,
    date: { $gte: new Date(yesterday.getTime() - 28 * DAY_MS), $lte: yesterday },
  })
    .sort({ date: 1 })
    .lean() as any[];
  const activity = (r: any) => (r.views ?? 0) + INTERACTION_FIELDS.reduce((a, f) => a + (r[f] ?? 0), 0);
  let last = rows.length - 1;
  while (last >= 0 && activity(rows[last]) === 0) last--;
  if (last < 0) return new Date(yesterday.getTime() - (FALLBACK_LAG_DAYS - 1) * DAY_MS);

  for (let skipped = 0; skipped < 3 && last >= 14; skipped++) {
    const before = rows.slice(last - 14, last).map((r) => r.views ?? 0).sort((a, b) => a - b);
    const usual = before[Math.floor(before.length / 2)];
    if (usual < MIN_USUAL_VIEWS || (rows[last].views ?? 0) >= usual * PARTIAL_DAY_SHARE) break;
    last--;
  }
  return utcDay(new Date(rows[last].date));
}

export async function GET(request: NextRequest) {
  const ctx = await requireBusinessContext();
  if (!ctx.ok) return ctx.response;
  const gate = await requireModule(ctx.userId, 'google_ranking_agent', ctx.businessId);
  if (!gate.ok) return gate.response;

  await dbConnect();

  // "Connected" must mean a real OAuth grant exists (a GBPToken), NOT just that
  // onboarding set Business.googleConnected from a pasted Maps URL. Without a
  // token, /api/gbp/sync can't fetch anything and returns 400 — so the UI has
  // to show "Connect Account", not a "Sync Now" button that always fails.
  const tokenDoc = await GBPToken.findOne({ businessId: ctx.businessId }).lean() as any;
  if (!tokenDoc) {
    return NextResponse.json({ connected: false });
  }

  const { searchParams } = new URL(request.url);
  const rangeParam = parseInt(searchParams.get('range') ?? '28', 10);
  const range = (VALID_RANGES.includes(rangeParam as any) ? rangeParam : 28) as number;

  const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const needsSync =
    !tokenDoc?.lastSyncAt || new Date(tokenDoc.lastSyncAt) < twentyFiveHoursAgo;

  const now = new Date();

  // Google's performance data arrives 3–5 days late, and the API returns the
  // days it hasn't counted yet as zeros. Counting those zeros made every
  // profile look like it was dropping (a half-empty "this period" against a
  // full previous one). Every window below ends on the last day Google has
  // actually reported (dataThrough), never on "yesterday".
  const dataThrough = await lastReportedDay(ctx.businessId, now);

  // --- Date range for current period ---
  const endDate = new Date(dataThrough);
  const startDate = new Date(endDate.getTime() - (range - 1) * DAY_MS);

  // --- Date range for previous period (same length, immediately before) ---
  const prevEndDate = new Date(startDate.getTime() - DAY_MS);
  const prevStartDate = new Date(prevEndDate.getTime() - (range - 1) * DAY_MS);

  const [currentRows, prevRows] = await Promise.all([
    GBPInsights.find({
      businessId: ctx.businessId,
      date: { $gte: startDate, $lte: endDate },
    })
      .sort({ date: 1 })
      .lean(),
    GBPInsights.find({
      businessId: ctx.businessId,
      date: { $gte: prevStartDate, $lte: prevEndDate },
    }).lean(),
  ]);

  // --- Totals for current period ---
  const sumField = (rows: any[], field: string) =>
    rows.reduce((acc, r) => acc + (r[field] ?? 0), 0);

  const summary = {
    totalViews: sumField(currentRows, 'views'),
    totalSearchViews: sumField(currentRows, 'viewsSearch'),
    totalMapsViews: sumField(currentRows, 'viewsMaps'),
    totalCallClicks: sumField(currentRows, 'callClicks'),
    totalWebsiteClicks: sumField(currentRows, 'websiteClicks'),
    totalDirectionRequests: sumField(currentRows, 'directionRequests'),
    totalConversations: sumField(currentRows, 'conversations'),
    totalBookings: sumField(currentRows, 'bookings'),
    totalFoodOrders: sumField(currentRows, 'foodOrders'),
    totalMenuClicks: sumField(currentRows, 'menuClicks'),
    totalInteractions: INTERACTION_FIELDS.reduce((a, f) => a + sumField(currentRows, f), 0),
  };

  const prevSummary = {
    views: sumField(prevRows, 'views'),
    searchViews: sumField(prevRows, 'viewsSearch'),
    mapsViews: sumField(prevRows, 'viewsMaps'),
    callClicks: sumField(prevRows, 'callClicks'),
    websiteClicks: sumField(prevRows, 'websiteClicks'),
    directionRequests: sumField(prevRows, 'directionRequests'),
    conversations: sumField(prevRows, 'conversations'),
    bookings: sumField(prevRows, 'bookings'),
    foodOrders: sumField(prevRows, 'foodOrders'),
    menuClicks: sumField(prevRows, 'menuClicks'),
    interactions: INTERACTION_FIELDS.reduce((a, f) => a + sumField(prevRows, f), 0),
  };

  const changes = {
    views: pctChange(summary.totalViews, prevSummary.views),
    searchViews: pctChange(summary.totalSearchViews, prevSummary.searchViews),
    mapsViews: pctChange(summary.totalMapsViews, prevSummary.mapsViews),
    callClicks: pctChange(summary.totalCallClicks, prevSummary.callClicks),
    websiteClicks: pctChange(summary.totalWebsiteClicks, prevSummary.websiteClicks),
    directionRequests: pctChange(
      summary.totalDirectionRequests,
      prevSummary.directionRequests
    ),
    conversations: pctChange(summary.totalConversations, prevSummary.conversations),
    bookings: pctChange(summary.totalBookings, prevSummary.bookings),
    foodOrders: pctChange(summary.totalFoodOrders, prevSummary.foodOrders),
    menuClicks: pctChange(summary.totalMenuClicks, prevSummary.menuClicks),
    interactions: pctChange(summary.totalInteractions, prevSummary.interactions),
  };

  // Google's "how people found you" split. Days stored before the split was
  // synced have the totals but zero in all four, so the split only counts
  // days that carry it — and says how many those are.
  const splitRows = currentRows.filter((r: any) =>
    (r.viewsSearchMobile ?? 0) + (r.viewsSearchDesktop ?? 0) + (r.viewsMapsMobile ?? 0) + (r.viewsMapsDesktop ?? 0) > 0);
  const viewBreakdown = {
    daysCounted: splitRows.length,
    searchMobile: sumField(splitRows, 'viewsSearchMobile'),
    searchDesktop: sumField(splitRows, 'viewsSearchDesktop'),
    mapsMobile: sumField(splitRows, 'viewsMapsMobile'),
    mapsDesktop: sumField(splitRows, 'viewsMapsDesktop'),
  };

  // Bookings / food orders / menu clicks only exist for some profiles (booking
  // buttons, food menus). Show them once Google has reported any in 6 months.
  const sixMonthsBack = new Date(now);
  sixMonthsBack.setMonth(sixMonthsBack.getMonth() - 6);
  const optionalHas = async (field: string) =>
    !!(await GBPInsights.exists({ businessId: ctx.businessId, date: { $gte: sixMonthsBack }, [field]: { $gt: 0 } }));
  const [hasBookings, hasFoodOrders, hasMenuClicks] = await Promise.all([
    optionalHas('bookings'), optionalHas('foodOrders'), optionalHas('menuClicks'),
  ]);
  const available = { bookings: hasBookings, foodOrders: hasFoodOrders, menuClicks: hasMenuClicks };

  // --- Time series for chart ---
  const timeSeries = currentRows.map((r: any) => ({
    date: r.date.toISOString().slice(0, 10),
    views: r.views ?? 0,
    callClicks: r.callClicks ?? 0,
    websiteClicks: r.websiteClicks ?? 0,
    directionRequests: r.directionRequests ?? 0,
    conversations: r.conversations ?? 0,
    bookings: r.bookings ?? 0,
    foodOrders: r.foodOrders ?? 0,
    menuClicks: r.menuClicks ?? 0,
  }));

  // --- Last 6 months, monthly totals — the Performance tab's trend chart.
  // Independent of the `range` selector above (that's 7/14/28/90 days for
  // the summary cards; this is always "however many of the last 6 calendar
  // months have data"), so it's computed unconditionally rather than only
  // when range=180 was requested.
  const sixMonthsAgo = new Date(now);
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
  const monthRows = await GBPInsights.find({
    businessId: ctx.businessId,
    date: { $gte: sixMonthsAgo, $lte: dataThrough },
  }).lean();
  const monthBuckets = new Map<string, { views: number; callClicks: number; directionRequests: number }>();
  for (const r of monthRows as any[]) {
    const key = r.date.toISOString().slice(0, 7); // "2026-07"
    const bucket = monthBuckets.get(key) ?? { views: 0, callClicks: 0, directionRequests: 0 };
    bucket.views += r.views ?? 0;
    bucket.callClicks += r.callClicks ?? 0;
    bucket.directionRequests += r.directionRequests ?? 0;
    monthBuckets.set(key, bucket);
  }
  const monthlyTrend = [...monthBuckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, totals]) => ({
      month: new Date(`${key}-01T00:00:00Z`).toLocaleString('en-US', { month: 'short' }),
      ...totals,
    }));

  // --- Before/After impact (split on the real GBP-connect date, not a
  // fixed lookback window) — home-screen "Impact" card. Each side is
  // averaged per-day-present, not summed, since the two periods are almost
  // never the same length, then scaled to a monthly figure for a stable,
  // comparable unit. Either side is null (not 0) when there's no data yet
  // for it — a business connected 3 days ago genuinely has no "before"
  // history, and that's a different fact than 0 average views.
  const [beforeRows, afterRows] = await Promise.all([
    GBPInsights.find({ businessId: ctx.businessId, date: { $lt: tokenDoc.connectedAt } }).lean(),
    GBPInsights.find({ businessId: ctx.businessId, date: { $gte: tokenDoc.connectedAt, $lte: dataThrough } }).lean(),
  ]);
  const avgPerMonth = (rows: any[], field: string): number | null => {
    if (rows.length === 0) return null;
    return Math.round((sumField(rows, field) / rows.length) * 30);
  };
  const impact = {
    connectedAt: tokenDoc.connectedAt,
    before: {
      views: avgPerMonth(beforeRows, 'views'),
      callClicks: avgPerMonth(beforeRows, 'callClicks'),
      directionRequests: avgPerMonth(beforeRows, 'directionRequests'),
      days: beforeRows.length,
    },
    after: {
      views: avgPerMonth(afterRows, 'views'),
      callClicks: avgPerMonth(afterRows, 'callClicks'),
      directionRequests: avgPerMonth(afterRows, 'directionRequests'),
      days: afterRows.length,
    },
  };

  // --- This calendar month vs last calendar month ---
  // Deliberately separate from `changes` above (which compares two rolling
  // windows of the selected range). This is the plain "how am I doing this
  // month vs last month" view the Insights page surfaces as its own section.
  // "This month" is the month of the last reported day, counted up to that
  // day, against the same days of the month before (1–N vs 1–N). Comparing a
  // few days of this month with all of last month showed every profile -90%.
  const y = dataThrough.getUTCFullYear();
  const m = dataThrough.getUTCMonth();
  const daysSoFar = dataThrough.getUTCDate();
  const startOfThisMonth = new Date(Date.UTC(y, m, 1));
  const startOfLastMonth = new Date(Date.UTC(y, m - 1, 1));
  const daysInLastMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const lastMonthSameDay = new Date(Date.UTC(y, m - 1, Math.min(daysSoFar, daysInLastMonth)));
  const [thisMonthRows, lastMonthRows] = await Promise.all([
    GBPInsights.find({ businessId: ctx.businessId, date: { $gte: startOfThisMonth, $lte: dataThrough } }).lean(),
    GBPInsights.find({
      businessId: ctx.businessId,
      date: { $gte: startOfLastMonth, $lte: lastMonthSameDay },
    }).lean(),
  ]);
  const MONTH_METRICS: [string, string][] = [
    ['views', 'Total Views'],
    ['viewsSearch', 'Search Views'],
    ['viewsMaps', 'Maps Views'],
    ['callClicks', 'Call Clicks'],
    ['websiteClicks', 'Website Clicks'],
    ['directionRequests', 'Directions'],
    ['conversations', 'Messages'],
    ...(available.bookings ? [['bookings', 'Bookings'] as [string, string]] : []),
    ...(available.foodOrders ? [['foodOrders', 'Food orders'] as [string, string]] : []),
    ...(available.menuClicks ? [['menuClicks', 'Menu clicks'] as [string, string]] : []),
  ];
  const monthComparison = {
    thisMonthLabel: startOfThisMonth.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    lastMonthLabel: startOfLastMonth.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
    /** Both columns cover days 1–daysCompared of their month. */
    daysCompared: daysSoFar,
    thisMonthDaysCounted: thisMonthRows.length,
    lastMonthDaysCounted: lastMonthRows.length,
    metrics: MONTH_METRICS.map(([field, label]) => {
      const current = sumField(thisMonthRows, field);
      const previous = sumField(lastMonthRows, field);
      return { key: field, label, current, previous, change: pctChange(current, previous) };
    }),
  };

  // --- Keywords (MONTHLY only) ---
  // Google's searchkeywords endpoint has no daily granularity, so this section
  // is inherently month-based and does NOT follow the 7/14/28/90-day range.
  // Use the most recent month that actually has data: the current month is
  // usually empty for the first days until Google finalizes it.
  const latestKw = await GBPKeyword.findOne({ businessId: ctx.businessId })
    .sort({ year: -1, month: -1 })
    .lean() as any;

  let monthKeywords: any[] = [];
  let keywordMonth: string | null = null;
  if (latestKw) {
    monthKeywords = (await GBPKeyword.find({
      businessId: ctx.businessId,
      year: latestKw.year,
      month: latestKw.month,
    })
      .sort({ impressions: -1 })
      .lean()) as any[];
    keywordMonth = new Date(latestKw.year, latestKw.month - 1, 1).toLocaleString(
      'en-US',
      { month: 'short', year: 'numeric' }
    );
  }

  // The API does NOT return a direct-vs-discovery classification (that old split
  // is deprecated), so we only report what is real: total impressions, the number
  // of unique search terms, and the top terms themselves.
  const totalSearchImpressions = monthKeywords.reduce(
    (acc: number, k: any) => acc + (k.impressions ?? 0),
    0
  );
  const topKeywords = monthKeywords.slice(0, 10).map((k: any) => ({
    keyword: k.keyword,
    impressions: k.impressions ?? 0,
  }));

  // Why the Google search-term list is empty, from the last sync's record —
  // never a guess. And, when it is empty, the searches the business's own
  // report checked (clearly labelled as that, not as Google search data).
  const ks: any = tokenDoc?.keywordSync ?? null;
  const ksErrors: string[] = (ks?.months || []).filter((m: any) => m.error).map((m: any) => m.error);
  const keywordStatus = monthKeywords.length
    ? { state: 'ok' as const }
    : !ks
      ? { state: 'not_synced' as const, lastSyncAt: tokenDoc?.lastSyncAt ?? null }
      : ksErrors.length && ksErrors.length === (ks.months || []).length
        ? { state: 'error' as const, error: ksErrors[0], checkedAt: ks.checkedAt }
        : {
            state: 'no_data' as const,
            checkedAt: ks.checkedAt,
            monthsChecked: (ks.months || []).map((m: any) => new Date(m.year, m.month - 1, 1).toLocaleString('en-US', { month: 'short', year: 'numeric' })),
          };
  let reportKeywords: Array<{ keyword: string; rank: number | null }> = [];
  if (!monthKeywords.length) {
    try {
      const { default: BusinessModel } = await import('@/models/Business');
      const biz: any = await BusinessModel.findById(ctx.businessId).select('name category userDefinedCategory').lean();
      const { seoBrainKeywords } = await import('@/services/seoPlan/seoBrainKeywords');
      reportKeywords = (await seoBrainKeywords(biz ?? { _id: ctx.businessId }))
        .filter((k) => k.source === 'measured')
        .slice(0, 10)
        .map((k) => ({ keyword: k.keyword, rank: k.rank ?? null }));
    } catch { /* fallback only */ }
  }

  return NextResponse.json({
    connected: true,
    needsSync,
    keywordStatus,
    reportKeywords,
    lastSyncAt: tokenDoc?.lastSyncAt ?? null,
    /** Last day Google has reported; every period above ends here. */
    dataThrough: dataThrough.toISOString().slice(0, 10),
    googleEmail: tokenDoc?.googleEmail ?? null,
    summary,
    changes,
    available,
    viewBreakdown,
    impact,
    monthComparison,
    monthlyTrend,
    timeSeries,
    searchData: {
      totalSearchImpressions,
      uniqueKeywords: monthKeywords.length,
      keywordMonth,
      topKeywords,
    },
  });
}
