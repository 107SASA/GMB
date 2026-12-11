'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { cn } from '@/lib/utils';

interface Account {
  id: string;
  displayPhone: string;
  verifiedName: string;
  status: string;
  statusReason: string | null;
  coexistence: boolean;
  qualityRating: string | null;
  messagingLimitTier: string | null;
  nameStatus: string | null;
  connectedAt: string | null;
}

interface SignupConfig { appId: string; configId: string; graphVersion: string }

declare global {
  interface Window {
    FB?: any;
    fbAsyncInit?: () => void;
  }
}

type Mode = 'app' | 'new';

/** Load Meta's JS SDK once. */
function loadFacebookSdk(cfg: SignupConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.FB) return resolve();
    window.fbAsyncInit = () => {
      window.FB.init({ appId: cfg.appId, autoLogAppEvents: true, xfbml: false, version: cfg.graphVersion });
      resolve();
    };
    if (document.getElementById('facebook-jssdk')) return;
    const s = document.createElement('script');
    s.id = 'facebook-jssdk';
    s.src = 'https://connect.facebook.net/en_US/sdk.js';
    s.async = true;
    s.defer = true;
    s.crossOrigin = 'anonymous';
    s.onerror = () => reject(new Error('Could not load Facebook. Check your internet or ad-blocker and try again.'));
    document.body.appendChild(s);
  });
}

const TIER_LABEL: Record<string, string> = {
  TIER_50: '50 new people / day',
  TIER_250: '250 new people / day',
  TIER_1K: '1,000 new people / day',
  TIER_2K: '2,000 new people / day',
  TIER_10K: '10,000 new people / day',
  TIER_100K: '1,00,000 new people / day',
  TIER_UNLIMITED: 'Unlimited',
};

