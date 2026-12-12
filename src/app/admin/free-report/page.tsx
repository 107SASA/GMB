import { redirect } from 'next/navigation';
import { requireSuperAdmin } from '@/lib/superAdminAuth';
import AdminFreeReport from '@/components/admin/AdminFreeReport';

export const dynamic = 'force-dynamic';

export default async function AdminFreeReportPage() {
  const auth = await requireSuperAdmin();
  if (!auth.ok) redirect('/admin-login');
  return <AdminFreeReport />;
}
