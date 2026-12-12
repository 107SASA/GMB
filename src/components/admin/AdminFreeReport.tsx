'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, Loader2, MessageCircle, Copy, ExternalLink, CheckCircle2 } from 'lucide-react';
import { BusinessAutocomplete, type SelectedBusiness } from '@/components/shared/BusinessAutocomplete';

interface Started {
  auditId: string;
  businessId: string;
  reused: boolean;
  status: string;
  reportUrl: string;
  whatsapp: 'will_send' | 'sent_now' | 'not_sent';
  hasOwner: boolean;
}

interface HistoryRow {
  businessId: string;
  businessName: string;
  city: string;
  auditId: string | null;
  status: string;
  ownerPhone: string | null;
  reportUrl: string | null;
  sendWhatsApp: boolean;
  whatsappSentAt: string | null;
  createdAt: string | null;
}

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

/**
 * Super admin → Generate Free Report: the public free report without the
 * WhatsApp OTP, for any business. No number is needed to generate it; the
 * owner's number is asked only when you choose to send it on WhatsApp (now or
 * later from the history list).
 */

const normalisePhone = (raw: string) => {
  const digits = raw.replace(/[^\d+]/g, '');
  if (!digits) return '';
  return digits.startsWith('+') ? digits : digits.length === 10 ? `+91${digits}` : digits.replace(/^0/, '+91');
};
export default function AdminFreeReport() {
  const [selected, setSelected] = useState<SelectedBusiness | null>(null);
  const [phone, setPhone] = useState('');
  const [personName, setPersonName] = useState('');
  const [sendWhatsApp, setSendWhatsApp] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  const [status, setStatus] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  // "Send on WhatsApp" for a report already made (asks for the number then).
  const [sendFor, setSendFor] = useState<HistoryRow | null>(null);
  const [sendPhone, setSendPhone] = useState('');
  const [sendName, setSendName] = useState('');
  const [sendBusy, setSendBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendNote, setSendNote] = useState<string | null>(null);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadHistory = useCallback(() => {
    fetch('/api/admin/free-report')
      .then((r) => r.json())
      .then((j) => j.success && setHistory(j.reports))
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadHistory();
    return () => { if (poll.current) clearTimeout(poll.current); };
  }, [loadHistory]);

  const pick = (b: SelectedBusiness) => setSelected(b);

  const watch = useCallback((auditId: string, attempt = 0) => {
    poll.current = setTimeout(async () => {
      try {
        const j = await fetch(`/api/admin/free-report?auditId=${auditId}`).then((r) => r.json());
        if (j.success) {
          setStatus(j.report.status);
          if (j.report.status === 'COMPLETED' || j.report.status === 'FAILED') {
            loadHistory();
            return;
          }
        }
      } catch { /* keep polling */ }
      if (attempt < 60) watch(auditId, attempt + 1);
    }, 4000);
  }, [loadHistory]);

  const generate = async () => {
    setError(null);
    if (!selected) return setError('Search and pick the business first.');
    if (sendWhatsApp && !phone.trim()) return setError('Enter the owner’s WhatsApp number to send it, or choose “Not now”.');
    setBusy(true);
    try {
      const res = await fetch('/api/admin/free-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business: selected,
          phone: sendWhatsApp ? phone.trim() : '',
          personName: sendWhatsApp ? personName.trim() || undefined : undefined,
          sendWhatsApp,
          fresh,
        }),
      });
      const j = await res.json();
      if (!res.ok || !j.success) {
        setError(j.error || 'Could not generate the report.');
        return;
      }
      setStarted(j);
      setStatus(j.status);
      loadHistory();
      if (j.status !== 'COMPLETED' && j.status !== 'FAILED') watch(j.auditId);
    } catch {
      setError('Network error — please try again.');
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    if (poll.current) clearTimeout(poll.current);
    setStarted(null);
    setStatus('');
    setSelected(null);
    setPhone('');
    setPersonName('');
    setSendWhatsApp(false);
    setFresh(false);
    setCopied(false);
  };

  const copy = async () => {
    if (!started) return;
    try {
      await navigator.clipboard.writeText(started.reportUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard blocked */ }
  };

  const openSend = (row: HistoryRow) => {
    setSendFor(row);
    setSendPhone(row.ownerPhone || (selected?.name === row.businessName && selected?.phone ? normalisePhone(selected.phone) : ''));
    setSendName('');
    setSendError(null);
    setSendNote(null);
  };

  const sendLater = async () => {
    if (!sendFor) return;
    setSendError(null);
    if (!sendPhone.trim()) return setSendError('Enter the owner’s WhatsApp number.');
    setSendBusy(true);
    try {
      const res = await fetch('/api/admin/free-report/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId: sendFor.businessId, phone: sendPhone.trim(), personName: sendName.trim() || undefined }),
      });
      const j = await res.json();
      if (!res.ok || !j.success) {
        setSendError(j.error || 'Could not send the report.');
        return;
      }
      setSendNote(
        j.whatsapp === 'sent_now'
          ? `Sending the report to ${sendPhone.trim()} on WhatsApp now.`
          : `${sendPhone.trim()} gets the report on WhatsApp as soon as it’s ready.`
      );
      if (started && started.businessId === sendFor.businessId) setStarted({ ...started, whatsapp: j.whatsapp, hasOwner: true, businessId: j.businessId });
      setSendFor(null);
      loadHistory();
    } catch {
      setSendError('Network error — please try again.');
    } finally {
      setSendBusy(false);
    }
  };

  const input = 'w-full rounded-lg border border-outline-variant bg-surface px-3 py-2 text-sm';
  const done = status === 'COMPLETED';
  const failed = status === 'FAILED';

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6 md:p-8">
      <div className="flex items-center gap-3">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary shadow-sm">
          <FileText className="h-5 w-5 text-white" />
        </div>
        <div>
          <h1 className="font-heading text-2xl font-bold text-on-surface">Generate Free Report</h1>
          <p className="text-sm text-on-surface-variant">
            Make the free Google Business report for any business — no OTP and no number needed. Send it to the owner on
            WhatsApp now or later; the number is asked only then.
          </p>
        </div>
      </div>

      {!started ? (
        <div className="space-y-5 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
          <div>
            <label className="mb-1 block text-sm font-semibold text-on-surface">1. Find the business on Google</label>
            <BusinessAutocomplete selected={selected} onSelect={pick} onClear={() => setSelected(null)} placeholder="Type the business name and pick it from the list…" />
          </div>

          <div>
            <p className="mb-2 text-sm font-semibold text-on-surface">2. Send it to the owner on WhatsApp?</p>
            <div className="grid gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setSendWhatsApp(false)}
                className={`rounded-xl border-2 p-3 text-left ${!sendWhatsApp ? 'border-primary bg-primary-fixed' : 'border-outline-variant'}`}
              >
                <p className="text-sm font-semibold text-on-surface">Not now — just make the report</p>
                <p className="mt-1 text-xs text-on-surface-variant">
                  No number needed and nothing is sent. You get the link to share yourself, and can send it on WhatsApp later
                  from the list below.
                </p>
              </button>
              <button
                type="button"
                onClick={() => {
                  setSendWhatsApp(true);
                  if (!phone && selected?.phone) setPhone(normalisePhone(selected.phone));
                }}
                className={`rounded-xl border-2 p-3 text-left ${sendWhatsApp ? 'border-primary bg-primary-fixed' : 'border-outline-variant'}`}
              >
                <p className="flex items-center gap-1.5 text-sm font-semibold text-on-surface"><MessageCircle className="h-4 w-4" /> Yes, send on WhatsApp</p>
                <p className="mt-1 text-xs text-on-surface-variant">
                  When the report is ready, the owner gets the “your free report is ready” message with the link, and the
                  usual sales follow-up — same as a website request.
                </p>
              </button>
            </div>
          </div>

          {sendWhatsApp && (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">
                <span className="mb-1 block font-semibold text-on-surface">Owner’s WhatsApp number</span>
                <input className={input} value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+919876543210" inputMode="tel" />
                <span className="mt-1 block text-xs text-on-surface-variant">
                  Filled from the Google listing when it has one — check it’s the owner’s WhatsApp. A free account is made on
                  this number so the owner can log in with it later.
                </span>
              </label>
              <label className="text-sm">
                <span className="mb-1 block font-semibold text-on-surface">Owner’s name (optional)</span>
                <input className={input} value={personName} onChange={(e) => setPersonName(e.target.value)} placeholder="e.g. Rahul" maxLength={60} />
                <span className="mt-1 block text-xs text-on-surface-variant">Used in the WhatsApp greeting. Leave empty if unknown.</span>
              </label>
            </div>
          )}

          <label className="flex items-start gap-2 text-sm text-on-surface">
            <input type="checkbox" className="mt-0.5" checked={fresh} onChange={(e) => setFresh(e.target.checked)} />
            <span>
              Make a fresh report even if this business got one recently
              <span className="block text-xs text-on-surface-variant">Off = reuse a report from the last few days instantly (saves Google API cost).</span>
            </span>
          </label>

          {error && <p className="rounded-lg bg-error-container px-3 py-2 text-sm text-on-error-container">{error}</p>}

          <button
            type="button"
            onClick={generate}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-on-primary disabled:opacity-60"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} Generate report
          </button>
        </div>
      ) : (
        <div className="space-y-4 rounded-xl border border-outline-variant bg-surface-container-lowest p-5">
          <div className="flex items-center gap-2">
            {done ? <CheckCircle2 className="h-5 w-5 text-primary" /> : failed ? null : <Loader2 className="h-5 w-5 animate-spin text-primary" />}
            <p className="text-base font-bold text-on-surface">
              {done ? 'Report ready' : failed ? 'The report failed — try again with “fresh report” ticked' : 'Generating the report… usually under a minute'}
            </p>
          </div>
          <p className="text-sm text-on-surface-variant">
            {selected?.name}
            {started.reused && ' · reused a recent report'}
          </p>
          <p className="rounded-lg bg-surface-container px-3 py-2 text-sm text-on-surface">
            {started.whatsapp === 'not_sent'
              ? 'WhatsApp: nothing sent. To send it later, use “Send on WhatsApp” in the list below.'
              : started.whatsapp === 'sent_now'
                ? 'WhatsApp: the report link is being sent to the owner now.'
                : 'WhatsApp: the owner gets the report link as soon as it’s ready.'}
          </p>

          {!failed && (
            <div className="flex flex-wrap gap-2">
              <a
                href={started.reportUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary"
              >
                Open report <ExternalLink className="h-4 w-4" />
              </a>
              <button type="button" onClick={copy} className="inline-flex items-center gap-1.5 rounded-lg border border-outline-variant px-4 py-2 text-sm font-semibold text-on-surface">
                <Copy className="h-4 w-4" /> {copied ? 'Copied' : 'Copy link'}
              </button>
            </div>
          )}
          <p className="text-xs text-on-surface-variant">The link opens without login and shows a loading screen until the report is ready.</p>

          <button type="button" onClick={reset} className="text-sm font-semibold text-primary">
            Generate another report
          </button>
        </div>
      )}

      <div className="rounded-xl border border-outline-variant bg-surface-container-lowest">
        <p className="border-b border-outline-variant px-5 py-3 text-sm font-bold text-on-surface">Recent reports generated here</p>
        {sendNote && <p className="mx-5 mt-3 rounded-lg bg-primary-fixed px-3 py-2 text-sm text-on-surface">{sendNote}</p>}
        {sendFor && (
          <div className="m-5 space-y-3 rounded-xl border-2 border-primary p-4">
            <p className="text-sm font-semibold text-on-surface">Send “{sendFor.businessName}” report on WhatsApp</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="text-sm">
                <span className="mb-1 block font-semibold text-on-surface">Owner’s WhatsApp number</span>
                <input
                  className={input}
                  value={sendPhone}
                  onChange={(e) => setSendPhone(e.target.value)}
                  placeholder="+919876543210"
                  inputMode="tel"
                  disabled={!!sendFor.ownerPhone}
                />
                {sendFor.ownerPhone && <span className="mt-1 block text-xs text-on-surface-variant">This report already has an owner number.</span>}
              </label>
              <label className="text-sm">
                <span className="mb-1 block font-semibold text-on-surface">Owner’s name (optional)</span>
                <input className={input} value={sendName} onChange={(e) => setSendName(e.target.value)} placeholder="e.g. Rahul" maxLength={60} />
              </label>
            </div>
            {sendError && <p className="rounded-lg bg-error-container px-3 py-2 text-sm text-on-error-container">{sendError}</p>}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={sendLater}
                disabled={sendBusy}
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary disabled:opacity-60"
              >
                {sendBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <MessageCircle className="h-4 w-4" />} Send on WhatsApp
              </button>
              <button type="button" onClick={() => setSendFor(null)} className="rounded-lg border border-outline-variant px-4 py-2 text-sm font-semibold text-on-surface">
                Cancel
              </button>
            </div>
          </div>
        )}
        {history.length === 0 ? (
          <p className="px-5 py-6 text-sm text-on-surface-variant">None yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-on-surface-variant">
                <tr>
                  <th className="px-5 py-2 font-medium">Business</th>
                  <th className="px-3 py-2 font-medium">Created</th>
                  <th className="px-3 py-2 font-medium">Report</th>
                  <th className="px-3 py-2 font-medium">WhatsApp</th>
                  <th className="px-3 py-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.businessId} className="border-t border-outline-variant">
                    <td className="px-5 py-2 text-on-surface">
                      {h.businessName}
                      {h.city && <span className="text-xs text-on-surface-variant"> · {h.city}</span>}
                    </td>
                    <td className="px-3 py-2 text-on-surface-variant">{fmt(h.createdAt)}</td>
                    <td className="px-3 py-2">
                      <span className={h.status === 'COMPLETED' ? 'text-primary' : h.status === 'FAILED' ? 'text-error' : 'text-on-surface-variant'}>
                        {h.status === 'COMPLETED' ? 'Ready' : h.status === 'FAILED' ? 'Failed' : h.status === 'UNKNOWN' ? '—' : 'Generating'}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-on-surface-variant">
                      {!h.sendWhatsApp ? 'Not sent' : h.whatsappSentAt ? `Sent ${fmt(h.whatsappSentAt)}` : 'Will send when ready'}
                      {h.ownerPhone && <span className="block text-xs">{h.ownerPhone}</span>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      {h.reportUrl && (
                        <a href={h.reportUrl} target="_blank" rel="noopener noreferrer" className="mr-3 text-xs font-semibold text-primary">
                          Open
                        </a>
                      )}
                      {!h.sendWhatsApp && h.status !== 'FAILED' && h.status !== 'UNKNOWN' && (
                        <button type="button" onClick={() => openSend(h)} className="text-xs font-semibold text-primary">
                          Send on WhatsApp
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
