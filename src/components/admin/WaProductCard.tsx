'use client';

import { useEffect, useState } from 'react';
import { Loader2, MessageCircle } from 'lucide-react';

type Status = 'none' | 'trial' | 'active' | 'past_due' | 'cancelled';

interface State {
  productLines: ('gbp' | 'whatsapp')[];
  whatsappProduct: {
    status: Status;
    accessUntil: string | null;
    note: string;
    activatedAt: string | null;
    source?: 'manual' | 'razorpay' | null;
    razorpaySubscriptionId?: string | null;
    cancelAtPeriodEnd?: boolean;
  };
  accessActive: boolean;
  account: { displayPhone: string; verifiedName: string; status: string; coexistence: boolean } | null;
}

const STATUS_LABEL: Record<Status, string> = { none: 'Off', trial: 'Trial', active: 'Active (paid)', past_due: 'Payment due', cancelled: 'Cancelled' };

/** Super admin: switch the WhatsApp Marketing package and product tabs for one workspace. */
export default function WaProductCard({ businessId }: { businessId: string }) {
  const [state, setState] = useState<State | null>(null);
  const [gbp, setGbp] = useState(true);
  const [wa, setWa] = useState(false);
  const [status, setStatus] = useState<Status>('none');
  const [until, setUntil] = useState('');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const apply = (s: State) => {
    setState(s);
    setGbp(s.productLines.includes('gbp'));
    setWa(s.productLines.includes('whatsapp'));
    setStatus(s.whatsappProduct.status);
    setUntil(s.whatsappProduct.accessUntil ? s.whatsappProduct.accessUntil.slice(0, 10) : '');
    setNote(s.whatsappProduct.note || '');
  };

  useEffect(() => {
    fetch(`/api/admin/wa-product?businessId=${businessId}`)
      .then((r) => r.json())
      .then((j) => { if (j.success) apply(j); else setMsg(j.error); })
      .catch(() => setMsg('Could not load'));
  }, [businessId]);

  const save = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const res = await fetch('/api/admin/wa-product', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId,
          productLines: [...(gbp ? ['gbp'] : []), ...(wa ? ['whatsapp'] : [])],
          status,
          accessUntil: until ? new Date(`${until}T23:59:59+05:30`).toISOString() : null,
          note,
        }),
      });
      const j = await res.json();
      if (!j.success) throw new Error(j.error);
      apply(j);
      setMsg('Saved');
    } catch (e: any) {
      setMsg(e?.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-lowest p-4">
      <div className="mb-3 flex items-center gap-2">
        <MessageCircle className="h-4 w-4 text-primary" />
        <h2 className="text-sm font-bold text-on-surface">WhatsApp Marketing package</h2>
        {state && (
          <span className={`ml-auto rounded-md px-2 py-0.5 text-xs font-bold ${state.accessActive ? 'bg-secondary-container text-on-secondary-container' : 'bg-surface-container text-on-surface-variant'}`}>
            {state.accessActive ? 'On' : 'Off'}
          </span>
        )}
      </div>
      {!state ? (
        msg ? <p className="text-sm text-error">{msg}</p> : <Loader2 className="h-4 w-4 animate-spin" />
      ) : (
        <div className="space-y-3 text-sm">
          {state.whatsappProduct.source === 'razorpay' && (
            <p className="rounded-lg bg-surface-container px-3 py-2 text-xs text-on-surface-variant">
              Paid by the customer through Razorpay ({state.whatsappProduct.razorpaySubscriptionId})
              {state.whatsappProduct.cancelAtPeriodEnd ? ' — cancels at period end' : ''}. Renewals update this automatically.
            </p>
          )}
          <div>
            <p className="mb-1 text-xs font-semibold text-on-surface-variant">Dashboard shows</p>
            <label className="mr-4 inline-flex items-center gap-1.5"><input type="checkbox" checked={gbp} onChange={(e) => setGbp(e.target.checked)} /> GBP tools</label>
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={wa} onChange={(e) => setWa(e.target.checked)} /> WhatsApp</label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs font-semibold text-on-surface-variant">
              Package
              <select value={status} onChange={(e) => setStatus(e.target.value as Status)} className="mt-1 w-full rounded-lg border border-outline-variant bg-transparent px-2 py-1.5 text-sm font-normal text-on-surface">
                {(Object.keys(STATUS_LABEL) as Status[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </select>
            </label>
            <label className="text-xs font-semibold text-on-surface-variant">
              Access until (blank = no end)
              <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} className="mt-1 w-full rounded-lg border border-outline-variant bg-transparent px-2 py-1.5 text-sm font-normal text-on-surface" />
            </label>
          </div>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Note (e.g. paid by UPI, invoice no.)" className="w-full rounded-lg border border-outline-variant bg-transparent px-2 py-1.5 text-sm" />
          <p className="text-xs text-on-surface-variant">
            Number: {state.account ? `${state.account.displayPhone} · ${state.account.verifiedName} · ${state.account.status}${state.account.coexistence ? ' · app + API' : ''}` : 'not connected'}
          </p>
          <div className="flex items-center gap-3">
            <button type="button" onClick={save} disabled={saving || (!gbp && !wa)} className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary disabled:opacity-50">
              {saving ? 'Saving…' : 'Save'}
            </button>
            {msg && <span className="text-xs text-on-surface-variant">{msg}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
