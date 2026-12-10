'use client';

import { useState, useEffect, useRef } from 'react';
import { useBusiness } from '@/context/BusinessContext';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { PhoneNumberInput } from '@/components/shared/PhoneNumberInput';
import {
  Building2,
  Bot,
  Bell,
  Tag,
  X,
  CheckCircle2,
  AlertCircle,
  Info,
  Users,
} from 'lucide-react';
import BrandColorsCard from '@/components/settings/BrandColorsCard';
import TeamCard from '@/components/settings/TeamCard';

type Tab = 'business' | 'ai-agent' | 'notifications' | 'team';
type SaveState = 'idle' | 'saving' | 'saved' | 'error';

const TABS: { id: Tab; label: string; icon: React.ElementType; superAdminOnly?: boolean; ownerOnly?: boolean }[] = [
  { id: 'business', label: 'Business Profile', icon: Building2 },
  { id: 'ai-agent', label: 'AI Agent', icon: Bot, superAdminOnly: true },
  { id: 'notifications', label: 'Notifications', icon: Bell },
  // The business owner's staff logins — owners only (staff never see it).
  { id: 'team', label: 'Team', icon: Users, ownerOnly: true },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function SaveButton({ state, onSave }: { state: SaveState; onSave: () => void }) {
  return (
    <button
      onClick={onSave}
      disabled={state === 'saving'}
      className="px-6 py-2.5 bg-primary hover:bg-primary/90 disabled:opacity-60 text-white rounded-xl font-semibold text-sm transition-all flex items-center gap-2"
    >
      {state === 'saving' && (
        <svg className="animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
        </svg>
      )}
      {state === 'saving' ? 'Saving…' : state === 'saved' ? '✓ Saved' : 'Save Changes'}
    </button>
  );
}

function inputCls(extra = '') {
  return `w-full border border-outline-variant rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary bg-surface-container-lowest ${extra}`;
}

function LabelRow({ label, hint }: { label: string; hint?: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <label className="block text-xs font-semibold text-on-surface-variant">{label}</label>
      {hint && (
        <div className="relative group cursor-pointer">
          <Info className="w-3.5 h-3.5 text-outline" />
          <div className="absolute z-10 bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block bg-primary text-white text-xs rounded-lg px-3 py-2 w-64 leading-relaxed card-shadow">
            {hint}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// AI preview text
// ---------------------------------------------------------------------------

function getAIPreview(personality: string, tone: string, businessName: string): string {
  const name = businessName || 'your business';
  if (personality === 'Professional' && tone === 'Formal')
    return `Hello! Thank you for reaching out to ${name}. I'm here to assist you with any questions about our services.`;
  if (personality === 'Professional' && tone === 'Conversational')
    return `Hi there! Thanks for contacting ${name}. How can I help you today?`;
  if (personality === 'Professional' && tone === 'Casual')
    return `Hey! Thanks for reaching out to ${name}. What can I do for you?`;
  if (personality === 'Friendly' && tone === 'Formal')
    return `Good day! We at ${name} are delighted to hear from you. How may I be of assistance?`;
  if (personality === 'Friendly' && tone === 'Conversational')
    return `Hey there! 👋 Thanks for messaging ${name}! How can I help you today?`;
  if (personality === 'Friendly' && tone === 'Casual')
    return `Hey! 😊 So happy you reached out to ${name}! What's up?`;
  if (personality === 'Enthusiastic' && tone === 'Formal')
    return `Welcome! We at ${name} are thrilled to connect with you. How may I assist you today?`;
  if (personality === 'Enthusiastic' && tone === 'Conversational')
    return `Hi! 🎉 Awesome to hear from you! I'm the AI assistant for ${name} — what can I help with?`;
  if (personality === 'Enthusiastic' && tone === 'Casual')
    return `Hey hey! 🚀 Amazing that you reached out to ${name}! What's on your mind?`;
  return `Hello! Thank you for reaching out to ${name}.`;
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function SettingsPage() {
  const [activeTab, setActiveTab] = useState<Tab>('business');
  const { activeBusiness } = useBusiness();
  const { isSuperAdmin, isOwner, loading: roleLoading } = useCurrentUserRole();

  // The "AI Agent" tab configures the WhatsApp AI Agent, which is a Super
  // Admin–exclusive feature — hide it entirely for normal users.
  const visibleTabs = TABS.filter(tab => (!tab.superAdminOnly || isSuperAdmin) && (!tab.ownerOnly || isOwner));

  // ── Business Profile state ──────────────────────────────────────────────
  const [bpForm, setBpForm] = useState({
    name: '',
    category: '',
    description: '',
    phone: '',
    website: '',
    address: '',
    googleMapsUrl: '',
    placeId: '',
    whatsappNumber: '',
    metaBusinessProfileUrl: '',
    facebookPageUrl: '',
    instagramUrl: '',
    services: '',
    offers: '',
    uniqueSellingPoints: '',
  });
  const [bpKeywords, setBpKeywords] = useState<string[]>([]);
  const [bpKeywordInput, setBpKeywordInput] = useState('');
  // Google monthly searches per keyword (lowercased) — cached and capped server-side.
  const [kwVolumes, setKwVolumes] = useState<Record<string, number | null>>({});
  const kwAskedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const missing = bpKeywords.filter((k) => !kwAskedRef.current.has(k.toLowerCase()));
    if (!missing.length) return;
    const t = setTimeout(async () => {
      missing.forEach((k) => kwAskedRef.current.add(k.toLowerCase()));
      try {
        const res = await fetch('/api/onboarding/keyword-volume', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keywords: missing }),
        });
        const json = await res.json();
        if (json.success && json.volumes) {
          setKwVolumes((prev) => ({ ...prev, ...Object.fromEntries(Object.entries(json.volumes).map(([k, v]) => [k.toLowerCase(), v as number | null])) }));
        }
      } catch { /* volume is a hint only */ }
    }, 1200);
    return () => clearTimeout(t);
  }, [bpKeywords]);
  const [bpDescLen, setBpDescLen] = useState(0);
  const [bpSaveState, setBpSaveState] = useState<SaveState>('idle');
  const [bpError, setBpError] = useState('');
  const [bpLoaded, setBpLoaded] = useState(false);

  // ── AI Agent state ──────────────────────────────────────────────────────
  const [aiForm, setAiForm] = useState({
    aiPersonality: 'Professional',
    tone: 'Formal',
    maxResponseLength: 100,
    systemPrompt: '',
    salesRules: '',
    aiEnabled: true,
    businessId: '',
  });
  const [aiSaveState, setAiSaveState] = useState<SaveState>('idle');
  const [aiError, setAiError] = useState('');

  // ── Notifications state ─────────────────────────────────────────────────
  const [notifPrefs, setNotifPrefs] = useState({
    newLeadWhatsApp: true,
    newLeadEmail: true,
    newReviewEmail: true,
    criticalReviewWhatsApp: true,
    weeklyDigestEmail: true,
    campaignCompletedEmail: true,
    schedulerLowBufferEmail: true,
    // WhatsApp notification channel for platform activity (services/ownerNotify.ts).
    whatsAppNotificationsEnabled: true,
    dailyDigestWhatsApp: true,
    demoBookingWhatsApp: true,
    billingWhatsApp: true,
    postPublishedWhatsApp: true,
    reviewReplyWhatsApp: true,
    reportReadyWhatsApp: true,
    weeklyUpdateWhatsApp: true,
    weeklyReportAlwaysWhatsApp: false,
    performanceDigestWhatsApp: true,
  });
  const [savedRows, setSavedRows] = useState<Set<string>>(new Set());

  // ── Load all data on mount ──────────────────────────────────────────────
  useEffect(() => {
    // Wait for the role check to resolve so we know whether to include the
    // WhatsApp AI Agent config fetch (Super Admin–only) below.
    if (roleLoading) return;

    const load = async () => {
      try {
        const [bRes, aiRes, notifRes] = await Promise.all([
          fetch('/api/business'),
          isSuperAdmin ? fetch('/api/inbox/config') : Promise.resolve(null),
          fetch('/api/user/notifications'),
        ]);

        if (bRes.ok) {
          const b = await bRes.json();
          setBpForm({
            name: b.name ?? '',
            category: b.category ?? '',
            description: b.description ?? '',
            phone: b.phone ?? '',
            website: b.website ?? '',
            address: b.address ?? '',
            googleMapsUrl: b.googleMapsUrl ?? '',
            placeId: b.placeId ?? '',
            whatsappNumber: b.integrations?.whatsappNumber ?? '',
            metaBusinessProfileUrl: b.metaBusinessProfileUrl ?? '',
            facebookPageUrl: b.facebookPageUrl ?? '',
            instagramUrl: b.instagramUrl ?? '',
            services: b.services ?? '',
            offers: b.offers ?? '',
            uniqueSellingPoints: b.intake?.uniqueSellingPoints ?? '',
          });
          setBpKeywords(b.keywords ?? []);
          setBpDescLen((b.description ?? '').length);
          setBpLoaded(true);
        }

        if (aiRes?.ok) {
          const { config } = await aiRes.json();
          setAiForm({
            aiPersonality: config.aiPersonality ?? 'Professional',
            tone: config.tone ?? 'Formal',
            maxResponseLength: config.maxResponseLength ?? 100,
            systemPrompt: config.systemPrompt ?? '',
            salesRules: config.salesRules ?? '',
            aiEnabled: config.aiEnabled ?? true,
            businessId: config.businessId ?? '',
          });
        }

        if (notifRes.ok) {
          const { preferences } = await notifRes.json();
          setNotifPrefs(preferences);
        }
      } catch (err) {
        console.error('Settings load error:', err);
      }
    };
    load();
    // activeBusiness?._id: /api/business returns the ACTIVE business's own
    // profile — this previously only refired on role checks, so switching
    // workspaces left the Business Profile tab showing the PREVIOUS
    // workspace's settings until a full reload.
  }, [roleLoading, isSuperAdmin, activeBusiness?._id]);

  // ── Business Profile save ───────────────────────────────────────────────
  const handleBpSave = async () => {
    if (!activeBusiness?._id) return;
    setBpSaveState('saving');
    setBpError('');
    try {
      const res = await fetch(`/api/business/${activeBusiness._id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: bpForm.name,
          category: bpForm.category,
          description: bpForm.description,
          phone: bpForm.phone,
          website: bpForm.website,
          address: bpForm.address,
          googleMapsUrl: bpForm.googleMapsUrl,
          placeId: bpForm.placeId,
          keywords: bpKeywords,
          'integrations.whatsappNumber': bpForm.whatsappNumber,
          metaBusinessProfileUrl: bpForm.metaBusinessProfileUrl,
          facebookPageUrl: bpForm.facebookPageUrl,
          instagramUrl: bpForm.instagramUrl,
          services: bpForm.services,
          offers: bpForm.offers,
          uniqueSellingPoints: bpForm.uniqueSellingPoints,
        }),
      });
      const data = await res.json();
      if (!res.ok) { setBpError(data.error || 'Save failed.'); setBpSaveState('error'); return; }
      setBpSaveState('saved');
      setTimeout(() => setBpSaveState('idle'), 2000);
    } catch {
      setBpError('Network error. Please try again.');
      setBpSaveState('error');
    }
  };

  // ── AI Agent save ───────────────────────────────────────────────────────
  const handleAiSave = async () => {
    setAiSaveState('saving');
    setAiError('');
    try {
      const res = await fetch('/api/inbox/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: aiForm.businessId,
          systemPrompt: aiForm.systemPrompt,
          aiTone: `${aiForm.aiPersonality} / ${aiForm.tone}`,
          salesRules: aiForm.salesRules,
          aiEnabled: aiForm.aiEnabled,
          aiPersonality: aiForm.aiPersonality,
          tone: aiForm.tone,
          maxResponseLength: aiForm.maxResponseLength,
        }),
      });
      const data = await res.json();
      if (!res.ok) { setAiError(data.error || 'Save failed.'); setAiSaveState('error'); return; }
      setAiSaveState('saved');
      setTimeout(() => setAiSaveState('idle'), 2000);
    } catch {
      setAiError('Network error. Please try again.');
      setAiSaveState('error');
    }
  };

  // ── Notification toggle ─────────────────────────────────────────────────
  const handleNotifToggle = async (key: keyof typeof notifPrefs) => {
    const updated = { ...notifPrefs, [key]: !notifPrefs[key] };
    setNotifPrefs(updated);
    try {
      const res = await fetch('/api/user/notifications', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferences: updated }),
      });
      if (res.ok) {
        setSavedRows(prev => new Set([...prev, key]));
        setTimeout(() => setSavedRows(prev => { const n = new Set(prev); n.delete(key); return n; }), 1000);
      }
    } catch {
      // Silently revert on error
      setNotifPrefs(notifPrefs);
    }
  };

  // ── Keywords helpers ────────────────────────────────────────────────────
  const handleKeywordAdd = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const val = bpKeywordInput.trim();
    if (!val || bpKeywords.includes(val) || bpKeywords.length >= 20) return;
    setBpKeywords(prev => [...prev, val]);
    setBpKeywordInput('');
  };

  const handleKeywordRemove = (kw: string) => {
    setBpKeywords(prev => prev.filter(k => k !== kw));
  };

  // ── Render ──────────────────────────────────────────────────────────────
  return (
    <div className="p-6 max-w-4xl mx-auto">
      <h1 className="font-heading text-2xl font-bold text-on-surface mb-1">Settings</h1>
      <p className="text-sm text-on-surface-variant mb-6">Manage your business profile, AI agent, notifications, and integrations.</p>

      {/* Tab bar — horizontally scrollable on narrow screens */}
      <div className="overflow-x-auto mb-6 border-b border-outline-variant pb-1 -mx-4 sm:mx-0 px-4 sm:px-0">
        <div className="flex gap-2 min-w-max sm:min-w-0 sm:flex-wrap">
          {visibleTabs.map(tab => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex items-center gap-2 px-3 sm:px-4 py-2.5 rounded-xl text-sm font-semibold transition-all border whitespace-nowrap ${
                  active
                    ? 'bg-primary-fixed text-primary border-primary-fixed-dim shadow-sm'
                    : 'text-on-surface-variant border-transparent hover:text-on-surface hover:bg-surface'
                }`}
              >
                <Icon className="w-4 h-4" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ─── Tab 1: Business Profile ──────────────────────────────────── */}
      {activeTab === 'business' && (
        <div className="space-y-6">
          <div className="bg-error-container border border-error-container rounded-2xl px-5 py-4 flex gap-3 text-sm text-on-error-container">
            <Info className="w-5 h-5 shrink-0 mt-0.5 text-error" />
            <span>
              Changes here update your <strong>Growwmatics AI profile</strong>. To update your live Google Business Profile, use the{' '}
              <strong>Google Business Profile dashboard</strong> directly.
            </span>
          </div>

          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-6 space-y-5">
            <h2 className="text-base font-bold text-on-surface">Business Details</h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
              <div>
                <LabelRow label="Business Name *" />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.name}
                  onChange={e => setBpForm(p => ({ ...p, name: e.target.value }))}
                  placeholder="Acme Training Institute"
                />
              </div>
              <div>
                <LabelRow label="Primary Category" />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.category}
                  onChange={e => setBpForm(p => ({ ...p, category: e.target.value }))}
                  placeholder="IT Training Institute"
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <div className="flex items-center justify-between mb-1">
                  <LabelRow label="Business Description" />
                  <span className={`text-xs ${bpDescLen > 750 ? 'text-error font-semibold' : 'text-outline'}`}>
                    {bpDescLen}/750
                  </span>
                </div>
                <textarea
                  rows={4}
                  className={inputCls('resize-none')}
                  value={bpForm.description}
                  maxLength={750}
                  onChange={e => { setBpForm(p => ({ ...p, description: e.target.value })); setBpDescLen(e.target.value.length); }}
                  placeholder="Describe what your business does…"
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <LabelRow
                  label="Services you offer"
                  hint="Separate with commas. Used by your SEO plan, reports and AI posts — remove anything you don't really offer."
                />
                <textarea
                  rows={2}
                  maxLength={1500}
                  className={inputCls('mt-1 resize-none')}
                  value={bpForm.services}
                  onChange={e => setBpForm(p => ({ ...p, services: e.target.value }))}
                  placeholder="e.g. Custom cakes, Wedding orders, Daily bread, Catering"
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <LabelRow
                  label="What makes you different"
                  hint="Your unique selling points, in your own words. AI posts use only what you write here."
                />
                <textarea
                  rows={2}
                  maxLength={600}
                  className={inputCls('mt-1 resize-none')}
                  value={bpForm.uniqueSellingPoints}
                  onChange={e => setBpForm(p => ({ ...p, uniqueSellingPoints: e.target.value }))}
                  placeholder="e.g. Only bakery in the area using organic flour, same-day delivery"
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <LabelRow label="Current offer" hint="Optional. Leave empty if you have no offer running." />
                <input
                  maxLength={600}
                  className={inputCls('mt-1')}
                  value={bpForm.offers}
                  onChange={e => setBpForm(p => ({ ...p, offers: e.target.value }))}
                  placeholder="e.g. 20% off your first order this month"
                />
              </div>
              <div>
                <LabelRow label="Phone Number" />
                <PhoneNumberInput
                  className="mt-1 rounded-xl [&_input]:py-2.5 [&_select]:py-2.5"
                  value={bpForm.phone}
                  onChange={v => setBpForm(p => ({ ...p, phone: v }))}
                />
              </div>
              <div>
                <LabelRow label="Website URL" />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.website}
                  onChange={e => setBpForm(p => ({ ...p, website: e.target.value }))}
                  placeholder="https://example.com"
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <LabelRow label="Full Address" />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.address}
                  onChange={e => setBpForm(p => ({ ...p, address: e.target.value }))}
                  placeholder="123 Main St, City, State"
                />
              </div>
              <div>
                <LabelRow label="Google Maps URL" />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.googleMapsUrl}
                  onChange={e => setBpForm(p => ({ ...p, googleMapsUrl: e.target.value }))}
                  placeholder="https://maps.google.com/…"
                />
              </div>
              <div>
                <LabelRow
                  label="Google Place ID"
                  hint="Found in your Google Maps URL after 'placeid=' — used to generate direct review links for your customers."
                />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.placeId}
                  onChange={e => setBpForm(p => ({ ...p, placeId: e.target.value }))}
                  placeholder="ChIJN1t_tDeuEmsRUsoyG83frY4"
                />
              </div>
              <div>
                <LabelRow label="WhatsApp Number" />
                <PhoneNumberInput
                  className="mt-1 rounded-xl [&_input]:py-2.5 [&_select]:py-2.5"
                  value={bpForm.whatsappNumber}
                  onChange={v => setBpForm(p => ({ ...p, whatsappNumber: v }))}
                />
              </div>
              <div>
                <LabelRow label="Meta Business Profile URL" hint="Optional." />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.metaBusinessProfileUrl}
                  onChange={e => setBpForm(p => ({ ...p, metaBusinessProfileUrl: e.target.value }))}
                  placeholder="https://business.facebook.com/…"
                />
              </div>
              <div>
                <LabelRow label="Facebook Page" hint="Optional." />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.facebookPageUrl}
                  onChange={e => setBpForm(p => ({ ...p, facebookPageUrl: e.target.value }))}
                  placeholder="https://facebook.com/…"
                />
              </div>
              <div>
                <LabelRow label="Instagram URL" hint="Optional." />
                <input
                  className={inputCls('mt-1')}
                  value={bpForm.instagramUrl}
                  onChange={e => setBpForm(p => ({ ...p, instagramUrl: e.target.value }))}
                  placeholder="https://instagram.com/…"
                />
              </div>
            </div>

            {/* Keywords tag input */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <LabelRow
                  label="Keywords"
                  hint="Your SEO plan and AI posts follow these. A keyword you remove is also dropped from your SEO plan and won't be added back by later reports."
                />
                <span className="text-xs text-outline">{bpKeywords.length}/20</span>
              </div>
              <div className="border border-outline-variant rounded-xl p-3 min-h-[52px] flex flex-wrap gap-2 bg-surface-container-lowest focus-within:ring-2 focus-within:ring-primary focus-within:border-primary">
                {bpKeywords.map(kw => (
                  <span
                    key={kw}
                    className="flex items-center gap-1 bg-primary-fixed text-primary text-xs font-semibold px-3 py-1.5 rounded-lg"
                  >
                    <Tag className="w-3 h-3" />
                    {kw}
                    {kw.toLowerCase() in kwVolumes && (
                      <span className="font-normal text-on-surface-variant">
                        · {(kwVolumes[kw.toLowerCase()] ?? 0) > 0 ? `${kwVolumes[kw.toLowerCase()]!.toLocaleString('en-IN')}/mo` : 'few searches'}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => handleKeywordRemove(kw)}
                      className="ml-1 hover:text-error transition-colors"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                {bpKeywords.length < 20 && (
                  <input
                    className="flex-1 min-w-[140px] text-sm outline-none bg-transparent placeholder:text-outline"
                    value={bpKeywordInput}
                    onChange={e => setBpKeywordInput(e.target.value)}
                    onKeyDown={handleKeywordAdd}
                    placeholder="Type a keyword and press Enter…"
                  />
                )}
              </div>
              <p className="text-xs text-outline mt-1">Monthly Google searches are shown next to each keyword. Rank and competitors for every keyword: <a href="/dashboard/seo-plan" className="text-primary hover:underline">SEO Plan → Keywords</a>.</p>
            </div>
          </div>

          {/* Google Business Profile connection — moved here from the old
              Integrations tab; this is where users manage their profile. */}
          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-6 space-y-4">
            <h2 className="text-base font-bold text-on-surface">Google Business Profile</h2>
            <IntegCard
              title="Connection Status"
              connected={!!bpForm.placeId}
              connectedLabel="GBP Place ID configured"
              notConnectedLabel="Place ID not set"
              detail={bpForm.googleMapsUrl ? truncate(bpForm.googleMapsUrl, 48) : undefined}
              action={
                bpForm.googleMapsUrl ? (
                  <a
                    href={bpForm.googleMapsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-primary font-semibold hover:underline"
                  >
                    View on Google Maps →
                  </a>
                ) : (
                  <p className="text-xs text-on-surface-variant">
                    Add your Google Maps URL and Place ID above to connect your profile.
                  </p>
                )
              }
            />
          </div>

          <BrandColorsCard />

          {bpError && (
            <div className="flex items-center gap-2 text-sm text-error bg-error-container border border-error-container rounded-xl px-4 py-3">
              <AlertCircle className="w-4 h-4 shrink-0" />
              {bpError}
            </div>
          )}
          <div className="flex justify-end">
            <SaveButton state={bpSaveState} onSave={handleBpSave} />
          </div>
        </div>
      )}

      {/* ─── Tab 2: AI Agent ──────────────────────────────────────────── */}
      {activeTab === 'ai-agent' && isSuperAdmin && (
        <div className="space-y-6">
          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-6 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-on-surface">WhatsApp AI Agent Configuration</h2>
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <span className="text-sm text-on-surface-variant font-medium">AI Enabled</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={aiForm.aiEnabled}
                  onClick={() => setAiForm(p => ({ ...p, aiEnabled: !p.aiEnabled }))}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                    aiForm.aiEnabled ? 'bg-primary' : 'bg-surface-container-high'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-surface-container-lowest shadow transition-transform ${
                      aiForm.aiEnabled ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
              <div>
                <label className="block text-xs font-semibold text-on-surface-variant mb-1">AI Personality</label>
                <select
                  className={inputCls()}
                  value={aiForm.aiPersonality}
                  onChange={e => setAiForm(p => ({ ...p, aiPersonality: e.target.value }))}
                >
                  <option>Professional</option>
                  <option>Friendly</option>
                  <option>Enthusiastic</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-on-surface-variant mb-1">Response Tone</label>
                <select
                  className={inputCls()}
                  value={aiForm.tone}
                  onChange={e => setAiForm(p => ({ ...p, tone: e.target.value }))}
                >
                  <option>Formal</option>
                  <option>Conversational</option>
                  <option>Casual</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-semibold text-on-surface-variant mb-1">Max Response Length</label>
                <select
                  className={inputCls()}
                  value={aiForm.maxResponseLength}
                  onChange={e => setAiForm(p => ({ ...p, maxResponseLength: Number(e.target.value) }))}
                >
                  <option value={50}>Short (50 words)</option>
                  <option value={100}>Medium (100 words)</option>
                  <option value={200}>Long (200 words)</option>
                </select>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="block text-xs font-semibold text-on-surface-variant">System Prompt</label>
                <span className="text-xs text-outline">{aiForm.systemPrompt.length} chars</span>
              </div>
              <textarea
                rows={6}
                className={inputCls('resize-none')}
                value={aiForm.systemPrompt}
                onChange={e => setAiForm(p => ({ ...p, systemPrompt: e.target.value }))}
                placeholder={`You are a helpful assistant for ${activeBusiness?.name ?? '{businessName}'}. Your job is to qualify leads, answer questions about our courses, and help book demo sessions…`}
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-on-surface-variant mb-1">Sales Rules</label>
              <textarea
                rows={3}
                className={inputCls('resize-none')}
                value={aiForm.salesRules}
                onChange={e => setAiForm(p => ({ ...p, salesRules: e.target.value }))}
                placeholder="Never offer discounts without manager approval. Always collect name and phone before booking."
              />
            </div>
          </div>

          {/* Preview panel */}
          <div className="bg-surface border border-outline-variant rounded-2xl p-5">
            <p className="text-xs font-semibold text-outline uppercase tracking-wider mb-3">How your AI will introduce itself</p>
            <div className="bg-surface-container-lowest border border-outline-variant rounded-xl px-4 py-3 text-sm text-on-surface shadow-sm">
              {getAIPreview(aiForm.aiPersonality, aiForm.tone, activeBusiness?.name ?? '')}
            </div>
            <p className="text-xs text-outline mt-2">Updates live as you change personality and tone settings above.</p>
          </div>

          {aiError && (
            <div className="flex items-center gap-2 text-sm text-error bg-error-container border border-error-container rounded-xl px-4 py-3">
              <AlertCircle className="w-4 h-4 shrink-0" />
              {aiError}
            </div>
          )}
          <div className="flex justify-end">
            <SaveButton state={aiSaveState} onSave={handleAiSave} />
          </div>
        </div>
      )}

      {/* ─── Team (business owner only) ───────────────────────────────── */}
      {activeTab === 'team' && isOwner && <TeamCard />}

      {/* ─── Tab 3: Notifications (in-app only) ───────────────────────── */}
      {activeTab === 'notifications' && (
        <div className="space-y-4">
          <div className="bg-surface border border-outline-variant rounded-2xl px-5 py-4 flex gap-3 text-sm text-on-surface-variant">
            <Info className="w-5 h-5 shrink-0 mt-0.5 text-outline" />
            <span>
              Choose which events show up in your <strong>in-app notifications</strong>. These appear in the
              notification bell inside the dashboard.
            </span>
          </div>
          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl divide-y divide-outline-variant">
            <NotifSection
              title="In-App Notifications"
              rows={[
                {
                  key: 'newLeadWhatsApp',
                  icon: '🔔',
                  label: 'New leads',
                  desc: 'Notify me in-app when a new lead comes in',
                },
                {
                  key: 'newReviewEmail',
                  icon: '⭐',
                  label: 'New reviews',
                  desc: 'Notify me when a new review is posted',
                },
                {
                  key: 'criticalReviewWhatsApp',
                  icon: '⚠️',
                  label: 'Critical reviews (1–2★)',
                  desc: 'Alert me immediately about low-star reviews',
                },
                {
                  key: 'weeklyDigestEmail',
                  icon: '📊',
                  label: 'Weekly summary',
                  desc: 'A weekly recap of leads, reviews, and content stats',
                },
                {
                  key: 'campaignCompletedEmail',
                  icon: '✅',
                  label: 'Campaign completed',
                  desc: 'Notify when a review campaign finishes its sequence',
                },
                {
                  key: 'schedulerLowBufferEmail',
                  icon: '🗓️',
                  label: 'Low content buffer',
                  desc: 'Warn me when scheduled posts run low for the week',
                },
              ]}
              prefs={notifPrefs}
              savedRows={savedRows}
              onToggle={handleNotifToggle}
            />
          </div>

          <div className="bg-surface border border-outline-variant rounded-2xl px-5 py-4 flex gap-3 text-sm text-on-surface-variant">
            <Info className="w-5 h-5 shrink-0 mt-0.5 text-outline" />
            <span>
              Get a <strong>WhatsApp message</strong> about activity on your account. High-value events
              (new lead, demo booking, critical review, billing, report ready) are sent immediately;
              routine activity (posts, photos, review replies) is rolled into one daily summary at ~7pm.
            </span>
          </div>
          <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl divide-y divide-outline-variant">
            <NotifSection
              title="WhatsApp Notifications"
              rows={[
                {
                  key: 'whatsAppNotificationsEnabled',
                  icon: '📱',
                  label: 'WhatsApp notifications',
                  desc: 'Master switch — turn all WhatsApp messages below on or off',
                },
                {
                  key: 'newLeadWhatsApp',
                  icon: '🔔',
                  label: 'New lead',
                  desc: 'Message me the moment a new lead comes in',
                },
                {
                  key: 'demoBookingWhatsApp',
                  icon: '📅',
                  label: 'Demo booking',
                  desc: 'Message me when a demo is requested or booked',
                },
                {
                  key: 'criticalReviewWhatsApp',
                  icon: '⚠️',
                  label: 'Critical review',
                  desc: 'Message me immediately about a 1–2★ review',
                },
                {
                  key: 'billingWhatsApp',
                  icon: '💳',
                  label: 'Billing',
                  desc: 'Message me about activation, renewals and payment issues',
                },
                {
                  key: 'reportReadyWhatsApp',
                  icon: '📄',
                  label: 'Report ready',
                  desc: 'Message me when a new audit report is generated',
                },
                {
                  key: 'weeklyUpdateWhatsApp',
                  icon: '🗓️',
                  label: 'Weekly update',
                  desc: 'A weekly summary when there are new reviews, changes or actions for you (performance updates are limited to 2 every 15 days)',
                },
                {
                  key: 'weeklyReportAlwaysWhatsApp',
                  icon: '🔁',
                  label: 'Weekly update every week',
                  desc: 'Send the weekly summary even in weeks with nothing new (still limited to 2 every 15 days)',
                },
                {
                  key: 'performanceDigestWhatsApp',
                  icon: '📈',
                  label: 'Google performance every 15 days',
                  desc: 'Views, calls, website clicks and directions from Google, compared with the previous 15 days',
                },
                {
                  key: 'reviewReplyWhatsApp',
                  icon: '💬',
                  label: 'Review reminders',
                  desc: 'At most once a week, when Google reviews from the last 30 days are still waiting for your reply',
                },
              ]}
              prefs={notifPrefs}
              savedRows={savedRows}
              onToggle={handleNotifToggle}
            />
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function NotifSection({
  title,
  rows,
  prefs,
  savedRows,
  onToggle,
}: {
  title: string;
  rows: { key: string; icon: string; label: string; desc: string }[];
  prefs: Record<string, boolean>;
  savedRows: Set<string>;
  onToggle: (key: any) => void;
}) {
  return (
    <div className="p-5">
      <p className="text-xs font-bold text-outline uppercase tracking-wider mb-3">{title}</p>
      <div className="space-y-3">
        {rows.map(row => (
          <div key={row.key} className="flex items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <span className="text-lg leading-none mt-0.5">{row.icon}</span>
              <div>
                <p className="text-sm font-semibold text-on-surface">{row.label}</p>
                <p className="text-xs text-on-surface-variant">{row.desc}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {savedRows.has(row.key) && (
                <CheckCircle2 className="w-4 h-4 text-secondary animate-in fade-in" />
              )}
              <button
                type="button"
                role="switch"
                aria-checked={!!prefs[row.key]}
                onClick={() => onToggle(row.key)}
                className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                  prefs[row.key] ? 'bg-primary' : 'bg-surface-container-high'
                }`}
              >
                <span
                  className={`inline-block h-4 w-4 transform rounded-full bg-surface-container-lowest shadow transition-transform ${
                    prefs[row.key] ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function IntegCard({
  title,
  connected,
  connectedLabel,
  notConnectedLabel,
  detail,
  action,
}: {
  title: string;
  connected: boolean;
  connectedLabel: string;
  notConnectedLabel: string;
  detail?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5 flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="text-sm font-bold text-on-surface">{title}</h3>
        <span
          className={`shrink-0 inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-full ${
            connected ? 'bg-secondary-container/40 text-on-secondary-container' : 'bg-error-container text-on-error-container'
          }`}
        >
          {connected ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
          {connected ? connectedLabel : notConnectedLabel}
        </span>
      </div>
      {detail && <p className="text-xs text-on-surface-variant break-all">{detail}</p>}
      {action && <div>{action}</div>}
    </div>
  );
}

function truncate(str: string, max: number) {
  return str.length > max ? str.slice(0, max) + '…' : str;
}
