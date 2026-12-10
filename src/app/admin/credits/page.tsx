'use client';

import { useCallback, useEffect, useState } from 'react';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { friendlyClientMessage } from '@/lib/errors/friendlyClientMessage';

interface Customer {
  userId: string;
  name: string;
  phone: string | null;
  businessName: string | null;
  referralCode: string | null;
  balanceMonths: number;
  joined: number;
  paid: number;
  lastAt: string | null;
}

interface Totals {
  customersWithCredit: number;
  monthsOutstanding: number;
  referralsJoined: number;
  referralsPaid: number;
}

interface Workspace {
  businessId: string;
  name: string;
  paying: boolean;
  creditAccessUntil: string | null;
  autopayStartsAt: string | null;
}

interface HistoryRow {
  id: string;
  kind: 'referral' | 'admin' | 'used';
  businessName: string | null;
  accessUntil: string | null;
  startedBy: 'owner' | 'admin' | 'checkout' | 'auto' | null;
  status: 'pending' | 'earned' | 'void';
  months: number;
  referredName: string | null;
  joinedAt: string | null;
  earnedAt: string | null;
  reason: string | null;
  adminEmail: string | null;
  createdAt: string;
}

const fmt = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const months = (n: number) => `${n} ${Math.abs(n) === 1 ? 'month' : 'months'}`;

/**
 * Super Admin → Credits. Who holds how many free months (from Refer & Earn
 * and manual changes), each customer's history, and add / remove by hand.
 * Rules: src/lib/referralCredits.ts.
 */
