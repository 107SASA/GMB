'use client';

import { useCallback, useEffect, useState } from 'react';
import { Download, FileSpreadsheet, Loader2, Plus, Search, Tag, Upload, UserPlus, Users, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

interface Contact {
  id: string;
  name: string;
  phone: string;
  tags: string[];
  optIn: boolean;
  optedOut: boolean;
  source: string;
  lastMessageAt: string | null;
  createdAt: string;
}

type Modal = null | 'add' | 'import' | 'customers' | { edit: Contact };

const inputCls = 'w-full rounded-lg border border-outline-variant bg-transparent px-3 py-2 text-sm outline-none focus:border-primary';

const SOURCE_LABEL: Record<string, string> = { inbound: 'Messaged you', import: 'Imported', manual: 'Added by hand', customer: 'Existing customer' };

function StatusBadge({ c }: { c: Contact }) {
  if (c.optedOut) return <span className="rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-semibold text-red-800">Replied STOP</span>;
  if (!c.optIn) return <span className="rounded-full bg-surface-container px-2 py-0.5 text-[11px] font-semibold text-on-surface-variant" title="Confirm they agreed to WhatsApp messages to include them in campaigns">Not confirmed</span>;
  return <span className="rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-semibold text-green-800">Can message</span>;
}

function ConsentBox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={cn('flex cursor-pointer gap-2 rounded-xl border p-3 text-sm', checked ? 'border-green-600 bg-green-50' : 'border-amber-400 bg-amber-50')}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
      <span>
        <b>These people agreed to get WhatsApp messages from my business.</b>
        <span className="block text-xs text-on-surface-variant">WhatsApp rule. Without this they are saved but campaigns skip them. Messaging people who did not agree gets numbers blocked.</span>
      </span>
    </label>
  );
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-t-2xl bg-surface-container-lowest p-5 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-bold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-lg p-1 hover:bg-surface-container"><X size={18} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export default function WaContacts() {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [tag, setTag] = useState('');
  const [filter, setFilter] = useState<'' | 'reachable' | 'opted-out'>('');
  const [tags, setTags] = useState<{ tag: string; count: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [modal, setModal] = useState<Modal>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page) });
    if (q.trim()) params.set('q', q.trim());
    if (tag) params.set('tag', tag);
    if (filter) params.set('filter', filter);
    try {
      const [res, tagRes] = await Promise.all([fetch(`/api/wa/contacts?${params}`), fetch('/api/wa/contacts/tags')]);
      const json = await res.json();
      const tagJson = await tagRes.json();
      if (json.success) {
        setContacts(json.contacts);
        setTotal(json.total);
        setPages(json.pages);
      }
      if (tagJson.success) setTags(tagJson.tags);
    } finally {
      setLoading(false);
    }
  }, [page, q, tag, filter]);

  useEffect(() => {
    const t = setTimeout(load, q ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  const done = () => { setModal(null); setSelected(new Set()); load(); };

  const bulk = async (action: 'delete' | 'tag' | 'untag') => {
    let tagName = '';
    if (action !== 'delete') {
      tagName = (prompt(action === 'tag' ? 'Tag to add (e.g. VIP, Diwali 2026)' : 'Tag to remove') || '').trim();
      if (!tagName) return;
    } else if (!confirm(`Delete ${selected.size} contact(s)? People you have chatted with are kept for the inbox.`)) return;
    const res = await fetch('/api/wa/contacts/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ids: [...selected], tag: tagName }),
    });
    const json = await res.json();
    if (!json.success) return toast.error(json.error || 'Could not update.');
    toast.success(action === 'delete' ? `Deleted ${json.deleted}${json.kept ? ` (kept ${json.kept} with chats)` : ''}` : 'Updated');
    done();
  };

  const allOnPage = contacts.length > 0 && contacts.every((c) => selected.has(c.id));
  const toggleAll = () => setSelected(allOnPage ? new Set() : new Set(contacts.map((c) => c.id)));
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-on-surface">Contacts</h1>
          <p className="text-sm text-on-surface-variant">The people your campaigns go to. Anyone who messages you is added automatically.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setModal('customers')} className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-3 py-2 text-sm"><Users size={15} /> Add my customers</button>
          <button type="button" onClick={() => setModal('import')} className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-3 py-2 text-sm"><Upload size={15} /> Import Excel / CSV</button>
          <button type="button" onClick={() => setModal('add')} className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary"><Plus size={16} /> Add contact</button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-xl border border-outline-variant px-3">
          <Search size={14} className="text-on-surface-variant" />
          <input value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="Search name or number" className="w-full bg-transparent py-2 text-sm outline-none" />
        </div>
        {([['', 'All'], ['reachable', 'Can message'], ['opted-out', 'Replied STOP']] as const).map(([id, label]) => (
          <button key={id} type="button" onClick={() => { setFilter(id); setPage(1); }} className={cn('rounded-full px-3 py-1.5 text-xs', filter === id ? 'bg-primary text-white' : 'bg-surface-container text-on-surface-variant')}>{label}</button>
        ))}
      </div>

      {tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <Tag size={13} className="text-on-surface-variant" />
          <button type="button" onClick={() => { setTag(''); setPage(1); }} className={cn('rounded-full px-2.5 py-1 text-xs', !tag ? 'bg-secondary-container text-on-secondary-container' : 'bg-surface-container')}>All tags</button>
          {tags.map((t) => (
            <button key={t.tag} type="button" onClick={() => { setTag(t.tag === tag ? '' : t.tag); setPage(1); }} className={cn('rounded-full px-2.5 py-1 text-xs', tag === t.tag ? 'bg-secondary-container text-on-secondary-container' : 'bg-surface-container')}>
              {t.tag} <span className="opacity-60">{t.count}</span>
            </button>
          ))}
        </div>
      )}

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-primary-fixed px-3 py-2 text-sm">
          <b>{selected.size} selected</b>
          <button type="button" onClick={() => bulk('tag')} className="rounded-lg bg-surface-container-lowest px-2.5 py-1 text-xs">Add tag</button>
          <button type="button" onClick={() => bulk('untag')} className="rounded-lg bg-surface-container-lowest px-2.5 py-1 text-xs">Remove tag</button>
          <button type="button" onClick={() => bulk('delete')} className="rounded-lg bg-surface-container-lowest px-2.5 py-1 text-xs text-error">Delete</button>
          <button type="button" onClick={() => setSelected(new Set())} className="ml-auto text-xs underline">Clear</button>
        </div>
      )}

      <div className="overflow-hidden rounded-2xl border border-outline-variant bg-surface-container-lowest">
        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="animate-spin" /></div>
        ) : !contacts.length ? (
          <div className="p-10 text-center">
            <p className="font-semibold">{q || tag || filter ? 'No contacts match' : 'No contacts yet'}</p>
            {!q && !tag && !filter && <p className="mt-1 text-sm text-on-surface-variant">Import a list, add your existing customers, or wait for people to message you.</p>}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-surface-container text-left text-xs text-on-surface-variant">
                <tr>
                  <th className="w-10 px-3 py-2"><input type="checkbox" checked={allOnPage} onChange={toggleAll} aria-label="Select all" /></th>
                  <th className="px-3 py-2">Name</th>
                  <th className="px-3 py-2">Number</th>
                  <th className="px-3 py-2">Tags</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="hidden px-3 py-2 md:table-cell">Added from</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {contacts.map((c) => (
                  <tr key={c.id} className="border-t border-outline-variant">
                    <td className="px-3 py-2"><input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} aria-label={`Select ${c.name || c.phone}`} /></td>
                    <td className="px-3 py-2 font-medium">{c.name || <span className="text-on-surface-variant">—</span>}</td>
                    <td className="px-3 py-2 tabular-nums">{c.phone}</td>
                    <td className="px-3 py-2">
                      <div className="flex flex-wrap gap-1">{c.tags.map((t) => <span key={t} className="rounded-full bg-surface-container px-2 py-0.5 text-[11px]">{t}</span>)}</div>
                    </td>
                    <td className="px-3 py-2"><StatusBadge c={c} /></td>
                    <td className="hidden px-3 py-2 text-xs text-on-surface-variant md:table-cell">{SOURCE_LABEL[c.source] || c.source}</td>
                    <td className="px-3 py-2 text-right"><button type="button" onClick={() => setModal({ edit: c })} className="text-xs font-semibold text-primary">Edit</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {pages > 1 && (
        <div className="flex items-center justify-between text-sm">
          <span className="text-on-surface-variant">{total} contacts</span>
          <div className="flex gap-2">
            <button type="button" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="rounded-lg border border-outline-variant px-3 py-1 disabled:opacity-40">Previous</button>
            <span className="px-2 py-1">{page} / {pages}</span>
            <button type="button" disabled={page >= pages} onClick={() => setPage((p) => p + 1)} className="rounded-lg border border-outline-variant px-3 py-1 disabled:opacity-40">Next</button>
          </div>
        </div>
      )}

      {modal === 'add' && <AddContact onClose={() => setModal(null)} onDone={done} />}
      {modal === 'import' && <ImportFile onClose={() => setModal(null)} onDone={done} />}
      {modal === 'customers' && <FromCustomers onClose={() => setModal(null)} onDone={done} />}
      {modal && typeof modal === 'object' && <EditContact contact={modal.edit} onClose={() => setModal(null)} onDone={done} />}
    </div>
  );
}

function AddContact({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [tags, setTags] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    const res = await fetch('/api/wa/contacts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, phone, tags, consent }) });
    const json = await res.json();
    setBusy(false);
    if (!json.success) return toast.error(json.error || 'Could not add.');
    toast.success(json.added ? 'Contact added' : 'Contact updated');
    onDone();
  };
  return (
    <Dialog title="Add a contact" onClose={onClose}>
      <div className="space-y-3">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" className={inputCls} />
        <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Mobile number, e.g. 98765 43210" inputMode="tel" className={inputCls} />
        <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Tags (optional), e.g. VIP, Regular" className={inputCls} />
        <ConsentBox checked={consent} onChange={setConsent} />
        <button type="button" onClick={save} disabled={busy || !phone.trim()} className="w-full rounded-lg bg-primary py-2.5 text-sm font-semibold text-on-primary disabled:opacity-50">{busy ? 'Saving…' : 'Add contact'}</button>
      </div>
    </Dialog>
  );
}

function EditContact({ contact, onClose, onDone }: { contact: Contact; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(contact.name);
  const [tags, setTags] = useState(contact.tags.join(', '));
  const [busy, setBusy] = useState(false);
  const patch = async (body: Record<string, unknown>) => {
    setBusy(true);
    const res = await fetch(`/api/wa/contacts/${contact.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json();
    setBusy(false);
    if (!json.success) return toast.error(json.error || 'Could not save.');
    toast.success('Saved');
    onDone();
  };
  return (
    <Dialog title={contact.phone} onClose={onClose}>
      <div className="space-y-3">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" className={inputCls} />
        <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Tags, separated by commas" className={inputCls} />
        <button type="button" onClick={() => patch({ name, tags })} disabled={busy} className="w-full rounded-lg bg-primary py-2.5 text-sm font-semibold text-on-primary disabled:opacity-50">Save</button>
        {!contact.optedOut && (
          <button
            type="button"
            onClick={() => confirm('Stop all WhatsApp campaigns to this person? This cannot be undone here.') && patch({ optedOut: true })}
            className="w-full rounded-lg border border-error py-2 text-sm text-error"
          >
            Do not message this person again
          </button>
        )}
      </div>
    </Dialog>
  );
}

function ImportFile({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [rows, setRows] = useState<{ name: string; phone: string; tags: string }[] | null>(null);
  const [fileName, setFileName] = useState('');
  const [tags, setTags] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ added: number; updated: number; invalid: number; invalidSamples: string[] } | null>(null);

  const sample = () => {
    const csv = 'Name,Phone,Tags\nRahul Sharma,9876543210,VIP\nPriya Patel,+919812345678,Regular\n';
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'contacts-sample.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const read = async (file: File) => {
    setBusy(true);
    setFileName(file.name);
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/api/wa/contacts/parse-file', { method: 'POST', body: fd });
    const json = await res.json();
    setBusy(false);
    if (!json.success) return toast.error(json.error || 'Could not read the file.');
    setRows(json.rows.filter((r: any) => r.phone));
  };

  const save = async () => {
    if (!rows) return;
    setBusy(true);
    const res = await fetch('/api/wa/contacts/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rows, tags, consent }) });
    const json = await res.json();
    setBusy(false);
    if (!json.success) return toast.error(json.error || 'Import failed.');
    setResult(json);
  };

  if (result) {
    return (
      <Dialog title="Import finished" onClose={onDone}>
        <div className="space-y-2 text-sm">
          <p>✅ <b>{result.added}</b> new contacts added</p>
          {result.updated > 0 && <p>🔄 <b>{result.updated}</b> already existed — updated</p>}
          {result.invalid > 0 && <p>⚠️ <b>{result.invalid}</b> numbers skipped (not valid){result.invalidSamples.length ? `: ${result.invalidSamples.join(', ')}` : ''}</p>}
          {!consent && <p className="rounded-lg bg-amber-50 p-2 text-xs">They are saved as “Not confirmed”, so campaigns will skip them.</p>}
          <button type="button" onClick={onDone} className="mt-2 w-full rounded-lg bg-primary py-2.5 font-semibold text-on-primary">Done</button>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title="Import contacts" onClose={onClose}>
      {!rows ? (
        <div className="space-y-3">
          <label className="flex cursor-pointer flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-outline-variant p-8 text-center hover:border-primary">
            {busy ? <Loader2 className="animate-spin" /> : <FileSpreadsheet size={32} className="text-primary" />}
            <span className="text-sm font-semibold">{busy ? `Reading ${fileName}…` : 'Choose an Excel (.xlsx) or CSV file'}</span>
            <span className="text-xs text-on-surface-variant">Columns: Name, Phone (required), Tags. Up to 1,000 rows.</span>
            <input type="file" accept=".xlsx,.csv" className="hidden" onChange={(e) => e.target.files?.[0] && read(e.target.files[0])} />
          </label>
          <button type="button" onClick={sample} className="inline-flex items-center gap-1 text-xs font-semibold text-primary"><Download size={13} /> Download a sample file</button>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm">Found <b>{rows.length}</b> contacts with a phone number in <b>{fileName}</b>.</p>
          <div className="max-h-40 overflow-y-auto rounded-lg border border-outline-variant text-xs">
            {rows.slice(0, 8).map((r, i) => (
              <div key={i} className="flex justify-between gap-2 border-b border-outline-variant px-3 py-1.5 last:border-0">
                <span className="truncate">{r.name || '—'}</span>
                <span className="tabular-nums text-on-surface-variant">{r.phone}</span>
              </div>
            ))}
            {rows.length > 8 && <p className="px-3 py-1.5 text-on-surface-variant">…and {rows.length - 8} more</p>}
          </div>
          <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Tag everyone in this file (optional), e.g. Walk-in customers" className={inputCls} />
          <ConsentBox checked={consent} onChange={setConsent} />
          <div className="flex gap-2">
            <button type="button" onClick={() => setRows(null)} className="rounded-lg border border-outline-variant px-4 py-2.5 text-sm">Choose another file</button>
            <button type="button" onClick={save} disabled={busy} className="flex-1 rounded-lg bg-primary py-2.5 text-sm font-semibold text-on-primary disabled:opacity-50">{busy ? 'Importing…' : `Import ${rows.length} contacts`}</button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

function FromCustomers({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [consent, setConsent] = useState(false);
  const [tags, setTags] = useState('Customer');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const res = await fetch('/api/wa/contacts/from-customers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ consent, tags }) });
    const json = await res.json();
    setBusy(false);
    if (!json.success) return toast.error(json.error || 'Could not add customers.');
    if (!json.found) toast.info('No saved customers with a phone number yet.');
    else toast.success(`${json.added} added, ${json.updated} already there`);
    onDone();
  };
  return (
    <Dialog title="Add my existing customers" onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-on-surface-variant">Copies every customer saved in your Growwmatics account (for example from review requests) who has a phone number.</p>
        <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Tag them as…" className={inputCls} />
        <ConsentBox checked={consent} onChange={setConsent} />
        <button type="button" onClick={run} disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary py-2.5 font-semibold text-on-primary disabled:opacity-50">
          {busy ? <Loader2 size={16} className="animate-spin" /> : <UserPlus size={16} />} Add customers
        </button>
      </div>
    </Dialog>
  );
}

