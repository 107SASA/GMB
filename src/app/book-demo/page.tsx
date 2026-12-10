'use client';

import { useCallback, useEffect, useState } from 'react';
import { Navbar } from '@/components/layout/Navbar';
import { Footer } from '@/components/layout/Footer';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { WhatsAppIcon } from '@/components/ui/WhatsAppIcon';
import { BusinessAutocomplete, type SelectedBusiness } from '@/components/shared/BusinessAutocomplete';
import { PhoneNumberInput } from '@/components/shared/PhoneNumberInput';
import { ReferralCodeField } from '@/components/shared/ReferralCodeField';
import { bookDemoLink, bookDemoOpensWhatsApp } from '@/lib/whatsappCta';

// "On this call" agenda — replaces the old plain checkmark benefit list
// with the same coded ink-panel device used on Free Report, so the two
// lead-gen forms share one visual language (Aug 2026 redesign).
const AGENDA = [
  { title: 'Your profile score', detail: 'See exactly where your Google Business Profile stands today' },
  { title: 'Live agent demo', detail: 'Watch the AI post, reply to reviews, and qualify a WhatsApp lead' },
  { title: 'Pricing & next steps', detail: 'No pressure — decide anything after you’ve seen it working' },
] as const;

const BUDGET_OPTIONS = ['More than ₹5000', '₹3000 - ₹5000', 'Less than ₹3000'] as const;

