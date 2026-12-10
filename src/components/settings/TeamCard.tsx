'use client';

import { useCallback, useEffect, useState } from 'react';
import { Info, Trash2, UserPlus, Users } from 'lucide-react';
import { PhoneNumberInput } from '@/components/shared/PhoneNumberInput';

interface Member {
  id: string;
  fullName: string;
  phone: string;
  addedAt: string;
  lastLoginAt: string | null;
}

const inputCls =
  'w-full border border-outline-variant rounded-xl px-4 py-2.5 text-sm focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary bg-surface-container-lowest';

function formatDate(iso: string | null): string {
  if (!iso) return 'Not logged in yet';
  return `Last login ${new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

/**
 * Settings → Team (owner only). The owner adds staff by name + mobile number;
 * nothing is sent to them — the owner tells them to log in with their number.
 * See src/lib/businessStaff.ts.
 */
export default function TeamCard() {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [max, setMax] = useState(10);
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState('');
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/team');
      const json = await res.json();
      if (!json.success) throw new Error(json.error);
      setMembers(json.members);
      setMax(json.max ?? 10);
      setLoadError('');
    } catch (e: any) {
      setLoadError(e?.message || 'Could not load your team. Please try again.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const add = async () => {
    setFormError('');
    setJustAdded(null);
    if (!name.trim()) return setFormError("Please enter your staff member's name.");
    if (!phone || phone.replace(/\D/g, '').length < 8) return setFormError('Please enter a valid mobile number.');
    setAdding(true);
    try {
      const res = await fetch('/api/team', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fullName: name.trim(), phone }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error);
      setJustAdded(json.member.fullName);
      setName('');
      setPhone('');
      await load();
    } catch (e: any) {
      setFormError(e?.message || 'Could not add this team member. Please try again.');
    } finally {
      setAdding(false);
    }
  };

  const remove = async (m: Member) => {
    if (!window.confirm(`Remove ${m.fullName}? They will be logged out and can no longer open your dashboard.`)) return;
    setRemoving(m.id);
    try {
      const res = await fetch(`/api/team?id=${encodeURIComponent(m.id)}`, { method: 'DELETE' });
      const json = await res.json();
      if (!json.success) throw new Error(json.error);
      await load();
    } catch (e: any) {
      setLoadError(e?.message || 'Could not remove this team member. Please try again.');
    } finally {
      setRemoving(null);
    }
  };

  const full = (members?.length ?? 0) >= max;

  return (
    <div className="space-y-6">
      <div className="bg-surface border border-outline-variant rounded-2xl px-5 py-4 flex gap-3 text-sm text-on-surface-variant">
        <Info className="w-5 h-5 shrink-0 mt-0.5 text-outline" />
        <span>
          Add your staff so they can manage reviews, leads, posts and more for you. We don&apos;t send them any message —
          just tell them to <strong>download the Growwmatics AI app (or open the website) and log in with their mobile number</strong>.
          They can open all your workspaces, but cannot see billing, change your account or connect Google.
        </span>
      </div>

      <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <UserPlus className="w-5 h-5 text-primary" />
          <h2 className="text-base font-bold text-on-surface">Add a team member</h2>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-xs font-semibold text-on-surface-variant mb-1">Name</label>
            <input
              className={inputCls}
              value={name}
              maxLength={80}
              placeholder="e.g. Priya"
              onChange={(e) => setName(e.target.value)}
              disabled={full}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-on-surface-variant mb-1">Mobile number (they log in with this)</label>
            <PhoneNumberInput
              className="rounded-xl [&_input]:py-2.5 [&_select]:py-2.5"
              value={phone}
              onChange={setPhone}
            />
          </div>
        </div>
        {formError && <p className="text-sm text-error">{formError}</p>}
        {justAdded && (
          <p className="text-sm text-on-secondary-container bg-secondary-container/40 rounded-xl px-4 py-3">
            {justAdded} is added. Tell them to log in with their mobile number.
          </p>
        )}
        <div className="flex items-center justify-between gap-3">
          <p className="text-xs text-outline">
            {full ? `You have reached the limit of ${max} team members.` : `Up to ${max} team members.`}
          </p>
          <button
            onClick={add}
            disabled={adding || full}
            className="px-6 py-2.5 bg-primary hover:bg-primary/90 disabled:opacity-60 text-white rounded-xl font-semibold text-sm transition-all"
          >
            {adding ? 'Adding…' : 'Add member'}
          </button>
        </div>
      </div>

      <div className="bg-surface-container-lowest border border-outline-variant rounded-2xl p-5">
        <div className="flex items-center gap-2 mb-3">
          <Users className="w-5 h-5 text-primary" />
          <h2 className="text-base font-bold text-on-surface">Your team</h2>
        </div>
        {loadError && <p className="text-sm text-error mb-3">{loadError}</p>}
        {members === null && !loadError && <p className="text-sm text-on-surface-variant">Loading…</p>}
        {members?.length === 0 && <p className="text-sm text-on-surface-variant">No team members yet.</p>}
        {members && members.length > 0 && (
          <ul className="divide-y divide-outline-variant">
            {members.map((m) => (
              <li key={m.id} className="flex items-center justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-on-surface truncate">{m.fullName}</p>
                  <p className="text-xs text-on-surface-variant">
                    {m.phone} · {formatDate(m.lastLoginAt)}
                  </p>
                </div>
                <button
                  onClick={() => remove(m)}
                  disabled={removing === m.id}
                  className="shrink-0 inline-flex items-center gap-1.5 text-sm font-semibold text-error hover:bg-error-container px-3 py-2 rounded-xl disabled:opacity-60"
                >
                  <Trash2 className="w-4 h-4" />
                  {removing === m.id ? 'Removing…' : 'Remove'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
