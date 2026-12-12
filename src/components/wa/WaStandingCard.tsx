'use client';

import { useEffect, useState } from 'react';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { formatDailyLimit, type WaStanding } from '@/lib/wa/standing';

/**
 * WhatsApp Number tab: business verification and the daily limit, read live
 * from Meta each time the tab opens. Verification itself happens on Meta (no
 * API can submit documents), so this sends the owner straight to their own
 * portfolio's Security Centre with the steps beside it.
 */
export default function WaStandingCard() {
  const [standing, setStanding] = useState<WaStanding | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/wa/account/standing')
      .then((r) => r.json())
      .then((j) => { if (!cancelled) setStanding(j?.standing ?? null); })
      .catch(() => { if (!cancelled) setStanding(null); });
    return () => { cancelled = true; };
  }, []);

  if (standing === undefined) {
    return <div className="h-32 animate-pulse rounded-2xl border border-outline-variant bg-surface-container-lowest" />;
  }
  // No number connected yet, or Meta unreachable: nothing reliable to show.
  if (standing === null) return null;

  const verified = standing.verification === 'verified';
  const pending = standing.verification === 'pending';
  const rejected = standing.verification === 'rejected';

  const badge = verified
    ? { text: 'Verified', cls: 'bg-primary-fixed text-on-primary-fixed', icon: 'verified' }
    : pending
      ? { text: 'Verification in review', cls: 'bg-amber-100 text-amber-900', icon: 'hourglass_top' }
      : rejected
        ? { text: 'Verification not approved', cls: 'bg-error-container text-on-error-container', icon: 'error' }
        : { text: 'Not verified', cls: 'bg-amber-100 text-amber-900', icon: 'info' };

  const qualityText: Record<WaStanding['quality'], string> = {
    GREEN: 'Good — keep it up',
    YELLOW: 'Medium — some people blocked or reported your messages',
    RED: 'Low — many blocks or reports; your limit may go down',
    UNKNOWN: 'Not rated yet (rated after you start sending)',
  };

  return (
    <section className="max-w-3xl rounded-2xl border border-outline-variant bg-surface-container-lowest p-5 card-shadow">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">Business verification</p>
          <h2 className="mt-1 text-lg font-bold text-on-surface">{standing.ownerBusinessName || 'Your Meta business'}</h2>
        </div>
        <span className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-xs font-semibold ${badge.cls}`}>
          <MaterialIcon name={badge.icon} size={14} /> {badge.text}
        </span>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="rounded-xl bg-surface-container px-4 py-3">
          <p className="text-xs text-on-surface-variant">New people you can message per day</p>
          <p className="text-sm font-semibold text-on-surface">{formatDailyLimit(standing.dailyLimit)}</p>
          <p className="mt-0.5 text-xs text-on-surface-variant">Replies to customers who message you first are not limited.</p>
        </div>
        <div className="rounded-xl bg-surface-container px-4 py-3">
          <p className="text-xs text-on-surface-variant">Message quality (set by WhatsApp)</p>
          <p className="text-sm font-semibold text-on-surface">{qualityText[standing.quality]}</p>
        </div>
      </div>

      {verified ? (
        <p className="mt-4 text-sm text-on-surface-variant">
          Your business is verified. Your daily limit grows automatically (1,000 → 10,000 → 100,000 → unlimited) as you send
          more and people don’t block or report your messages.
        </p>
      ) : (
        <div className="mt-4 rounded-xl border border-outline-variant p-4">
          <p className="text-sm font-semibold text-on-surface">
            {pending
              ? 'Meta is reviewing your documents — usually a few days, sometimes up to 2 weeks.'
              : rejected
                ? 'Meta did not approve the verification. Open Meta to see the reason and submit again.'
                : 'Verify your business to message more than 250 new people a day.'}
          </p>
          <p className="mt-1 text-xs text-on-surface-variant">
            You can use WhatsApp Marketing without verifying. Verification is done on Meta’s website — Meta does not let any app
            upload your documents for you — and your page below opens directly on your business.
          </p>

          {!pending && (
            <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm text-on-surface">
              <li>Keep one document ready that shows your <b>legal business name</b>: GST certificate, Certificate of Incorporation, Udyam (MSME) certificate or shop &amp; establishment licence.</li>
              <li>Keep one that shows your <b>business address or phone</b>: a utility bill, bank statement or the same GST certificate.</li>
              <li>Click <b>Verify on Meta</b> → <b>Start verification</b>, and enter the name, address and phone <b>exactly</b> as written on the documents.</li>
              <li>Confirm by the code Meta sends to your business email, phone or website, then upload the documents.</li>
              <li>Come back here — this box updates by itself once Meta approves.</li>
            </ol>
          )}

          {standing.verifyUrl && (
            <a
              href={standing.verifyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-on-primary"
            >
              {pending ? 'Check status on Meta' : 'Verify on Meta'} <MaterialIcon name="open_in_new" size={16} />
            </a>
          )}
          <p className="mt-2 text-xs text-on-surface-variant">
            Only an admin of your Meta business portfolio can verify. Most rejections come from a name or address that doesn’t
            match the document exactly.
          </p>
        </div>
      )}
    </section>
  );
}