export default function WaNumberPanel() {
  const { isStaff } = useCurrentUserRole();
  const [account, setAccount] = useState<Account | null>(null);
  const [signup, setSignup] = useState<SignupConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<Mode>('app');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Embedded Signup gives us two pieces at different moments: the session
  // info (ids) via postMessage, and the code via FB.login's callback.
  const session = useRef<{ wabaId?: string; phoneNumberId?: string; businessId?: string; coexistence?: boolean }>({});
  const codeRef = useRef<string | null>(null);
  const finishing = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/wa/account');
      const json = await res.json();
      if (json.success) {
        setAccount(json.account);
        setSignup(json.signup);
      } else {
        setError(json.message || json.error || 'Could not load your WhatsApp number.');
      }
    } catch {
      setError('Could not load your WhatsApp number.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const finish = useCallback(async () => {
    const s = session.current;
    const code = codeRef.current;
    if (!code || !s.wabaId || !s.phoneNumberId || finishing.current) return;
    finishing.current = true;
    try {
      const res = await fetch('/api/wa/account', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, wabaId: s.wabaId, phoneNumberId: s.phoneNumberId, coexistence: !!s.coexistence, metaBusinessId: s.businessId }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Could not connect the number.');
      setAccount(json.account);
      setNotice(json.warning || 'Your WhatsApp number is connected. New messages will appear in the Inbox.');
    } catch (e: any) {
      setError(e?.message || 'Could not connect the number.');
    } finally {
      setBusy(false);
      finishing.current = false;
      codeRef.current = null;
      session.current = {};
    }
  }, []);

  // Session info from the Embedded Signup popup.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (typeof event.origin !== 'string' || !/^https:\/\/([a-z0-9-]+\.)*facebook\.com$/.test(event.origin)) return;
      let data: any;
      try { data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; } catch { return; }
      if (data?.type !== 'WA_EMBEDDED_SIGNUP') return;
      const ev = String(data.event || '');
      if (ev.startsWith('FINISH')) {
        session.current = {
          wabaId: data.data?.waba_id,
          phoneNumberId: data.data?.phone_number_id,
          businessId: data.data?.business_id,
          coexistence: ev === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        };
        if (!session.current.phoneNumberId) {
          setBusy(false);
          setError('Meta did not return a phone number. Please run the setup again and add a number at the end.');
          return;
        }
        void finish();
      } else if (ev === 'CANCEL') {
        setBusy(false);
        setError(data.data?.error_message ? `Setup stopped: ${data.data.error_message}` : 'Setup was closed before it finished.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [finish]);

  const start = async () => {
    if (!signup) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await loadFacebookSdk(signup);
      window.FB.login(
        (response: any) => {
          const code = response?.authResponse?.code;
          if (!code) {
            setBusy(false);
            if (!session.current.phoneNumberId) setError('Setup was closed before it finished.');
            return;
          }
          codeRef.current = code;
          void finish();
        },
        {
          config_id: signup.configId,
          response_type: 'code',
          override_default_response_type: true,
          extras: {
            setup: {},
            version: 'v4',
            sessionInfoVersion: '3',
            ...(mode === 'app' ? { featureType: 'whatsapp_business_app_onboarding' } : {}),
          },
        }
      );
    } catch (e: any) {
      setBusy(false);
      setError(e?.message || 'Could not start the setup.');
    }
  };

  const disconnect = async () => {
    if (!confirm('Disconnect this WhatsApp number? The inbox stops receiving new messages until you connect again.')) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/wa/account', { method: 'DELETE' });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Could not disconnect.');
      setAccount(null);
      setNotice('Number disconnected.');
    } catch (e: any) {
      setError(e?.message || 'Could not disconnect.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <div className="flex justify-center py-16"><Loader2 className="animate-spin" /></div>;

  return (
    <div className="max-w-3xl space-y-4">
      {error && <p className="rounded-lg bg-error-container px-4 py-3 text-sm text-error">{error}</p>}
      {notice && <p className="rounded-lg bg-primary-fixed px-4 py-3 text-sm text-primary">{notice}</p>}

      {account ? (
        <div className="rounded-2xl border border-outline-variant bg-surface-container-lowest p-6 card-shadow">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">Connected number</p>
              <p className="mt-1 text-2xl font-bold text-on-surface">{account.displayPhone || '—'}</p>
              <p className="text-sm text-on-surface-variant">{account.verifiedName}</p>
            </div>
            <span className={cn(
              'rounded-full px-3 py-1 text-xs font-semibold',
              account.status === 'connected' ? 'bg-secondary-container text-on-secondary-container' : 'bg-error-container text-error'
            )}>
              {account.status === 'connected' ? 'Connected' : account.status === 'error' ? 'Needs attention' : account.status}
            </span>
          </div>
          {account.statusReason && account.status !== 'connected' && (
            <p className="mt-3 text-sm text-error">{account.statusReason}</p>
          )}
          <dl className="mt-5 grid gap-3 text-sm sm:grid-cols-3">
            <div className="rounded-xl bg-surface-container p-3">
              <dt className="text-xs text-on-surface-variant">Works with</dt>
              <dd className="font-semibold">{account.coexistence ? 'WhatsApp Business app + Growwmatics' : 'Growwmatics only'}</dd>
            </div>
            <div className="rounded-xl bg-surface-container p-3">
              <dt className="text-xs text-on-surface-variant">Quality</dt>
              <dd className="font-semibold">{account.qualityRating || 'Not rated yet'}</dd>
            </div>
            <div className="rounded-xl bg-surface-container p-3">
              <dt className="text-xs text-on-surface-variant">Daily limit</dt>
              <dd className="font-semibold">{account.messagingLimitTier ? (TIER_LABEL[account.messagingLimitTier] || account.messagingLimitTier) : 'Set by Meta'}</dd>
            </div>
          </dl>
          {!isStaff && (
            <button type="button" onClick={disconnect} disabled={busy} className="mt-5 text-sm font-semibold text-error hover:underline disabled:opacity-50">
              Disconnect number
            </button>
          )}
        </div>
      ) : (
        <div className="rounded-2xl border border-outline-variant bg-surface-container-lowest p-6 card-shadow">
          <h1 className="text-xl font-bold text-on-surface">Connect your WhatsApp number</h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            A short Facebook window opens. Log in, pick or create your business, and confirm your number with the code WhatsApp sends.
          </p>

          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            {([
              ['app', 'I use the WhatsApp Business app', 'Keep using the app on your phone. Your chats from the last 6 months come across too.'],
              ['new', 'A new number', 'A number that is not on WhatsApp yet. It must be able to receive an SMS or call for the code.'],
            ] as [Mode, string, string][]).map(([m, title, text]) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={cn(
                  'rounded-xl border-2 p-4 text-left transition-colors',
                  mode === m ? 'border-primary bg-primary-fixed' : 'border-outline-variant hover:bg-surface-container'
                )}
              >
                <p className="text-sm font-semibold text-on-surface">{title}</p>
                <p className="mt-1 text-xs text-on-surface-variant">{text}</p>
              </button>
            ))}
          </div>

          <p className="mt-4 rounded-lg bg-surface-container px-3 py-2 text-xs text-on-surface-variant">
            Number on normal (personal) WhatsApp? Delete that WhatsApp account on the phone first, then choose &ldquo;A new number&rdquo;.
          </p>

          {isStaff ? (
            <p className="mt-5 text-sm text-on-surface-variant">Only the business owner can connect the number.</p>
          ) : !signup ? (
            <p className="mt-5 text-sm text-on-surface-variant">WhatsApp connection is being set up on our side. Please check back soon.</p>
          ) : (
            <button
              type="button"
              onClick={start}
              disabled={busy}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary disabled:opacity-60"
            >
              {busy ? <Loader2 size={16} className="animate-spin" /> : <MaterialIcon name="link" size={18} />}
              {busy ? 'Finishing setup…' : 'Connect with Facebook'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