// No useSearchParams() here on purpose: inside a <Suspense fallback={null}>
// it made the server HTML empty (no <h1>, no copy), so crawlers indexed a blank
// page. `?origin=` is only needed on submit, so it is read from the URL then.
export default function BookDemoPage() {
  const [business, setBusiness] = useState<SelectedBusiness | null>(null);
  const [contactName, setContactName] = useState('');
  const [email, setEmail] = useState('');
  const [referralCode, setReferralCode] = useState('');
  const [phone, setPhone] = useState('+91');
  // Demo slot picker (optional — with no slot the request goes to the team's
  // "Needs scheduling" queue and the WhatsApp agent finishes the booking).
  const [slotDate, setSlotDate] = useState('');
  const [slotTime, setSlotTime] = useState('');
  const [slots, setSlots] = useState<{ time: string; label: string }[]>([]);
  const [bounds, setBounds] = useState<{ min: string; max: string } | null>(null);
  const [slotsLoading, setSlotsLoading] = useState(false);
  const [slotsError, setSlotsError] = useState('');
  const [result, setResult] = useState<{ bookingStatus: string; whenLabel?: string; meetingLink?: string } | null>(null);
  const [budget, setBudget] = useState<string>(BUDGET_OPTIONS[1]);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  // `userInitiated` = fired from the "Continue Now" click (a real user
  // gesture) — only then can we open a new tab without the popup blocker
  // silently eating it. The 1.8s auto-redirect isn't a gesture, so it must
  // navigate the current tab instead (the old code called window.open there
  // and it was being blocked — the visitor just sat on the thank-you screen).
  const goToWhatsApp = (userInitiated = false) => {
    const link = bookDemoLink();
    if (userInitiated && bookDemoOpensWhatsApp) {
      window.open(link, '_blank', 'noopener,noreferrer');
    } else {
      window.location.href = link;
    }
  };

  // Loads open times for a day. On the first load (autoAdvance) it walks
  // forward to the first day that actually has a free slot.
  const loadSlots = useCallback(async (date: string, autoAdvance = false) => {
    setSlotsLoading(true);
    setSlotsError('');
    try {
      let day = date;
      for (let i = 0; i < (autoAdvance ? 10 : 1); i++) {
        const res = await fetch(`/api/leads/book-demo/slots?date=${day}`);
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'failed');
        setBounds({ min: json.minDate, max: json.maxDate });
        if (json.slots.length > 0 || !autoAdvance || day >= json.maxDate) {
          setSlotDate(day);
          setSlots(json.slots);
          setSlotTime((cur) => (json.slots.some((x: { time: string }) => x.time === cur) ? cur : ''));
          return;
        }
        const next = new Date(`${day}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        day = next.toISOString().slice(0, 10);
      }
    } catch {
      setSlots([]);
      setSlotsError('Could not load available times. You can still submit and we will confirm a time on WhatsApp.');
    } finally {
      setSlotsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSlots(new Date().toLocaleDateString('en-CA'), true);
  }, [loadSlots]);

  const handleSubmit = async () => {
    setError('');
    if (!business) {
      setError('Please search for and select your business, or type its name and choose “Use … as my business name”.');
      return;
    }
    if (!contactName.trim()) {
      setError('Please enter your name.');
      return;
    }
    if (!phone || phone.replace(/\D/g, '').length < 8) {
      setError('Please enter a valid phone number.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/leads/book-demo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contactName: contactName.trim(),
          businessName: business.name,
          email: email.trim() || undefined,
          phone,
          budget,
          origin: new URLSearchParams(window.location.search).get('origin') || 'book-demo-page',
          date: slotTime ? slotDate : undefined,
          time: slotTime || undefined,
          referralCode: referralCode || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        setError(json.error || 'Something went wrong. Please try again.');
        if (json.code === 'slot_unavailable') {
          setSlotTime('');
          loadSlots(slotDate);
        }
        setSubmitting(false);
        return;
      }
      if (json.bookingStatus === 'slot_taken') {
        setError('That time was just taken. Please pick another time and submit again.');
        setSlotTime('');
        loadSlots(slotDate);
        setSubmitting(false);
        return;
      }
      setResult(json);
      setSubmitted(true);
      setSubmitting(false);
      // Only the no-slot path hands straight off to WhatsApp; a booked or
      // requested slot stays on this confirmation screen.
      if (json.bookingStatus === 'none') setTimeout(() => goToWhatsApp(false), 1800);
    } catch {
      setError('Network error. Please try again.');
      setSubmitting(false);
    }
  };

  return (
    <main className="theme-marketing min-h-screen bg-(--mkt-surface) selection:bg-primary-fixed">
      <Navbar />

      <section className="relative pt-24 sm:pt-28 md:pt-32 pb-14 sm:pb-20 px-4 sm:px-6 md:px-12">
        <div className="max-w-[1280px] mx-auto grid lg:grid-cols-2 gap-8 lg:gap-16 items-start">
          {/* Left: value props */}
          <div className="lg:pt-8 order-2 lg:order-1">
            <p className="mkt-label flex items-center gap-3 text-[#6b756f] mb-4 sm:mb-5">
              <span className="w-6 h-px bg-[#006e2c]" />
              Built for local businesses across India
            </p>
            <h1 className="font-mkt-display text-[1.75rem] sm:text-4xl md:text-5xl font-semibold text-[#101613] mb-6 sm:mb-10 leading-[1.15] tracking-tight">
              What can <span className="text-[#006e2c]">Growwmatics AI</span> do for you?
            </h1>
            <div className="mkt-ink-panel rounded-xl border border-(--mkt-ink-border) overflow-hidden max-w-md">
              <div className="flex items-center justify-between px-4 sm:px-5 py-3 border-b border-(--mkt-ink-border)">
                <span className="mkt-label text-(--mkt-ink-text-dim)">On this call</span>
                <span className="mkt-label flex items-center gap-1 px-2 py-0.5 rounded bg-(--mkt-ink-elevated) text-(--mkt-ink-text-dim)">
                  <MaterialIcon name="schedule" size={12} />
                  ~15 min
                </span>
              </div>
              <ul className="p-4 sm:p-5 flex flex-col gap-2.5">
                {AGENDA.map((item, i) => (
                  <li
                    key={item.title}
                    className="flex items-start gap-3 rounded-lg bg-(--mkt-ink-elevated) border border-(--mkt-ink-border) px-3 py-2.5"
                  >
                    <span className="font-mkt-mono text-[10px] text-[#4ade80] shrink-0 mt-0.5">
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-(--mkt-ink-text)">{item.title}</p>
                      <p className="text-xs text-(--mkt-ink-text-dim) leading-relaxed">{item.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-(--mkt-ink-text-dim) text-center pb-4 px-4">
                Free — no credit card needed
              </p>
            </div>
          </div>

          {/* Right: form card — first on mobile */}
          <div className="bg-white rounded-xl shadow-card border border-(--mkt-line) p-5 sm:p-8 md:p-10 order-1 lg:order-2">
            {submitted ? (
              <div className="text-center py-4">
                <div className="w-16 h-16 rounded-xl bg-[#e8f8ee] flex items-center justify-center mx-auto mb-5">
                  <MaterialIcon name={result?.bookingStatus === 'confirmed' ? 'event_available' : 'check'} size={32} className="text-[#006e2c]" />
                </div>
                {result?.bookingStatus === 'confirmed' ? (
                  <>
                    <h2 className="font-mkt-display text-xl font-semibold text-[#101613] mb-2">Your demo is booked!</h2>
                    <p className="text-[#3d4a3d] text-sm mb-1">{result.whenLabel} (IST)</p>
                    <p className="text-[#3d4a3d] text-sm mb-6">We also sent the details on WhatsApp.</p>
                    {result.meetingLink && (
                      <a
                        href={result.meetingLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="w-full mb-3 py-3 bg-[#006e2c] text-white rounded-lg font-bold hover:bg-[#005a24] transition-all flex items-center justify-center gap-2"
                      >
                        <MaterialIcon name="videocam" size={18} className="text-white" />
                        Open Google Meet link
                      </a>
                    )}
                  </>
                ) : result?.bookingStatus === 'requested' ? (
                  <>
                    <h2 className="font-mkt-display text-xl font-semibold text-[#101613] mb-2">Request received!</h2>
                    <p className="text-[#3d4a3d] text-sm mb-6">
                      We’ve noted {result.whenLabel} (IST). Our team will confirm it on WhatsApp shortly.
                    </p>
                  </>
                ) : (
                  <>
                    <h2 className="font-mkt-display text-xl font-semibold text-[#101613] mb-2">Thank you!</h2>
                    <p className="text-[#3d4a3d] text-sm mb-6">Taking you to WhatsApp to finish booking your demo…</p>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => goToWhatsApp(true)}
                  className="w-full py-3 bg-[#25D366] text-white rounded-lg font-bold hover:opacity-90 transition-all flex items-center justify-center gap-2"
                >
                  <WhatsAppIcon size={18} />
                  {result?.bookingStatus === 'confirmed' || result?.bookingStatus === 'requested' ? 'Chat with us on WhatsApp' : 'Continue Now'}
                </button>
              </div>
            ) : (
              <>
                <h2 className="font-mkt-display text-xl md:text-2xl font-semibold text-[#101613] mb-8">
                  Ready to see it in action? Book a free demo!
                </h2>

                <div className="space-y-5">
                  <div>
                    <label className="mkt-label block text-[#101613] mb-2">Business Details *</label>
                    <div className="[&_button[aria-label='Change_business']]:min-h-11 [&_button[aria-label='Change_business']]:min-w-11">
                      <BusinessAutocomplete selected={business} onSelect={setBusiness} onClear={() => setBusiness(null)} />
                    </div>
                  </div>

                  <div>
                    <label className="mkt-label block text-[#101613] mb-2">Your Name *</label>
                    <input type="text" value={contactName} onChange={(e) => setContactName(e.target.value)} autoComplete="name" placeholder="Full name" className="w-full px-4 py-3.5 bg-surface border border-outline-variant rounded-lg focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary focus:border-transparent transition-all outline-none text-base" />
                  </div>

                  <div>
                    <label className="mkt-label block text-[#101613] mb-2">Phone Number *</label>
                    <PhoneNumberInput value={phone} onChange={setPhone} />
                  </div>

                  <div>
                    <label className="mkt-label block text-[#101613] mb-2">Email <span className="normal-case font-normal text-[#6b756f]">(optional — for the calendar invite)</span></label>
                    <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="you@company.com" className="w-full px-4 py-3.5 bg-surface border border-outline-variant rounded-lg focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary focus:border-transparent transition-all outline-none text-base" />
                  </div>

                  <ReferralCodeField
                    value={referralCode}
                    onChange={setReferralCode}
                    inputClassName="w-full px-4 py-3.5 bg-surface border border-outline-variant rounded-lg uppercase placeholder:normal-case focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary focus:border-transparent transition-all outline-none text-base"
                  />

                  <div>
                    <label className="mkt-label block text-[#101613] mb-2">Pick a demo time <span className="normal-case font-normal text-[#6b756f]">(IST)</span></label>
                    <input
                      type="date"
                      value={slotDate}
                      min={bounds?.min}
                      max={bounds?.max}
                      onChange={(e) => { setSlotDate(e.target.value); setSlotTime(''); if (e.target.value) loadSlots(e.target.value); }}
                      className="w-full px-4 py-3.5 bg-surface border border-outline-variant rounded-lg focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary focus:border-transparent transition-all outline-none text-base mb-3"
                    />
                    {slotsLoading ? (
                      <p className="text-xs text-[#3d4a3d]">Checking available times…</p>
                    ) : slotsError ? (
                      <p className="text-xs text-[#3d4a3d]">{slotsError}</p>
                    ) : slots.length === 0 ? (
                      <p className="text-xs text-[#3d4a3d]">No times left on this day — try another date, or just submit and we’ll arrange a time on WhatsApp.</p>
                    ) : (
                      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2" role="radiogroup" aria-label="Available demo times">
                        {slots.map((sl) => (
                          <button
                            key={sl.time}
                            type="button"
                            role="radio"
                            aria-checked={slotTime === sl.time}
                            onClick={() => setSlotTime(slotTime === sl.time ? '' : sl.time)}
                            className={`py-2.5 rounded-lg border text-sm font-semibold transition-colors min-h-[44px] ${
                              slotTime === sl.time
                                ? 'border-[#006e2c] bg-[#006e2c] text-white'
                                : 'border-(--mkt-line) text-[#101613] hover:bg-(--mkt-surface)'
                            }`}
                          >
                            {sl.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="mkt-label block text-[#101613] mb-2">Monthly Budget *</label>
                    <p className="text-xs text-[#3d4a3d] mb-3">
                      How much are you willing to spend on digital marketing?
                    </p>
                    <div className="space-y-2.5">
                      {BUDGET_OPTIONS.map((opt) => (
                        <label
                          key={opt}
                          className={`flex items-center gap-3 px-4 py-3.5 border rounded-lg cursor-pointer transition-colors ${
                            budget === opt
                              ? 'border-[#006e2c] bg-[#f0fff5]'
                              : 'border-(--mkt-line) hover:bg-(--mkt-surface)'
                          }`}
                        >
                          <input
                            type="radio"
                            name="budget"
                            value={opt}
                            checked={budget === opt}
                            onChange={() => setBudget(opt)}
                            className="w-4 h-4 accent-[#006e2c]"
                          />
                          <span className="text-sm text-[#101613]">{opt}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {error && (
                    <div
                      role="alert"
                      className="p-4 bg-error-container text-on-error-container rounded-lg text-sm font-medium border border-error-container flex items-start gap-3"
                    >
                      <MaterialIcon name="error" size={20} className="shrink-0 mt-0.5 text-on-error-container" />
                      <span>{error}</span>
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={handleSubmit}
                    disabled={submitting}
                  className="w-full flex items-center justify-center gap-2 py-4 bg-[#006e2c] text-white rounded-lg font-bold hover:bg-[#005a24] transition-all shadow-sm disabled:opacity-50 disabled:cursor-not-allowed min-h-[48px]"
                >
                    {submitting ? (
                      <MaterialIcon name="progress_activity" size={16} className="animate-spin text-white" />
                    ) : (
                      <>
                        {slotTime ? 'Book my demo' : 'Submit'}
                        <MaterialIcon name="arrow_forward" size={16} className="text-white" />
                      </>
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </section>

      <Footer hideBoosterPromo />
    </main>
  );
}
