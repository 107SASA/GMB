'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useBusiness } from '@/context/BusinessContext';
import WaPreview from '@/components/wa/WaPreview';
import { LANGUAGES } from '@/lib/wa/templateText';
import { WaTemplateTypesGuide } from '@/components/wa/WaMetaGuide';

export interface TemplateRow {
  id: string;
  title: string;
  name: string;
  language: string;
  category: string;
  headerText: string;
  bodyDisplay: string;
  body: string;
  variables: { index: number; label: string; example: string }[];
  footerText: string;
  buttons: { type: string; text: string; url?: string; phone?: string }[];
  status: string;
  rejectedReason: string | null;
  submittedAt: string | null;
}

export const STATUS_STYLE: Record<string, { label: string; className: string; help: string }> = {
  APPROVED: { label: 'Approved', className: 'bg-green-100 text-green-800', help: 'Ready to use in campaigns and chats.' },
  PENDING: { label: 'Waiting for WhatsApp', className: 'bg-amber-100 text-amber-800', help: 'WhatsApp usually approves within a few minutes, sometimes up to 24 hours.' },
  IN_APPEAL: { label: 'Under review again', className: 'bg-amber-100 text-amber-800', help: 'WhatsApp is reviewing it again.' },
  REJECTED: { label: 'Rejected', className: 'bg-red-100 text-red-800', help: 'Make a corrected copy and submit again.' },
  PAUSED: { label: 'Paused by WhatsApp', className: 'bg-orange-100 text-orange-800', help: 'Many people blocked or ignored it. WhatsApp pauses it for a few hours.' },
  DISABLED: { label: 'Disabled by WhatsApp', className: 'bg-red-100 text-red-800', help: 'Too many negative reactions. Make a new, improved template.' },
  ERROR: { label: 'Problem', className: 'bg-red-100 text-red-800', help: '' },
};

const langLabel = (code: string) => LANGUAGES.find((l) => l.code === code)?.label || code;

export default function WaTemplates() {
  const { activeBusiness } = useBusiness();
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'APPROVED' | 'PENDING' | 'REJECTED'>('all');

  const load = useCallback(async (sync: boolean) => {
    if (sync) setSyncing(true);
    try {
      const res = await fetch(`/api/wa/templates${sync ? '?sync=1' : ''}`);
      const json = await res.json();
      if (json.success) setTemplates(json.templates);
      else setError(json.message || json.error);
    } catch {
      setError('Could not load templates.');
    } finally {
      setLoading(false);
      setSyncing(false);
    }
  }, []);

  // Sync once on open, then keep checking while any template waits for approval.
  useEffect(() => { load(true); }, [load]);
  const anyPending = templates.some((t) => t.status === 'PENDING' || t.status === 'IN_APPEAL');
  useEffect(() => {
    if (!anyPending) return;
    const t = setInterval(() => load(true), 30_000);
    return () => clearInterval(t);
  }, [anyPending, load]);

  const remove = async (t: TemplateRow) => {
    if (!confirm(`Delete “${t.title}”? It will also be removed from WhatsApp. Campaigns already sent are not affected.`)) return;
    const res = await fetch(`/api/wa/templates/${t.id}`, { method: 'DELETE' });
    const json = await res.json().catch(() => ({}));
    if (!json.success) return setError(json.error || 'Could not delete.');
    setTemplates((list) => list.filter((x) => x.id !== t.id));
  };

  const shown = templates.filter((t) => filter === 'all' || t.status === filter || (filter === 'PENDING' && t.status === 'IN_APPEAL'));
  const count = (s: string) => templates.filter((t) => t.status === s).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-on-surface">Message templates</h1>
          <p className="text-sm text-on-surface-variant">WhatsApp needs to approve a message before you can send it to many people. Create it here — we send it to WhatsApp for you.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => load(true)} disabled={syncing} className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-3 py-2 text-sm disabled:opacity-60">
            <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} /> Check status
          </button>
          <Link href="/dashboard/wa/templates/new" className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary">
            <Plus size={16} /> New template
          </Link>
        </div>
      </div>

      {error && <p className="rounded-lg bg-error-container px-4 py-3 text-sm text-error">{error}</p>}

      {/* Opens by itself until the first template is approved. */}
      <WaTemplateTypesGuide open={!loading && count('APPROVED') === 0} />

      <div className="flex flex-wrap gap-1.5">
        {([['all', `All (${templates.length})`], ['APPROVED', `Approved (${count('APPROVED')})`], ['PENDING', `Waiting (${count('PENDING') + count('IN_APPEAL')})`], ['REJECTED', `Rejected (${count('REJECTED')})`]] as const).map(([id, label]) => (
          <button key={id} type="button" onClick={() => setFilter(id)} className={cn('rounded-full px-3 py-1 text-xs', filter === id ? 'bg-primary text-white' : 'bg-surface-container text-on-surface-variant')}>{label}</button>
        ))}
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin" /></div>
      ) : !templates.length ? (
        <div className="rounded-2xl border border-dashed border-outline-variant p-10 text-center">
          <p className="text-lg font-semibold">No templates yet</p>
          <p className="mt-1 text-sm text-on-surface-variant">Start from a ready-made one or let AI write it for you — it takes a minute.</p>
          <Link href="/dashboard/wa/templates/new" className="mt-4 inline-flex rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-on-primary">Create your first template</Link>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {shown.map((t) => {
            const s = STATUS_STYLE[t.status] || { label: t.status, className: 'bg-surface-container', help: '' };
            const examples = Object.fromEntries(t.variables.map((v) => [v.label, v.example]));
            return (
              <div key={t.id} className="flex flex-col rounded-2xl border border-outline-variant bg-surface-container-lowest p-4 card-shadow">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-on-surface">{t.title}</p>
                    <p className="text-xs text-on-surface-variant">{t.category === 'MARKETING' ? 'Offer / promotion' : 'Customer update'} · {langLabel(t.language)}</p>
                  </div>
                  <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold', s.className)}>{s.label}</span>
                </div>
                <WaPreview headerText={t.headerText} body={t.bodyDisplay} footerText={t.footerText} buttons={t.buttons} values={examples} businessName={activeBusiness?.name} />
                <p className="mt-2 text-xs text-on-surface-variant">{t.status === 'REJECTED' && t.rejectedReason ? `Why: ${t.rejectedReason}` : s.help}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {t.status === 'APPROVED' && (
                    <Link href={`/dashboard/wa/campaigns/new?template=${t.id}`} className="rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary">Use in a campaign</Link>
                  )}
                  <Link href={`/dashboard/wa/templates/new?copy=${t.id}`} className="rounded-lg border border-outline-variant px-3 py-1.5 text-xs">
                    {t.status === 'REJECTED' ? 'Fix & resubmit' : 'Make a copy'}
                  </Link>
                  <button type="button" onClick={() => remove(t)} className="ml-auto rounded-lg p-1.5 text-on-surface-variant hover:text-error" aria-label="Delete template"><Trash2 size={15} /></button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
