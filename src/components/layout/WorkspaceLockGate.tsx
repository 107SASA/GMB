'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Check, Lock, ShieldCheck, Sparkles } from 'lucide-react';
import {
  usePublicPlan,
  MODULE_LABELS,
  WORKSPACE_UNLOCKED_EVENT,
} from '@/components/billing/useRazorpayCheckout';
import { DurationPicker, pickDuration, getPreferredCycle, setPreferredCycle, computeSavings } from '@/components/billing/DurationPicker';
import { useBusiness } from '@/context/BusinessContext';
import { isWhatsAppPage, showsGbp } from '@/lib/wa/products';

/**
 * Client-side lock for unsubscribed workspaces.
 *
 * A locked workspace can still open every dashboard tab (the proxy no longer
 * redirects), but non-free tabs render BLURRED with an upgrade overlay so the
 * owner can see what each feature looks like before paying. Real data is never
 * exposed — the gated API routes still enforce requireModule() server-side.
 *
 * Free (never blurred) pages: the free audit hook, billing/upgrade to subscribe,
 * profile, the post-payment intake, and Refer & Earn (free customers can refer
 * and earn free-month credit too; staff are kept out by src/proxy.ts).
 */
const FREE_PREFIXES = [
  '/dashboard/audit',
  '/dashboard/billing',
  '/dashboard/upgrade',
  '/dashboard/profile',
  '/dashboard/onboarding',
  '/dashboard/refer',
];

function isFreePage(pathname: string): boolean {
  return FREE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** Pages open on the Free CRM tier (the WhatsApp inbox stays paid). */
const FREE_CRM_PREFIXES = ['/dashboard/crm'];
function isFreeCrmPage(pathname: string): boolean {
  return FREE_CRM_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

interface FreeCrmUsage {
  enabled: true;
  activeLeads?: number;
  maxActiveLeads?: number;
  scansUsed?: number;
  maxScansPerMonth?: number;
}

function FreeCrmBanner({ usage }: { usage: FreeCrmUsage }) {
  const leads = typeof usage.activeLeads === 'number' && typeof usage.maxActiveLeads === 'number' && usage.maxActiveLeads >= 0
    ? `${usage.activeLeads} / ${usage.maxActiveLeads} active leads`
    : null;
  const scans = typeof usage.scansUsed === 'number' && typeof usage.maxScansPerMonth === 'number' && usage.maxScansPerMonth >= 0
    ? `${usage.scansUsed} / ${usage.maxScansPerMonth} card scans this month`
    : null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-outline-variant bg-surface-container-lowest px-4 py-3 text-sm">
      <span className="font-bold text-on-surface">Free CRM</span>
      {leads && <span className="text-on-surface-variant">{leads}</span>}
      {scans && <span className="text-on-surface-variant">{scans}</span>}
      <a href="/dashboard/upgrade" className="ml-auto font-semibold text-primary hover:underline">
        Unlock Google profile tools →
      </a>
    </div>
  );
}

// Payment failure with a PARTIAL restriction (super-admin billing policy):
// only pages of the restricted paid modules are blurred. Same module split
// as the server's requireModule gates on these pages' APIs.
const PAGE_MODULES: Array<[string, string]> = [
  ['/dashboard/crm', 'sales_agent'],
  ['/dashboard/inbox', 'sales_agent'],
  ['/dashboard/whatsapp', 'sales_agent'],
  ['/dashboard/reviews', 'reputation_agent'],
  ['/dashboard/review-requests', 'reputation_agent'],
  ['/dashboard/success-stories', 'reputation_agent'],
  ['/dashboard/content', 'content_studio'],
  ['/dashboard/posts', 'content_studio'],
  ['/dashboard/scheduler', 'content_studio'],
  ['/dashboard/seo-plan', 'content_studio'],
  ['/dashboard/campaigns', 'marketing_automation'],
];
function pageModule(pathname: string): string | null {
  const hit = PAGE_MODULES.find(([p]) => pathname === p || pathname.startsWith(`${p}/`));
  return hit ? hit[1] : null;
}

export default function WorkspaceLockGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { activeBusiness } = useBusiness();
  const [locked, setLocked] = useState<boolean | null>(null);
  // null = whole workspace locked (or not locked); a list = only these modules' pages.
  const [restrictedOnly, setRestrictedOnly] = useState<string[] | null>(null);
  // Free CRM tier (unpaid workspace): the CRM pages stay open — lib/freeCrm.ts.
  const [freeCrm, setFreeCrm] = useState<FreeCrmUsage | null>(null);

  // Re-check on navigation so the gate lifts immediately after subscribing.
  useEffect(() => {
    let cancelled = false;
    fetch('/api/billing/status')
      .then((r) => r.json())
      .then((j) => {
        if (cancelled) return;
        setLocked(!!j?.workspace && !j.workspace.isActive);
        const access = j?.workspace?.access;
        const partial =
          access?.mode === 'restricted' && Array.isArray(access.restrictedModules) && access.restrictedModules.length < 4;
        setRestrictedOnly(partial ? access.restrictedModules : null);
        setFreeCrm(j?.workspace?.freeCrm?.enabled ? j.workspace.freeCrm : null);
      })
      .catch(() => { if (!cancelled) setLocked(false); });
    return () => { cancelled = true; };
  }, [pathname]);

  // Checkout can be started from the very page the user stays on after
  // paying (e.g. the dashboard home itself) — the pathname never changes, so
  // the effect above never re-fires. Drop the lock the instant the webhook
  // confirms activation, regardless of route.
  useEffect(() => {
    const onUnlocked = () => setLocked(false);
    window.addEventListener(WORKSPACE_UNLOCKED_EVENT, onUnlocked);
    return () => window.removeEventListener(WORKSPACE_UNLOCKED_EVENT, onUnlocked);
  }, []);

  // Still checking, unlocked, or on a free page → render normally (never flash a
  // blur at a paying customer).
  if (locked !== true || isFreePage(pathname)) return <>{children}</>;
  // The GBP plan lock never applies to the WhatsApp Marketing area (it has
  // its own package gate, components/wa/WaShell.tsx), nor to a WhatsApp-only
  // workspace's account pages — that customer never bought GBP.
  if (isWhatsAppPage(pathname) || (activeBusiness && !showsGbp(activeBusiness))) return <>{children}</>;
  if (freeCrm && isFreeCrmPage(pathname)) {
    return (
      <>
        <FreeCrmBanner usage={freeCrm} />
        {children}
      </>
    );
  }
  if (restrictedOnly) {
    const mod = pageModule(pathname);
    if (!mod || !restrictedOnly.includes(mod)) return <>{children}</>;
  }

  return (
    <div className="relative min-h-[70vh]">
      <div className="pointer-events-none select-none blur-[6px] opacity-60" aria-hidden>
        {children}
      </div>
      <LockOverlay />
    </div>
  );
}

