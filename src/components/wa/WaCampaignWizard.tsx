'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeft, Check, Loader2, Send, Users } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useBusiness } from '@/context/BusinessContext';
import WaPreview from '@/components/wa/WaPreview';
import type { TemplateRow } from '@/components/wa/WaTemplates';

interface VarChoice {
  index: number;
  label: string;
  source: 'contact_name' | 'text';
  text: string;
}

interface AudiencePreview {
  total: number;
  optedOut: number;
  notOptedIn: number;
  eligible: number;
  recipients: number;
  capped: boolean;
  estimatedCostInr: number;
  tierLimit: number | null;
}

const STEPS = ['Message', 'Who gets it', 'Fill in details', 'Review & send'];
const inputCls = 'w-full rounded-lg border border-outline-variant bg-transparent px-3 py-2 text-sm outline-none focus:border-primary';
const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

function localNowPlus(minutes: number): string {
  const d = new Date(Date.now() + minutes * 60_000);
  d.setSeconds(0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export default function WaCampaignWizard() {
  const router = useRouter();
  const params = useSearchParams();
  const { activeBusiness } = useBusiness();
  const [step, setStep] = useState(0);
  const [templates, setTemplates] = useState<TemplateRow[] | null>(null);
  const [templateId, setTemplateId] = useState<string>(params.get('template') || '');
  const [audienceType, setAudienceType] = useState<'all' | 'tags'>('all');
  const [chosenTags, setChosenTags] = useState<string[]>([]);
  const [allTags, setAllTags] = useState<{ tag: string; count: number }[]>([]);
  const [preview, setPreview] = useState<AudiencePreview | null>(null);
  const [vars, setVars] = useState<VarChoice[]>([]);
  const [name, setName] = useState('');
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [scheduledLocal, setScheduledLocal] = useState(localNowPlus(60));
  const [testPhone, setTestPhone] = useState('');
  const [testing, setTesting] = useState(false);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    fetch('/api/wa/templates?sync=1').then((r) => r.json()).then((j) => setTemplates(j.success ? j.templates : [])).catch(() => setTemplates([]));
    fetch('/api/wa/contacts/tags').then((r) => r.json()).then((j) => j.success && setAllTags(j.tags)).catch(() => {});
  }, []);

  const approved = useMemo(() => (templates || []).filter((t) => t.status === 'APPROVED'), [templates]);
  const waiting = useMemo(() => (templates || []).filter((t) => t.status === 'PENDING' || t.status === 'IN_APPEAL'), [templates]);
  const template = approved.find((t) => t.id === templateId) || null;

  // Template from the URL (Templates → "Use in a campaign") skips step 1.
  useEffect(() => {
    if (template && step === 0 && params.get('template')) setStep(1);
  }, [template, step, params]);

  // Variables: names come from each contact; everything else is typed once.
  useEffect(() => {
    if (!template) return;
    setVars(template.variables.map((v) => ({
      index: v.index,
      label: v.label,
      source: /name/i.test(v.label) ? 'contact_name' : 'text',
      text: /name/i.test(v.label) ? 'there' : '',
    })));
    setName((n) => n || `${template.title} – ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`);
  }, [template]);

  useEffect(() => {
    if (!template) return;
    const t = setTimeout(() => {
      fetch('/api/wa/campaigns/audience', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audience: { type: audienceType, tags: chosenTags }, templateId: template.id }),
      }).then((r) => r.json()).then((j) => j.success && setPreview(j)).catch(() => {});
    }, 200);
    return () => clearTimeout(t);
  }, [template, audienceType, chosenTags]);

  const sampleValues = useMemo(() => {
    const out: Record<string, string> = {};
    for (const v of vars) out[v.label] = v.source === 'contact_name' ? 'Rahul' : v.text;
    return out;
  }, [vars]);

  const varsReady = vars.every((v) => v.source === 'contact_name' || v.text.trim());
  const canNext = [!!template, !!preview?.eligible && (audienceType === 'all' || chosenTags.length > 0), varsReady, true][step];

  const body = (scheduled: boolean) => ({
    name,
    templateId,
    variables: vars,
    audience: { type: audienceType, tags: chosenTags },
    ...(scheduled ? { scheduledAt: new Date(scheduledLocal).toISOString() } : {}),
  });

  const sendTest = async () => {
    setTesting(true);
    const res = await fetch('/api/wa/campaigns/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ templateId, variables: vars, phone: testPhone }) });
    const json = await res.json();
    setTesting(false);
    if (!json.success) return toast.error(json.error || 'Test failed.');
    toast.success('Test sent — check WhatsApp on that phone.');
  };

  const launch = async () => {
    const people = preview?.recipients || 0;
    const msg = when === 'now'
      ? `Send “${template?.title}” to ${people} people now?`
      : `Schedule “${template?.title}” for ${people} people on ${new Date(scheduledLocal).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}?`;
    if (!confirm(msg)) return;
    setSending(true);
    const res = await fetch('/api/wa/campaigns', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body(when === 'later')) });
    const json = await res.json();
    setSending(false);
    if (!json.success) return toast.error(json.error || 'Could not start the campaign.');
    toast.success(when === 'now' ? 'Campaign started 🚀' : 'Campaign scheduled');
    router.push(`/dashboard/wa/campaigns/${json.campaignId}`);
  };

  const tierWarning = preview?.tierLimit && preview.recipients > preview.tierLimit;

  return (
    <div className="space-y-5">
      <Link href="/dashboard/wa/campaigns" className="inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-on-surface"><ArrowLeft size={14} /> Campaigns</Link>
      <h1 className="text-xl font-bold text-on-surface">New campaign</h1>

      <ol className="flex flex-wrap gap-2">
        {STEPS.map((s, i) => (
          <li key={s}>
            <button
              type="button"
              disabled={i > step}
              onClick={() => setStep(i)}
              className={cn('flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold', i === step ? 'bg-primary text-white' : i < step ? 'bg-primary-fixed text-primary' : 'bg-surface-container text-on-surface-variant')}
            >
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-white/30 text-[10px]">{i < step ? <Check size={10} /> : i + 1}</span>
              {s}
            </button>
          </li>
        ))}
      </ol>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="rounded-2xl border border-outline-variant bg-surface-container-lowest p-5">
          {step === 0 && (
            templates === null ? <div className="flex justify-center py-10"><Loader2 className="animate-spin" /></div>
            : !approved.length ? (
              <div className="py-6 text-center">
                <p className="font-semibold">You need an approved template first</p>
                <p className="mt-1 text-sm text-on-surface-variant">
                  {waiting.length ? `${waiting.length} template(s) are waiting for WhatsApp's approval — usually a few minutes.` : 'WhatsApp only allows approved messages for campaigns. Create one — it takes a minute.'}
                </p>
                <Link href="/dashboard/wa/templates/new" className="mt-4 inline-flex rounded-lg bg-primary px-5 py-2.5 text-sm font-semibold text-on-primary">Create a template</Link>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-sm font-semibold">Which message do you want to send?</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {approved.map((t) => (
                    <button key={t.id} type="button" onClick={() => setTemplateId(t.id)} className={cn('rounded-xl border-2 p-3 text-left', templateId === t.id ? 'border-primary bg-primary-fixed' : 'border-outline-variant hover:bg-surface-container')}>
                      <p className="text-sm font-semibold">{t.title}</p>
                      <p className="mt-1 line-clamp-2 text-xs text-on-surface-variant">{t.bodyDisplay}</p>
                    </button>
                  ))}
                </div>
                <Link href="/dashboard/wa/templates/new" className="inline-block text-xs font-semibold text-primary">+ Create a new template</Link>
              </div>
            )
          )}

          {step === 1 && (
            <div className="space-y-4">
              <p className="text-sm font-semibold">Who should get this message?</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <button type="button" onClick={() => setAudienceType('all')} className={cn('rounded-xl border-2 p-3 text-left', audienceType === 'all' ? 'border-primary bg-primary-fixed' : 'border-outline-variant')}>
                  <p className="text-sm font-semibold">Everyone</p>
                  <p className="text-xs text-on-surface-variant">All contacts who can be messaged</p>
                </button>
                <button type="button" onClick={() => setAudienceType('tags')} disabled={!allTags.length} className={cn('rounded-xl border-2 p-3 text-left disabled:opacity-50', audienceType === 'tags' ? 'border-primary bg-primary-fixed' : 'border-outline-variant')}>
                  <p className="text-sm font-semibold">Only some groups</p>
                  <p className="text-xs text-on-surface-variant">{allTags.length ? 'Pick tags, e.g. VIP or Regular' : 'Add tags to contacts first'}</p>
                </button>
              </div>
              {audienceType === 'tags' && (
                <div className="flex flex-wrap gap-1.5">
                  {allTags.map((t) => {
                    const on = chosenTags.includes(t.tag);
                    return (
                      <button key={t.tag} type="button" onClick={() => setChosenTags((c) => (on ? c.filter((x) => x !== t.tag) : [...c, t.tag]))} className={cn('rounded-full px-3 py-1 text-xs', on ? 'bg-primary text-white' : 'bg-surface-container')}>
                        {on && '✓ '}{t.tag} <span className="opacity-70">{t.count}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {preview && (
                <div className="rounded-xl bg-surface-container p-4">
                  <p className="flex items-center gap-2 text-2xl font-bold"><Users size={22} /> {preview.recipients.toLocaleString('en-IN')} <span className="text-sm font-medium text-on-surface-variant">people will get it</span></p>
                  <ul className="mt-2 space-y-0.5 text-xs text-on-surface-variant">
                    {preview.optedOut > 0 && <li>• {preview.optedOut} skipped — they replied STOP</li>}
                    {preview.notOptedIn > 0 && <li>• {preview.notOptedIn} skipped — not confirmed (mark them in Contacts if they agreed)</li>}
                    {preview.capped && <li>• Up to 10,000 people per campaign — the rest can go in the next one</li>}
                  </ul>
                  {!preview.eligible && (
                    <p className="mt-2 text-xs text-error">Nobody here can be messaged yet. <Link href="/dashboard/wa/contacts" className="underline">Add contacts</Link></p>
                  )}
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="space-y-4">
              {!vars.length ? (
                <p className="text-sm text-on-surface-variant">This message has nothing to fill in — everyone gets the same text. Continue.</p>
              ) : (
                <>
                  <p className="text-sm font-semibold">Fill in the blanks</p>
                  {vars.map((v, i) => (
                    <div key={v.index} className="rounded-xl border border-outline-variant p-3">
                      <p className="mb-2 text-sm font-semibold"><span className="rounded bg-amber-100 px-1.5 text-amber-800">{v.label}</span></p>
                      <div className="mb-2 flex flex-wrap gap-2 text-xs">
                        <label className="flex items-center gap-1.5"><input type="radio" checked={v.source === 'contact_name'} onChange={() => setVars((a) => a.map((x, j) => (j === i ? { ...x, source: 'contact_name', text: x.text || 'there' } : x)))} /> Each person&apos;s first name</label>
                        <label className="flex items-center gap-1.5"><input type="radio" checked={v.source === 'text'} onChange={() => setVars((a) => a.map((x, j) => (j === i ? { ...x, source: 'text', text: '' } : x)))} /> Same text for everyone</label>
                      </div>
                      <input
                        value={v.text}
                        onChange={(e) => setVars((a) => a.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                        placeholder={v.source === 'contact_name' ? 'If no name is saved, use… (e.g. there, friend)' : `Type the ${v.label.toLowerCase()}`}
                        maxLength={200}
                        className={inputCls}
                      />
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          {step === 3 && preview && (
            <div className="space-y-4">
              <div>
                <label className="mb-1 block text-sm font-semibold">Campaign name <span className="font-normal text-on-surface-variant">(only you see this)</span></label>
                <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} className={inputCls} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl bg-surface-container p-3">
                  <p className="text-xs text-on-surface-variant">People</p>
                  <p className="text-xl font-bold">{preview.recipients.toLocaleString('en-IN')}</p>
                </div>
                <div className="rounded-xl bg-surface-container p-3">
                  <p className="text-xs text-on-surface-variant">Approx. WhatsApp cost</p>
                  <p className="text-xl font-bold">{inr(preview.estimatedCostInr)}</p>
                  <p className="text-[10px] text-on-surface-variant">Paid to Meta from your Meta account · incl. GST · only delivered messages</p>
                </div>
              </div>
              {tierWarning && (
                <p className="flex gap-2 rounded-xl bg-amber-50 p-3 text-xs text-amber-900">
                  <AlertTriangle size={16} className="shrink-0" />
                  Your number can currently message {preview.tierLimit?.toLocaleString('en-IN')} new people a day. Extra messages may fail today — WhatsApp raises the limit as you send good messages.
                </p>
              )}
              <div>
                <p className="mb-1 text-sm font-semibold">When?</p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => setWhen('now')} className={cn('rounded-lg border-2 px-4 py-2 text-sm', when === 'now' ? 'border-primary bg-primary-fixed' : 'border-outline-variant')}>Send now</button>
                  <button type="button" onClick={() => setWhen('later')} className={cn('rounded-lg border-2 px-4 py-2 text-sm', when === 'later' ? 'border-primary bg-primary-fixed' : 'border-outline-variant')}>Schedule</button>
                  {when === 'later' && <input type="datetime-local" value={scheduledLocal} min={localNowPlus(5)} onChange={(e) => setScheduledLocal(e.target.value)} className="rounded-lg border border-outline-variant bg-transparent px-3 py-2 text-sm" />}
                </div>
              </div>
              <div className="rounded-xl border border-dashed border-outline-variant p-3">
                <p className="text-sm font-semibold">Send a test to yourself first <span className="font-normal text-on-surface-variant">(recommended)</span></p>
                <div className="mt-2 flex gap-2">
                  <input value={testPhone} onChange={(e) => setTestPhone(e.target.value)} placeholder="Your mobile number" inputMode="tel" className={inputCls} />
                  <button type="button" onClick={sendTest} disabled={testing || !testPhone.trim()} className="shrink-0 rounded-lg border border-primary px-4 text-sm font-semibold text-primary disabled:opacity-50">{testing ? 'Sending…' : 'Send test'}</button>
                </div>
              </div>
              <button type="button" onClick={launch} disabled={sending || !name.trim() || !preview.recipients} className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary py-3 text-sm font-bold text-on-primary disabled:opacity-50">
                {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                {when === 'now' ? `Send to ${preview.recipients.toLocaleString('en-IN')} people` : 'Schedule campaign'}
              </button>
            </div>
          )}

          {step < 3 && (
            <div className="mt-6 flex justify-between">
              <button type="button" onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0} className="rounded-lg border border-outline-variant px-4 py-2 text-sm disabled:opacity-0">Back</button>
              <button type="button" onClick={() => setStep((s) => s + 1)} disabled={!canNext} className="rounded-lg bg-primary px-5 py-2 text-sm font-semibold text-on-primary disabled:opacity-50">Next</button>
            </div>
          )}
        </div>

        <div className="space-y-2 lg:sticky lg:top-4 lg:self-start">
          <p className="text-sm font-semibold">What people will see</p>
          {template ? (
            <WaPreview headerText={template.headerText} body={template.bodyDisplay} footerText={template.footerText} buttons={template.buttons} values={step >= 2 ? sampleValues : Object.fromEntries(template.variables.map((v) => [v.label, v.example]))} businessName={activeBusiness?.name} />
          ) : (
            <div className="rounded-2xl border border-dashed border-outline-variant p-8 text-center text-sm text-on-surface-variant">Pick a message to see it here</div>
          )}
        </div>
      </div>
    </div>
  );
}
