'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { MaterialIcon } from '@/components/ui/MaterialIcon';

interface WaPlan {
  displayName: string;
  description: string;
  priceInr: number;
  yearlyPriceInr: number | null;
  features: string[];
  enabled: boolean;
}

/**
 * Pricing page: the WhatsApp Marketing plan (live from Superadmin → Billing →
 * WhatsApp plan). Buying happens in the dashboard (Razorpay autopay on
 * /dashboard/wa/plan): a visitor signs up for WhatsApp first, a logged-in
 * customer goes straight to the plan page.
 */
export function WaPricingCard() {
  const [plan, setPlan] = useState<WaPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [loggedIn, setLoggedIn] = useState(false);
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>('monthly');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/public/wa-plan')
      .then((r) => r.json())
      .then((j) => { if (!cancelled) setPlan(j?.plan ?? null); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false); });
    fetch('/api/auth/me')
      .then((r) => { if (!cancelled) setLoggedIn(r.ok); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  if (loading) {
    return <div className="bg-white rounded-xl border border-(--mkt-line) shadow-sm p-8 animate-pulse h-80" />;
  }
  if (!plan) return null;

  const href = loggedIn ? '/dashboard/wa/plan' : '/signup?product=whatsapp';
  const hasYearly = !!plan.yearlyPriceInr;
  const yearly = hasYearly && cycle === 'yearly';
  const price = yearly ? plan.yearlyPriceInr! : plan.priceInr;
  const saving = hasYearly ? plan.priceInr * 12 - plan.yearlyPriceInr! : 0;

  return (
    <div className="bg-white rounded-xl border-2 border-[#25D366] shadow-lg p-5 sm:p-8 flex flex-col">
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <h3 className="font-mkt-display text-xl font-semibold text-[#101613]">{plan.displayName}</h3>
        <span className="mkt-label flex items-center gap-1 text-[#0b7a3b] bg-[#e7f9ee] border border-[#bfeccf] px-2 py-1 rounded-md">
          <MaterialIcon name="chat" size={12} className="text-[#0b7a3b]" /> Your own number
        </span>
      </div>
      {plan.description && <p className="text-sm text-[#3d4a3d] mb-6">{plan.description}</p>}
      {hasYearly && (
        <div className="inline-flex self-start rounded-lg border border-(--mkt-line) bg-[#f6f8f6] p-1 mb-5 text-sm">
          {(['monthly', 'yearly'] as const).map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => {
                setCycle(c);
                // The dashboard plan page opens on the same choice (also after signing up).
                try { localStorage.setItem('waPlanCycle', c); } catch { /* private mode */ }
              }}
              className={`rounded-md px-4 py-1.5 font-semibold transition-colors ${cycle === c ? 'bg-[#128C7E] text-white' : 'text-[#3d4a3d] hover:text-[#101613]'}`}
            >
              {c === 'monthly' ? 'Monthly' : 'Yearly'}
              {c === 'yearly' && saving > 0 && (
                <span className={`ml-1.5 text-xs font-normal ${cycle === c ? 'text-white/90' : 'text-[#0b7a3b]'}`}>
                  save ₹{saving.toLocaleString('en-IN')}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
      <div className="mb-2">
        <span className="font-mkt-mono text-4xl font-semibold text-[#101613]">₹{price.toLocaleString('en-IN')}</span>
        <span className="text-[#3d4a3d] text-sm"> / {yearly ? 'year' : 'month'}</span>
      </div>
      <p className="text-xs text-[#6b7280] mb-6">
        WhatsApp&apos;s own message charges are billed by Meta directly to you, at Meta&apos;s rates.
      </p>
      <ul className="space-y-2.5 mb-8 flex-1">
        {plan.features.map((f, i) => (
          <li key={i} className="flex items-center gap-2 text-sm text-[#101613]">
            <MaterialIcon name="check_circle" size={16} className="text-[#25D366] shrink-0" />
            {f}
          </li>
        ))}
      </ul>
      {plan.enabled ? (
        <Link
          href={href}
          className="w-full py-3.5 rounded-lg font-bold text-sm transition-colors flex items-center justify-center gap-2 bg-[#128C7E] text-white hover:bg-[#0e7266]"
        >
          {loggedIn ? 'Subscribe now' : 'Get started'}
        </Link>
      ) : (
        <button
          disabled
          className="w-full py-3.5 rounded-lg font-bold text-sm flex items-center justify-center bg-[#128C7E] text-white opacity-60 cursor-not-allowed"
        >
          Coming soon
        </button>
      )}
      <p className="text-xs text-[#9aa59c] mt-3 text-center">
        {yearly ? 'Yearly' : 'Monthly'} autopay through Razorpay. Cancel anytime from your dashboard.
      </p>
    </div>
  );
}
