'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Check, Copy, Gift, Share2, Sparkles } from 'lucide-react';

interface HistoryRow {
  id: string;
  kind: 'referral' | 'admin' | 'used';
  status: 'pending' | 'earned' | 'void';
  months: number;
  referredName: string | null;
  joinedAt: string | null;
  earnedAt: string | null;
  reason: string | null;
  businessName: string | null;
  accessUntil: string | null;
  startedBy: 'owner' | 'admin' | 'checkout' | 'auto' | null;
  waitingForAutopay?: boolean;
  createdAt: string;
}

interface Workspace {
  businessId: string;
  name: string;
  paying: boolean;
  creditAccessUntil: string | null;
  autopayStartsAt: string | null;
}

interface Summary {
  code: string;
  linkPath: string;
  balanceMonths: number;
  joined: number;
  paid: number;
  history: HistoryRow[];
  workspace: Workspace | null;
}

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

const monthsLabel = (n: number) => `${n} ${Math.abs(n) === 1 ? 'month' : 'months'}`;

/**
 * Dashboard → Refer & Earn (owner only). Share your link; when a business you
 * referred makes its first payment you get 1 month of free credit.
 * Rules: src/lib/referralCredits.ts.
 */
export default function ReferPage() {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState<'link' | 'code' | null>(null);
  const [origin, setOrigin] = useState('');

  const load = () =>
    fetch('/api/referral')
      .then((r) => r.json())
      .then((j) => {
        if (!j.success) throw new Error(j.error);
        setData(j);
      })
      .catch((e) => setError(e?.message || 'Could not load Refer & Earn. Please try again.'));

  useEffect(() => {
    setOrigin(window.location.origin);
    load();
  }, []);

  const link = data ? `${origin}${data.linkPath}?to=/free-report` : '';
  const shareText = data
    ? `I use Growwmatics AI to get more Google reviews and rank higher on Google Maps. Get your free business report here: ${link}`
    : '';

  const copy = async (what: 'link' | 'code') => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(what === 'link' ? link : data.code);
      setCopied(what);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      /* clipboard blocked — the text is visible to copy by hand */
    }
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div>
        <h1 className="font-heading text-2xl font-bold text-on-surface mb-1">Refer &amp; Earn</h1>
        <p className="text-sm text-on-surface-variant">
          Share your link with other business owners. When a business you referred subscribes, you get{' '}
          <strong>1 month free credit</strong>.
        </p>
      </div>

      {error && <p className="text-sm text-error">{error}</p>}
      {!data && !error && <p className="text-sm text-on-surface-variant">Loading…</p>}

      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-1 bg-primary-fixed border border-primary-fixed-dim rounded-2xl p-5">
              <div className="flex items-center gap-2 text-primary mb-2">
                <Gift className="w-5 h-5" />
                <span className="text-xs font-semibold uppercase tracking-wide">Your free credit</span>
              </div>
              <p className="text-3xl font-bold text-on-surface">{monthsLabel(data.balanceMonths)}</p>
            </div>
            <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5">
              <p className="text-xs font-semibold text-on-surface-variant uppercase tracking-wide mb-2">Joined with your link</p>
              <p className="text-3xl font-bold text-on-surface">{data.joined}</p>
            </div>
            <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5">
              <p className="text-xs font-semibold text-on-surface-variant uppercase tracking-wide mb-2">Subscribed</p>
              <p className="text-3xl font-bold text-on-surface">{data.paid}</p>
            </div>
          </div>

          {data.workspace && (
            <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex gap-3">
                <Sparkles className="w-5 h-5 text-primary shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-bold text-on-surface">{data.workspace.name}</p>
                  <p className="text-sm text-on-surface-variant">
                    {data.workspace.autopayStartsAt
                      ? `Free until ${fmt(data.workspace.autopayStartsAt)}, then your plan starts with the autopay you set up.${data.balanceMonths > 0 ? ' Your credit stays saved.' : ''}`
                      : data.workspace.creditAccessUntil
                        ? `Free month active — everything is unlocked until ${fmt(data.workspace.creditAccessUntil)}.${data.balanceMonths > 0 ? ' Subscribe and your credit is added after it.' : ''}`
                        : data.workspace.paying
                          ? 'You are on a paid plan. Your credit is saved — if your plan ends without renewing, it opens free months automatically.'
                          : data.balanceMonths > 0
                            ? 'Use your credit when you subscribe: set up autopay now, nothing is charged until your free months end.'
                            : 'Earn credit by referring businesses, then use it for free months when you subscribe.'}
                  </p>
                </div>
              </div>
              {!data.workspace.paying && (data.balanceMonths > 0 || data.workspace.creditAccessUntil) && (
                <Link
                  href="/checkout?return=/dashboard/refer"
                  className="shrink-0 px-5 py-2.5 bg-primary hover:bg-primary/90 text-white rounded-xl font-semibold text-sm text-center"
                >
                  {data.balanceMonths > 0 ? `Use my ${monthsLabel(data.balanceMonths)} free` : 'Subscribe'}
                </Link>
              )}
            </div>
          )}

          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5 space-y-4">
            <h2 className="text-base font-bold text-on-surface">Your referral link</h2>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                readOnly
                value={link}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 min-w-0 border border-outline-variant rounded-xl px-4 py-2.5 text-sm bg-surface"
              />
              <button
                onClick={() => copy('link')}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-primary hover:bg-primary/90 text-white rounded-xl font-semibold text-sm"
              >
                {copied === 'link' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copied === 'link' ? 'Copied' : 'Copy link'}
              </button>
              <a
                href={`https://wa.me/?text=${encodeURIComponent(shareText)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 border border-outline-variant hover:bg-surface rounded-xl font-semibold text-sm text-on-surface"
              >
                <Share2 className="w-4 h-4" />
                Share on WhatsApp
              </a>
            </div>
            <p className="text-sm text-on-surface-variant">
              Your code:{' '}
              <button onClick={() => copy('code')} className="font-mono font-bold text-on-surface hover:text-primary">
                {data.code}
              </button>
              {copied === 'code' && <span className="ml-2 text-xs text-primary">Copied</span>}
            </p>
          </div>

          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5">
            <h2 className="text-base font-bold text-on-surface mb-3">History</h2>
            {data.history.length === 0 ? (
              <p className="text-sm text-on-surface-variant">No referrals yet. Share your link to get started.</p>
            ) : (
              <ul className="divide-y divide-outline-variant">
                {data.history.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-on-surface truncate">
                        {r.kind === 'used'
                          ? `Used for ${r.businessName || 'your workspace'}`
                          : r.kind === 'admin'
                            ? (r.months > 0 ? 'Added by Growwmatics team' : 'Adjusted by Growwmatics team')
                            : r.referredName}
                      </p>
                      <p className="text-xs text-on-surface-variant">
                        {r.kind === 'used'
                          ? r.waitingForAutopay
                            ? `${fmt(r.createdAt)} · held while you finish setting up autopay`
                            : `${fmt(r.createdAt)} · free until ${fmt(r.accessUntil)}${
                                r.startedBy === 'admin'
                                  ? ' · started by Growwmatics team'
                                  : r.startedBy === 'checkout'
                                    ? ' · then your plan starts'
                                    : r.startedBy === 'auto'
                                      ? ' · opened when your plan ended'
                                      : ''
                              }`
                          : r.kind === 'admin'
                          ? [fmt(r.createdAt), r.reason].filter(Boolean).join(' · ')
                          : r.status === 'earned'
                            ? `Subscribed · ${fmt(r.earnedAt)}`
                            : `Joined ${fmt(r.joinedAt)} · credit unlocks when they subscribe`}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 text-sm font-bold px-3 py-1 rounded-full ${
                        r.status === 'pending' && !r.waitingForAutopay
                          ? 'bg-surface text-on-surface-variant'
                          : r.months > 0
                            ? 'bg-secondary-container/40 text-on-secondary-container'
                            : 'bg-error-container text-on-error-container'
                      }`}
                    >
                      {r.status === 'pending' && !r.waitingForAutopay ? 'Pending' : `${r.months > 0 ? '+' : ''}${monthsLabel(r.months)}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
