/**
 * Monthly optimization report — pure builders (no I/O; runs under `node --test`).
 *
 * Everything here is computed from two stored audits (previous comparable and
 * current) plus EXECUTION RECORDS read from the database (posts, review
 * replies, profile edits, photos, review requests). Rules:
 *  • a change is reported only with a previous value, a current value, a
 *    source and an actor — actor 'GrowwMatics' only with an execution record;
 *  • performance is compared only when both periods were measured;
 *  • rankings are compared only on identical searches (compareAudits);
 *  • nothing missing is replaced by 0, 21, an estimate or a projection.
 */

import { compareAreaVisibility, type AreaComparison } from '../audit/areaVisibility.ts';
import { taskActor } from '../tasks/planTasks.ts';

export type Actor = 'Growwmatics AI' | 'Owner' | 'Unknown';

export interface GbpSnapshot {
  title?: string;
  description?: string;
  primaryPhone?: string;
  website?: string;
  primaryCategory?: string;
  additionalCategories?: string[];
}

export interface ExecutionRecords {
  /**
   * ProfileActivity 'profile_updated' rows in the period. `reverted` = the row
   * records a rollback (store.ts noteRevertedEdit); `changeId` = the
   * GbpProfileChange it belongs to — a rolled-back change's edit and its
   * rollback share one.
   */
  profileEdits: Array<{ at: string; fields: string[]; values?: Record<string, string>; liveWriteApplied: boolean | null; actor: 'owner' | 'growwmatics'; by?: string; changeId?: string; reverted?: boolean }>;
  /** GbpMediaAsset rows published through GrowwMatics in the period. */
  photos: Array<{ at: string }>;
  /** Posts published through GrowwMatics in the period. */
  posts: Array<{ at: string; autopilot: boolean; title?: string }>;
  /** Review replies posted in the period (who posted them). */
  replies: Array<{ at: string | null; by: 'growwmatics_auto' | 'growwmatics_owner_approved' | 'external' }>;
  /** WhatsApp review requests sent through GrowwMatics in the period. */
  reviewRequests: { sent: number; failed: number; sentAt?: string[] };
  /** Reviews posted on Google in the period (synced). */
  newReviews: Array<{ at: string; rating: number; replied: boolean | null }>;
  /** Weekly content-engine posts due in the period (Sep 2026; absent on older records). */
  content?: ContentActivity;
  /** The review-request funnel for the period (Dec 2026; absent on older records). */
  reviewFunnel?: ReviewFunnel;
  /**
   * Item-level records for the work log (Dec 2026; absent on older records).
   * Values are already readable text (collect.ts formats Google's shapes).
   */
  detail?: {
    posts: Array<{ at: string; title: string; keyword?: string | null; status: string; liveWriteApplied: boolean | null; reason?: string | null }>;
    profileChanges: Array<{ at: string; what: string; before: string; after: string; status: string; reason?: string | null; byOwner: boolean }>;
    photos: Array<{ at: string; category?: string | null }>;
    replies: Array<{ at: string | null; rating: number | null; by: 'growwmatics_auto' | 'growwmatics_owner_approved' }>;
  };
}

/**
 * Review requests, step by step, for one period. Every number is a count of
 * request records; `matched` are new Google reviews whose name matches a
 * customer asked before the review was posted (Google does not say who wrote
 * a review, so this is a name match, labelled as such — never a guess).
 */
export interface ReviewFunnel {
  /** Customers added to Growwmatics AI in the period (the owner's list). */
  customersAdded: number;
  /** Customers sent a review request in the period. */
  asked: number;
  delivered: number;
  read: number;
  /** Opened the review page from the message. */
  clicked: number;
  /** Tapped a star rating on our review page. */
  starsTapped: number;
  /** Unhappy customers who sent a private note instead (shown to the owner only). */
  privateNotes: number;
  /** Could not be delivered (wrong number, not on WhatsApp, …). */
  failed: number;
  /** New Google reviews whose name matches a customer asked earlier. */
  matched: Array<{ at: string; rating: number | null; name: string }>;
}

/** "Rahul K. Sharma" → ["rahul","k","sharma"] — letters only, lower case. */
const nameTokens = (s: unknown) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);

/**
 * Same person by name: identical full names, or the same first name (3+
 * letters) where any surname given on both sides agrees (or is an initial of it).
 */
export function sameCustomerName(a: unknown, b: unknown): boolean {
  const x = nameTokens(a);
  const y = nameTokens(b);
  if (!x.length || !y.length) return false;
  if (x.join(' ') === y.join(' ')) return true;
  if (x[0] !== y[0] || x[0].length < 3) return false;
  const lx = x.length > 1 ? x[x.length - 1] : null;
  const ly = y.length > 1 ? y[y.length - 1] : null;
  if (!lx || !ly) return true;
  return lx === ly || (lx.length === 1 && ly.startsWith(lx)) || (ly.length === 1 && lx.startsWith(ly));
}

/** One line of "everything done this month": what, when, and where it ended up. */
export interface WorkItem {
  at: string | null;
  type: 'post' | 'profile' | 'photo' | 'review_reply' | 'review_request';
  title: string;
  detail?: string;
  before?: string;
  after?: string;
  /** live = on Google now; waiting = needs the owner; not_live = stopped / failed; discarded = owner said no. */
  outcome: 'live' | 'waiting' | 'not_live' | 'discarded';
  outcomeText: string;
}

export interface WorkLog {
  counts: { live: number; waiting: number; not_live: number; discarded: number };
  items: WorkItem[];
}

const DISCARDED = /discarded by you/i;

function profileOutcome(status: string, reason?: string | null): Pick<WorkItem, 'outcome' | 'outcomeText'> {
  switch (status) {
    case 'VERIFIED': return { outcome: 'live', outcomeText: 'Live on Google' };
    case 'APPLIED': return { outcome: 'live', outcomeText: 'Sent to Google — waiting for Google to confirm' };
    case 'PROPOSED': return { outcome: 'waiting', outcomeText: 'Ready — waiting for your approval' };
    case 'APPROVED':
    case 'EXECUTING': return { outcome: 'waiting', outcomeText: 'Approved — being applied' };
    case 'REVERTED': return { outcome: 'not_live', outcomeText: 'Rolled back — the previous value was restored' };
    case 'UNRESOLVED': return { outcome: 'not_live', outcomeText: 'Sent, but Google did not confirm — needs checking' };
    case 'CONFLICT': return { outcome: 'not_live', outcomeText: 'Not applied — the profile changed on Google first' };
    case 'BLOCKED':
      if (DISCARDED.test(reason || '')) return { outcome: 'discarded', outcomeText: 'You chose not to apply it' };
      return { outcome: 'not_live', outcomeText: `Not applied — ${reason || 'stopped before it reached Google'}` };
    case 'FAILED': return { outcome: 'not_live', outcomeText: `Google did not accept it${reason ? ` — ${reason}` : ''}` };
    default: return { outcome: 'not_live', outcomeText: 'Not applied' };
  }
}

function postOutcome(p: { status: string; liveWriteApplied: boolean | null; reason?: string | null }): Pick<WorkItem, 'outcome' | 'outcomeText'> {
  if (p.status === 'published' && p.liveWriteApplied === true) return { outcome: 'live', outcomeText: 'Published on Google' };
  if (p.status === 'draft') return { outcome: 'waiting', outcomeText: 'Saved as a draft — waiting for your review' };
  if (p.status === 'scheduled' || p.status === 'approved' || p.status === 'publishing') return { outcome: 'waiting', outcomeText: 'Scheduled' };
  if (p.status === 'failed') return { outcome: 'not_live', outcomeText: `Not published${p.reason ? ` — ${p.reason}` : ''}` };
  if (p.status === 'blocked') return { outcome: 'not_live', outcomeText: 'Not published — Google posting was off' };
  return { outcome: 'not_live', outcomeText: 'Not published' };
}

const REPLY_BY: Record<string, string> = { growwmatics_auto: 'Replied automatically', growwmatics_owner_approved: 'Reply you approved, posted for you' };

/**
 * Everything done for the profile this period, item by item and dated:
 * posts, profile changes (with before → after and where each ended up),
 * photos, review replies and review requests. Built only from records;
 * returns null for records collected before item details existed.
 */
export function buildWorkLog(ex: ExecutionRecords): WorkLog | null {
  if (!ex.detail) return null;
  const items: WorkItem[] = [];
  for (const p of ex.detail.posts) {
    items.push({ at: p.at, type: 'post', title: p.title || 'Google post', detail: p.keyword ? `Keyword: ${p.keyword}` : undefined, ...postOutcome(p) });
  }
  for (const c of ex.detail.profileChanges) {
    items.push({ at: c.at, type: 'profile', title: c.what, detail: c.byOwner ? 'Entered by you' : 'Suggested by Growwmatics AI', before: c.before, after: c.after, ...profileOutcome(c.status, c.reason) });
  }
  for (const ph of ex.detail.photos) {
    items.push({ at: ph.at, type: 'photo', title: ph.category && ph.category !== 'ADDITIONAL' ? `${ph.category.charAt(0)}${ph.category.slice(1).toLowerCase()} photo` : 'Photo', outcome: 'live', outcomeText: 'Published on Google' });
  }
  for (const r of ex.detail.replies) {
    items.push({ at: r.at, type: 'review_reply', title: `Reply to a ${r.rating ? `${r.rating}★ ` : ''}review`, outcome: 'live', outcomeText: REPLY_BY[r.by] || 'Reply posted' });
  }
  const sentAt = ex.reviewRequests.sentAt || [];
  if (ex.reviewRequests.sent > 0) {
    items.push({
      at: sentAt.length ? [...sentAt].sort().slice(-1)[0] : null,
      type: 'review_request',
      title: `${ex.reviewRequests.sent} review request${ex.reviewRequests.sent === 1 ? '' : 's'} sent on WhatsApp`,
      detail: ex.reviewRequests.failed ? `${ex.reviewRequests.failed} could not be delivered` : undefined,
      outcome: 'live',
      outcomeText: 'Sent',
    });
  }
  items.sort((a, b) => (a.at || '').localeCompare(b.at || ''));
  const counts = { live: 0, waiting: 0, not_live: 0, discarded: 0 };
  for (const i of items) counts[i.outcome]++;
  return { counts, items };
}

