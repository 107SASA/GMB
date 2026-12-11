'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Loader2, Pause, Play, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

interface Stats { total: number; sent: number; delivered: number; read: number; replied: number; failed: number; skipped: number }
interface Campaign {
  id: string;
  name: string;
  templateTitle: string;
  status: string;
  statusReason: string | null;
  audience: { type: string; tags: string[] };
  scheduledAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
  estimatedCostInr: number | null;
  stats: Stats;
}

export const CAMPAIGN_STATUS: Record<string, { label: string; className: string }> = {
  scheduled: { label: 'Scheduled', className: 'bg-blue-100 text-blue-800' },
  sending: { label: 'Sending…', className: 'bg-amber-100 text-amber-800' },
  paused: { label: 'Paused', className: 'bg-orange-100 text-orange-800' },
  completed: { label: 'Sent', className: 'bg-green-100 text-green-800' },
  cancelled: { label: 'Cancelled', className: 'bg-surface-container text-on-surface-variant' },
  failed: { label: 'Failed', className: 'bg-red-100 text-red-800' },
};

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—');

function Progress({ s }: { s: Stats }) {
  const done = s.sent + s.failed + s.skipped;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-container">
      <div className="h-full bg-primary transition-all" style={{ width: `${pct(done, s.total)}%` }} />
    </div>
  );
}

function StatTile({ label, value, sub }: { label: string; value: number; sub?: string }) {
  return (
    <div className="rounded-xl bg-surface-container p-3">
      <p className="text-xs text-on-surface-variant">{label}</p>
      <p className="text-xl font-bold tabular-nums">{value.toLocaleString('en-IN')}</p>
      {sub && <p className="text-[11px] text-on-surface-variant">{sub}</p>}
    </div>
  );
}

