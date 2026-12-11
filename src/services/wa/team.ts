import dbConnect from '@/lib/mongodb';
import User from '@/models/User';
import { areaFilter } from '@/lib/accountArea';

/** The workspace owner and their staff logins (lib/businessStaff.ts) — who chats can be assigned to. */
export async function workspaceTeam(ownerUserId: string): Promise<{ id: string; name: string; role: 'owner' | 'staff' }[]> {
  await dbConnect();
  const [owner, staff]: [any, any[]] = await Promise.all([
    User.findById(ownerUserId).select('fullName').lean(),
    User.find({ staffOwnerId: ownerUserId, ...areaFilter('business-staff') }).select('fullName').lean(),
  ]);
  return [
    ...(owner ? [{ id: String(owner._id), name: owner.fullName || 'Owner', role: 'owner' as const }] : []),
    ...staff.map((s) => ({ id: String(s._id), name: s.fullName || 'Staff', role: 'staff' as const })),
  ];
}
