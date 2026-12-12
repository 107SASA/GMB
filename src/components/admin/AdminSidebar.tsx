'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { MaterialIcon } from '@/components/ui/MaterialIcon';

// SuperAdmin navigation — reorganised Sep 2026 around the Sales → Demo →
// Payment → Customer conversion lifecycle.
//
//   CONVERSION group   = the Lead Engine acquisition funnel (Lead model,
//                        tenantId 'gmbboost-internal'). "Leads & Pipeline"
//                        REPLACES the old "GrowwMatics Pipeline" Kanban that
//                        ran on the legacy Business.pipelineStage field.
//   Customer Leads     = a DIFFERENT thing — the leads our CUSTOMERS build
//                        their own CRM from (leadType 'Client Prospect').
//                        Moved under MONITORS and renamed to make that clear.
//   /admin/support     = removed from nav (thin mailto: stub; the support
//                        email lives in Settings). Route left in place.
const adminGroups = [
  {
    label: null as string | null,
    links: [
      { name: 'Overview', icon: 'dashboard', href: '/admin' },
    ],
  },
  {
    label: 'CONVERSION',
    links: [
      { name: 'Conversion Overview', icon: 'trending_up', href: '/admin/pipeline' },
      { name: 'Leads & Pipeline', icon: 'filter_alt', href: '/admin/leads' },
      { name: 'Generate Free Report', icon: 'summarize', href: '/admin/free-report' },
      { name: 'Nurturing', icon: 'schedule', href: '/admin/nurture-config' },
      { name: 'WhatsApp Inbox', icon: 'forum', href: '/admin/inbox' },
      { name: 'Demos', icon: 'event_available', href: '/admin/demo-bookings' },
      { name: 'Analytics', icon: 'query_stats', href: '/admin/conversion-analytics' },
    ],
  },
  {
    label: 'CUSTOMERS & BILLING',
    links: [
      { name: 'Customers', icon: 'group', href: '/admin/customers' },
      { name: 'Businesses', icon: 'storefront', href: '/admin/businesses' },
      { name: 'Subscriptions', icon: 'credit_card', href: '/admin/subscriptions' },
      { name: 'Billing Controls', icon: 'admin_panel_settings', href: '/admin/billing' },
      { name: 'Revenue', icon: 'payments', href: '/admin/revenue' },
      { name: 'Credits', icon: 'redeem', href: '/admin/credits' },
    ],
  },
  {
    label: 'GROWTH PARTNERS',
    links: [
      { name: 'Growth Partners', icon: 'handshake', href: '/admin/growth-partners' },
    ],
  },
  {
    label: 'AGENTS',
    links: [
      { name: 'Sales Agent', icon: 'support_agent', href: '/admin/sales-agent' },
      { name: 'Booking Agent', icon: 'event_note', href: '/admin/booking-agent' },
      { name: 'Report Agent', icon: 'summarize', href: '/admin/report-agent' },
      { name: 'Customer WhatsApp', icon: 'forum', href: '/admin/whatsapp-agent' },
    ],
  },
  {
    label: 'OPERATIONS',
    links: [
      { name: 'System Health', icon: 'monitor_heart', href: '/admin/system' },
      { name: 'Automations', icon: 'bolt', href: '/admin/automations' },
      { name: 'AI & API Usage', icon: 'psychology', href: '/admin/ai-usage' },
      { name: 'Services & Costs', icon: 'dns', href: '/admin/services' },
    ],
  },
  {
    label: 'MONITORS',
    links: [
      { name: 'Customer Leads (tenant CRM)', icon: 'contacts', href: '/admin/crm' },
      { name: 'Audit Monitor', icon: 'analytics', href: '/admin/audits' },
      { name: 'Content Monitor', icon: 'campaign', href: '/admin/content' },
      { name: 'Review Monitor', icon: 'star', href: '/admin/reviews' },
      { name: 'Review Requests', icon: 'rate_review', href: '/admin/review-requests' },
      { name: 'Review Follow-ups', icon: 'schedule', href: '/admin/review-follow-up' },
      { name: 'WhatsApp Monitor', icon: 'chat', href: '/admin/whatsapp' },
    ],
  },
  // Blog + website-page editing (Content Studio). The marketing team works
  // there with their own TEAM_MEMBER logins; their changes wait for approval.
  {
    label: 'WEBSITE & BLOG',
    links: [
      { name: 'Content Studio', icon: 'edit_square', href: '/studio' },
      { name: 'Marketing Team', icon: 'groups', href: '/admin/team' },
    ],
  },
  // Approve/reject client submissions before they go public on
  // growwmatics.com/showcase (photo/video uploads and client testimonials).
  {
    label: 'MODERATION QUEUE',
    links: [
      { name: 'Showcase Approvals', icon: 'photo_camera', href: '/admin/showcase' },
      { name: 'Testimonial Approvals', icon: 'rate_review', href: '/admin/testimonials' },
    ],
  },
  {
    label: 'ADMIN',
    links: [
      { name: 'Settings', icon: 'tune', href: '/admin/settings' },
      { name: 'Super Admin Invites', icon: 'person_add', href: '/admin/invites' },
      { name: 'Security Log', icon: 'shield', href: '/admin/security' },
      { name: 'Two-step sign-in', icon: 'phonelink_lock', href: '/admin/two-step' },
    ],
  },
];

