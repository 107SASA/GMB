'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { useBusiness } from '@/context/BusinessContext';

type Range = 7 | 14 | 28 | 90;

interface InsightsData {
  connected: boolean;
  needsSync?: boolean;
  lastSyncAt?: string | null;
  /** Last day Google has reported (YYYY-MM-DD); every period ends here. */
  dataThrough?: string;
  googleEmail?: string | null;
  summary?: {
    totalViews: number;
    totalSearchViews: number;
    totalMapsViews: number;
    totalCallClicks: number;
    totalWebsiteClicks: number;
    totalDirectionRequests: number;
    totalConversations: number;
    totalBookings?: number;
    totalFoodOrders?: number;
    totalMenuClicks?: number;
    totalInteractions?: number;
  };
  changes?: {
    views: number | null;
    searchViews: number | null;
    mapsViews: number | null;
    callClicks: number | null;
    websiteClicks: number | null;
    directionRequests: number | null;
    conversations: number | null;
    bookings?: number | null;
    foodOrders?: number | null;
    menuClicks?: number | null;
    interactions?: number | null;
  };
  available?: { bookings: boolean; foodOrders: boolean; menuClicks: boolean };
  viewBreakdown?: {
    daysCounted: number;
    searchMobile: number;
    searchDesktop: number;
    mapsMobile: number;
    mapsDesktop: number;
  };
  timeSeries?: {
    date: string;
    views: number;
    callClicks: number;
    websiteClicks: number;
    directionRequests: number;
  }[];
  searchData?: {
    totalSearchImpressions: number;
    uniqueKeywords: number;
    keywordMonth: string | null;
    topKeywords: { keyword: string; impressions: number }[];
  };
  monthComparison?: {
    thisMonthLabel: string;
    lastMonthLabel: string;
    thisMonthDaysCounted: number;
    lastMonthDaysCounted: number;
    daysCompared?: number;
    metrics: { key: string; label: string; current: number; previous: number; change: number | null }[];
  };
}

/** Measured keyword data from the monthly report (/api/keywords) — Google Ads
 *  volume and competitor gaps. Replaces the earlier AI-estimated volumes. */
interface KeywordData {
  rows: Array<{ keyword: string; volumeText: string; volume: number | null }>;
  gaps: Array<{ keyword: string; volumeText: string; competitor: string; competitorRank: number | null }>;
}

// ── Skeleton shimmer card ─────────────────────────────────────────────────────
function SkeletonCard({ className = '' }: { className?: string }) {
  return (
    <div className={`bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6 animate-pulse ${className}`}>
      <div className="h-4 bg-surface-container-high rounded w-1/3 mb-3" />
      <div className="h-8 bg-surface-container-high rounded w-1/2 mb-2" />
      <div className="h-3 bg-surface-container rounded w-1/4" />
    </div>
  );
}