function LockOverlay() {
  const router = useRouter();
  const { plan, loading } = usePublicPlan();
  const [cycle, setCycle] = useState(() => getPreferredCycle() ?? 'yearly');
  const selected = pickDuration(plan?.durations, cycle);
  const price = selected?.priceInr ?? plan?.priceInr;
  const cycleLabel = selected?.label ?? 'month';
  const savings = computeSavings(plan?.durations, selected);
  const features = plan?.features?.length ? plan.features : (plan?.modules ?? []).map((m) => MODULE_LABELS[m] ?? m);

  return (
    <div className="absolute inset-0 z-20 flex items-start justify-center px-4 pt-8 sm:pt-14">
      <div className="w-full max-w-md overflow-hidden rounded-2xl border-2 border-primary bg-surface-container-lowest card-shadow card-shadow">
        <div className="flex items-center gap-2 bg-gradient-to-r from-primary to-primary-container px-5 py-3 text-xs font-bold uppercase tracking-widest text-white">
          <Lock className="h-3.5 w-3.5" /> Locked — upgrade to unlock
        </div>

        <div className="p-6">
          <div className="mb-1 flex items-center gap-1.5 text-primary">
            <Sparkles className="h-4 w-4" />
            <span className="text-sm font-semibold">This is a paid feature</span>
          </div>
          <p className="mb-5 text-sm text-on-surface-variant">
            You&apos;re seeing a preview of this tab. Unlock the full dashboard to use it with your real data.
          </p>

          {plan && plan.durations?.length > 1 && (
            <DurationPicker
              durations={plan.durations}
              value={cycle}
              onChange={(c) => { setCycle(c); setPreferredCycle(c); }}
            />
          )}

          <div className="mb-5">
            {loading ? (
              <span className="inline-block h-9 w-32 animate-pulse rounded bg-surface-container-high" />
            ) : plan && price != null ? (
              <>
                <div className="text-3xl font-extrabold tracking-tight text-on-surface">
                  ₹{price.toLocaleString('en-IN')}
                  <span className="text-base font-medium text-on-surface-variant"> / {cycleLabel}</span>
                </div>
                <div className="mt-1 text-sm font-bold text-on-surface">{plan.displayName}</div>
                {savings != null && (
                  <div className="mt-1 text-xs font-bold text-secondary">You save ₹{savings.toLocaleString('en-IN')} vs paying monthly</div>
                )}
              </>
            ) : (
              <div className="text-sm text-on-surface-variant">Pricing unavailable right now.</div>
            )}
          </div>

          <ul className="mb-6 space-y-2.5">
            {(features.length ? features : Object.values(MODULE_LABELS)).map((f, i) => (
              <li key={i} className="flex items-start gap-2.5 text-sm text-on-surface">
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary">
                  <Check className="h-2.5 w-2.5 text-white" strokeWidth={3} />
                </span>
                {f}
              </li>
            ))}
          </ul>

          <button
            onClick={() => { setPreferredCycle(cycle); router.push(`/checkout?cycle=${cycle}`); }}
            disabled={!plan?.available}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-5 py-3.5 font-bold text-on-primary transition-all hover:bg-primary-container disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Lock className="h-4 w-4" /> Unlock full dashboard
          </button>

          <div className="mt-3 flex items-center justify-center gap-1.5 text-[11px] text-outline">
            <ShieldCheck className="h-3.5 w-3.5" />
            Secure payment via Razorpay · Cancel anytime
          </div>
        </div>
      </div>
    </div>
  );
}
