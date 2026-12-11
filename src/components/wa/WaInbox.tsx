'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Search, Send } from 'lucide-react';
import { cn } from '@/lib/utils';
import WaPreview from '@/components/wa/WaPreview';
import type { TemplateRow } from '@/components/wa/WaTemplates';

type Filter = 'all' | 'unread' | 'needs-reply' | 'mine' | 'unassigned' | 'resolved';

interface Row {
  id: string;
  name: string;
  phone: string;
  preview: string;
  lastDirection: 'in' | 'out';
  updatedAt: string;
  unreadCount: number;
  status: 'open' | 'resolved';
  assignedUserId: string | null;
  windowOpen: boolean;
}

interface Message {
  id: string;
  direction: 'in' | 'out';
  sender: 'contact' | 'team' | 'phone_app' | 'campaign' | 'bot';
  type: string;
  text: string;
  templateName: string | null;
  status: string | null;
  error: string | null;
  at: string;
}

interface Detail {
  id: string;
  status: 'open' | 'resolved';
  assignedUserId: string | null;
  windowOpen: boolean;
  windowClosesAt: string | null;
  contact: { id: string; name: string; phone: string; tags: string[]; optedOut: boolean };
  messages: Message[];
}

interface TeamMember { id: string; name: string; role: 'owner' | 'staff' }

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All open' },
  { id: 'needs-reply', label: 'Needs reply' },
  { id: 'unread', label: 'Unread' },
  { id: 'mine', label: 'Mine' },
  { id: 'unassigned', label: 'Unassigned' },
  { id: 'resolved', label: 'Resolved' },
];

const SENDER_LABEL: Record<Message['sender'], string> = {
  contact: '',
  team: 'You',
  phone_app: 'From phone app',
  campaign: 'Campaign',
  bot: 'Auto reply',
};

const STATUS_TICK: Record<string, string> = { queued: '🕓', sent: '✓', delivered: '✓✓', read: '✓✓ Read', failed: 'Failed' };

function when(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

function hoursLeft(iso: string | null): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return null;
  const h = Math.floor(ms / 3_600_000);
  return h >= 1 ? `${h}h left to reply freely` : `${Math.max(1, Math.floor(ms / 60_000))} min left to reply freely`;
}

