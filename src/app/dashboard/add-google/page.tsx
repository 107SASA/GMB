'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useBusiness } from '@/context/BusinessContext';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { showsGbp } from '@/lib/wa/products';

const FREE = [
  'Free report on how your business shows up on Google',
  'Free CRM for your leads and customers',
  'Visiting-card scanner',
];
const PAID = [
  'Google Business Profile optimisation and SEO plan',
  'Review management with AI replies',
  'AI posts and content for your profile',
];

/**
 * A WhatsApp-only workspace adds the Google Business tools: free tools and
 * the free report right away; the GBP plan is bought from Billing after.
 */
export default function AddGooglePage() {
  const router = useRouter();
  const { activeBusiness, refreshBusinesses } = useBusiness();
  const { isOwner, isSuperAdmin } = useCurrentUserRole();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const has = showsGbp(activeBusiness);

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/business/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ add: 'gbp' }),
      });
      const json = await res.json();
      if (!json.success) {
        setError(json.error || 'Could not add the Google tools.');
        setBusy(false);
        return;
      }
      await refreshBusinesses();
      router.push('/dashboard/audit');
    } catch {
      setError('Network error — please try again.');
      setBusy(false);
    }
  };

  const list = (items: string[]) => (
    <ul className="mt-2 space-y-2 text-left text-sm text-on-surface">
      {items.map((f) => (
        <li key={f} className="flex items-start gap-2">
          <MaterialIcon name="check_circle" size={18} className="mt-0.5 text-primary" />
          <span>{f}</span>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="mx-auto mt-10 max-w-lg rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 card-shadow">
      <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-primary-fixed">
        <MaterialIcon name="location_on" className="text-primary" />
      </div>
      <h1 className="text-center text-xl font-bold text-on-surface">Google Business tools</h1>
      <p className="mt-2 text-center text-sm text-on-surface-variant">
        Get more customers from Google. Add the tools to your dashboard — your WhatsApp Marketing stays exactly as it is.
      </p>

      <p className="mt-6 text-xs font-semibold uppercase tracking-wide text-on-surface-variant">Free, right away</p>
      {list(FREE)}
      <p className="mt-5 text-xs font-semibold uppercase tracking-wide text-on-surface-variant">With the Google Business plan</p>
      {list(PAID)}

      {has ? (
        <button
          type="button"
          onClick={() => router.push('/dashboard/audit')}
          className="mt-6 w-full rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary"
        >
          Already added — open your Google report
        </button>
      ) : isOwner || isSuperAdmin ? (
        <button
          type="button"
          onClick={add}
          disabled={busy}
          className="mt-6 w-full rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary disabled:opacity-60"
        >
          {busy ? 'Adding…' : 'Add Google Business tools — free'}
        </button>
      ) : (
        <p className="mt-6 text-center text-sm text-on-surface-variant">Ask the workspace owner to add the Google tools.</p>
      )}
      {error && <p className="mt-4 rounded-lg bg-error-container px-3 py-2 text-sm text-on-error-container">{error}</p>}
      <p className="mt-4 text-center text-xs text-on-surface-variant">Subscribe to the Google Business plan later from Billing, only if you want it.</p>
    </div>
  );
}