export default function CreditsPage() {
  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Customer | null>(null);
  const [history, setHistory] = useState<HistoryRow[] | null>(null);
  const [adjMonths, setAdjMonths] = useState('1');
  const [adjReason, setAdjReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [adjError, setAdjError] = useState('');
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [wsId, setWsId] = useState('');
  // Off by default: the customer uses credit at checkout, with autopay. On = special case.
  const [startNow, setStartNow] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async (query: string) => {
    try {
      const res = await fetch(`/api/admin/credits${query ? `?q=${encodeURIComponent(query)}` : ''}`);
      const json = await res.json();
      if (!json.success) throw new Error(json.error);
      setCustomers(json.customers);
      if (json.totals) setTotals(json.totals);
      setError('');
    } catch (e: any) {
      setError(friendlyClientMessage(e));
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => load(q.trim()), q ? 300 : 0);
    return () => clearTimeout(t);
  }, [q, load]);

  const openCustomer = async (c: Customer) => {
    setOpen(c);
    setHistory(null);
    setAdjMonths('1');
    setAdjReason('');
    setAdjError('');
    setStartNow(true);
    setNotice('');
    try {
      const res = await fetch(`/api/admin/credits/${c.userId}`);
      const json = await res.json();
      if (!json.success) throw new Error(json.error);
      setHistory(json.history);
      setWorkspaces(json.workspaces ?? []);
      // Default: the first workspace without a paid plan (where credit can be used).
      setWsId((json.workspaces ?? []).find((w: Workspace) => !w.paying)?.businessId ?? json.workspaces?.[0]?.businessId ?? '');
      setOpen((prev) => (prev ? { ...prev, balanceMonths: json.balanceMonths } : prev));
    } catch (e: any) {
      setAdjError(friendlyClientMessage(e));
    }
  };

  const adjust = async (sign: 1 | -1) => {
    if (!open) return;
    const n = Number(adjMonths);
    if (!Number.isInteger(n) || n <= 0) return setAdjError('Enter a whole number of months.');
    if (adjReason.trim().length < 3) return setAdjError('Please write a reason.');
    setSaving(true);
    setAdjError('');
    try {
      const res = await fetch('/api/admin/credits', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: open.userId,
          months: sign * n,
          reason: adjReason.trim(),
          ...(sign > 0 && startNow && wsId ? { startNow: true, businessId: wsId } : {}),
        }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error);
      setAdjReason('');
      await Promise.all([openCustomer(open), load(q.trim())]);
      setNotice(json.started ? `Started — free until ${fmt(json.started.accessUntil)}.` : json.note || 'Saved.');
    } catch (e: any) {
      setAdjError(friendlyClientMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl p-4 sm:p-8">
      <div className="mb-6 flex items-center gap-3">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary text-white">
          <MaterialIcon name="redeem" />
        </div>
        <div>
          <h1 className="font-heading text-2xl font-bold text-on-surface">Credits</h1>
          <p className="text-sm text-on-surface-variant">
            Free months customers hold from Refer &amp; Earn (1 month when a referred business first pays) and manual changes.
          </p>
        </div>
      </div>

      {totals && (
        <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ['Customers with credit', totals.customersWithCredit],
            ['Months outstanding', totals.monthsOutstanding],
            ['Referrals joined', totals.referralsJoined],
            ['Referrals paid', totals.referralsPaid],
          ].map(([label, value]) => (
            <div key={label as string} className="rounded-2xl border border-outline-variant bg-surface-container-lowest p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-on-surface-variant">{label}</p>
              <p className="mt-1 text-2xl font-bold text-on-surface">{value}</p>
            </div>
          ))}
        </div>
      )}

      <div className="mb-4">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search any customer by name, phone, email or code to add credit…"
          className="w-full rounded-xl border border-outline-variant bg-surface-container-lowest px-4 py-2.5 text-sm focus:border-primary focus:outline-none"
        />
      </div>

      {error && <p className="mb-4 text-sm text-error">{error}</p>}

      <div className="overflow-x-auto rounded-2xl border border-outline-variant bg-surface-container-lowest">
        <table className="w-full text-sm">
          <thead className="bg-surface text-left text-xs uppercase tracking-wide text-on-surface-variant">
            <tr>
              <th className="px-4 py-3">Customer</th>
              <th className="px-4 py-3">Code</th>
              <th className="px-4 py-3 text-right">Credit</th>
              <th className="px-4 py-3 text-right">Joined</th>
              <th className="px-4 py-3 text-right">Paid</th>
              <th className="px-4 py-3">Last change</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant">
            {customers === null && (
              <tr><td colSpan={7} className="px-4 py-6 text-center text-on-surface-variant">Loading…</td></tr>
            )}
            {customers?.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-on-surface-variant">
                  {q ? 'No customer matches.' : 'No customer has credit yet. Search above to add credit to anyone.'}
                </td>
              </tr>
            )}
            {customers?.map((c) => (
              <tr key={c.userId} className="hover:bg-surface">
                <td className="px-4 py-3">
                  <p className="font-semibold text-on-surface">{c.businessName || c.name}</p>
                  <p className="text-xs text-on-surface-variant">{[c.name, c.phone].filter(Boolean).join(' · ')}</p>
                </td>
                <td className="px-4 py-3 font-mono text-xs">{c.referralCode || '—'}</td>
                <td className="px-4 py-3 text-right font-bold">{months(c.balanceMonths)}</td>
                <td className="px-4 py-3 text-right">{c.joined}</td>
                <td className="px-4 py-3 text-right">{c.paid}</td>
                <td className="px-4 py-3 text-xs text-on-surface-variant">{fmt(c.lastAt)}</td>
                <td className="px-4 py-3 text-right">
                  <button onClick={() => openCustomer(c)} className="rounded-lg px-3 py-1.5 text-sm font-semibold text-primary hover:bg-primary-fixed">
                    Open
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onClick={() => setOpen(null)}>
          <div className="h-full w-full max-w-lg overflow-y-auto bg-surface-container-lowest p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-on-surface">{open.businessName || open.name}</h2>
                <p className="text-xs text-on-surface-variant">{[open.name, open.phone, open.referralCode].filter(Boolean).join(' · ')}</p>
              </div>
              <button onClick={() => setOpen(null)} className="rounded-lg p-1 text-on-surface-variant hover:bg-surface" aria-label="Close">
                <MaterialIcon name="close" />
              </button>
            </div>

            <div className="mb-5 rounded-2xl bg-primary-fixed p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-primary">Credit balance</p>
              <p className="text-3xl font-bold text-on-surface">{months(open.balanceMonths)}</p>
            </div>

            {workspaces.length > 0 && (
              <div className="mb-5">
                <p className="mb-2 text-sm font-bold text-on-surface">Workspaces</p>
                <ul className="space-y-1.5">
                  {workspaces.map((w) => (
                    <li key={w.businessId} className="flex items-center justify-between gap-2 text-sm">
                      <span className="truncate text-on-surface">{w.name}</span>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${
                          w.paying || w.autopayStartsAt
                            ? 'bg-secondary-container/40 text-on-secondary-container'
                            : w.creditAccessUntil
                              ? 'bg-primary-fixed text-primary'
                              : 'bg-surface text-on-surface-variant'
                        }`}
                      >
                        {w.autopayStartsAt
                          ? `Autopay set · free until ${fmt(w.autopayStartsAt)}`
                          : w.paying
                            ? 'Paying — credit held'
                            : w.creditAccessUntil
                              ? `Free until ${fmt(w.creditAccessUntil)} (no autopay)`
                              : 'Free account'}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="mb-6 space-y-3 rounded-2xl border border-outline-variant p-4">
              <p className="text-sm font-bold text-on-surface">Add or remove credit</p>
              <div className="flex gap-2">
                <input
                  type="number"
                  min={1}
                  max={24}
                  value={adjMonths}
                  onChange={(e) => setAdjMonths(e.target.value)}
                  className="w-24 rounded-xl border border-outline-variant px-3 py-2 text-sm"
                />
                <span className="self-center text-sm text-on-surface-variant">month(s)</span>
              </div>
              <input
                value={adjReason}
                maxLength={300}
                onChange={(e) => setAdjReason(e.target.value)}
                placeholder="Reason (shown to the customer)"
                className="w-full rounded-xl border border-outline-variant px-3 py-2 text-sm"
              />
              {workspaces.length > 0 && (
                <div className="space-y-2 rounded-xl bg-surface p-3">
                  <label className="flex items-start gap-2 text-sm text-on-surface">
                    <input type="checkbox" checked={startNow} onChange={(e) => setStartNow(e.target.checked)} className="mt-1" />
                    <span>
                      <strong>Special case: unlock now without autopay</strong> — use these months right away on this
                      workspace. Leave it off normally: the customer uses credit when they subscribe (autopay set up,
                      first charge after the free months). A paying workspace always keeps the credit.
                    </span>
                  </label>
                  {startNow && workspaces.length > 1 && (
                    <select value={wsId} onChange={(e) => setWsId(e.target.value)} className="w-full rounded-lg border border-outline-variant px-3 py-2 text-sm">
                      {workspaces.map((w) => (
                        <option key={w.businessId} value={w.businessId}>
                          {w.name}{w.paying ? ' (paying)' : ''}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
              {adjError && <p className="text-sm text-error">{adjError}</p>}
              {notice && !adjError && <p className="text-sm text-primary">{notice}</p>}
              <div className="flex gap-2">
                <button
                  onClick={() => adjust(1)}
                  disabled={saving}
                  className="flex-1 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                >
                  Add
                </button>
                <button
                  onClick={() => adjust(-1)}
                  disabled={saving}
                  className="flex-1 rounded-xl border border-outline-variant px-4 py-2 text-sm font-semibold text-error disabled:opacity-60"
                >
                  Remove
                </button>
              </div>
            </div>

            <p className="mb-2 text-sm font-bold text-on-surface">History</p>
            {history === null && <p className="text-sm text-on-surface-variant">Loading…</p>}
            {history?.length === 0 && <p className="text-sm text-on-surface-variant">No history yet.</p>}
            <ul className="divide-y divide-outline-variant">
              {history?.map((r) => (
                <li key={r.id} className="flex items-start justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-on-surface">
                      {r.kind === 'used'
                        ? `Used · ${r.businessName || 'workspace'}`
                        : r.kind === 'admin'
                          ? `Manual · ${r.adminEmail || 'admin'}`
                          : r.referredName || 'Referral'}
                    </p>
                    <p className="text-xs text-on-surface-variant">
                      {r.kind === 'used'
                        ? r.status === 'pending'
                          ? `${fmt(r.createdAt)} · held by a checkout waiting for autopay`
                          : `${fmt(r.createdAt)} · free until ${fmt(r.accessUntil)} · ${
                              r.startedBy === 'admin'
                                ? `started by ${r.adminEmail || 'admin'} (no autopay)`
                                : r.startedBy === 'checkout'
                                  ? 'at checkout, autopay set up'
                                  : r.startedBy === 'auto'
                                    ? 'opened automatically when the paid plan ended'
                                    : 'started by customer (no autopay)'
                            }`
                        : r.kind === 'admin'
                        ? `${fmt(r.createdAt)} · ${r.reason || ''}`
                        : r.status === 'earned'
                          ? `Joined ${fmt(r.joinedAt)} · paid ${fmt(r.earnedAt)}`
                          : `Joined ${fmt(r.joinedAt)} · not paid yet`}
                    </p>
                  </div>
                  <span className="shrink-0 text-sm font-bold">
                    {r.status === 'pending' && r.kind !== 'used' ? 'Pending' : r.status === 'void' ? 'Void' : `${r.months > 0 ? '+' : ''}${r.months}`}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