/**
 * What the weekly content engine did in the period — from Post records only.
 * "published" = Google confirmed it (liveWriteApplied); "blocked" = scheduled in
 * GrowwMatics but live Google writes were off, so it never reached Google.
 */
export interface ContentActivity {
  planned: number;
  published: number;
  blocked: number;
  failed: number;
  drafts: number;
  stillScheduled: number;
  /** Published posts by purpose (seo_theme, service, local, festival, offer, education). */
  publishedByPurpose: Record<string, number>;
  servicesCovered: string[];
  themesCovered: string[];
  keywords: Array<{ keyword: string; measured: boolean }>;
  /**
   * Every keyword targeted by a post due this period (any status), how many
   * posts targeted it, and where the keyword came from. Rank before/after is
   * added by buildMonthlyReport from the two audits' measured keyword tables.
   */
  keywordsTargeted?: Array<{
    keyword: string;
    source: 'measured' | 'search_term' | 'proposed' | 'other';
    posts: number;
    published: number;
    rankBefore?: string | null;
    rankAfter?: string | null;
    comparable?: boolean;
  }>;
  customerPhotosUsed: number;
  /**
   * Images on published posts by origin (contentMeta.imageOrigin). Posts from
   * before origin was recorded are counted from their imageSource only when it
   * is unambiguous (generate → AI, branded_graphic → fallback).
   */
  images?: { aiGenerated: number; ownerSelected: number; fallback: number };
  /** Posts that carry an SEO plan id (planned from the plan) vs how many of those reached Google. */
  seoPlanPosts: { planned: number; published: number };
}

export interface Change {
  what: string;
  previous: string;
  current: string;
  at: string | null;
  source: string;
  actor: Actor;
  evidence: string;
}

const FIELD_LABEL: Record<keyof GbpSnapshot, string> = {
  title: 'Business name',
  description: 'Description',
  primaryPhone: 'Phone',
  website: 'Website',
  primaryCategory: 'Primary category',
  additionalCategories: 'Additional categories',
};

const show = (v: unknown) => {
  if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) return '(empty)';
  const s = Array.isArray(v) ? v.join(', ') : String(v);
  return s.length > 120 ? `${s.slice(0, 117)}…` : s;
};
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null) ||
  (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * Verified GBP field changes between two live reads. The actor is GrowwMatics
 * or Owner ONLY when a profile-edit record for that field (with the live write
 * actually applied) exists in the period; otherwise Unknown — changed on
 * Google directly, by someone.
 */
export function diffGbpSnapshots(prev: GbpSnapshot | null | undefined, cur: GbpSnapshot | null | undefined, edits: ExecutionRecords['profileEdits'], curReadAt: string | null): Change[] {
  if (!prev || !cur) return [];
  const out: Change[] = [];
  for (const key of Object.keys(FIELD_LABEL) as Array<keyof GbpSnapshot>) {
    const a = prev[key];
    const b = cur[key];
    if (same(a, b)) continue;
    const edit = [...edits].reverse().find((e) => e.fields.includes(key) && e.liveWriteApplied === true);
    out.push({
      what: FIELD_LABEL[key],
      previous: show(a),
      current: show(b),
      at: edit?.at ?? curReadAt,
      source: 'Google Business Profile (live read in both audits)',
      actor: edit ? (edit.actor === 'growwmatics' ? 'Growwmatics AI' : 'Owner') : 'Unknown',
      evidence: edit ? `Profile edit record${edit.by ? ` by ${edit.by}` : ''} via Growwmatics AI` : 'No Growwmatics AI record — changed directly on Google',
    });
  }
  return out;
}

export interface PerformanceWindow {
  status: string;
  periodStart?: string;
  periodEnd?: string;
  calls?: number;
  websiteClicks?: number;
  directionRequests?: number;
  profileViews?: number;
}

export interface MetricRow {
  metric: string;
  previous: number | null;
  current: number | null;
  change: number | null;
  pctChange: number | null;
  /** Why it is not compared, when it is not. */
  note?: string;
}

const pct = (a: number | null, b: number | null) => (a != null && b != null && a > 0 ? Math.round(((b - a) / a) * 1000) / 10 : null);

/** Google performance: previous vs current window — only measured periods. */
export function comparePerformance(prev: PerformanceWindow | null | undefined, cur: PerformanceWindow | null | undefined): { status: 'compared' | 'current_only' | 'unavailable'; rows: MetricRow[]; previousPeriod?: string; currentPeriod?: string } {
  const ok = (w?: PerformanceWindow | null) => w?.status === 'verified';
  if (!ok(cur)) return { status: 'unavailable', rows: [] };
  const both = ok(prev);
  const rows: MetricRow[] = ([['Calls', 'calls'], ['Website clicks', 'websiteClicks'], ['Direction requests', 'directionRequests'], ['Profile views', 'profileViews']] as const).map(([metric, k]) => {
    const p = both ? (prev as any)[k] ?? null : null;
    const c = (cur as any)[k] ?? null;
    return { metric, previous: p, current: c, change: p != null && c != null ? c - p : null, pctChange: pct(p, c), ...(both ? {} : { note: 'No previous measured period' }) };
  });
  return {
    status: both ? 'compared' : 'current_only',
    rows,
    ...(both ? { previousPeriod: `${prev!.periodStart} to ${prev!.periodEnd}` } : {}),
    currentPeriod: `${cur!.periodStart} to ${cur!.periodEnd}`,
  };
}

export interface ReviewActivity {
  newReviews: number;
  averageNewRating: number | null;
  lifetimeBefore: number | null;
  lifetimeAfter: number | null;
  ratingBefore: number | null;
  ratingAfter: number | null;
  repliedByGrowwMatics: number;
  repliedByOwnerViaGrowwMatics: number;
  repliedOnGoogleDirectly: number;
  unanswered: number;
  replyUnknown: number;
  reviewRequestsSent: number;
}

export function reviewActivity(prevData: any, curData: any, ex: ExecutionRecords): ReviewActivity {
  const lt0 = prevData?.facts?.reviews?.lifetime;
  const lt1 = curData?.facts?.reviews?.lifetime;
  const ratings = ex.newReviews.map((r) => r.rating).filter((r) => typeof r === 'number' && r > 0);
  return {
    newReviews: ex.newReviews.length,
    averageNewRating: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 10) / 10 : null,
    lifetimeBefore: lt0?.status === 'verified' ? lt0.totalCount : null,
    lifetimeAfter: lt1?.status === 'verified' ? lt1.totalCount : null,
    ratingBefore: lt0?.status === 'verified' ? lt0.rating : null,
    ratingAfter: lt1?.status === 'verified' ? lt1.rating : null,
    repliedByGrowwMatics: ex.replies.filter((r) => r.by === 'growwmatics_auto').length,
    repliedByOwnerViaGrowwMatics: ex.replies.filter((r) => r.by === 'growwmatics_owner_approved').length,
    repliedOnGoogleDirectly: ex.replies.filter((r) => r.by === 'external').length,
    unanswered: ex.newReviews.filter((r) => r.replied === false).length,
    replyUnknown: ex.newReviews.filter((r) => r.replied === null).length,
    reviewRequestsSent: ex.reviewRequests.sent,
  };
}

export interface PlanActionView {
  findingId: string;
  action: string;
  status: string;
  executor: string;
  statusReason?: string;
  capability?: string | null;
  plannedAt?: string;
  executedAt?: string;
  verifiedAt?: string;
}

/** Your Google reviews against the businesses ranking around you (facts.competitorComparison). */
export interface ReviewGap {
  yours: number;
  /** Median review count of the same-trade businesses found around you. */
  competitorsMedian: number;
  compared: number;
}

/** The review gap from an audit's stored competitor comparison, or undefined when too few were compared. */
export function reviewGapOf(facts: any): ReviewGap | undefined {
  const c = facts?.competitorComparison;
  const yours = c?.target?.reviewCount;
  const median = c?.medianReviewCount;
  const compared = c?.competitorsCompared;
  if (typeof yours !== 'number' || typeof median !== 'number' || typeof compared !== 'number' || compared < 3) return undefined;
  return { yours, competitorsMedian: Math.round(median), compared };
}

