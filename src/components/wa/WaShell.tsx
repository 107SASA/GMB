'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useBusiness } from '@/context/BusinessContext';
import { useCurrentUserRole } from '@/hooks/useCurrentUserRole';
import { MaterialIcon } from '@/components/ui/MaterialIcon';
import { whatsappAccessActive } from '@/lib/wa/products';
import { cn } from '@/lib/utils';

const TABS = [
  { href: '/dashboard/wa/inbox', label: 'Inbox', icon: 'chat' },
  { href: '/dashboard/wa/campaigns', label: 'Campaigns', icon: 'campaign' },
  { href: '/dashboard/wa/templates', label: 'Templates', icon: 'article' },
  { href: '/dashboard/wa/contacts', label: 'Contacts', icon: 'contacts' },
  { href: '/dashboard/wa/number', label: 'WhatsApp number', icon: 'phone_iphone' },
];

/**
 * Frame for every WhatsApp Marketing page: the package check and the tabs.
 * UI only — every /api/wa route enforces the same package check server-side
 * (lib/wa/guard.ts).
 */
export default function WaShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { activeBusiness, loading } = useBusiness();
  const { isSuperAdmin, loading: roleLoading } = useCurrentUserRole();

  if (loading || roleLoading) {
    return <div className="py-20 text-center text-sm text-on-surface-variant">Loading…</div>;
  }

  if (!isSuperAdmin && !whatsappAccessActive(activeBusiness)) {
    return (
      <div className="mx-auto mt-10 max-w-lg rounded-2xl border border-outline-variant bg-surface-container-lowest p-8 text-center card-shadow">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-primary-fixed">
          <MaterialIcon name="lock" className="text-primary" />
        </div>
        <h1 className="text-xl font-bold text-on-surface">WhatsApp Marketing</h1>
        <p className="mt-2 text-sm text-on-surface-variant">
          Your own WhatsApp number with a team inbox, bulk campaigns and AI replies. This package is not active for{' '}
          <span className="font-semibold">{activeBusiness?.name || 'this workspace'}</span> yet.
        </p>
        <Link href="/contact" className="mt-6 inline-flex items-center gap-2 rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-on-primary">
          Talk to us to activate
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex gap-1 overflow-x-auto border-b border-outline-variant">
        {TABS.map((t) => {
          const active = pathname === t.href || pathname.startsWith(`${t.href}/`);
          return (
            <Link
              key={t.href}
              href={t.href}
              className={cn(
                'flex shrink-0 items-center gap-1.5 border-b-2 px-4 py-2.5 text-sm font-medium transition-colors',
                active ? 'border-primary text-primary' : 'border-transparent text-on-surface-variant hover:text-on-surface'
              )}
            >
              <MaterialIcon name={t.icon} size={18} />
              {t.label}
            </Link>
          );
        })}
      </div>
      {children}
    </div>
  );
}