// ── Change badge ──────────────────────────────────────────────────────────────
function ChangeBadge({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined) {
    return <span className="text-[11px] font-semibold text-outline bg-surface-container px-2 py-0.5 rounded-full">N/A</span>;
  }
  const isPositive = value > 0;
  const isZero = value === 0;
  const color = isZero
    ? 'text-on-surface-variant bg-surface-container'
    : isPositive
    ? 'text-on-secondary-container bg-secondary-container/40'
    : 'text-on-error-container bg-error-container';
  return (
    <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${color}`}>
      {isPositive ? '+' : ''}{value}%
    </span>
  );
}

// ── Format relative time ──────────────────────────────────────────────────────
function relativeTime(dateStr: string | null | undefined): string {
  if (!dateStr) return 'Never';
  const diff = Date.now() - new Date(dateStr).getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 2) return 'Just now';
  if (minutes < 60) return `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours > 1 ? 's' : ''} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days > 1 ? 's' : ''} ago`;
}

// ── Google "G" SVG ────────────────────────────────────────────────────────────
function GoogleGLogo() {
  return (
    <svg viewBox="0 0 48 48" width="48" height="48" xmlns="http://www.w3.org/2000/svg">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.35-8.16 2.35-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
      <path fill="none" d="M0 0h48v48H0z"/>
    </svg>
  );
}

// Maps every error code /api/auth/google/callback can redirect back with to a
// clear, actionable message — previously this rendered the raw code (e.g.
// "access denied"), which explains nothing about what actually went wrong or
// what to do about it.
const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied:
    "You cancelled or denied Google's permission request. Click Connect and approve access to continue.",
  state_mismatch: 'The connection request expired or was invalid. Please try connecting again.',
  no_code: "Google didn't return an authorization code. Please try connecting again.",
  token_exchange_failed: 'Could not complete the connection with Google. Please try again in a moment.',
  gbp_api_access:
    "Google denied access to your Business Profile data. Make sure the Google account you're connecting has Manager or Owner access to this business on Google Business Profile, then try again.",
  gbp_api_error: "Google's Business Profile service returned an error. Please try again shortly.",
  no_gbp_location:
    "That Google account has no business location on Google Business Profile, so there was nothing to connect. Sign in with the Google account that is Owner or Manager of this business's profile.",
  no_gbp_account:
    "That Google account doesn't manage any Business Profiles. Sign in with the Google account that manages this business's listing instead.",
};

function oauthErrorMessage(code: string): string {
  return OAUTH_ERROR_MESSAGES[code] ?? `Connection failed (${code.replace(/_/g, ' ')}). Please try again.`;
}

export default function InsightsPage() {
  const { activeBusiness } = useBusiness();
  const [data, setData] = useState<InsightsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [selectedRange, setSelectedRange] = useState<Range>(28);
  const [kwData, setKwData] = useState<KeywordData | null>(null);

  // Read URL params on mount for post-OAuth redirect feedback
  const [connectedJustNow, setConnectedJustNow] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('connected') === 'true') setConnectedJustNow(true);
    const err = params.get('error');
    if (err) setOauthError(err);
  }, []);

  const fetchInsights = useCallback(async () => {
    if (!activeBusiness) return;
    setLoading(true);
    try {
      const res = await fetch(`/api/gbp/insights?range=${selectedRange}`);
      const json = await res.json();
      setData(json);
    } catch (e) {
      console.error('Failed to fetch GBP insights', e);
    } finally {
      setLoading(false);
    }
  }, [activeBusiness, selectedRange]);

  useEffect(() => {
    fetchInsights();
  }, [fetchInsights]);

  // Measured keyword data (search volume + competitor gaps) from the monthly
  // report. Separate fetch so it never blocks the metrics view.
  const fetchKeywordData = useCallback(async () => {
    if (!activeBusiness) return;
    try {
      const res = await fetch('/api/keywords');
      if (!res.ok) return;
      const json = await res.json();
      if (!json.success) return;
      setKwData({
        rows: [...(json.yours || []), ...(json.targets || [])].map((r: any) => ({ keyword: r.keyword, volumeText: r.volumeText, volume: r.volume })),
        gaps: json.gaps || [],
      });
    } catch (e) {
      console.error('Failed to fetch keyword data', e);
    }
  }, [activeBusiness]);

  useEffect(() => {
    if (data?.connected) fetchKeywordData();
  }, [data?.connected, fetchKeywordData]);

  const handleSync = async () => {
    setSyncing(true);
    try {
      await fetch('/api/gbp/sync', { method: 'POST' });
      await fetchInsights();
    } finally {
      setSyncing(false);
    }
  };

  // ── STATE A: Not connected ─────────────────────────────────────────────────
  if (!loading && data && !data.connected) {
    return (
      <div className="min-h-screen bg-surface/50 p-4 sm:p-8 pt-10 flex items-center justify-center">
        <div className="bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-10 max-w-md w-full text-center">
          <div className="flex justify-center mb-4">
            <GoogleGLogo />
          </div>
          <h2 className="text-xl font-bold text-on-surface mb-2">
            Connect your Google Business Profile
          </h2>
          <p className="text-sm text-on-surface-variant mb-6">
            See how customers find you on Google — call clicks, website visits, directions,
            search impressions, and top keywords. All in one place.
          </p>

          {oauthError && (
            <div className="mb-4 text-sm text-left text-on-error-container bg-error-container border border-error-container rounded-xl px-4 py-3">
              {oauthErrorMessage(oauthError)}
            </div>
          )}

          <div className="text-left space-y-3 mb-6">
            {[
              { icon: '📞', text: 'See exactly how many people called from your Google listing' },
              { icon: '🌐', text: 'Track website visits driven by your Google profile' },
              { icon: '🔍', text: 'Discover which keywords bring customers to your business' },
            ].map((b) => (
              <div key={b.icon} className="flex items-start gap-3 text-sm text-on-surface-variant">
                <span className="text-base">{b.icon}</span>
                <span>{b.text}</span>
              </div>
            ))}
          </div>

          <a
            href="/api/auth/google"
            className="inline-flex items-center gap-2 bg-primary hover:bg-primary-container text-white font-semibold px-6 py-3 rounded-xl transition-colors w-full justify-center text-sm"
          >
            Connect Google Account →
          </a>
          <p className="text-xs text-outline mt-3">
            We'll never post or edit anything on your profile. Read-only access only.
          </p>
        </div>
      </div>
    );
  }

  // ── STATE B: Loading skeleton ──────────────────────────────────────────────
  if (loading) {
    return (
      <div className="min-h-screen bg-surface/50 p-4 sm:p-8 pt-10">
        <div className="max-w-[1400px] mx-auto">
          <div className="h-8 bg-surface-container-high rounded w-48 mb-6 animate-pulse" />
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4 mb-8">
            {Array.from({ length: 5 }).map((_, i) => <SkeletonCard key={i} />)}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
            <SkeletonCard className="lg:col-span-2 h-72" />
            <SkeletonCard className="h-72" />
          </div>
          <SkeletonCard className="h-64" />
        </div>
      </div>
    );
  }

  // ── Reconnect required ─────────────────────────────────────────────────────
  if (!data) {
    return (
      <div className="min-h-screen bg-surface/50 p-8 flex items-center justify-center">
        <p className="text-on-surface-variant">Failed to load insights. Please try again.</p>
      </div>
    );
  }

  const { summary, changes, timeSeries = [], searchData, googleEmail, needsSync, lastSyncAt, dataThrough, monthComparison, available, viewBreakdown } = data;
  const breakdownTotal = viewBreakdown
    ? viewBreakdown.searchMobile + viewBreakdown.searchDesktop + viewBreakdown.mapsMobile + viewBreakdown.mapsDesktop
    : 0;
  // Sum of Google Ads monthly searches across your measured keywords (each keyword once).
  const targetSearches = Array.from(new Map((kwData?.rows || []).map((r) => [r.keyword.toLowerCase(), r.volume ?? 0])).values())
    .reduce((a, b) => a + b, 0);

  // ── STATE C: Connected, data loaded ───────────────────────────────────────
  return (
    <div className="min-h-screen bg-surface/50 p-4 sm:p-8 pt-10">
      <div className="max-w-[1400px] mx-auto">

        {/* Connected-just-now banner */}
        {connectedJustNow && (
          <div className="mb-4 bg-secondary-container/40 border border-secondary-fixed rounded-xl px-4 py-3 text-sm text-on-secondary-container flex items-center gap-2">
            <span>✅</span>
            <span>Google Business Profile connected! Click <strong>Sync Now</strong> to fetch your first data.</span>
          </div>
        )}

        {/* Stale data warning */}
        {needsSync && (
          <div className="mb-4 bg-error-container border border-error-container rounded-xl px-4 py-3 text-sm text-on-error-container flex items-center gap-2">
            <span>⚠️</span>
            <span>Data may be up to 5 days old — GBP metrics have a natural delay from Google.</span>
          </div>
        )}

        {/* Header row */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8">
          <div>
            <h1 className="font-heading text-2xl font-bold text-on-surface">GBP Performance</h1>
            {googleEmail && (
              <div className="flex items-center gap-1.5 mt-1">
                <span className="w-2 h-2 rounded-full bg-secondary" />
                <span className="text-xs text-on-surface-variant">Connected as {googleEmail}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Range tabs */}
            <div className="flex bg-surface-container rounded-xl p-1 gap-1">
              {([7, 14, 28, 90] as Range[]).map((r) => (
                <button
                  key={r}
                  onClick={() => setSelectedRange(r)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    selectedRange === r
                      ? 'bg-surface-container-lowest text-primary shadow-sm'
                      : 'text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  {r}D
                </button>
              ))}
            </div>

            {/* Sync button */}
            <button
              onClick={handleSync}
              disabled={syncing}
              className="flex items-center gap-2 bg-primary hover:bg-primary-container disabled:opacity-60 text-white text-xs font-semibold px-4 py-2 rounded-xl transition-colors"
            >
              {syncing ? (
                <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
              ) : (
                <span>↻</span>
              )}
              Sync Now
            </button>

            {/* Last sync time */}
            <span className="text-xs text-outline">
              Last synced {relativeTime(lastSyncAt)}
              {dataThrough && (
                <> · Google data up to {new Date(`${dataThrough}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })} (Google reports a few days late)</>
              )}
            </span>
          </div>
        </div>

        {/* Metrics row — every metric we fetch from Google */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 mb-8">
          {[
            { label: 'Profile Interactions', icon: '⚡', value: summary?.totalInteractions ?? 0, change: changes?.interactions },
            { label: 'Total Views', icon: '👁', value: summary?.totalViews ?? 0, change: changes?.views },
            { label: 'Search Views', icon: '🔍', value: summary?.totalSearchViews ?? 0, change: changes?.searchViews },
            { label: 'Maps Views', icon: '📍', value: summary?.totalMapsViews ?? 0, change: changes?.mapsViews },
            { label: 'Call Clicks', icon: '📞', value: summary?.totalCallClicks ?? 0, change: changes?.callClicks },
            { label: 'Website Clicks', icon: '🌐', value: summary?.totalWebsiteClicks ?? 0, change: changes?.websiteClicks },
            { label: 'Directions', icon: '🗺', value: summary?.totalDirectionRequests ?? 0, change: changes?.directionRequests },
            { label: 'Messages', icon: '💬', value: summary?.totalConversations ?? 0, change: changes?.conversations },
            ...(available?.bookings ? [{ label: 'Bookings', icon: '📅', value: summary?.totalBookings ?? 0, change: changes?.bookings }] : []),
            ...(available?.foodOrders ? [{ label: 'Food Orders', icon: '🛍', value: summary?.totalFoodOrders ?? 0, change: changes?.foodOrders }] : []),
            ...(available?.menuClicks ? [{ label: 'Menu Clicks', icon: '📖', value: summary?.totalMenuClicks ?? 0, change: changes?.menuClicks }] : []),
          ].map((card) => (
            <div
              key={card.label}
              className="bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-4 hover:card-shadow transition-all"
            >
              <div className="flex items-center justify-between mb-3">
                <span className="text-2xl">{card.icon}</span>
                <ChangeBadge value={card.change} />
              </div>
              <p className="text-xs font-medium text-on-surface-variant mb-1">{card.label}</p>
              <p className="text-2xl font-bold text-on-surface">
                {card.value.toLocaleString()}
              </p>
            </div>
          ))}
        </div>

        {/* How people found you — Google's platform and device split */}
        {viewBreakdown && breakdownTotal > 0 && (
          <div className="bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6 mb-6">
            <h2 className="text-base font-semibold text-on-surface mb-1">How people found you</h2>
            <p className="text-xs text-outline mb-5">
              Profile views by where and on what device{viewBreakdown.daysCounted < timeSeries.length ? ` · based on ${viewBreakdown.daysCounted} of ${timeSeries.length} days` : ''}
            </p>
            <div className="space-y-3">
              {[
                { label: 'Google Search – mobile', value: viewBreakdown.searchMobile, color: '#0a8a3e' },
                { label: 'Google Maps – mobile', value: viewBreakdown.mapsMobile, color: '#2563a8' },
                { label: 'Google Search – desktop', value: viewBreakdown.searchDesktop, color: '#c2760a' },
                { label: 'Google Maps – desktop', value: viewBreakdown.mapsDesktop, color: '#7c3aed' },
              ].map((row) => {
                const pct = Math.round((row.value / breakdownTotal) * 100);
                return (
                  <div key={row.label}>
                    <div className="flex items-center justify-between text-sm mb-1">
                      <span className="text-on-surface">{row.label}</span>
                      <span className="text-on-surface-variant tabular-nums">{row.value.toLocaleString()} · {pct}%</span>
                    </div>
                    <div className="h-2 rounded-full bg-surface-container overflow-hidden">
                      <div className="h-full rounded-full" style={{ width: `${pct}%`, background: row.color }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Charts row */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
          {/* Performance over time — 2/3 width */}
          <div className="lg:col-span-2 bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6">
            <h3 className="font-bold text-on-surface mb-6">Performance Over Time</h3>
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 400, height: 256 }}>
                <LineChart data={timeSeries}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e0e3e5" />
                  <XAxis
                    dataKey="date"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fontSize: 11, fill: '#737781' }}
                    dy={8}
                    tickFormatter={(v) => v.slice(5)} // "MM-DD"
                  />
                  <YAxis axisLine={false} tickLine={false} tick={{ fontSize: 11, fill: '#737781' }} dx={-8} />
                  <Tooltip
                    contentStyle={{
                      borderRadius: '12px',
                      border: 'none',
                      boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)',
                      fontSize: '12px',
                    }}
                  />
                  <Line type="monotone" dataKey="views" name="Views" stroke="#0a8a3e" strokeWidth={2.5} dot={false} activeDot={{ r: 5 }} />
                  <Line type="monotone" dataKey="callClicks" name="Call Clicks" stroke="#2563a8" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
                  <Line type="monotone" dataKey="websiteClicks" name="Website Clicks" stroke="#c2760a" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
                  <Line type="monotone" dataKey="directionRequests" name="Directions" stroke="#7c3aed" strokeWidth={2} dot={false} activeDot={{ r: 4 }} />
                </LineChart>
              </ResponsiveContainer>
            </div>
            {/* Legend */}
            <div className="flex flex-wrap gap-4 mt-4">
              {[
                { color: '#0a8a3e', label: 'Views' },
                { color: '#2563a8', label: 'Call Clicks' },
                { color: '#c2760a', label: 'Website Clicks' },
                { color: '#7c3aed', label: 'Directions' },
              ].map((l) => (
                <div key={l.label} className="flex items-center gap-1.5 text-xs text-on-surface-variant">
                  <span className="w-3 h-0.5 inline-block rounded" style={{ backgroundColor: l.color }} />
                  {l.label}
                </div>
              ))}
            </div>
          </div>

          {/* Search visibility — 1/3 width */}
          <div className="bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6">
            <h3 className="font-bold text-on-surface mb-6">Search Visibility</h3>

            <div className="space-y-4 mb-6">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-2xl font-bold text-on-surface">
                    {(searchData?.totalSearchImpressions ?? 0).toLocaleString()}
                  </p>
                  <p className="text-xs font-semibold text-on-surface-variant mt-0.5">Search Impressions</p>
                  <p className="text-xs text-outline">Times you appeared for a search term</p>
                </div>
                <div>
                  <p className="text-2xl font-bold text-on-surface">
                    {targetSearches > 0 ? targetSearches.toLocaleString('en-IN') : '—'}
                  </p>
                  <p className="text-xs font-semibold text-on-surface-variant mt-0.5">Monthly Searches</p>
                  <p className="text-xs text-outline">Google searches for your keywords (measured)</p>
                </div>
              </div>
              <div>
                <p className="text-2xl font-bold text-on-surface">
                  {(searchData?.uniqueKeywords ?? 0).toLocaleString()}
                </p>
                <p className="text-xs font-semibold text-on-surface-variant mt-0.5">Unique Keywords</p>
                <p className="text-xs text-outline">Distinct terms that surfaced your profile</p>
              </div>
            </div>

            <p className="text-[10px] text-outline mt-4">
              {searchData?.keywordMonth ? `Search terms for ${searchData.keywordMonth} — ` : ''}
              Google provides keyword data monthly.
            </p>
          </div>
        </div>

        {/* Keywords table */}
        <div className="bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6">
          <h3 className="font-bold text-on-surface mb-1">
            Top Keywords Bringing You Impressions
          </h3>
          <p className="text-xs text-outline mb-6">{searchData?.keywordMonth ?? 'This month'}</p>

          {!searchData?.topKeywords?.length ? (
            <div className="text-center py-10 text-outline">
              <p className="text-sm font-medium mb-1">Keyword data updates monthly.</p>
              <p className="text-xs">Check back after your first full month of data.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-outline-variant">
                    <th className="text-left text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4 w-10">#</th>
                    <th className="text-left text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4">Keyword</th>
                    <th className="text-right text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4 w-28">Impressions</th>
                    <th className="text-right text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4 w-32">Searches/mo</th>
                    <th className="text-left text-xs font-semibold text-outline uppercase tracking-wider pb-3 w-40">Share</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {searchData.topKeywords.map((kw, i) => {
                    const maxImpressions = searchData.topKeywords[0]?.impressions ?? 1;
                    const pct = Math.round((kw.impressions / maxImpressions) * 100);
                    const measured = kwData?.rows.find(
                      (c) => c.keyword.toLowerCase() === kw.keyword.toLowerCase()
                    );
                    return (
                      <tr key={kw.keyword} className="hover:bg-surface/50 transition-colors">
                        <td className="py-3 pr-4 text-outline font-medium">{i + 1}</td>
                        <td className="py-3 pr-4 font-medium text-on-surface">{kw.keyword}</td>
                        <td className="py-3 pr-4 text-right font-semibold text-on-surface">
                          {kw.impressions.toLocaleString()}
                        </td>
                        <td className="py-3 pr-4 text-right text-on-surface-variant">
                          {measured ? measured.volumeText : '—'}
                        </td>
                        <td className="py-3">
                          <div className="w-full h-1.5 bg-surface-container rounded-full overflow-hidden">
                            <div
                              className="h-full bg-primary rounded-full"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* This month vs last month */}
        {monthComparison && (
          <div className="mt-6 bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6">
            <div className="flex items-baseline justify-between flex-wrap gap-2 mb-1">
              <h3 className="font-bold text-on-surface">This Month vs Last Month</h3>
              <p className="text-xs text-outline">
                {monthComparison.daysCompared
                  ? `Days 1–${monthComparison.daysCompared}: ${monthComparison.thisMonthLabel} vs ${monthComparison.lastMonthLabel}`
                  : `${monthComparison.thisMonthLabel} (${monthComparison.thisMonthDaysCounted}d so far) vs ${monthComparison.lastMonthLabel}`}
              </p>
            </div>
            <p className="text-xs text-outline mb-5">
              Same days of each month, up to the last day Google has reported, so the two columns are a fair match.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-outline-variant">
                    <th className="text-left text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4">Metric</th>
                    <th className="text-right text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4">{monthComparison.lastMonthLabel.split(' ')[0]}</th>
                    <th className="text-right text-xs font-semibold text-outline uppercase tracking-wider pb-3 pr-4">{monthComparison.thisMonthLabel.split(' ')[0]}</th>
                    <th className="text-right text-xs font-semibold text-outline uppercase tracking-wider pb-3 w-24">Change</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant">
                  {monthComparison.metrics.map((m) => (
                    <tr key={m.key} className="hover:bg-surface/50 transition-colors">
                      <td className="py-3 pr-4 font-medium text-on-surface">{m.label}</td>
                      <td className="py-3 pr-4 text-right text-on-surface-variant">{m.previous.toLocaleString()}</td>
                      <td className="py-3 pr-4 text-right font-semibold text-on-surface">{m.current.toLocaleString()}</td>
                      <td className="py-3 text-right"><ChangeBadge value={m.change} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Keywords competitors rank for and you don't (measured in the monthly report) */}
        <div className="mt-6 bg-surface-container-lowest rounded-xl border border-outline-variant card-shadow p-6">
          <div className="flex items-baseline justify-between flex-wrap gap-2 mb-1">
            <h3 className="font-bold text-on-surface">Keywords to Grow Your Business</h3>
            <a href="/dashboard/seo-plan" className="text-xs font-semibold text-primary hover:text-primary-container">
              All keywords →
            </a>
          </div>
          <p className="text-xs text-outline mb-5">
            Searches where a competitor ranks and you don&apos;t yet — with Google&apos;s monthly search count.
          </p>
          {!kwData?.gaps?.length ? (
            <div className="text-center py-10 text-outline">
              <p className="text-sm font-medium mb-1">No gaps found yet.</p>
              <p className="text-xs">Your monthly report researches these automatically.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {kwData.gaps.slice(0, 8).map((g) => (
                <div key={g.keyword} className="rounded-xl border border-outline-variant p-4 hover:bg-surface/50 transition-colors">
                  <div className="flex items-start justify-between gap-3 mb-1">
                    <p className="font-semibold text-on-surface text-sm">{g.keyword}</p>
                    <span className="shrink-0 text-[11px] font-bold text-on-secondary-container bg-secondary-container/40 px-2 py-0.5 rounded-full">
                      {g.volumeText}
                    </span>
                  </div>
                  <p className="text-xs text-on-surface-variant leading-relaxed">
                    {g.competitor}{g.competitorRank != null ? ` is #${g.competitorRank} on Google Maps` : '’s website ranks for this'}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Reconnect warning — only shown if token is known to be revoked */}
        {data.connected === false && (
          <div className="mt-6 bg-error-container border border-error-container rounded-2xl p-6 flex items-start gap-4">
            <span className="text-2xl">⚠️</span>
            <div>
              <p className="font-semibold text-on-error-container mb-1">
                Your Google connection needs to be refreshed.
              </p>
              <p className="text-sm text-on-error-container mb-3">
                Google access tokens expire periodically for security. Your historical data
                is safe — just reconnect to resume syncing.
              </p>
              <a
                href="/api/auth/google"
                className="inline-flex items-center gap-2 bg-error hover:bg-error text-white text-sm font-semibold px-5 py-2.5 rounded-xl transition-colors"
              >
                Reconnect Google Account →
              </a>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
