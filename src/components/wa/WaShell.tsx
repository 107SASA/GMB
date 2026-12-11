'use client';

import Link from 'next/link';
import WaPlanCard from '@/components/wa/WaPlanCard';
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
  { href: '/dashboard/wa/plan', label: 'Plan', icon: 'credit_card' },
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
    return <WaPlanCard mode="buy" />;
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
