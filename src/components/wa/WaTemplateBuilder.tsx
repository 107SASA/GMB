'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bold, CheckCircle2, Circle, Loader2, Plus, Sparkles, Trash2, Wand2, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useBusiness } from '@/context/BusinessContext';
import WaPreview from '@/components/wa/WaPreview';
import {
  CATEGORY_HELP,
  LANGUAGES,
  STOP_BUTTON,
  TEMPLATE_STARTERS,
  templateProblems,
  toMetaBody,
  type TemplateButtonInput,
  type TemplateStarter,
} from '@/lib/wa/templateText';

type Category = 'MARKETING' | 'UTILITY';
type StartMode = 'pick' | 'ai' | 'form';

interface Form {
  title: string;
  category: Category;
  language: string;
  headerText: string;
  bodyDisplay: string;
  footerText: string;
  buttons: TemplateButtonInput[];
  examples: Record<string, string>;
}

const EMPTY: Form = { title: '', category: 'MARKETING', language: 'en', headerText: '', bodyDisplay: '', footerText: '', buttons: [], examples: {} };

const inputCls = 'w-full rounded-lg border border-outline-variant bg-transparent px-3 py-2 text-sm outline-none focus:border-primary';

export default function WaTemplateBuilder() {
  const router = useRouter();
  const params = useSearchParams();
  const copyId = params.get('copy');
  const { activeBusiness } = useBusiness();
  const [mode, setMode] = useState<StartMode>(copyId ? 'form' : 'pick');
  const [form, setForm] = useState<Form>(EMPTY);
  const [aiGoal, setAiGoal] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  // "Make a copy" / "Fix & resubmit" — start from an existing template.
  useEffect(() => {
    if (!copyId) return;
    fetch('/api/wa/templates')
      .then((r) => r.json())
      .then((j) => {
        const t = j?.templates?.find((x: any) => x.id === copyId);
        if (!t) return;
        setForm({
          title: `${t.title} (new)`.slice(0, 80),
          category: t.category === 'UTILITY' ? 'UTILITY' : 'MARKETING',
          language: t.language,
          headerText: t.headerText || '',
          bodyDisplay: t.bodyDisplay,
          footerText: t.footerText || '',
          buttons: t.buttons || [],
          examples: Object.fromEntries((t.variables || []).map((v: any) => [v.label, v.example])),
        });
      })
      .catch(() => {});
  }, [copyId]);

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));
  const variables = useMemo(() => toMetaBody(form.bodyDisplay).variables, [form.bodyDisplay]);
  const problems = useMemo(() => templateProblems(form), [form]);
  const metaLength = useMemo(() => toMetaBody(form.bodyDisplay).body.length, [form.bodyDisplay]);

  const pickStarter = (s: TemplateStarter) => {
    setForm({ title: s.title, category: s.category, language: 'en', headerText: s.headerText || '', bodyDisplay: s.bodyDisplay, footerText: s.footerText || '', buttons: s.buttons, examples: s.examples });
    setMode('form');
  };

  const writeWithAi = async () => {
    if (aiGoal.trim().length < 5) return toast.error('Tell us in a few words what you want to send.');
    setAiBusy(true);
    try {
      const res = await fetch('/api/wa/templates/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal: aiGoal, language: form.language }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'AI could not write it.');
      const d = json.draft;
      setForm((f) => ({ ...f, title: d.title, category: d.category, headerText: d.headerText, bodyDisplay: d.bodyDisplay, footerText: d.footerText, buttons: d.buttons, examples: d.examples }));
      setMode('form');
      toast.success('Here is a draft — change anything you like.');
    } catch (e: any) {
      toast.error(e?.message || 'AI could not write it.');
    } finally {
      setAiBusy(false);
    }
  };

  /** Insert text at the cursor in the message box. */
  const insert = (text: string, wrap = false) => {
    const el = bodyRef.current;
    const value = form.bodyDisplay;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const selected = value.slice(start, end);
    const piece = wrap ? `*${selected || 'bold text'}*` : text;
    const next = value.slice(0, start) + piece + value.slice(end);
    set('bodyDisplay', next);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = start + piece.length;
      el?.setSelectionRange(pos, pos);
    });
  };

  const addVariable = () => {
    const label = prompt('What is this detail called? (e.g. Offer, Last date, Order number)');
    const clean = (label || '').replace(/[{}]/g, '').trim().slice(0, 30);
    if (clean) insert(`{{${clean}}}`);
  };

  const setButton = (i: number, patch: Partial<TemplateButtonInput>) =>
    set('buttons', form.buttons.map((b, j) => (j === i ? { ...b, ...patch } : b)));
  const addButton = (b: TemplateButtonInput) => form.buttons.length < 3 && set('buttons', [...form.buttons, b]);
  const hasStop = form.buttons.some((b) => /stop/i.test(b.text));

  const submit = async () => {
    if (problems.length) return;
    setSubmitting(true);
    setServerError(null);
    try {
      const res = await fetch('/api/wa/templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Could not submit.');
      toast.success('Sent to WhatsApp for approval. We will update the status here automatically.');
      router.push('/dashboard/wa/templates');
    } catch (e: any) {
      setServerError(e?.message || 'Could not submit.');
    } finally {
      setSubmitting(false);
    }
  };

  // ── Start screen ──────────────────────────────────────────────────────────
  if (mode !== 'form') {
    return (
      <div className="space-y-5">
        <Link href="/dashboard/wa/templates" className="inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-on-surface"><ArrowLeft size={14} /> Templates</Link>
        <h1 className="text-xl font-bold text-on-surface">New message template</h1>

        <div className="grid gap-3 md:grid-cols-3">
          {([
            ['pick', '📋', 'Use a ready-made one', 'Offers, festival wishes, reminders and more.'],
            ['ai', '✨', 'Let AI write it', 'Say what you want to send; AI writes it for you.'],
            ['form', '✍️', 'Write my own', 'Start with an empty message.'],
          ] as [StartMode, string, string, string][]).map(([m, emoji, title, text]) => (
            <button key={m} type="button" onClick={() => setMode(m)} className={cn('rounded-2xl border-2 p-4 text-left transition-colors', mode === m ? 'border-primary bg-primary-fixed' : 'border-outline-variant hover:bg-surface-container')}>
              <p className="text-2xl">{emoji}</p>
              <p className="mt-1 font-semibold text-on-surface">{title}</p>
              <p className="text-xs text-on-surface-variant">{text}</p>
            </button>
          ))}
        </div>

        {mode === 'pick' && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {TEMPLATE_STARTERS.map((s) => (
              <button key={s.id} type="button" onClick={() => pickStarter(s)} className="rounded-2xl border border-outline-variant bg-surface-container-lowest p-4 text-left hover:border-primary">
                <p className="font-semibold">{s.emoji} {s.title}</p>
                <p className="mt-1 line-clamp-3 whitespace-pre-line text-xs text-on-surface-variant">{s.bodyDisplay}</p>
                <p className="mt-2 text-xs font-semibold text-primary">Use this →</p>
              </button>
            ))}
          </div>
        )}

        {mode === 'ai' && (
          <div className="max-w-2xl space-y-3 rounded-2xl border border-outline-variant bg-surface-container-lowest p-5">
            <label className="block text-sm font-semibold">What do you want to tell your customers?</label>
            <textarea
              value={aiGoal}
              onChange={(e) => setAiGoal(e.target.value)}
              rows={3}
              maxLength={500}
              placeholder="e.g. Diwali offer: 20% off on all hair services till 5th November"
              className={inputCls}
            />
            <div className="flex flex-wrap items-center gap-3">
              <select value={form.language} onChange={(e) => set('language', e.target.value)} className="rounded-lg border border-outline-variant bg-transparent px-3 py-2 text-sm">
                {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
              </select>
              <button type="button" onClick={writeWithAi} disabled={aiBusy} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary disabled:opacity-60">
                {aiBusy ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />} {aiBusy ? 'Writing…' : 'Write it for me'}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── Builder ───────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => setMode('pick')} className="inline-flex items-center gap-1 text-sm text-on-surface-variant hover:text-on-surface"><ArrowLeft size={14} /> Start over</button>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-5 rounded-2xl border border-outline-variant bg-surface-container-lowest p-5">
          <div>
            <label className="mb-1 block text-sm font-semibold">Template name <span className="font-normal text-on-surface-variant">(only you see this)</span></label>
            <input value={form.title} onChange={(e) => set('title', e.target.value)} maxLength={80} placeholder="e.g. Diwali offer 2026" className={inputCls} />
          </div>

          <div>
            <p className="mb-1 text-sm font-semibold">What kind of message is it?</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {(['MARKETING', 'UTILITY'] as Category[]).map((c) => (
                <button key={c} type="button" onClick={() => set('category', c)} className={cn('rounded-xl border-2 p-3 text-left', form.category === c ? 'border-primary bg-primary-fixed' : 'border-outline-variant')}>
                  <p className="text-sm font-semibold">{CATEGORY_HELP[c].label}</p>
                  <p className="text-xs text-on-surface-variant">{CATEGORY_HELP[c].help}</p>
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-on-surface-variant">
              {form.category === 'UTILITY'
                ? 'Utility must not sell anything — an offer or discount makes WhatsApp change it to Marketing (higher charge) or reject it.'
                : 'Marketing costs more per message and goes only to people who agreed to promotions. Keep the “Stop promotions” button.'}{' '}
              <a href="/dashboard/wa/templates" className="font-semibold text-primary underline">See the full guide</a>
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-sm font-semibold">Language</label>
              <select value={form.language} onChange={(e) => set('language', e.target.value)} className={inputCls}>
                {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-sm font-semibold">Heading <span className="font-normal text-on-surface-variant">(optional)</span></label>
              <input value={form.headerText} onChange={(e) => set('headerText', e.target.value)} maxLength={60} placeholder="e.g. Diwali Special 🪔" className={inputCls} />
            </div>
          </div>

          <div>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-semibold">Message</label>
              <span className={cn('text-xs', metaLength > 1024 ? 'text-error' : 'text-on-surface-variant')}>{metaLength} / 1024</span>
            </div>
            <div className="mb-1.5 flex flex-wrap gap-1.5">
              <button type="button" onClick={() => insert('{{Customer name}}')} className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800"><Plus size={12} /> Customer name</button>
              <button type="button" onClick={addVariable} className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800"><Plus size={12} /> Other detail (offer, date…)</button>
              <button type="button" onClick={() => insert('', true)} className="inline-flex items-center gap-1 rounded-full bg-surface-container px-2.5 py-1 text-xs" title="Make selected text bold"><Bold size={12} /> Bold</button>
            </div>
            <textarea
              ref={bodyRef}
              value={form.bodyDisplay}
              onChange={(e) => set('bodyDisplay', e.target.value)}
              rows={7}
              placeholder={'Hi {{Customer name}}, …'}
              className={cn(inputCls, 'font-[inherit] leading-relaxed')}
            />
            <p className="mt-1 text-xs text-on-surface-variant">Yellow chips like <b>{'{{Customer name}}'}</b> are filled in for each person when you send.</p>
          </div>

          {variables.length > 0 && (
            <div className="rounded-xl bg-surface-container p-3">
              <p className="text-sm font-semibold">Example values</p>
              <p className="mb-2 text-xs text-on-surface-variant">WhatsApp checks your message with these examples. Use realistic ones.</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {variables.map((v) => (
                  <label key={v.label} className="text-xs font-medium text-on-surface-variant">
                    {v.label}
                    <input
                      value={form.examples[v.label] || ''}
                      onChange={(e) => set('examples', { ...form.examples, [v.label]: e.target.value })}
                      maxLength={100}
                      placeholder={/name/i.test(v.label) ? 'Rahul' : 'example'}
                      className={cn(inputCls, 'mt-0.5 bg-surface-container-lowest')}
                    />
                  </label>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="mb-1 block text-sm font-semibold">Footer <span className="font-normal text-on-surface-variant">(optional, small grey text)</span></label>
            <input value={form.footerText} onChange={(e) => set('footerText', e.target.value)} maxLength={60} placeholder={form.category === 'MARKETING' ? 'Reply STOP to stop offers' : ''} className={inputCls} />
          </div>

          <div>
            <p className="mb-1 text-sm font-semibold">Buttons <span className="font-normal text-on-surface-variant">(optional, up to 3)</span></p>
            <div className="space-y-2">
              {form.buttons.map((b, i) => (
                <div key={i} className="flex flex-wrap items-center gap-2 rounded-xl border border-outline-variant p-2">
                  <span className="w-24 shrink-0 text-xs font-semibold text-on-surface-variant">{b.type === 'URL' ? 'Website' : b.type === 'PHONE_NUMBER' ? 'Call' : 'Quick reply'}</span>
                  <input value={b.text} onChange={(e) => setButton(i, { text: e.target.value })} maxLength={25} placeholder="Button label" className={cn(inputCls, 'min-w-[140px] flex-1')} />
                  {b.type === 'URL' && <input value={b.url || ''} onChange={(e) => setButton(i, { url: e.target.value })} placeholder="https://yourshop.com" className={cn(inputCls, 'min-w-[180px] flex-1')} />}
                  {b.type === 'PHONE_NUMBER' && <input value={b.phone || ''} onChange={(e) => setButton(i, { phone: e.target.value })} placeholder="+919876543210" className={cn(inputCls, 'min-w-[160px] flex-1')} />}
                  <button type="button" onClick={() => set('buttons', form.buttons.filter((_, j) => j !== i))} className="p-1 text-on-surface-variant hover:text-error" aria-label="Remove button"><X size={16} /></button>
                </div>
              ))}
            </div>
            {form.buttons.length < 3 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button type="button" onClick={() => addButton({ type: 'QUICK_REPLY', text: '' })} className="rounded-full border border-outline-variant px-3 py-1 text-xs">+ Quick reply</button>
                {!form.buttons.some((b) => b.type === 'URL') && <button type="button" onClick={() => addButton({ type: 'URL', text: 'Visit website', url: '' })} className="rounded-full border border-outline-variant px-3 py-1 text-xs">+ Website link</button>}
                {!form.buttons.some((b) => b.type === 'PHONE_NUMBER') && <button type="button" onClick={() => addButton({ type: 'PHONE_NUMBER', text: 'Call us', phone: '' })} className="rounded-full border border-outline-variant px-3 py-1 text-xs">+ Call button</button>}
                {form.category === 'MARKETING' && !hasStop && <button type="button" onClick={() => addButton(STOP_BUTTON)} className="rounded-full border border-primary px-3 py-1 text-xs text-primary">+ “Stop promotions” (recommended)</button>}
              </div>
            )}
          </div>
        </div>

        <div className="space-y-3 lg:sticky lg:top-4 lg:self-start">
          <p className="text-sm font-semibold">Preview</p>
          <WaPreview headerText={form.headerText} body={form.bodyDisplay} footerText={form.footerText} buttons={form.buttons} values={form.examples} businessName={activeBusiness?.name} />

          <div className="rounded-2xl border border-outline-variant bg-surface-container-lowest p-4">
            {problems.length ? (
              <>
                <p className="mb-2 flex items-center gap-1.5 text-sm font-semibold"><Wand2 size={15} /> Before you submit</p>
                <ul className="space-y-1.5">
                  {problems.map((p) => (
                    <li key={p} className="flex gap-1.5 text-xs text-on-surface-variant"><Circle size={12} className="mt-0.5 shrink-0" />{p}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="flex items-center gap-1.5 text-sm font-semibold text-green-700"><CheckCircle2 size={16} /> Looks good — ready to send to WhatsApp</p>
            )}
            {serverError && <p className="mt-2 text-xs text-error">{serverError}</p>}
            <button
              type="button"
              onClick={submit}
              disabled={!!problems.length || submitting}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-on-primary disabled:opacity-50"
            >
              {submitting ? <Loader2 size={16} className="animate-spin" /> : null}
              {submitting ? 'Submitting…' : 'Submit for approval'}
            </button>
            <p className="mt-2 text-[11px] text-on-surface-variant">WhatsApp usually approves in a few minutes (up to 24 hours). You will see the status on the Templates page.</p>
          </div>
          {form.buttons.length > 0 && (
            <button type="button" onClick={() => set('buttons', [])} className="inline-flex items-center gap-1 text-xs text-on-surface-variant hover:text-error"><Trash2 size={12} /> Remove all buttons</button>
          )}
        </div>
      </div>
    </div>
  );
}