export interface MonthlyReport {
  period: { start: string; end: string };
  /** Reviews against nearby businesses — what the owner's review requests close. */
  reviewGap?: ReviewGap;
  previousAuditId: string | null;
  baselineAuditId: string | null;
  changes: Change[];
  growwmaticsOptimized: Array<{ what: string; count: number; evidence: string }>;
  ownerOptimized: Array<{ what: string; count: number; evidence: string }>;
  performance: ReturnType<typeof comparePerformance>;
  ranking: Array<{ metric: string; before: string; after: string; change: string; note?: string }>;
  reviews: ReviewActivity;
  /** Weekly content execution (null when no content-engine posts were due this period). */
  contentActivity: ContentActivity | null;
  /** Every item done this period, dated, with where it ended up (absent on older reports). */
  workLog?: WorkLog | null;
  /** The month in three parts — what we did, results, next steps — shown first everywhere (absent on older reports). */
  summary?: MonthSummary;
  /** Review requests step by step, with all new Google reviews for scale (absent on older reports). */
  reviewFunnel?: (ReviewFunnel & { newReviewsOnGoogle: number }) | null;
  profileHealth: { completionPercentage: number | null; scope: string | null; missing: string[]; unknown: number };
  planCompleted: PlanActionView[];
  planPending: PlanActionView[];
  remainingIssues: string[];
  /** Issue by issue against the previous report (absent on reports built before Nov 2026). */
  issueProgress?: IssueProgress;
  /** Every tracked keyword × location this month, with its movement (absent before tracking existed). */
  keywordRankings?: KeywordRankingReport;
  /** Deterministic "improved / declined" lines — the only change statements the AI may build on. */
  improved: string[];
  declined: string[];
  /** Per Google service area, like-for-like with the previous audit (absent when no areas were measured). */
  areas?: AreaComparison;
  /** Tracked keywords and SEO action outcomes since the previous plan (facts.tracking.history). */
  seo?: {
    actions: Array<{ action: string; outcome: string; basis: string }>;
    open: string[];
    weakServices: string[];
  };
}

const SEVERITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

/**
 * Profile edits that are still in effect: applied live, not a rollback, and
 * not an edit that was later rolled back (same changeId).
 */
export function effectiveProfileEdits(edits: ExecutionRecords['profileEdits']): ExecutionRecords['profileEdits'] {
  const rolledBack = new Set(edits.filter((e) => e.reverted && e.changeId).map((e) => e.changeId));
  return edits.filter((e) => e.liveWriteApplied === true && !e.reverted && !(e.changeId && rolledBack.has(e.changeId)));
}

/**
 * The previous report's issues against this one, by finding id: fixed (gone
 * now), new (only now) and still open (in both), each still-open one with
 * why — so a customer sees the work land and what is left, in plain words.
 */
export interface IssueProgress {
  fixed: Array<{ findingId: string; title: string; how: string }>;
  added: Array<{ findingId: string; title: string }>;
  stillOpen: Array<{ findingId: string; title: string; reason: string; waitingForOwner: boolean }>;
}

/**
 * Month-on-month keyword rankings for the report, from the stored
 * facts.tracking.changes rows (measurements.ts buildKeywordMovement). Display
 * strings only — every value is a stored measurement; a missing month shows
 * as a gap, never a guess.
 */
export interface KeywordRankingRow {
  keyword: string;
  area: string;
  /** "#3", "Not in top 20", "Unavailable" or "—" (not measured last time). */
  previous: string;
  current: string;
  /** "▲ 2", "▼ 1", "Entered top 20", "Left top 20" or "" when there is no comparable number. */
  movement: string;
  change: 'improved' | 'declined' | 'stable' | 'new' | 'not_comparable';
  /** "Unchanged", "New this month", or why it is not comparable. */
  status: string;
  /** "Nov #3 → Dec #2 → Jan #1" when 2+ comparable months exist, else null. */
  history: string | null;
  /**
   * Google Ads monthly searches for the phrase (whole country). null = Google
   * has no figure — too few people search it to matter. undefined = never
   * looked up (reports made before volumes were stored on every row).
   */
  searches?: number | null;
  /** "1,900 / month", "Too few searches" or "" when never looked up. */
  searchesText?: string;
  /** Searched enough on Google to bring customers — listed first. */
  priority?: boolean;
  /** Reach: spots (of `spotsTotal`) where it shows in the top 20, now and last month (null = not measured). */
  spotsNow?: number | null;
  spotsBefore?: number | null;
  spotsTotal?: number | null;
  /** Average position now / last month (null = not in the top 20 or not measured). */
  rankNow?: number | null;
  rankBefore?: number | null;
}
export interface KeywordRankingReport {
  counts: { improved: number; declined: number; stable: number; new: number; not_comparable: number };
  rows: KeywordRankingRow[];
}

/**
 * "#14 at 1 of 9 spots" / "Not in top 20 (9 spots)" — the spot count always
 * travels with the position, so a rank from one spot out of nine never reads
 * like the whole area.
 */
