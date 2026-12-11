'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useBusiness } from '@/context/BusinessContext';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { MaterialIcon } from '@/components/ui/MaterialIcon';

interface BillingState {
  plan: { displayName: string; description: string; priceInr: number; yearlyPriceInr: number | null; features: string[]; enabled: boolean };
  canBuy: boolean;
  accessActive: boolean;
  product: {
    status: string;
    source: 'manual' | 'razorpay' | null;
    accessUntil: string | null;
    currentPeriodEnd: string | null;
    billingCycle: 'monthly' | 'yearly';
    cancelAtPeriodEnd: boolean;
    subscriptionStatus: string | null;
    checkoutPending: boolean;
  };
}

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => { open: () => void };
  }
}

function loadRazorpay(): Promise<boolean> {
  return new Promise((resolve) => {
    if (window.Razorpay) return resolve(true);
    const s = document.createElement('script');
    s.src = 'https://checkout.razorpay.com/v1/checkout.js';
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.body.appendChild(s);
  });
}

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

/**
 * WhatsApp Marketing plan: buy it (lock screen) or manage it (Plan tab).
 * Access is only ever switched on by the server (Razorpay webhook, or the
 * status check after paying) — the widget's success callback just starts polling.
 */
export default function WaPlanCard({ mode }: { mode: 'buy' | 'manage' }) {
  const { activeBusiness, refreshBusinesses } = useBusiness();
  const { isOwner, isSuperAdmin } = useCurrentUserRole();
  const [state, setState] = useState<BillingState | null>(null);
  const [busy, setBusy] = useState<'pay' | 'confirm' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>('monthly');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async (confirm = false) => {
    const res = await fetch(`/api/wa/billing${confirm ? '?confirm=1' : ''}`);
    const json = await res.json();
    if (json.success) setState(json);
    else setError(json.error || 'Could not load the plan.');
    return json;
  }, []);

  // Monthly / yearly chosen on the website's pricing card, if any.
  useEffect(() => {
    try {
      const saved = localStorage.getItem('waPlanCycle');
      if (saved === 'yearly' || saved === 'monthly') setCycle(saved);
    } catch { /* private mode */ }
  }, []);

  useEffect(() => {
    load().catch(() => setError('Could not load the plan.'));
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [load, activeBusiness?._id]);

  const waitForActivation = useCallback((attempt = 0) => {
    if (attempt > 30) {
      setBusy(null);
      setNotice('Payment received. Activation is taking a little longer — this page updates automatically within a few minutes.');
      return;
    }
    timer.current = setTimeout(async () => {
      try {
        const json = await load(true);
        if (json?.accessActive && json?.product?.source === 'razorpay') {
          setBusy(null);
          setNotice('Your WhatsApp plan is active.');
          await refreshBusinesses();
          return;
        }
      } catch { /* keep polling */ }
      waitForActivation(attempt + 1);
    }, 2000);
  }, [load, refreshBusinesses]);

  const subscribe = async () => {
    setError(null);
    setNotice(null);
    setBusy('pay');
    try {
      const res = await fetch('/api/wa/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cycle: hasYearly ? cycle : 'monthly' }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setBusy(null);
        setError(json.error || 'Could not start the payment.');
        return;
      }
      if (!(await loadRazorpay()) || !window.Razorpay) {
        setBusy(null);
        setError('Could not load the payment window. Check your connection and try again.');
        return;
      }
      const rzp = new window.Razorpay({
        key: json.checkout.key,
        subscription_id: json.checkout.subscriptionId,
        name: json.checkout.name,
        description: json.checkout.description,
        prefill: json.checkout.prefill,
        theme: { color: '#06b34c' },
        handler: () => {
          setBusy('confirm');
          waitForActivation();
        },
        modal: { ondismiss: () => setBusy((b) => (b === 'pay' ? null : b)) },
      });
      rzp.open();
    } catch {
      setBusy(null);
      setError('Network error — please try again.');
    }
  };

  const cancel = async () => {
    if (!confirm('Cancel the WhatsApp plan? You keep access until the end of the period you paid for, then the WhatsApp tabs lock.')) return;
    setBusy('cancel');
    setError(null);
    try {
      const res = await fetch('/api/wa/billing/cancel', { method: 'POST' });
      const json = await res.json();
      if (!json.success) setError(json.error || 'Could not cancel.');
      else {
        setNotice('Cancelled. Your plan stays active until the end of the paid period.');
        await load();
      }
    } finally {
      setBusy(null);
    }
  };

  if (!state) {
    return <div className="py-10 text-center text-sm text-on-surface-variant">{error || 'Loading plan…'}</div>;
  }

  const { plan, product } = state;
  const canPay = isOwner || isSuperAdmin;
  const paid = product.source === 'razorpay' && state.accessActive;
  const hasYearly = !!plan.yearlyPriceInr;
  const chosen = hasYearly && cycle === 'yearly' ? 'yearly' : 'monthly';
  const chosenPrice = chosen === 'yearly' ? plan.yearlyPriceInr! : plan.priceInr;
  const per = chosen === 'yearly' ? 'year' : 'month';
  const yearlySaving = hasYearly ? plan.priceInr * 12 - plan.yearlyPriceInr! : 0;
  const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

  const metaNote = (
    <p className="mt-4 rounded-lg bg-surface-container px-3 py-2 text-xs text-on-surface-variant">
      WhatsApp’s own message charges (campaigns and template messages) are billed by Meta directly to the card you add in
      WhatsApp Manager. Replies within 24 hours of a customer’s message are free.
    </p>
  );

  const cyclePicker = hasYearly ? (
    <div className="mx-auto mt-4 inline-flex rounded-full border border-outline-variant bg-surface-container p-1 text-sm">
      {(['monthly', 'yearly'] as const).map((c) => (
        <button
          key={c}
          type="button"
          onClick={() => setCycle(c)}
          className={`rounded-full px-4 py-1.5 font-semibold transition-colors ${chosen === c ? 'bg-primary text-on-primary' : 'text-on-surface-variant'}`}
        >
          {c === 'monthly' ? 'Monthly' : 'Yearly'}
          {c === 'yearly' && yearlySaving > 0 && <span className="ml-1 text-xs font-normal">(save {rupees(yearlySaving)})</span>}
        </button>
      ))}
    </div>
  ) : null;

  const priceBlock = (
    <>
      {cyclePicker && <div className="text-center">{cyclePicker}</div>}
      <div className="mt-4 flex items-end justify-center gap-1">
        <span className="text-3xl font-bold text-on-surface">{rupees(chosenPrice)}</span>
        <span className="pb-1 text-sm text-on-surface-variant">/ {per}</span>
      </div>
    </>
  );

  const features = (
    <ul className="mt-4 space-y-2 text-left text-sm text-on-surface">
      {plan.features.map((f) => (
        <li key={f} className="flex items-start gap-2">
          <MaterialIcon name="check_circle" size={18} className="mt-0.5 text-primary" />
          <span>{f}</span>
        </li>
      ))}
    </ul>
  );

  const messages = (
    <>
      {error && <p className="mt-4 rounded-lg bg-error-container px-3 py-2 text-sm text-on-error-container">{error}</p>}
      {notice && <p className="mt-4 rounded-lg bg-primary-fixed px-3 py-2 text-sm text-on-primary-fixed">{notice}</p>}
    </>
  );

  const buyButton = state.canBuy ? (
    canPay ? (
      <button
        type="button"
        onClick={subscribe}
        disabled={!!busy}
        className="mt-6 inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary disabled:opacity-60"
      >
        {busy === 'pay' ? 'Opening payment…' : busy === 'confirm' ? 'Confirming payment…' : `Subscribe — ${rupees(chosenPrice)} / ${per}`}
      </button>
    ) : (
      <p className="mt-6 text-sm text-on-surface-variant">Ask the workspace owner to subscribe.</p>
    )
  ) : (
    <a href="/contact" className="mt-6 inline-flex w-full items-center justify-center rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary">
      Talk to us to activate
    </a>
  );

  if (mode === 'buy') {
    return (
      <div className="mx-auto mt-10 max-w-lg rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 text-center card-shadow">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-primary-fixed">
          <MaterialIcon name="chat" className="text-primary" />
        </div>
        <h1 className="text-xl font-bold text-on-surface">{plan.displayName}</h1>
        <p className="mt-2 text-sm text-on-surface-variant">{plan.description}</p>
        {priceBlock}
        {features}
        {buyButton}
        <p className="mt-3 text-xs text-on-surface-variant">Renews {chosen === 'yearly' ? 'every year' : 'monthly'} by autopay. Cancel anytime from the Plan tab.</p>
        {messages}
        {metaNote}
      </div>
    );
  }

  // manage
  return (
    <div className="max-w-2xl rounded-2xl border border-outline-variant bg-surface-container-lowest p-6 card-shadow">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">Your plan</p>
          <h2 className="mt-1 text-xl font-bold text-on-surface">{plan.displayName}</h2>
        </div>
        <span className="rounded-full bg-primary-fixed px-3 py-1 text-xs font-semibold text-on-primary-fixed">
          {product.status === 'trial' ? 'Trial' : product.cancelAtPeriodEnd ? 'Cancels at period end' : product.status === 'past_due' ? 'Payment due' : 'Active'}
        </span>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-surface-container px-4 py-3">
          <p className="text-xs text-on-surface-variant">Price</p>
          <p className="text-sm font-semibold text-on-surface">
            {paid
              ? product.billingCycle === 'yearly'
                ? `${plan.yearlyPriceInr ? rupees(plan.yearlyPriceInr) : 'Yearly plan'} / year`
                : `${rupees(plan.priceInr)} / month`
              : product.source === 'manual' ? 'Activated by Growwmatics' : '—'}
          </p>
        </div>
        <div className="rounded-xl bg-surface-container px-4 py-3">
          <p className="text-xs text-on-surface-variant">
            {paid ? (product.cancelAtPeriodEnd ? 'Access ends' : 'Next payment') : 'Access until'}
          </p>
          <p className="text-sm font-semibold text-on-surface">
            {paid ? fmt(product.currentPeriodEnd) : product.accessUntil ? fmt(product.accessUntil) : 'No end date'}
          </p>
        </div>
      </div>

      {product.status === 'past_due' && (
        <p className="mt-4 rounded-lg bg-error-container px-3 py-2 text-sm text-on-error-container">
          The last renewal payment didn’t go through. Razorpay will retry automatically — please make sure your payment method has funds.
        </p>
      )}

      {paid && !product.cancelAtPeriodEnd && canPay && (
        <button type="button" onClick={cancel} disabled={!!busy} className="mt-5 text-sm font-semibold text-error disabled:opacity-60">
          {busy === 'cancel' ? 'Cancelling…' : 'Cancel plan'}
        </button>
      )}

      {/* Manual trial or a cancelled plan: offer the paid plan. */}
      {(!paid || product.cancelAtPeriodEnd) && state.canBuy && (
        <div className="mt-5 border-t border-outline-variant pt-5">
          <p className="text-sm text-on-surface">
            {product.status === 'trial' ? 'Keep WhatsApp Marketing after your trial:' : 'Subscribe to keep WhatsApp Marketing active:'}
          </p>
          {priceBlock}
          {buyButton}
        </div>
      )}

      {messages}
      {metaNote}
    </div>
  );
}
