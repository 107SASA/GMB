'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Navbar } from '@/components/layout/Navbar';
import { Footer } from '@/components/layout/Footer';
import {
  MODULE_LABELS,
  usePublicPlan,
} from '@/components/billing/useRazorpayCheckout';
import { DurationPicker, pickDuration, getPreferredCycle, setPreferredCycle } from '@/components/billing/DurationPicker';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { BookDemoButton } from '@/components/shared/BookDemoButton';
import { BRAND_ATTRIBUTION } from '@/lib/companyInfo';
import { WaPricingCard } from '@/components/wa/WaPricingCard';

const TRUST_POINTS = [
  'One plan, no tiers to compare',
  'Includes both the web dashboard and mobile app',
  'Cancel anytime from your dashboard',
  'Setup in one call — no technical work on your end',
] as const;

const WA_POINTS = [
  'Works alone — no Google Business plan needed',
  'CRM included for your WhatsApp leads',
  'Add the Google Business tools any time, free report included',
] as const;

export default function PricingPage() {
  const router = useRouter();
  const { plan, loading } = usePublicPlan();
  const [cycle, setCycle] = useState(() => getPreferredCycle() ?? 'yearly');

  const selected = pickDuration(plan?.durations, cycle);
  const price = selected?.priceInr ?? plan?.priceInr;
  const cycleLabel = selected?.label ?? plan?.billingCycle ?? 'month';
  // Live from the billing policy: the free trial and the yearly price after it.
  const trialOffer = plan?.trialOffer && plan.trialOffer.cycle === (selected?.cycle ?? cycle) ? plan.trialOffer : null;
  const features = plan?.features?.length ? plan.features : (plan?.modules ?? []).map((m) => MODULE_LABELS[m] ?? m);

  return (
    <main className="theme-marketing min-h-screen bg-(--mkt-surface) selection:bg-primary-fixed">
      <Navbar />

      <section className="relative pt-28 sm:pt-32 md:pt-40 pb-20 sm:pb-28 px-4 sm:px-6 md:px-12">
        {/* Phones: heading → plan card → trust points (the card used to come
            before the page heading). lg+: copy left, sticky card right. */}
        <div className="max-w-[1280px] mx-auto grid grid-cols-1 lg:grid-cols-12 lg:grid-rows-[auto_1fr] gap-8 lg:gap-x-16 lg:gap-y-0 items-start">
          {/* Left: heading */}
          <div className="lg:col-span-6 lg:row-start-1 lg:pt-6">
            <p className="mkt-label text-[#006e2c] mb-2">Pricing</p>
            <h1 className="font-mkt-display text-4xl sm:text-5xl font-semibold text-[#101613] tracking-tight mb-4">
              Simple pricing
            </h1>
            <p className="text-[#3d4a3d] text-base sm:text-lg leading-relaxed lg:mb-10 max-w-md">
              One plan, everything included — dashboard and mobile app. No tiers, no add-ons to
              figure out.
            </p>
          </div>

          {/* Left (lg row 2): trust points */}
          <div className="order-last lg:order-none lg:col-span-6 lg:row-start-2">
            <ul className="flex flex-col gap-4 mb-10">
              {TRUST_POINTS.map((point) => (
                <li key={point} className="flex items-start gap-3">
                  <MaterialIcon name="check_circle" size={18} className="text-[#006e2c] shrink-0 mt-0.5" />
                  <span className="text-[#101613]">{point}</span>
                </li>
              ))}
            </ul>

            <div>
              <p className="text-sm text-[#3d4a3d] mb-3">Want a walkthrough first?</p>
              <BookDemoButton
                origin="pricing"
                className="px-7 py-3 rounded-lg border border-(--mkt-line) bg-white text-[#101613] font-semibold hover:border-[#006e2c] hover:text-[#006e2c] transition-colors"
              />
            </div>

            <p className="text-xs text-[#9aa59c] mt-10">
              Payments are processed securely by Razorpay. Cancel anytime from your dashboard billing page.
            </p>
            <p className="text-xs text-[#9aa59c] mt-1">{BRAND_ATTRIBUTION}</p>
          </div>

          {/* Right: the plan card */}
          <div className="lg:col-span-6 lg:col-start-7 lg:row-start-1 lg:row-span-2">
            <div className="lg:sticky lg:top-28">
              {loading ? (
                <div className="bg-white rounded-xl border border-(--mkt-line) shadow-sm p-8 animate-pulse h-96" />
              ) : plan ? (
                <div className="bg-white rounded-xl border-2 border-[#006e2c] shadow-lg p-5 sm:p-8 flex flex-col">
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    <h2 className="font-mkt-display text-xl font-semibold text-[#101613]">{plan.displayName}</h2>
                    <span className="mkt-label flex items-center gap-1 text-[#006e2c] bg-[#e8f8ee] border border-[#c8ebd4] px-2 py-1 rounded-md">
                      <MaterialIcon name="auto_awesome" size={12} className="text-[#006e2c]" /> All features
                    </span>
                  </div>
                  <p className="text-sm text-[#3d4a3d] mb-6">{plan.description}</p>
                  {plan.durations?.length > 1 && (
                    <DurationPicker
                      durations={plan.durations}
                      value={cycle}
                      onChange={(c) => { setCycle(c); setPreferredCycle(c); }}
                    />
                  )}
                  <div className="mb-6">
                    <span className="font-mkt-mono text-4xl font-semibold text-[#101613]">
                      ₹{(price ?? plan.priceInr).toLocaleString('en-IN')}
                    </span>
                    <span className="text-[#3d4a3d] text-sm"> / {cycleLabel}</span>
                    {trialOffer && (
                      <p className="text-xs text-[#6b7280] mt-1">
                        Eligible new customers can start with a {trialOffer.months}-month free trial
                        {trialOffer.priceInr != null && trialOffer.priceInr !== price
                          ? `, then ₹${trialOffer.priceInr.toLocaleString('en-IN')} / ${cycleLabel}`
                          : ''}
                        . Prices include all features.
                      </p>
                    )}
                  </div>
                  <ul className="space-y-2.5 mb-8 flex-1">
                    {(features.length ? features : plan.modules.map((m) => MODULE_LABELS[m] ?? m)).map((f, i) => (
                      <li key={i} className="flex items-center gap-2 text-sm text-[#101613]">
                        <MaterialIcon name="check_circle" size={16} className="text-[#006e2c] shrink-0" />
                        {f}
                      </li>
                    ))}
                  </ul>
                  <button
                    onClick={() => { setPreferredCycle(cycle); router.push(`/checkout?cycle=${cycle}`); }}
                    disabled={!plan.available}
                    className="w-full py-3.5 rounded-lg font-bold text-sm transition-colors flex items-center justify-center gap-2 bg-[#006e2c] text-white hover:bg-[#005a24] disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {plan.available ? 'Subscribe now' : 'Coming soon'}
                  </button>
                </div>
              ) : (
                <div className="bg-white rounded-xl border border-(--mkt-line) shadow-sm p-8 text-center text-sm text-[#3d4a3d]">
                  Pricing is unavailable right now — please try again shortly.
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Second product: WhatsApp Marketing on the customer's own number. */}
      <section id="whatsapp" className="scroll-mt-28 pb-20 sm:pb-28 px-4 sm:px-6 md:px-12">
        <div className="max-w-[1280px] mx-auto grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-x-16 items-start">
          <div className="lg:col-span-6 lg:pt-6">
            <p className="mkt-label text-[#128C7E] mb-2">WhatsApp Marketing</p>
            <h2 className="font-mkt-display text-3xl sm:text-4xl font-semibold text-[#101613] tracking-tight mb-4">
              Sell on WhatsApp from your own number
            </h2>
            <p className="text-[#3d4a3d] text-base sm:text-lg leading-relaxed max-w-md mb-6">
              A separate plan: connect your WhatsApp Business number, chat with customers in one team
              inbox and send approved campaigns. Take it on its own or with the Google Business plan —
              same login, one dashboard.
            </p>
            <ul className="flex flex-col gap-3">
              {WA_POINTS.map((point) => (
                <li key={point} className="flex items-start gap-3">
                  <MaterialIcon name="check_circle" size={18} className="text-[#128C7E] shrink-0 mt-0.5" />
                  <span className="text-[#101613]">{point}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className="lg:col-span-6 lg:col-start-7">
            <WaPricingCard />
          </div>
        </div>
      </section>

      <Footer />
    </main>
  );
}
