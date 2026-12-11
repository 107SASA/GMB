'use client';

import { useEffect, useState } from 'react';
import { Loader2, MessageCircle } from 'lucide-react';

interface Plan {
  displayName: string;
  description: string;
  priceInr: number;
  features: string[];
  enabled: boolean;
}

/** Super admin: the WhatsApp Marketing package's monthly plan. */
export function WaPlanEditor() {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [features, setFeatures] = useState('');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    fetch('/api/admin/wa-plan')
      .then((r) => r.json())
      .then((j) => {
        if (!j.success) return setMsg({ ok: false, text: j.error || 'Could not load' });
        setPlan(j.plan);
        setFeatures(j.plan.features.join('\n'));
      })
      .catch(() => setMsg({ ok: false, text: 'Could not load' }));
  }, []);

  if (!plan) return <p className="text-sm text-outline">{msg?.text || 'Loading…'}</p>;

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const res = await fetch('/api/admin/wa-plan', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...plan, features: features.split('\n').map((f) => f.trim()).filter(Boolean) }),
      });
      const j = await res.json();
      if (!j.success) setMsg({ ok: false, text: j.error || 'Could not save' });
      else {
        setPlan(j.plan);
        setFeatures(j.plan.features.join('\n'));
        setMsg({ ok: true, text: 'Saved. New checkouts use this price; existing subscribers keep the price they signed up at.' });
      }
    } finally {
      setSaving(false);
    }
  };

  const input = 'w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm';

  return (
    <div className="max-w-2xl space-y-4 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
      <div className="flex items-center gap-2">
        <MessageCircle className="h-5 w-5 text-primary" />
        <h2 className="text-base font-bold text-on-surface">WhatsApp Marketing plan</h2>
      </div>
      <p className="text-sm text-on-surface-variant">
        Monthly subscription for the WhatsApp package, paid by Razorpay autopay. Separate from the GBP plan. Meta’s message
        charges are not included — customers pay Meta directly.
      </p>

      <label className="flex items-center gap-2 text-sm font-semibold text-on-surface">
        <input type="checkbox" checked={plan.enabled} onChange={(e) => setPlan({ ...plan, enabled: e.target.checked })} />
        On sale (customers can subscribe from the WhatsApp screen)
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm">
          <span className="mb-1 block font-medium text-on-surface">Plan name</span>
          <input className={input} value={plan.displayName} maxLength={80} onChange={(e) => setPlan({ ...plan, displayName: e.target.value })} />
        </label>
        <label className="text-sm">
          <span className="mb-1 block font-medium text-on-surface">Price per month (₹, what Razorpay charges)</span>
          <input
            className={input}
            type="number"
            min={1}
            step={1}
            value={plan.priceInr}
            onChange={(e) => setPlan({ ...plan, priceInr: Math.round(Number(e.target.value) || 0) })}
          />
        </label>
      </div>

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-on-surface">Short description</span>
        <input className={input} value={plan.description} maxLength={300} onChange={(e) => setPlan({ ...plan, description: e.target.value })} />
      </label>

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-on-surface">Features (one per line)</span>
        <textarea className={`${input} h-36`} value={features} onChange={(e) => setFeatures(e.target.value)} />
      </label>

      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={save}
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary disabled:opacity-60"
        >
          {saving && <Loader2 className="h-4 w-4 animate-spin" />}
          Save plan
        </button>
        {msg && <span className={`text-sm ${msg.ok ? 'text-primary' : 'text-error'}`}>{msg.text}</span>}
      </div>
    </div>
  );
}