/** Growth Partner items waiting for the team (applications, KYC, commissions to approve), refreshed every 2 minutes. */
function usePartnerAttention(): { total: number; label: string } {
  const [state, setState] = useState({ total: 0, label: '' });
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/admin/growth-partners/attention')
      .then((res) => res.json())
      .then((d) => {
        if (!alive || !d?.success) return;
        const parts = [
          d.applications ? `${d.applications} new applications` : '',
          d.kyc ? `${d.kyc} KYC to review` : '',
          d.commissions ? `${d.commissions} commissions to approve` : '',
        ].filter(Boolean);
        setState({ total: d.total || 0, label: parts.join(', ') });
      })
      .catch(() => {});
    load();
    const timer = setInterval(load, 120_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return state;
}

/** Services whose last check (every 6h, or a manual check) was warning or worse. */
function useServiceAttention(): { total: number; critical: number } {
  const [state, setState] = useState({ total: 0, critical: 0 });
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/admin/services/attention')
      .then((res) => res.json())
      .then((d) => { if (alive && d?.success) setState({ total: d.total || 0, critical: d.critical || 0 }); })
      .catch(() => {});
    load();
    const timer = setInterval(load, 300_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return state;
}

/** Blog posts / page changes waiting for Super Admin approval, refreshed every 2 minutes. */
function useStudioWaiting(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/studio/summary?count=1')
      .then((res) => res.json())
      .then((d) => { if (alive && d?.success) setN(d.data.waiting || 0); })
      .catch(() => {});
    load();
    const timer = setInterval(load, 120_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return n;
}

/** Unopened WhatsApp chats, refreshed every 30 seconds. */
function useInboxUnread(): number {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = () => fetch('/api/admin/inbox/unread')
      .then((res) => res.json())
      .then((data) => { if (alive && data?.success) setUnread(data.unread || 0); })
      .catch(() => {});
    load();
    const timer = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  return unread;
}

export function AdminSidebar() {
  const pathname = usePathname();
  const router = useRouter();
  const inboxUnread = useInboxUnread();
  const studioWaiting = useStudioWaiting();
  const partnerAttention = usePartnerAttention();
  const serviceAttention = useServiceAttention();

  const handleLogout = async () => {
    await fetch('/api/admin/auth', { method: 'DELETE' });
    router.push('/admin-login');
    router.refresh();
  };

  return (
    <aside className="w-64 border-r border-outline-variant bg-surface-container-low flex flex-col hidden lg:flex h-screen fixed top-0 left-0 z-50 overflow-y-auto custom-scrollbar">
      <div className="p-6">
        <Link href="/" className="flex items-center gap-2 mb-6 group">
          <img src="/brand/icon.png" alt="Growwmatics AI" className="w-8 h-8 object-contain" />
          <span className="text-lg font-heading font-bold tracking-tight text-on-surface">
            Groww<span className="text-primary">Matics</span> AI
          </span>
        </Link>

        <div className="mb-6 px-3 py-2 bg-primary-fixed border border-primary-fixed-dim rounded-lg flex items-center gap-2">
          <MaterialIcon name="shield" size={16} className="text-primary flex-shrink-0" />
          <span className="text-xs font-bold text-primary uppercase tracking-wider">
            Super Admin
          </span>
        </div>

        <nav>
          {adminGroups.map((group, gi) => (
            <div key={gi}>
              {group.label && (
                <div className="px-4 pt-5 pb-1 text-label-sm text-on-surface-variant">
                  {group.label}
                </div>
              )}
              <div className="space-y-1">
                {group.links.map((link) => {
                  const isActive =
                    pathname === link.href ||
                    (link.href !== '/admin' && pathname.startsWith(link.href + '/'));
                  return (
                    <Link
                      key={link.name}
                      href={link.href}
                      className={cn(
                        'w-full flex items-center gap-3 px-4 py-3 rounded-lg transition-all',
                        isActive
                          ? 'bg-primary-container text-on-primary-container'
                          : 'text-on-surface-variant hover:text-on-surface hover:bg-surface-container'
                      )}
                    >
                      <MaterialIcon name={link.icon} size={20} filled={isActive} />
                      <span className="font-medium text-sm">{link.name}</span>
                      {link.href === '/admin/growth-partners' && partnerAttention.total > 0 && (
                        <span className="ml-auto min-w-5 rounded-full bg-primary px-1.5 text-center text-[11px] font-semibold text-on-primary" aria-label={partnerAttention.label} title={partnerAttention.label}>
                          {partnerAttention.total > 99 ? '99+' : partnerAttention.total}
                        </span>
                      )}
                      {link.href === '/admin/services' && serviceAttention.total > 0 && (
                        <span className={cn('ml-auto min-w-5 rounded-full px-1.5 text-center text-[11px] font-semibold', serviceAttention.critical > 0 ? 'bg-error text-white' : 'bg-primary text-on-primary')} aria-label={`${serviceAttention.total} services need attention`} title={`${serviceAttention.total} services need attention`}>
                          {serviceAttention.total}
                        </span>
                      )}
                      {link.href === '/studio' && studioWaiting > 0 && (
                        <span className="ml-auto min-w-5 rounded-full bg-[#f59e0b] px-1.5 text-center text-[11px] font-semibold text-[#1f1300]" aria-label={`${studioWaiting} waiting for approval`} title={`${studioWaiting} waiting for your approval`}>
                          {studioWaiting}
                        </span>
                      )}
                      {link.href === '/admin/inbox' && inboxUnread > 0 && (
                        <span className="ml-auto min-w-5 rounded-full bg-error px-1.5 text-center text-[11px] font-semibold text-white" aria-label={`${inboxUnread} unread chats`}>
                          {inboxUnread > 99 ? '99+' : inboxUnread}
                        </span>
                      )}
                    </Link>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </div>

      <div className="mt-auto p-6 space-y-2">
        <button
          onClick={handleLogout}
          className="w-full flex items-center gap-3 px-4 py-3 rounded-lg text-error hover:bg-error-container transition-all"
        >
          <MaterialIcon name="logout" size={20} />
          <span className="font-medium text-sm">Logout</span>
        </button>
      </div>
    </aside>
  );
}