export default function WaCampaigns() {
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/wa/campaigns');
      const json = await res.json();
      if (json.success) setCampaigns(json.campaigns);
    } catch { /* retried by the poll */ }
  }, []);

  useEffect(() => { load(); }, [load]);
  const live = campaigns?.some((c) => c.status === 'sending' || c.status === 'scheduled');
  useEffect(() => {
    if (!live) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [live, load]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-on-surface">Campaigns</h1>
          <p className="text-sm text-on-surface-variant">Send one approved message to many customers at once. Replies come to your Inbox.</p>
        </div>
        <Link href="/dashboard/wa/campaigns/new" className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary"><Plus size={16} /> New campaign</Link>
      </div>

      {campaigns === null ? (
        <div className="flex justify-center py-16"><Loader2 className="animate-spin" /></div>
      ) : !campaigns.length ? (
        <div className="rounded-2xl border border-dashed border-outline-variant p-10 text-center">
          <p className="text-3xl">📣</p>
          <p className="mt-2 text-lg font-semibold">Send your first campaign</p>
          <p className="mx-auto mt-1 max-w-md text-sm text-on-surface-variant">3 quick steps: create a message template, add your contacts, then send. We take care of WhatsApp&apos;s rules.</p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Link href="/dashboard/wa/templates/new" className="rounded-lg border border-outline-variant px-4 py-2 text-sm">1. Create a template</Link>
            <Link href="/dashboard/wa/contacts" className="rounded-lg border border-outline-variant px-4 py-2 text-sm">2. Add contacts</Link>
            <Link href="/dashboard/wa/campaigns/new" className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary">3. New campaign</Link>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {campaigns.map((c) => {
            const st = CAMPAIGN_STATUS[c.status] || { label: c.status, className: 'bg-surface-container' };
            return (
              <Link key={c.id} href={`/dashboard/wa/campaigns/${c.id}`} className="block rounded-2xl border border-outline-variant bg-surface-container-lowest p-4 hover:border-primary">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{c.name}</p>
                    <p className="text-xs text-on-surface-variant">
                      {c.templateTitle} · {c.audience.type === 'tags' ? c.audience.tags.join(', ') : 'Everyone'} · {c.status === 'scheduled' ? `Sends ${when(c.scheduledAt)}` : when(c.startedAt || c.createdAt)}
                    </p>
                  </div>
                  <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', st.className)}>{st.label}</span>
                </div>
                {c.status !== 'scheduled' && (
                  <>
                    <div className="mt-3"><Progress s={c.stats} /></div>
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-on-surface-variant">
                      <span><b className="text-on-surface">{c.stats.sent}</b> sent</span>
                      <span><b className="text-on-surface">{c.stats.delivered}</b> delivered</span>
                      <span><b className="text-on-surface">{c.stats.read}</b> read</span>
                      <span><b className="text-on-surface">{c.stats.replied}</b> replied</span>
                      {c.stats.failed > 0 && <span className="text-error"><b>{c.stats.failed}</b> failed</span>}
                    </div>
                  </>
                )}
                {c.statusReason && c.status !== 'completed' && <p className="mt-2 text-xs text-on-surface-variant">{c.statusReason}</p>}
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── Report ──────────────────────────────────────────────────────────────────

interface Recipient { id: string; name: string; phone: string; status: string; reason: string | null; sentAt: string | null }
interface Detail { campaign: Campaign; preview: string; recipients: Recipient[]; recipientTotal: number; page: number; pages: number }

const RECIPIENT_STATUS: Record<string, string> = { queued: 'Waiting', sending: 'Sending', sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Failed', skipped: 'Skipped' };

export function WaCampaignReport({ id }: { id: string }) {
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'' | 'sent' | 'failed' | 'skipped' | 'queued'>('');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page) });
    if (tab) params.set('status', tab);
    try {
      const res = await fetch(`/api/wa/campaigns/${id}?${params}`);
      const json = await res.json();
      if (json.success) setData(json);
      else setError(json.error);
    } catch { /* poll retries */ }
  }, [id, tab, page]);

  useEffect(() => { load(); }, [load]);
  const live = data?.campaign.status === 'sending' || data?.campaign.status === 'scheduled';
  useEffect(() => {
    const t = setInterval(load, live ? 4000 : 30000);
    return () => clearInterval(t);
  }, [live, load]);

  const act = async (action: 'pause' | 'resume' | 'cancel') => {
    if (action === 'cancel' && !confirm('Cancel this campaign? People not yet messaged will not get it.')) return;
    setBusy(true);
    const res = await fetch(`/api/wa/campaigns/${id}/${action}`, { method: 'POST' });
    const json = await res.json();
    setBusy(false);
    if (!json.success) return toast.error(json.error || 'Could not update.');
    load();
  };

  if (error) return <p className="rounded-lg bg-error-container px-4 py-3 text-sm text-error">{error}</p>;
  if (!data) return <div className="flex justify-center py-16"><Loader2 className="animate-spin" /></div>;
  const c = data.campaign;
  const s = c.stats;
  const st = CAMPAIGN_STATUS[c.status] || { label: c.status, className: '' };

  return (
    <div className="space-y-5">
      <Link href="/dashboard/wa/campaigns" className="inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-on-surface"><ArrowLeft size={14} /> Campaigns</Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold">{c.name}</h1>
            <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', st.className)}>{st.label}</span>
          </div>
          <p className="text-sm text-on-surface-variant">
            {c.templateTitle} · {c.audience.type === 'tags' ? `Tags: ${c.audience.tags.join(', ')}` : 'Everyone'} · {c.status === 'scheduled' ? `Sends ${when(c.scheduledAt)}` : `Started ${when(c.startedAt)}`}
          </p>
          {c.statusReason && <p className="mt-1 text-sm text-on-surface-variant">{c.statusReason}</p>}
        </div>
        <div className="flex gap-2">
          {c.status === 'sending' && <button type="button" disabled={busy} onClick={() => act('pause')} className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-3 py-2 text-sm"><Pause size={14} /> Pause</button>}
          {c.status === 'paused' && <button type="button" disabled={busy} onClick={() => act('resume')} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm text-on-primary"><Play size={14} /> Resume</button>}
          {['scheduled', 'sending', 'paused'].includes(c.status) && <button type="button" disabled={busy} onClick={() => act('cancel')} className="inline-flex items-center gap-1.5 rounded-lg border border-error px-3 py-2 text-sm text-error"><X size={14} /> Cancel</button>}
        </div>
      </div>

      {c.status !== 'scheduled' && (
        <>
          <Progress s={s} />
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <StatTile label="People" value={s.total} />
            <StatTile label="Sent" value={s.sent} />
            <StatTile label="Delivered" value={s.delivered} sub={`${pct(s.delivered, s.sent)}% of sent`} />
            <StatTile label="Read" value={s.read} sub={`${pct(s.read, s.delivered)}% of delivered`} />
            <StatTile label="Replied" value={s.replied} sub={`${pct(s.replied, s.sent)}% of sent`} />
            <StatTile label="Failed / skipped" value={s.failed + s.skipped} />
          </div>
        </>
      )}

      {s.replied > 0 && (
        <Link href="/dashboard/wa/inbox" className="inline-flex rounded-lg bg-primary-fixed px-4 py-2 text-sm font-semibold text-primary">💬 {s.replied} people replied — open Inbox</Link>
      )}

      <div className="rounded-2xl border border-outline-variant bg-surface-container-lowest">
        <div className="flex flex-wrap gap-1.5 border-b border-outline-variant p-3">
          {([['', 'Everyone'], ['sent', 'Sent'], ['failed', 'Failed'], ['skipped', 'Skipped'], ['queued', 'Waiting']] as const).map(([k, label]) => (
            <button key={k} type="button" onClick={() => { setTab(k); setPage(1); }} className={cn('rounded-full px-3 py-1 text-xs', tab === k ? 'bg-primary text-white' : 'bg-surface-container')}>{label}</button>
          ))}
        </div>
        {!data.recipients.length ? (
          <p className="p-6 text-center text-sm text-on-surface-variant">{c.status === 'scheduled' ? 'The list is fixed when the campaign starts.' : 'Nobody here.'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody>
                {data.recipients.map((r) => (
                  <tr key={r.id} className="border-b border-outline-variant last:border-0">
                    <td className="px-4 py-2 font-medium">{r.name || '—'}</td>
                    <td className="px-4 py-2 tabular-nums text-on-surface-variant">{r.phone}</td>
                    <td className="px-4 py-2">
                      <span className={cn('text-xs font-semibold', r.status === 'failed' ? 'text-error' : r.status === 'read' ? 'text-green-700' : '')}>{RECIPIENT_STATUS[r.status] || r.status}</span>
                      {r.reason && <span className="block text-[11px] text-on-surface-variant">{r.reason}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.pages > 1 && (
          <div className="flex items-center justify-end gap-2 border-t border-outline-variant p-3 text-sm">
            <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="rounded-lg border border-outline-variant px-3 py-1 disabled:opacity-40">Previous</button>
            <span>{page} / {data.pages}</span>
            <button type="button" disabled={page >= data.pages} onClick={() => setPage((p) => p + 1)} className="rounded-lg border border-outline-variant px-3 py-1 disabled:opacity-40">Next</button>
          </div>
        )}
      </div>

      <div className="max-w-md rounded-2xl border border-outline-variant bg-surface-container-lowest p-4">
        <p className="mb-1 text-sm font-semibold">Message sent</p>
        <p className="whitespace-pre-wrap text-sm text-on-surface-variant">{data.preview}</p>
      </div>
    </div>
  );
}