const rankText = (rank: number | null | undefined, text: string | undefined): string => {
  const t = text || '';
  const spots = t.match(/top 20 in (\d+) of (\d+)/);
  if (rank != null) return spots && Number(spots[2]) > 1 ? `#${rank} at ${spots[1]} of ${spots[2]} spots` : `#${rank}`;
  const searched = t.match(/^not in top 20 \((\d+) search/i);
  if (searched) return Number(searched[1]) > 1 ? `Not in top 20 (${searched[1]} spots)` : 'Not in top 20';
  if (/^not in top 20/i.test(t)) return 'Not in top 20';
  if (t === 'unavailable') return 'Unavailable';
  return '—';
};

/** { found, total } from a stored position text ("#7 avg, top 20 in 1 of 9" / "not in top 20 (9 searches)"). */
function spotsOf(text: string | undefined): { found: number; total: number } | null {
  const t = text || '';
  const a = t.match(/top 20 in (\d+) of (\d+)/);
  if (a) return { found: Number(a[1]), total: Number(a[2]) };
  const b = t.match(/^not in top 20 \((\d+) search/i);
  if (b) return { found: 0, total: Number(b[1]) };
  if (/^#\d/.test(t)) return { found: 1, total: 1 };
  return null;
}

/** A keyword people actually search for — the only kind worth calling a win or a loss. */
export const MIN_WORTHWHILE_SEARCHES = 10;
export const isWorthwhileKeyword = (r: { searches?: number | null }) => typeof r.searches === 'number' && r.searches >= MIN_WORTHWHILE_SEARCHES;
export function searchesText(v: number | null | undefined): string {
  if (v === undefined) return '';
  if (v == null || v <= 0) return 'Too few searches';
  return `${v.toLocaleString('en-IN')} / month`;
}

/** rowKey → monthly searches from the stored measurements (null = Google has no figure). */
function volumeLookup(tracking: any): Map<string, number | null> {
  const out = new Map<string, number | null>();
  for (const m of Array.isArray(tracking?.measurements) ? tracking.measurements : []) {
    if (!m || !('searchVolume' in m)) continue;
    const k = `${m.id}@${m.areaId}`;
    const v = typeof m.searchVolume === 'number' ? m.searchVolume : null;
    // The same keyword can be stored more than once for an area; keep a real number over "none".
    if (!out.has(k) || (out.get(k) == null && v != null)) out.set(k, v);
  }
  return out;
}
const monthText = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { month: 'short', timeZone: 'Asia/Kolkata' });
const CHANGE_ORDER = { improved: 0, declined: 1, stable: 2, new: 3, not_comparable: 4 } as const;

export function buildKeywordRankingReport(tracking: any): KeywordRankingReport | undefined {
  const changes: any[] = Array.isArray(tracking?.changes) ? tracking.changes : [];
  if (!changes.length) return undefined;
  const counts = { improved: 0, declined: 0, stable: 0, new: 0, not_comparable: 0 };
  const volumes = volumeLookup(tracking);
  const rows: Array<KeywordRankingRow & { home: number }> = changes.map((c) => {
    const change = (c.change in CHANGE_ORDER ? c.change : 'not_comparable') as KeywordRankingRow['change'];
    counts[change]++;
    const g = typeof c.positionsGained === 'number' ? Math.round(c.positionsGained * 10) / 10 : null;
    const movement = g != null && g !== 0 ? `${g > 0 ? '▲' : '▼'} ${Math.abs(g)}`
      : c.note === 'Now in the top 20' ? 'Entered top 20'
      : c.note === 'No longer in the top 20' ? 'Left top 20'
      : '';
    const status = change === 'stable' ? 'Unchanged' : change === 'new' ? 'New this month' : change === 'not_comparable' ? `Not comparable — ${String(c.note || 'measured differently').replace(/^./, (x) => x.toLowerCase())}` : change === 'improved' ? 'Improved' : 'Declined';
    const h: any[] = Array.isArray(c.history) ? c.history : [];
    const key = `${c.id}@${c.areaId}`;
    const searches = volumes.has(key) ? volumes.get(key) ?? null : undefined;
    // A not-comparable row keeps last month's number for reference only — it
    // must never read like a move ("#14 → #20" from different search spots).
    const prevText = change === 'new' ? '—' : rankText(c.beforeRank, c.before);
    return {
      keyword: String(c.keyword),
      area: String(c.area || ''),
      previous: change === 'not_comparable' && prevText !== '—' ? `${prevText} (not compared)` : prevText,
      current: rankText(c.afterRank, c.after),
      movement,
      change,
      status,
      history: h.length >= 2 ? h.map((x) => `${monthText(x.at)} ${x.rank != null ? `#${x.rank}` : 'not in top 20'}`).join(' → ') : null,
      ...(searches !== undefined ? { searches } : {}),
      searchesText: searchesText(searches),
      priority: isWorthwhileKeyword({ searches }),
      spotsNow: spotsOf(c.after)?.found ?? null,
      spotsBefore: change === 'new' ? null : spotsOf(c.before)?.found ?? null,
      spotsTotal: spotsOf(c.after)?.total ?? null,
      rankNow: typeof c.afterRank === 'number' ? c.afterRank : null,
      rankBefore: change === 'new' ? null : typeof c.beforeRank === 'number' ? c.beforeRank : null,
      home: c.areaId === 'area:address' ? 0 : 1,
    };
  });
  // Searches that bring customers first (most searched first), then every
  // other search we track — all shown, since all of it is work done.
  const vol = (r: { searches?: number | null }) => (typeof r.searches === 'number' ? r.searches : -1);
  rows.sort((a, b) => Number(!!b.priority) - Number(!!a.priority) || a.home - b.home || vol(b) - vol(a) || CHANGE_ORDER[a.change] - CHANGE_ORDER[b.change] || a.keyword.localeCompare(b.keyword));
  return { counts, rows: rows.map(({ home, ...r }) => r) };
}

/**
 * One text line per keyword row, with a heading before each group — searches
 * that bring customers first, then the other tracked searches (PDF, mobile).
 */
export function keywordRankingLines(rows: KeywordRankingRow[]): string[] {
  const out: string[] = [];
  rows.forEach((r, i) => {
    if (r.priority !== undefined && (i === 0 || !!rows[i - 1].priority !== !!r.priority)) {
      out.push(r.priority ? '— Searches that bring customers —' : '— Other searches we track (few people search these) —');
    }
    out.push(`${r.keyword} (${r.area}${r.searchesText ? ` · ${r.searchesText}` : ''}): ${r.previous} → ${r.current}${r.movement ? ` (${r.movement})` : ''} — ${r.status}${r.history ? ` · ${r.history}` : ''}`);
  });
  return out;
}

/** "4 up, 1 down, 3 unchanged" (+ new / not comparable when present). */
export function keywordRankingSummary(r: KeywordRankingReport): string {
  const c = r.counts;
  return [`${c.improved} up`, `${c.declined} down`, `${c.stable} unchanged`, ...(c.new ? [`${c.new} new`] : []), ...(c.not_comparable ? [`${c.not_comparable} not comparable`] : [])].join(', ');
}

/** A customer issue that can be fixed — not data coverage, a check to make, or a watch-only fact. */
const isFixableIssue = (f: any) =>
  f && f.category !== 'data_quality' && !f.verificationOnly && f.actionability !== 'monitor_only' && f.actionability !== 'not_actionable';

export function buildIssueProgress(prevFindings: any[] | null | undefined, curFindings: any[] | null | undefined, actions: PlanActionView[]): IssueProgress {
  const ordered = (list: any[]) => list
    .filter(isFixableIssue)
    .map((f, i) => ({ f, rank: SEVERITY_RANK[f.severity] ?? 3, i }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.f);
  const prev = ordered(prevFindings || []);
  const cur = ordered(curFindings || []);
  const prevIds = new Set(prev.map((f) => String(f.id)));
  const curIds = new Set(cur.map((f) => String(f.id)));
  const actionOf = new Map(actions.map((a) => [a.findingId, a]));

  const fixed = prev.filter((f) => !curIds.has(String(f.id))).map((f) => {
    const a = actionOf.get(String(f.id));
    const how = a?.capability && a.executedAt ? 'Applied through Growwmatics AI' : 'No longer found in this report';
    return { findingId: String(f.id), title: String(f.title), how };
  });
  const added = cur.filter((f) => !prevIds.has(String(f.id))).map((f) => ({ findingId: String(f.id), title: String(f.title) }));
  const stillOpen = cur.filter((f) => prevIds.has(String(f.id))).map((f) => {
    const a = actionOf.get(String(f.id));
    const actor = taskActor(a?.capability ?? f.growwmaticsCapability ?? null);
    const reason = a?.status === 'EXECUTED' ? 'Applied — Google can take a while to show it'
      : a?.status === 'BLOCKED' ? a.statusReason || 'Blocked'
      : actor === 'approve' ? 'Waiting for your approval'
      : actor === 'automatic' ? 'Growwmatics AI is working on it'
      : 'Needs you';
    return { findingId: String(f.id), title: String(f.title), reason, waitingForOwner: reason === 'Waiting for your approval' || reason === 'Needs you' };
  });
  return { fixed, added, stillOpen };
}

// ── Month summary: what we did → results → next steps ─────────────────────

/**
 * A count change worth calling better or worse: at least 5 and at least 15%
 * (10 → 9 calls is normal week-to-week noise, not a decline). From 0, any
 * change of 5 or more counts.
 */
export function isMeaningfulCountChange(prev: number | null | undefined, cur: number | null | undefined): boolean {
  if (prev == null || cur == null) return false;
  const d = Math.abs(cur - prev);
  if (d < 5) return false;
  return prev === 0 ? true : d / prev >= 0.15;
}

const firstNumber = (s: unknown): number | null => {
  const m = String(s ?? '').match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
};

/** A better/worse comparison row that is really "about the same". */
export function isNoiseRow(r: { metric: string; before: string; after: string }): boolean {
  const a = firstNumber(r.before);
  const b = firstNumber(r.after);
  if (a == null || b == null) return false;
  if (/position/i.test(r.metric)) return Math.abs(b - a) < 1;
  if (/rating/i.test(r.metric)) return Math.abs(b - a) < 0.2;
  if (/calls|clicks|direction/i.test(r.metric)) return !isMeaningfulCountChange(a, b);
  return false;
}

export interface MonthSummary {
  /** Work done this month, biggest first: "10 Google posts published". */
  did: string[];
  /** Measured results, wins first. tone: up = better, steady = about the same, down = worse. */
  results: Array<{ text: string; tone: 'up' | 'steady' | 'down' }>;
  /** What happens next — what the owner can do, and what keeps running. */
  next: string[];
  /**
   * The owner's side of the month: what they did (done) and what they didn't
   * that holds results back (missed), each with why it matters. Facts from
   * records only — never a guess about what they did outside Growwmatics AI.
   */
  owner?: Array<{ text: string; why?: string; tone: 'done' | 'missed' }>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** " around your business" / " in Jadavpur" — where a ranking was measured. */
const whereText = (area?: string | null) => !area ? '' : /address/i.test(area) ? ' around your business' : ` in ${area.split(',')[0]}`;

/**
 * The three-part month summary every monthly report opens with. Built only
 * from the report's own measured rows and execution records; small changes
 * are "about the same", real declines are shown, nothing is estimated.
 */
export function buildMonthSummary(m: MonthlyReport): MonthSummary {
  // What we did — from the item-level work log when present, else the counts.
  const did: string[] = [];
  const log = m.workLog;
  if (log) {
    const live = (t: WorkItem['type']) => log.items.filter((i) => i.type === t && i.outcome === 'live').length;
    const posts = live('post');
    const profile = live('profile');
    const photos = live('photo');
    const replies = live('review_reply');
    const prepared = log.items.filter((i) => i.type === 'profile' && i.outcome !== 'live').length;
    if (posts) did.push(`${plural(posts, 'Google post')} published on your profile`);
    if (profile) did.push(`${plural(profile, 'profile update')} made live on Google`);
    if (prepared) did.push(`${plural(prepared, 'more profile improvement')} prepared for you`);
    if (photos) did.push(`${plural(photos, 'photo')} added to Google`);
    if (replies) did.push(`${plural(replies, 'review reply', 'review replies')} posted`);
  } else {
    for (const x of m.growwmaticsOptimized) did.push(`${x.count} ${x.what.charAt(0).toLowerCase()}${x.what.slice(1)}`);
  }
  if (m.reviews.reviewRequestsSent) did.push(`${plural(m.reviews.reviewRequestsSent, 'review request')} sent to your customers`);
  const tracked = m.keywordRankings?.rows.length ?? 0;
  if (tracked) did.push(`${plural(tracked, 'Google search', 'Google searches')} tracked for your ranking`);

  // Results — Google performance, rankings, reviews.
  const results: MonthSummary['results'] = [];
  if (m.performance.status === 'compared') {
    for (const r of m.performance.rows) {
      if (r.previous == null || r.current == null) continue;
      const pctText = r.pctChange != null ? ` (${r.pctChange > 0 ? '+' : ''}${Math.round(r.pctChange)}%)` : '';
      if (!isMeaningfulCountChange(r.previous, r.current)) results.push({ text: `${r.metric}: ${r.current} — about the same as last month (${r.previous})`, tone: 'steady' });
      else results.push({ text: `${r.metric}: ${r.previous} → ${r.current}${pctText}`, tone: r.current > r.previous ? 'up' : 'down' });
    }
  } else if (m.performance.status === 'current_only') {
    const parts = m.performance.rows.filter((r) => r.current != null).map((r) => `${r.current} ${r.metric.toLowerCase()}`);
    if (parts.length) results.push({ text: `First measured month: ${parts.join(', ')}`, tone: 'steady' });
  }
  const kr = m.keywordRankings;
  if (kr) {
    // Searches people actually search lead; every other tracked search is
    // still shown after them — it is work done. Reports made before volumes
    // were stored on each row (searches undefined) treat every row as priority.
    const known = kr.rows.some((r) => r.searches !== undefined);
    const top = (r: KeywordRankingRow) => !known || isWorthwhileKeyword(r);
    const bySearches = (a: KeywordRankingRow, b: KeywordRankingRow) => (b.searches ?? -1) - (a.searches ?? -1);
    const volText = (r: KeywordRankingRow) => (isWorthwhileKeyword(r) ? `, ${r.searches!.toLocaleString('en-IN')} searches a month` : '');
    const move = (r: KeywordRankingRow) => `"${r.keyword}" ${r.previous} → ${r.current}${whereText(r.area)}${volText(r)}`;
    const ups = kr.rows.filter((r) => r.change === 'improved').sort(bySearches);
    const downs = kr.rows.filter((r) => r.change === 'declined').sort(bySearches);
    const topUps = ups.filter(top);
    const otherUps = ups.filter((r) => !top(r));
    if (topUps.length) results.push({ text: `${plural(topUps.length, 'search', 'searches')} people search for moved up on Google Maps — e.g. ${move(topUps[0])}`, tone: 'up' });
    const entered = kr.rows.filter((r) => r.movement === 'Entered top 20' && top(r)).length;
    if (entered) results.push({ text: `Now showing in the top 20 for ${plural(entered, 'new search', 'new searches')}`, tone: 'up' });
    if (otherUps.length) results.push({ text: `Also moved up: ${plural(otherUps.length, 'less-searched keyword')} — e.g. ${move(otherUps[0])}`, tone: 'up' });
    if (kr.counts.stable) results.push({ text: `${plural(kr.counts.stable, 'search', 'searches')} held steady`, tone: 'steady' });
    const topDowns = downs.filter(top);
    const otherDowns = downs.filter((r) => !top(r));
    if (topDowns.length) results.push({ text: `${plural(topDowns.length, 'search', 'searches')} people search for slipped — e.g. ${move(topDowns[0])}`, tone: 'down' });
    if (otherDowns.length) results.push({ text: `${plural(otherDowns.length, 'less-searched keyword')} slipped — e.g. ${move(otherDowns[0])}`, tone: 'down' });
    // Held at the top: a search where the business stayed in the top 3 at
    // every spot, both months — defending a position is work too, so it is
    // shown as a win ("held", never "moved up").
    const held = kr.rows
      .filter((r) => r.rankNow != null && r.rankNow <= 3 && r.rankBefore != null && r.rankBefore <= 3
        && r.spotsTotal != null && r.spotsTotal >= 3 && r.spotsNow === r.spotsTotal && r.spotsBefore === r.spotsTotal
        && r.change !== 'declined' && r.change !== 'new')
      .sort((a, b) => (b.spotsTotal ?? 0) - (a.spotsTotal ?? 0) || Number(!!b.priority) - Number(!!a.priority) || bySearches(a, b) || (a.rankNow! - b.rankNow!));
    if (held.length) {
      const h = held[0];
      // An average of #1.4 is not "#1" every time — say what was measured.
      const pos = h.rankNow === 1 ? '#1' : `the top ${Math.ceil(h.rankNow!)} (average #${h.rankNow})`;
      const more = held.length - 1;
      results.push({
        text: `Held ${pos} for "${h.keyword}" at all ${h.spotsTotal} spots${whereText(h.area)} — kept there all month${volText(h)}${more ? `, plus ${plural(more, 'more search', 'more searches')} kept in the top 3 everywhere` : ''}`,
        tone: 'up',
      });
    }
    // Reach on the most-searched map keywords: how many of the spots around
    // the shop it shows at — growing this is what brings more customers.
    const reach = kr.rows
      .filter((r) => isWorthwhileKeyword(r) && (r.spotsTotal ?? 0) >= 9 && /address/i.test(r.area))
      .sort(bySearches).slice(0, 2);
    for (const r of reach) {
      const head = `Reach for "${r.keyword}" (${r.searches!.toLocaleString('en-IN')} searches a month): shows at ${r.spotsNow} of ${r.spotsTotal} spots around your business`;
      const comparable = r.change !== 'new' && r.change !== 'not_comparable' && r.spotsBefore != null;
      if (comparable && r.spotsNow !== r.spotsBefore) results.push({ text: `${head} (was ${r.spotsBefore})`, tone: (r.spotsNow ?? 0) > (r.spotsBefore ?? 0) ? 'up' : 'down' });
      else results.push({ text: `${head}${r.spotsNow === r.spotsTotal ? '' : ' — showing at more spots is the next goal'}`, tone: 'steady' });
    }
    if (known) {
      const worth = kr.rows.filter(isWorthwhileKeyword).length;
      if (!worth) results.push({ text: `None of the ${plural(kr.rows.length, 'tracked search', 'tracked searches')} is searched much on Google — these keywords need to change to what people actually search`, tone: 'down' });
      else results.push({ text: `${worth} of ${plural(kr.rows.length, 'tracked search', 'tracked searches')} ${worth === 1 ? 'is' : 'are'} searched enough on Google to bring customers — shown first in the rankings`, tone: 'steady' });
    }
  }
  const rv = m.reviews;
  if (!rv.newReviews) results.push({ text: 'No new Google reviews this month', tone: 'down' });
  if (rv.newReviews) {
    const fromAsks = m.reviewFunnel?.matched.length ?? 0;
    results.push({ text: `${plural(rv.newReviews, 'new Google review')}${rv.averageNewRating != null ? ` (average ${rv.averageNewRating}★)` : ''}${fromAsks ? ` — ${fromAsks} from customers you asked` : ''}${rv.lifetimeAfter != null ? ` · ${rv.lifetimeAfter} in total` : ''}`, tone: (rv.averageNewRating ?? 5) >= 4 ? 'up' : 'steady' });
  }
  if (rv.ratingBefore != null && rv.ratingAfter != null && Math.abs(rv.ratingAfter - rv.ratingBefore) >= 0.2) {
    results.push({ text: `Google rating ${rv.ratingBefore}★ → ${rv.ratingAfter}★`, tone: rv.ratingAfter > rv.ratingBefore ? 'up' : 'down' });
  }
  const fixed = m.issueProgress?.fixed.length ?? 0;
  if (fixed) results.push({ text: `${plural(fixed, 'issue')} from last month's report fixed`, tone: 'up' });
  const order = { up: 0, steady: 1, down: 2 } as const;
  results.sort((a, b) => order[a.tone] - order[b.tone]);

  // Next — owner actions first, then what keeps running.
  const next: string[] = [];
  const waitingProfile = log ? log.items.filter((i) => i.type === 'profile' && i.outcome === 'waiting').length : 0;
  const waitingIssues = m.issueProgress?.stillOpen.filter((x) => x.waitingForOwner).length ?? 0;
  const drafts = log ? log.items.filter((i) => i.type === 'post' && i.outcome === 'waiting' && /draft/i.test(i.outcomeText)).length : 0;
  if (waitingProfile || waitingIssues) next.push(`Approve ${plural(Math.max(waitingProfile, waitingIssues), 'suggested improvement')} waiting for you — one tap each`);
  if (drafts) next.push(`Review ${plural(drafts, 'draft post')} so it can go live`);
  if (!rv.reviewRequestsSent) next.push('Send review requests to your recent customers — new reviews are one of the strongest ways to rank higher');
  else if (rv.newReviews === 0) next.push('Keep sending review requests — no new reviews came in this month');
  next.push('We keep publishing weekly posts and tracking your Google rankings');
  return { did, results, next, owner: ownerSide(m) };
}

const DAY = 86_400_000;

/** Shown above the owner's missed steps (web, PDF, app). */
export const OWNER_HOLDING_BACK = 'The points marked below are holding your Google profile back. We keep posting and improving your profile, but Google ranks you higher — and shows you to people farther away — only when these are done too.';

/** The owner's part of the month — done and missed — from records only. */
function ownerSide(m: MonthlyReport): NonNullable<MonthSummary['owner']> {
  const out: NonNullable<MonthSummary['owner']> = [];
  const rv = m.reviews;
  const log = m.workLog;

  // Reviews: requests sent and reviews received.
  const f = m.reviewFunnel;
  if (f && f.asked === 0 && f.customersAdded === 0) {
    out.push({
      text: `No customers were added and no one was asked for a review this month${rv.newReviews === 0 ? ' — and no new Google reviews came in' : ''}`,
      why: 'Reviews are one of the strongest reasons Google shows a business higher, and most happy customers only write one when asked. Add your customers’ numbers in Reviews and we send the requests and reminders on WhatsApp for you.',
      tone: 'missed',
    });
  } else if (f && f.asked > 0) {
    out.push({ text: `You asked ${plural(f.asked, 'customer')} for a review — ${f.clicked} opened the review link${f.matched.length ? `, ${f.matched.length} wrote one on Google` : ''}`, tone: 'done' });
    if (f.asked < 10) out.push({ text: `Only ${plural(f.asked, 'customer was', 'customers were')} asked this month`, why: 'Usually only a few of the people asked write a review, so asking more customers — every customer after each visit — is what brings reviews in.', tone: 'missed' });
    if (rv.newReviews === 0) out.push({ text: 'No new Google reviews came in this month', why: 'Ask customers soon after their visit — that is when they are most likely to write one.', tone: 'missed' });
  } else if (f && f.customersAdded > 0 && f.asked === 0) {
    out.push({ text: `You added ${plural(f.customersAdded, 'customer')} but none were sent a review request`, why: 'Send the request from Reviews — it takes one tap for all of them.', tone: 'missed' });
  } else if (rv.reviewRequestsSent > 0) {
    out.push({ text: `You sent ${plural(rv.reviewRequestsSent, 'review request')} to your customers`, tone: 'done' });
    if (rv.newReviews === 0) out.push({ text: 'No new Google reviews came in this month', why: 'Send requests to more customers, soon after each visit — that is when people are most likely to write one.', tone: 'missed' });
  } else {
    out.push({
      text: `No review requests were sent through Growwmatics AI this month${rv.newReviews === 0 ? ' — and no new Google reviews came in' : ''}`,
      why: 'Reviews are one of the strongest reasons Google shows a business higher. We can send the requests for you on WhatsApp — add your customers’ numbers in Reviews.',
      tone: 'missed',
    });
  }
  // Reviews against the businesses ranking around them — the single biggest
  // thing the owner controls, so it leads the "missed" list when behind.
  const gap = m.reviewGap;
  let gapItem: NonNullable<MonthSummary['owner']>[number] | null = null;
  if (gap && gap.competitorsMedian > gap.yours) {
    const behind = gap.competitorsMedian - gap.yours;
    const perMonth = rv.newReviews;
    gapItem = {
      text: `This is hurting your Google profile: businesses ranking around you have about ${gap.competitorsMedian} reviews — you have ${gap.yours} (${behind} behind)`,
      why: `Google shows businesses with more and newer reviews higher, and to people farther from their shop. ${perMonth > 0 ? `At ${plural(perMonth, 'new review')} a month it takes about ${Math.ceil(behind / perMonth)} months to catch up` : 'With no new reviews this month the gap is not closing'} — ask every customer after their visit and we send the request and the reminder on WhatsApp for you.`,
      tone: 'missed',
    };
  } else if (gap && gap.yours >= gap.competitorsMedian && gap.yours > 0) {
    out.push({ text: `You have ${gap.yours} Google reviews — more than most businesses ranking around you (about ${gap.competitorsMedian})`, tone: 'done' });
  }
  if (rv.unanswered > 0) {
    out.push({ text: `${plural(rv.unanswered, 'new review')} still without a reply`, why: 'Google and customers notice replies. Approve our ready-made reply in one tap.', tone: 'missed' });
  }
  if (rv.repliedByOwnerViaGrowwMatics > 0) out.push({ text: `You approved ${plural(rv.repliedByOwnerViaGrowwMatics, 'review reply', 'review replies')}`, tone: 'done' });

  // Profile improvements: approved, skipped, waiting.
  if (log) {
    const profile = log.items.filter((i) => i.type === 'profile');
    const ownerLive = profile.filter((i) => i.outcome === 'live').length;
    if (ownerLive) out.push({ text: `You approved ${plural(ownerLive, 'profile improvement')} — now live on Google`, tone: 'done' });
    const skipped = profile.filter((i) => i.outcome === 'discarded');
    if (skipped.length) {
      const what = [...new Set(skipped.map((i) => i.title.toLowerCase()))].join(', ');
      out.push({ text: `You chose not to apply ${skipped.length === 1 ? 'one' : skipped.length} of our improvements (${what})`, why: 'Your profile stays as it was for these, so they cannot help your ranking. If something was wrong in them, tell us and we will correct it.', tone: 'missed' });
    }
    const waiting = profile.filter((i) => i.outcome === 'waiting');
    if (waiting.length) {
      const end = new Date(m.period.end).getTime();
      const oldest = Math.max(0, ...waiting.map((i) => (i.at ? Math.floor((end - new Date(i.at).getTime()) / DAY) : 0)));
      out.push({ text: `${plural(waiting.length, 'improvement')} still waiting for your approval${oldest >= 3 ? ` (the oldest for ${oldest} days)` : ''}`, why: 'Nothing changes on Google until you approve — it takes one tap each.', tone: 'missed' });
    }
    const drafts = log.items.filter((i) => i.type === 'post' && i.outcome === 'waiting' && /draft/i.test(i.outcomeText)).length;
    if (drafts) out.push({ text: `${plural(drafts, 'post')} waiting for your review`, why: 'Drafts are not published until you look at them.', tone: 'missed' });
  }
  // Issues from the last report that only the owner can move (approve or do).
  const needYou = m.issueProgress?.stillOpen.filter((x) => x.waitingForOwner) ?? [];
  if (needYou.length) {
    out.push({
      text: `${plural(needYou.length, 'issue')} from last month's report still ${needYou.length === 1 ? 'needs' : 'need'} you: ${needYou.slice(0, 3).map((x) => x.title).join('; ')}${needYou.length > 3 ? '…' : ''}`,
      why: 'These stay open until you approve or act on them — we cannot fix them on our own.',
      tone: 'missed',
    });
  }

  // Their own work through Growwmatics AI.
  for (const x of m.ownerOptimized) {
    if (/review replies/i.test(x.what)) continue; // counted above
    out.push({ text: `${x.count} ${x.what.charAt(0).toLowerCase()}${x.what.slice(1)}`, tone: 'done' });
  }
  const ownerPhotos = m.ownerOptimized.some((x) => /photos/i.test(x.what));
  if (!ownerPhotos) out.push({ text: 'No new photos were added through Growwmatics AI this month', why: 'Fresh photos of your work, place and team give people a reason to choose you. Upload a few in Photos — we publish them for you.', tone: 'missed' });

  // Done first, then what's holding results back — the review gap leading it.
  return [...out.filter((x) => x.tone === 'done'), ...(gapItem ? [gapItem] : []), ...out.filter((x) => x.tone === 'missed')];
}

export function buildMonthlyReport(input: {
  periodStart: string;
  periodEnd: string;
  previousAuditId: string | null;
  baselineAuditId: string | null;
  prevData: any;
  curData: any;
  executions: ExecutionRecords;
  actions: PlanActionView[];
}): MonthlyReport {
  const { prevData, curData, executions: ex } = input;
  const curRead = curData?.facts?.gbpProfile?.readAt ?? null;
  const changes: Change[] = diffGbpSnapshots(prevData?.facts?.gbpProfile?.fields, curData?.facts?.gbpProfile?.fields, ex.profileEdits, curRead);

  const autoPosts = ex.posts.filter((p) => p.autopilot).length;
  const ownerPosts = ex.posts.length - autoPosts;
  const autoReplies = ex.replies.filter((r) => r.by === 'growwmatics_auto').length;
  const approvedReplies = ex.replies.filter((r) => r.by === 'growwmatics_owner_approved').length;
  // A rollback, and the edit it undid, are not an optimization.
  const kept = effectiveProfileEdits(ex.profileEdits);
  const ownerEdits = kept.filter((e) => e.actor === 'owner');
  const gmEdits = kept.filter((e) => e.actor === 'growwmatics');

  const growwmaticsOptimized = [
    { what: 'Google posts published automatically', count: autoPosts, evidence: 'Post records published by the content autopilot' },
    { what: 'Review replies posted automatically', count: autoReplies, evidence: 'Reply records posted by auto-reply' },
    { what: 'Review requests sent', count: ex.reviewRequests.sent, evidence: 'WhatsApp review-request records' },
    { what: 'Profile fields updated automatically', count: gmEdits.length, evidence: 'Profile edit records (live write applied)' },
  ].filter((x) => x.count > 0);
  const ownerOptimized = [
    { what: 'Google posts you scheduled through Growwmatics AI', count: ownerPosts, evidence: 'Post records' },
    { what: 'Review replies you approved (posted by Growwmatics AI)', count: approvedReplies, evidence: 'Reply records' },
    { what: 'Profile edits you made in Growwmatics AI', count: ownerEdits.length, evidence: 'Profile edit records (live write applied)' },
    { what: 'Photos you published through Growwmatics AI', count: ex.photos.length, evidence: 'Media records' },
  ].filter((x) => x.count > 0);

  const reviews = reviewActivity(prevData, curData, ex);
  if (reviews.newReviews > 0) {
    changes.push({ what: 'New Google reviews', previous: reviews.lifetimeBefore != null ? String(reviews.lifetimeBefore) : 'unknown', current: reviews.lifetimeAfter != null ? String(reviews.lifetimeAfter) : 'unknown', at: null, source: 'Review sync', actor: 'Unknown', evidence: `${reviews.newReviews} review(s) posted on Google this period` });
  }

  const cmpRows: any[] = curData?.comparison?.rows || [];
  const ranking = cmpRows
    .filter((r) => /search|position/i.test(r.metric))
    .map((r) => ({ metric: r.metric, before: r.before, after: r.after, change: r.change === 'not_comparable' ? 'Not directly comparable' : (r.change === 'better' || r.change === 'worse') && isNoiseRow(r) ? 'about the same' : r.change, note: r.note }));

  const pc = curData?.profileCompletion;
  const checklist: any[] = pc?.checklist || [];
  const profileHealth = {
    completionPercentage: checklist.some((c) => c.status !== 'Unknown') ? pc?.completionPercentage ?? null : null,
    scope: pc?.completionScope ?? null,
    missing: checklist.filter((c) => c.status === 'Missing').map((c) => c.field),
    unknown: checklist.filter((c) => c.status === 'Unknown').length,
  };

  const performance = comparePerformance(prevData?.performanceBaseline, curData?.performanceBaseline);
  const improved: string[] = [];
  const declined: string[] = [];
  for (const r of performance.status === 'compared' ? performance.rows : []) {
    if (r.change == null || !isMeaningfulCountChange(r.previous, r.current)) continue;
    const line = `${r.metric}: ${r.previous} → ${r.current}${r.pctChange != null ? ` (${r.pctChange > 0 ? '+' : ''}${r.pctChange}%)` : ''}`;
    (r.change > 0 ? improved : declined).push(line);
  }
  for (const r of cmpRows.filter((x) => (x.change === 'better' || x.change === 'worse') && !isNoiseRow(x))) {
    (r.change === 'better' ? improved : declined).push(`${r.metric}: ${r.before} → ${r.after}`);
  }
  const curAreas = curData?.facts?.areaVisibility;
  const areas = curAreas ? compareAreaVisibility(prevData?.facts?.areaVisibility, curAreas) : undefined;
  for (const l of areas?.improving || []) improved.push(`Google Maps in ${l}`);
  for (const l of areas?.declining || []) declined.push(`Google Maps in ${l}`);
  // Tracked keywords around the address, like-for-like (same keyword, same points).
  const tracking = curData?.facts?.tracking;
  const trackedVolumes = volumeLookup(tracking);
  const volOf = (c: any) => trackedVolumes.get(`${c.id}@${c.areaId}`) ?? -1;
  // Most-searched keywords first; rarely-searched ones are still listed.
  for (const c of (tracking?.changes || []).filter((x: any) => x.areaId === 'area:address').sort((a: any, b: any) => volOf(b) - volOf(a))) {
    const v = trackedVolumes.has(`${c.id}@${c.areaId}`) ? ` (${searchesText(trackedVolumes.get(`${c.id}@${c.areaId}`) ?? null).toLowerCase()})` : '';
    if (c.change === 'improved') improved.push(`"${c.keyword}"${v}: ${c.before} → ${c.after}`);
    if (c.change === 'declined') declined.push(`"${c.keyword}"${v}: ${c.before} → ${c.after}`);
  }
  const seo = tracking?.history
    ? {
        actions: (tracking.history.actions || []).filter((a: any) => a.completion === 'completed').map((a: any) => ({ action: a.action, outcome: String(a.outcome), basis: a.basis })),
        open: (tracking.history.actions || []).filter((a: any) => a.completion !== 'completed').map((a: any) => a.action),
        weakServices: (tracking.serviceVisibility || []).filter((s: any) => s.status === 'not_visible' || s.status === 'weak').map((s: any) => s.service),
      }
    : undefined;

  const report: MonthlyReport = {
    period: { start: input.periodStart, end: input.periodEnd },
    previousAuditId: input.previousAuditId,
    baselineAuditId: input.baselineAuditId,
    changes,
    growwmaticsOptimized,
    ownerOptimized,
    performance,
    ranking,
    reviews,
    contentActivity: ex.content && ex.content.planned > 0 ? withKeywordRanks(ex.content, prevData, curData) : null,
    workLog: buildWorkLog(ex),
    reviewFunnel: ex.reviewFunnel ? { ...ex.reviewFunnel, newReviewsOnGoogle: ex.newReviews.length } : null,
    profileHealth,
    planCompleted: input.actions.filter((a) => a.status === 'VERIFIED' || a.status === 'EXECUTED'),
    planPending: input.actions.filter((a) => a.status === 'PLANNED' || a.status === 'READY' || a.status === 'BLOCKED'),
    // Most important first (high → medium → low; the audit's order within a severity).
    issueProgress: buildIssueProgress(prevData?.findings, curData?.findings, input.actions),
    keywordRankings: buildKeywordRankingReport(curData?.facts?.tracking),
    reviewGap: reviewGapOf(curData?.facts),
    remainingIssues: (curData?.findings || [])
      .filter((f: any) => f.category !== 'data_quality' && !f.verificationOnly)
      .map((f: any, i: number) => ({ title: String(f.title), rank: SEVERITY_RANK[f.severity] ?? 3, i }))
      .sort((a: any, b: any) => a.rank - b.rank || a.i - b.i)
      .map((f: any) => f.title),
    improved,
    declined,
    ...(areas ? { areas } : {}),
    ...(seo ? { seo } : {}),
  };
  report.summary = buildMonthSummary(report);
  return report;
}

/** Longest single bullet in the monthly WhatsApp (an issue title or a ranking line can be long). */
const MONTHLY_BULLET_MAX = 90;
/** The whole summary, flattened to one line for the notification template, stays within this (NOTIFICATION_BODY_MAX is 900). */
export const MONTHLY_WHATSAPP_FLAT_MAX = 850;

const bullet = (s: string) => `• ${s.length > MONTHLY_BULLET_MAX ? `${s.slice(0, MONTHLY_BULLET_MAX - 1).trimEnd()}…` : s}`;

/**
 * The monthly-report WhatsApp. Every value comes from the stored MonthlyReport
 * (itself built from measured data and execution records):
 *  - this month: new reviews, Google performance status, plan actions done
 *    (and how many a re-check verified) / pending;
 *  - what improved: up to 2 of the deterministic `improved` lines;
 *  - needs attention: up to 1 `declined` line and the 2 most important
 *    `remainingIssues`, with how many more are in the report.
 * Nothing is inferred: no section appears without stored evidence, missing
 * data says so, and there is no revenue or projection. One link to the report.
 * Optional lines are dropped (issues first) if the summary would not fit the
 * notification template when flattened.
 */
export function composeMonthlyWhatsApp(m: MonthlyReport | null | undefined, businessName: string, link: string): string {
  const head = [`Hi ${businessName},`, '', '*📊 Your monthly Google report is ready*', ''];
  const tail = ['', `View your full report: ${link}`, '', '— Team Growwmatics AI'];
  if (!m) {
    return [...head, 'It covers your Google reviews, profile performance and the work completed this month, with next steps.', ...tail].join('\n');
  }

  const month: string[] = [];
  // What we did this month comes first (reports built before the summary existed skip it).
  for (const d of (m.summary?.did || []).slice(0, 3)) month.push(d);
  // And the one thing on the owner's side holding results back most.
  const fun = m.reviewFunnel;
  if (fun) month.push(`Review requests: ${fun.asked} customers asked → ${fun.clicked} opened the link → ${fun.matched.length} wrote a review`);
  // Reviews behind the businesses around them: a short line of its own (the
  // long report wording would be cut), then the next thing that needs the owner.
  const gap = m.reviewGap && m.reviewGap.competitorsMedian > m.reviewGap.yours ? m.reviewGap : null;
  if (gap) month.push(`⚠ Reviews: you ${gap.yours}, businesses around you ~${gap.competitorsMedian} — holding your profile back`);
  const missed = (m.summary?.owner || []).find((x) => x.tone === 'missed' && !(gap && /^This is hurting your Google profile/.test(x.text)));
  if (missed) month.push(`Needs you: ${missed.text.charAt(0).toLowerCase()}${missed.text.slice(1)}`);
  const r = m.reviews;
  month.push(`New Google reviews: ${r.newReviews}${r.ratingAfter != null ? ` (rating ${r.ratingAfter}★)` : ''}`);
  const calls = m.performance.rows.find((x) => x.metric === 'Calls');
  if (m.performance.status === 'current_only' && calls?.current != null) {
    month.push(`Calls from Google: ${calls.current} (first measured month)`);
  } else if (m.performance.status !== 'compared') {
    month.push('Google performance data: unavailable for this period');
  }
  const verified = m.planCompleted.filter((a) => a.status === 'VERIFIED').length;
  if (m.keywordRankings) month.push(`Keyword rankings: ${keywordRankingSummary(m.keywordRankings)}`);
  const ip = m.issueProgress;
  if (ip) {
    const waiting = ip.stillOpen.filter((x) => x.waitingForOwner).length;
    month.push(`Issues: ${ip.fixed.length} fixed, ${ip.added.length} new, ${ip.stillOpen.length} still open${waiting ? ` (${waiting} waiting for you)` : ''}`);
  } else {
    month.push(`Plan actions: ${m.planCompleted.length} completed${verified ? ` (${verified} verified)` : ''}, ${m.planPending.length} pending`);
  }

  const issueCount = m.remainingIssues.length;
  const build = (shownIssues: number, declinedShown: number, improvedShown: number) => {
    const attention = [...m.declined.slice(0, declinedShown), ...m.remainingIssues.slice(0, shownIssues)].map(bullet);
    const more = issueCount - shownIssues;
    if (more > 0) attention.push(`• ${shownIssues ? `${more} more` : `${more}`} issue${more === 1 ? '' : 's'} in the report`);
    const improved = m.improved.slice(0, improvedShown);
    const lines = [
      ...head,
      'This month:',
      ...month.map(bullet),
      ...(improved.length ? ['', 'What improved:', ...improved.map(bullet)] : []),
      ...(attention.length ? ['', 'Needs attention:', ...attention] : []),
      ...tail,
    ];
    // Roughly what the notification template's {{2}} will hold (greeting and sign-off dropped).
    return { text: lines.join('\n'), flat: lines.slice(1, -2).filter((l) => l.trim()).join(' ') };
  };
  // Optional detail gives way in this order — issue titles, the decline, the
  // improvements — never the heading, this month's facts or the report link.
  const variants: Array<[number, number, number]> = [];
  for (let i = Math.min(2, issueCount); i >= 0; i--) variants.push([i, Math.min(1, m.declined.length), Math.min(2, m.improved.length)]);
  variants.push([0, 0, Math.min(2, m.improved.length)], [0, 0, Math.min(1, m.improved.length)], [0, 0, 0]);
  let last = build(0, 0, 0);
  for (const [i, d, imp] of variants) {
    last = build(i, d, imp);
    if (last.flat.length <= MONTHLY_WHATSAPP_FLAT_MAX) return last.text;
  }
  return last.text; // only the fixed lines are left; the link is always kept whole
}

/** The review funnel as display steps (web, PDF and app share this). */
export function reviewFunnelSteps(f: (ReviewFunnel & { newReviewsOnGoogle?: number }) | null | undefined): Array<{ label: string; count: number; note?: string }> {
  if (!f) return [];
  return [
    { label: 'Customers added', count: f.customersAdded, note: 'added to Growwmatics AI this month' },
    { label: 'Asked for a review', count: f.asked, note: 'sent a WhatsApp review request' },
    { label: 'Message delivered', count: f.delivered },
    { label: 'Message read', count: f.read },
    { label: 'Opened the review link', count: f.clicked },
    { label: 'Wrote a Google review', count: f.matched.length, note: 'their name matches a customer you asked — Google does not say who wrote a review' },
  ];
}

const PURPOSE_LABEL: Record<string, string> = {
  seo_theme: 'SEO-plan theme', service: 'service', local: 'local', festival: 'festival greeting', offer: 'your offer', education: 'educational',
};

/** Content-activity lines for the monthly report (dashboard + PDF share this). Counts only — no engagement or revenue claims. */
export function contentActivityLines(c: ContentActivity | null | undefined): string[] {
  if (!c || !c.planned) return [];
  const lines = [`Weekly posts planned: ${c.planned} · published to Google: ${c.published}`];
  if (c.blocked) lines.push(`Not sent to Google (live publishing was off): ${c.blocked}`);
  if (c.failed) lines.push(`Google rejected: ${c.failed}`);
  if (c.drafts) lines.push(`Saved as draft for your review (did not pass the fact check): ${c.drafts}`);
  if (c.stillScheduled) lines.push(`Still scheduled: ${c.stillScheduled}`);
  const byPurpose = Object.entries(c.publishedByPurpose).map(([k, n]) => `${n} ${PURPOSE_LABEL[k] ?? k}`);
  if (byPurpose.length) lines.push(`Published posts by type: ${byPurpose.join(', ')}`);
  if (c.servicesCovered.length) lines.push(`Services featured: ${c.servicesCovered.join(', ')}`);
  if (c.themesCovered.length) lines.push(`SEO-plan themes covered: ${c.themesCovered.join('; ')}`);
  if (c.seoPlanPosts.planned) lines.push(`SEO-plan posts: ${c.seoPlanPosts.published} of ${c.seoPlanPosts.planned} reached Google`);
  if (c.keywordsTargeted?.length) {
    const label = (k: NonNullable<ContentActivity['keywordsTargeted']>[number]) => {
      const src = k.source === 'search_term' ? ' (customer search on Google)' : k.source === 'proposed' ? ' (proposed, not measured)' : '';
      const rank = k.comparable ? `, rank ${k.rankBefore} → ${k.rankAfter}` : k.source === 'measured' ? ', rank change not comparable' : '';
      return `${k.keyword}${src} — ${k.posts} post${k.posts === 1 ? '' : 's'}${rank}`;
    };
    lines.push(`Keywords targeted: ${c.keywordsTargeted.map(label).join('; ')}`);
  } else if (c.keywords.length) {
    lines.push(`Keywords used: ${c.keywords.map((k) => `${k.keyword}${k.measured ? '' : ' (proposed, not measured)'}`).join(', ')}`);
  }
  if (c.images && (c.images.aiGenerated || c.images.ownerSelected || c.images.fallback)) {
    const parts = [
      c.images.aiGenerated && `${c.images.aiGenerated} new AI-generated`,
      c.images.ownerSelected && `${c.images.ownerSelected} photo${c.images.ownerSelected === 1 ? '' : 's'} you chose`,
      c.images.fallback && `${c.images.fallback} branded graphic${c.images.fallback === 1 ? '' : 's'} (AI image unavailable)`,
    ].filter(Boolean);
    lines.push(`Post images: ${parts.join(', ')}`);
  }
  if (c.customerPhotosUsed) lines.push(`Your photos used in published posts: ${c.customerPhotosUsed}`);
  return lines;
}

/** Summarise content-engine Post rows (pure; exported for tests). */
export function summarizeContent(rows: Array<{ status: string; liveWriteApplied?: boolean; contentMeta?: any }>): ContentActivity {
  const pub = rows.filter((p) => p.status === 'published' && p.liveWriteApplied === true);
  const byPurpose: Record<string, number> = {};
  for (const p of pub) { const k = p.contentMeta?.purpose || 'other'; byPurpose[k] = (byPurpose[k] || 0) + 1; }
  const uniq = (xs: Array<string | undefined>) => Array.from(new Set(xs.filter((x): x is string => !!x)));
  const kw = new Map<string, boolean>();
  for (const p of pub) if (p.contentMeta?.keyword) kw.set(p.contentMeta.keyword, !!p.contentMeta.keywordMeasured);
  const withPlan = rows.filter((p) => !!p.contentMeta?.seoPlanId);
  const targeted = new Map<string, { keyword: string; source: 'measured' | 'search_term' | 'proposed' | 'other'; posts: number; published: number }>();
  for (const p of rows) {
    const k = p.contentMeta?.keyword;
    if (!k) continue;
    const key = String(k).toLowerCase().trim();
    const src = p.contentMeta?.keywordSource;
    const e = targeted.get(key) ?? {
      keyword: k,
      source: src === 'measured' || src === 'search_term' || src === 'proposed' ? src : (p.contentMeta?.keywordMeasured ? 'measured' : 'other'),
      posts: 0,
      published: 0,
    };
    e.posts++;
    if (p.status === 'published' && p.liveWriteApplied === true) e.published++;
    targeted.set(key, e);
  }
  return {
    planned: rows.length,
    published: pub.length,
    blocked: rows.filter((p) => p.status === 'blocked').length,
    failed: rows.filter((p) => p.status === 'failed').length,
    drafts: rows.filter((p) => p.status === 'draft').length,
    stillScheduled: rows.filter((p) => p.status === 'scheduled' || p.status === 'approved' || p.status === 'publishing').length,
    publishedByPurpose: byPurpose,
    servicesCovered: uniq(pub.map((p) => p.contentMeta?.service)),
    themesCovered: uniq(pub.map((p) => p.contentMeta?.seoTheme)),
    keywords: Array.from(kw.entries()).map(([keyword, measured]) => ({ keyword, measured })),
    keywordsTargeted: Array.from(targeted.values()),
    // Legacy: photos picked automatically before Oct 2026 (no imageOrigin recorded).
    customerPhotosUsed: pub.filter((p) => !p.contentMeta?.imageOrigin && p.contentMeta?.imageSource === 'customer_photo').length,
    images: {
      aiGenerated: pub.filter((p) => (p.contentMeta?.imageOrigin ?? (p.contentMeta?.imageSource === 'generate' ? 'AI_GENERATED' : null)) === 'AI_GENERATED').length,
      ownerSelected: pub.filter((p) => p.contentMeta?.imageOrigin === 'OWNER_SELECTED').length,
      fallback: pub.filter((p) => (p.contentMeta?.imageOrigin ?? (p.contentMeta?.imageSource === 'branded_graphic' ? 'FALLBACK' : null)) === 'FALLBACK').length,
    },
    seoPlanPosts: { planned: withPlan.length, published: withPlan.filter((p) => p.status === 'published' && p.liveWriteApplied === true).length },
  };
}

/** "#8" / "not in top 20" from a measured keyword-table row, or null when the check didn't run. */
function measuredRankText(row: any): string | null {
  if (!row || (row.rankStatus ?? 'ok') !== 'ok') return null;
  const r = row.rank ?? row.mapsRank;
  if (row.found === false) return 'not in top 20';
  return typeof r === 'number' && r >= 1 && r <= 20 ? `#${Math.round(r * 10) / 10}` : null;
}

/**
 * Adds the measured rank before/after to each targeted keyword — only from
 * the two audits' keyword tables, only when both measured it. No rank is
 * inferred, and a change is shown as an observation, not as caused by posts.
 */
export function withKeywordRanks(content: ContentActivity, prevData: any, curData: any): ContentActivity {
  if (!content.keywordsTargeted?.length) return content;
  const table = (d: any) => new Map<string, any>(((d?.keywordTable as any[]) || []).map((r) => [String(r.keyword).toLowerCase().trim(), r]));
  const prev = table(prevData);
  const cur = table(curData);
  return {
    ...content,
    keywordsTargeted: content.keywordsTargeted.map((k) => {
      const key = k.keyword.toLowerCase().trim();
      const before = measuredRankText(prev.get(key));
      const after = measuredRankText(cur.get(key));
      return { ...k, rankBefore: before, rankAfter: after, comparable: before != null && after != null };
    }),
  };
}
