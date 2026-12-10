'use client';

import { useEffect, useRef, useState } from 'react';

const CODE_RE = /^G[PM]-[A-HJKMNP-Z2-9]{6}$/;

/**
 * Optional "Referral code" box for the free report, demo and sign-up forms.
 * Prefills the code from a referral link the visitor came through, and checks
 * a typed code ("Referred by Sharma Dental ✓"). The form sends `value` as
 * `referralCode`; the server applies the referral rules
 * (src/lib/referralCredits.ts, src/lib/partners/referral.ts).
 */
export function ReferralCodeField({
  value,
  onChange,
  className = '',
  inputClassName = 'w-full border border-outline-variant rounded-xl px-4 py-2.5 text-sm bg-surface-container-lowest focus:outline-none focus:border-primary uppercase placeholder:normal-case',
}: {
  value: string;
  onChange: (code: string) => void;
  className?: string;
  inputClassName?: string;
}) {
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const prefilled = useRef(false);

  // Prefill from the referral link (cookie is httpOnly, so ask the server).
  useEffect(() => {
    if (prefilled.current) return;
    prefilled.current = true;
    fetch('/api/public/referral')
      .then((r) => r.json())
      .then((j) => {
        if (j?.referral?.code && !value) {
          onChange(j.referral.code);
          setStatus({ ok: true, text: j.referral.label });
        }
      })
      .catch(() => {});
  }, []);

  // Check a typed code.
  useEffect(() => {
    const code = value.trim().toUpperCase();
    if (!code) return setStatus(null);
    if (!CODE_RE.test(code)) {
      setStatus(code.length >= 9 ? { ok: false, text: 'This code does not look right. Codes look like GM-7K2QXA.' } : null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      fetch(`/api/public/referral?code=${encodeURIComponent(code)}`)
        .then((r) => r.json())
        .then((j) => {
          if (cancelled) return;
          setStatus(j?.referral ? { ok: true, text: j.referral.label } : { ok: false, text: 'We could not find this code. Please check it.' });
        })
        .catch(() => {});
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [value]);

  return (
    <div className={className}>
      <label className="block text-xs font-semibold text-on-surface-variant mb-1">Referral code (optional)</label>
      <input
        value={value}
        maxLength={9}
        autoComplete="off"
        placeholder="e.g. GM-7K2QXA"
        onChange={(e) => onChange(e.target.value.toUpperCase().replace(/\s/g, ''))}
        className={inputClassName}
      />
      {status && (
        <p className={`mt-1 text-xs ${status.ok ? 'text-primary' : 'text-error'}`}>
          {status.ok ? '✓ ' : ''}
          {status.text}
        </p>
      )}
    </div>
  );
}