export default function WaInbox() {
  const [rows, setRows] = useState<Row[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [team, setTeam] = useState<TeamMember[]>([]);
  const [hasAccount, setHasAccount] = useState<boolean | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mobileThread, setMobileThread] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);

  const loadList = useCallback(async () => {
    const params = new URLSearchParams({ filter });
    if (query.trim()) params.set('q', query.trim());
    try {
      const res = await fetch(`/api/wa/conversations?${params}`);
      const json = await res.json();
      if (json.success) setRows(json.conversations);
    } catch { /* next poll retries */ } finally {
      setLoadingList(false);
    }
  }, [filter, query]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/wa/conversations/${encodeURIComponent(id)}`);
      const json = await res.json();
      if (json.success) setDetail(json.conversation);
    } catch { /* next poll retries */ }
  }, []);

  useEffect(() => {
    fetch('/api/wa/account').then((r) => r.json()).then((j) => setHasAccount(!!j?.account)).catch(() => setHasAccount(null));
    fetch('/api/wa/team').then((r) => r.json()).then((j) => { if (j.success) setTeam(j.team); }).catch(() => {});
  }, []);

  useEffect(() => {
    setLoadingList(true);
    const t = setTimeout(loadList, query ? 300 : 0);
    const poll = setInterval(loadList, 8000);
    return () => { clearTimeout(t); clearInterval(poll); };
  }, [loadList, query]);

  useEffect(() => {
    if (!selected) { setDetail(null); return; }
    loadDetail(selected);
    const poll = setInterval(() => loadDetail(selected), 4000);
    return () => clearInterval(poll);
  }, [selected, loadDetail]);

  // Stick to the newest message when one arrives.
  useEffect(() => {
    const n = detail?.messages.length || 0;
    if (n !== lastCount.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    lastCount.current = n;
  }, [detail?.messages.length]);

  const teammate = useMemo(() => new Map(team.map((t) => [t.id, t.name])), [team]);

  const act = async (action: string, body: Record<string, unknown> = {}) => {
    if (!detail) return false;
    setError(null);
    const res = await fetch(`/api/wa/conversations/${encodeURIComponent(detail.id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.success) { setError(json.error || 'Something went wrong.'); return false; }
    await Promise.all([loadDetail(detail.id), loadList()]);
    return true;
  };

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    const ok = await act('send', { text, clientKey: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` });
    if (ok) setDraft('');
    setSending(false);
  };

  if (hasAccount === false) {
    return (
      <div className="mx-auto mt-6 max-w-lg rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 text-center card-shadow">
        <h1 className="text-lg font-bold">Connect your WhatsApp number to start</h1>
        <p className="mt-2 text-sm text-on-surface-variant">Messages your customers send to your number will show up here, and your team can reply.</p>
        <Link href="/dashboard/wa/number" className="mt-5 inline-flex rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary">Connect number</Link>
      </div>
    );
  }

  return (
    <div className="flex h-[calc(100vh-13rem)] min-h-[480px] overflow-hidden rounded-2xl border border-outline-variant bg-surface-container-lowest">
      <section className={cn('w-full flex-col border-r border-outline-variant md:flex md:w-[340px] md:shrink-0', mobileThread ? 'hidden' : 'flex')}>
        <div className="p-3">
          <div className="flex items-center gap-2 rounded-xl border border-outline-variant px-2">
            <Search size={14} className="text-on-surface-variant" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name or number" className="w-full bg-transparent py-2 text-sm outline-none" />
          </div>
        </div>
        <div className="flex gap-1 overflow-x-auto px-3 pb-2">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" onClick={() => setFilter(f.id)} className={cn('shrink-0 rounded-full px-2.5 py-1 text-[11px]', filter === f.id ? 'bg-primary text-white' : 'bg-surface-container text-on-surface-variant')}>{f.label}</button>
          ))}
        </div>
        <div className="flex-1 overflow-y-auto">
          {loadingList && !rows.length && <div className="flex justify-center py-8"><Loader2 className="animate-spin" size={18} /></div>}
          {!loadingList && !rows.length && <p className="px-4 py-8 text-sm text-on-surface-variant">No conversations here yet.</p>}
          {rows.map((row) => (
            <button
              key={row.id}
              type="button"
              onClick={() => { setSelected(row.id); setMobileThread(true); setError(null); }}
              className={cn('block w-full border-b border-outline-variant px-4 py-3 text-left hover:bg-surface-container', selected === row.id && 'bg-primary-fixed')}
            >
              <div className="flex items-start gap-2">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary-container text-xs font-semibold text-white">{(row.name || '?').slice(0, 1).toUpperCase()}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className={cn('truncate text-sm', row.unreadCount ? 'font-bold' : 'font-medium')}>{row.name}</span>
                    <span className="shrink-0 text-[11px] text-on-surface-variant">{when(row.updatedAt)}</span>
                  </span>
                  <span className="flex items-center justify-between gap-2">
                    <span className={cn('truncate text-xs', row.unreadCount ? 'font-semibold text-on-surface' : 'text-on-surface-variant')}>
                      {row.lastDirection === 'out' ? 'You: ' : ''}{row.preview || '—'}
                    </span>
                    {row.unreadCount > 0 && <span className="shrink-0 rounded-full bg-primary px-1.5 text-[10px] text-white">{row.unreadCount}</span>}
                  </span>
                  {row.assignedUserId && <span className="mt-0.5 block text-[11px] text-on-surface-variant">→ {teammate.get(row.assignedUserId) || 'Assigned'}</span>}
                </span>
              </div>
            </button>
          ))}
        </div>
      </section>

      <section className={cn('min-w-0 flex-1 flex-col md:flex', mobileThread ? 'flex' : 'hidden')}>
        {!detail ? (
          <div className="flex flex-1 items-center justify-center text-sm text-on-surface-variant">Select a conversation</div>
        ) : (
          <>
            <header className="border-b border-outline-variant px-4 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <button type="button" className="mb-1 text-xs text-primary md:hidden" onClick={() => setMobileThread(false)}>← Back</button>
                  <h2 className="truncate text-base font-semibold">{detail.contact.name}</h2>
                  <p className="text-xs text-on-surface-variant">{detail.contact.phone}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <select
                    value={detail.assignedUserId || ''}
                    onChange={(e) => act('assign', { userId: e.target.value || null })}
                    className="rounded-lg border border-outline-variant bg-transparent px-2 py-1.5 text-xs"
                    aria-label="Assign conversation"
                  >
                    <option value="">Unassigned</option>
                    {team.map((t) => <option key={t.id} value={t.id}>{t.name}{t.role === 'owner' ? ' (owner)' : ''}</option>)}
                  </select>
                  <button type="button" onClick={() => act(detail.status === 'resolved' ? 'reopen' : 'resolve')} className="rounded-lg border border-outline-variant px-2.5 py-1.5 text-xs">
                    {detail.status === 'resolved' ? 'Reopen' : 'Resolve'}
                  </button>
                </div>
              </div>
            </header>

            <div ref={scroller} className="flex-1 space-y-2 overflow-y-auto bg-surface-container-low px-4 py-4">
              {detail.messages.map((m) => (
                <div key={m.id} className={cn('flex', m.direction === 'in' ? 'justify-start' : 'justify-end')}>
                  <div className={cn(
                    'max-w-[75%] rounded-2xl px-3 py-2 text-sm',
                    m.direction === 'in' ? 'bg-surface-container-lowest' : m.status === 'failed' ? 'bg-error-container text-error' : 'bg-primary text-white'
                  )}>
                    {m.direction === 'out' && SENDER_LABEL[m.sender] && m.sender !== 'team' && (
                      <p className="mb-0.5 text-[10px] uppercase tracking-wide opacity-70">{SENDER_LABEL[m.sender]}{m.templateName ? ` · ${m.templateName}` : ''}</p>
                    )}
                    <p className="whitespace-pre-wrap break-words">{m.text}</p>
                    <p className="mt-1 text-right text-[10px] opacity-70">
                      {when(m.at)}{m.direction === 'out' && m.status ? ` · ${STATUS_TICK[m.status] || m.status}` : ''}
                    </p>
                    {m.error && <p className="mt-0.5 text-[11px]">{m.error}</p>}
                  </div>
                </div>
              ))}
            </div>

            <footer className="border-t border-outline-variant p-3">
              {error && <p className="mb-2 text-xs text-error">{error}</p>}
              {detail.contact.optedOut ? (
                <p className="rounded-lg bg-error-container px-3 py-2 text-xs text-error">This contact replied STOP. WhatsApp rules do not allow messaging them.</p>
              ) : !detail.windowOpen ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-container px-3 py-2 text-xs text-on-surface-variant">
                  <span>It has been over 24 hours since this customer wrote. WhatsApp allows only an approved template now.</span>
                  <button type="button" onClick={() => setTemplateOpen(true)} className="shrink-0 rounded-lg bg-primary px-3 py-1.5 font-semibold text-white">Send a template</button>
                </div>
              ) : (
                <>
                  {hoursLeft(detail.windowClosesAt) && <p className="mb-1.5 text-[11px] text-on-surface-variant">{hoursLeft(detail.windowClosesAt)}</p>}
                  <div className="flex items-end gap-2">
                    <textarea
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
                      rows={2}
                      placeholder="Type a reply… (Enter to send, Shift+Enter for a new line)"
                      className="min-h-12 flex-1 resize-none rounded-xl border border-outline-variant bg-transparent px-3 py-2 text-sm outline-none"
                    />
                    <button type="button" onClick={send} disabled={sending || !draft.trim()} className="rounded-xl bg-primary p-2.5 text-white disabled:opacity-50" aria-label="Send">
                      {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                    </button>
                  </div>
                </>
              )}
            </footer>
          </>
        )}
      </section>

      {templateOpen && detail && (
        <TemplatePicker
          contactName={detail.contact.name}
          onClose={() => setTemplateOpen(false)}
          onSend={async (templateId, values) => {
            const ok = await act('send-template', { templateId, values });
            if (ok) setTemplateOpen(false);
            return ok;
          }}
        />
      )}
    </div>
  );
}

/** Pick an approved template for a chat whose 24-hour window has closed. */
function TemplatePicker({ contactName, onClose, onSend }: { contactName: string; onClose: () => void; onSend: (templateId: string, values: string[]) => Promise<boolean> }) {
  const [templates, setTemplates] = useState<TemplateRow[] | null>(null);
  const [chosen, setChosen] = useState<TemplateRow | null>(null);
  const [values, setValues] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const firstName = /^\+?\d[\d\s]*$/.test(contactName) ? '' : contactName.split(/\s+/)[0];

  useEffect(() => {
    fetch('/api/wa/templates').then((r) => r.json()).then((j) => setTemplates(j.success ? j.templates.filter((t: TemplateRow) => t.status === 'APPROVED') : [])).catch(() => setTemplates([]));
  }, []);

  const choose = (t: TemplateRow) => {
    setChosen(t);
    setValues(t.variables.map((v) => (/name/i.test(v.label) ? firstName : '')));
  };

  const filled = chosen ? Object.fromEntries(chosen.variables.map((v, i) => [v.label, values[i] || ''])) : {};

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" onClick={onClose}>
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-surface-container-lowest p-5 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <h2 className="mb-3 text-lg font-bold">Send a template</h2>
        {templates === null ? (
          <div className="flex justify-center py-8"><Loader2 className="animate-spin" /></div>
        ) : !templates.length ? (
          <p className="text-sm text-on-surface-variant">No approved templates yet. <Link href="/dashboard/wa/templates/new" className="font-semibold text-primary">Create one</Link> — WhatsApp usually approves it in minutes.</p>
        ) : !chosen ? (
          <div className="space-y-2">
            {templates.map((t) => (
              <button key={t.id} type="button" onClick={() => choose(t)} className="block w-full rounded-xl border border-outline-variant p-3 text-left hover:border-primary">
                <p className="text-sm font-semibold">{t.title}</p>
                <p className="line-clamp-2 text-xs text-on-surface-variant">{t.bodyDisplay}</p>
              </button>
            ))}
          </div>
        ) : (
          <div className="space-y-3">
            {chosen.variables.map((v, i) => (
              <label key={v.index} className="block text-xs font-semibold text-on-surface-variant">
                {v.label}
                <input value={values[i] || ''} onChange={(e) => setValues((a) => a.map((x, j) => (j === i ? e.target.value : x)))} maxLength={200} className="mt-0.5 w-full rounded-lg border border-outline-variant bg-transparent px-3 py-2 text-sm text-on-surface outline-none" />
              </label>
            ))}
            <WaPreview headerText={chosen.headerText} body={chosen.bodyDisplay} footerText={chosen.footerText} buttons={chosen.buttons} values={filled} />
            <div className="flex gap-2">
              <button type="button" onClick={() => setChosen(null)} className="rounded-lg border border-outline-variant px-4 py-2 text-sm">Back</button>
              <button
                type="button"
                disabled={sending || values.some((v) => !v.trim())}
                onClick={async () => { setSending(true); await onSend(chosen.id, values); setSending(false); }}
                className="flex-1 rounded-lg bg-primary py-2 text-sm font-semibold text-on-primary disabled:opacity-50"
              >
                {sending ? 'Sending…' : 'Send'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
