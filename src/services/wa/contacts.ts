/**
 * WhatsApp Marketing — the workspace's contact list (who campaigns go to).
 *
 * Who can get a campaign ("eligible"): opted in and never replied STOP.
 *  - People who message the business are opted in automatically.
 *  - Imported / added / existing-customer contacts are opted in only when the
 *    owner confirms they agreed to get WhatsApp messages (WhatsApp's rule).
 *  - A STOP reply (or the owner marking it) opts out for good; imports never
 *    undo it.
 */
import mongoose from 'mongoose';
import dbConnect from '@/lib/mongodb';
import WaContact from '@/models/WaContact';
import { normalizePhoneE164 } from '@/lib/phone';

export interface PublicContact {
  id: string;
  name: string;
  phone: string;
  tags: string[];
  optIn: boolean;
  optedOut: boolean;
  source: string;
  lastMessageAt: string | null;
  createdAt: string;
}

function toPublic(c: any): PublicContact {
  return {
    id: String(c._id),
    name: c.name || c.profileName || '',
    phone: c.phone,
    tags: c.tags || [],
    optIn: !!c.optIn,
    optedOut: !!c.optedOutAt,
    source: c.source,
    lastMessageAt: c.lastInboundAt ? new Date(c.lastInboundAt).toISOString() : null,
    createdAt: new Date(c.createdAt).toISOString(),
  };
}

export function cleanTags(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;|]/) : [];
  return [...new Set(list.map((t) => String(t || '').trim().replace(/\s+/g, ' ').slice(0, 40)).filter(Boolean))].slice(0, 20);
}

const oid = (id: string) => new mongoose.Types.ObjectId(id);

export interface Audience {
  type: 'all' | 'tags';
  tags: string[];
}

function audienceFilter(businessId: string, audience: Audience): Record<string, unknown> {
  const q: Record<string, unknown> = { businessId: oid(businessId) };
  if (audience.type === 'tags') q.tags = { $in: audience.tags.length ? audience.tags : ['__none__'] };
  return q;
}

/** The Mongo filter for contacts a campaign may message. */
export function eligibleFilter(businessId: string, audience: Audience): Record<string, unknown> {
  return { ...audienceFilter(businessId, audience), optIn: true, optedOutAt: { $exists: false } };
}

export async function audienceCounts(businessId: string, audience: Audience) {
  await dbConnect();
  const base = audienceFilter(businessId, audience);
  const [total, optedOut, eligible] = await Promise.all([
    WaContact.countDocuments(base),
    WaContact.countDocuments({ ...base, optedOutAt: { $exists: true } }),
    WaContact.countDocuments(eligibleFilter(businessId, audience)),
  ]);
  return { total, optedOut, notOptedIn: total - optedOut - eligible, eligible };
}

export async function listContacts(businessId: string, opts: { q?: string; tag?: string; page?: number; limit?: number; filter?: string } = {}) {
  await dbConnect();
  const query: Record<string, unknown> = { businessId: oid(businessId) };
  if (opts.tag) query.tags = opts.tag;
  if (opts.filter === 'opted-out') query.optedOutAt = { $exists: true };
  if (opts.filter === 'reachable') Object.assign(query, { optIn: true, optedOutAt: { $exists: false } });
  const q = (opts.q || '').trim().slice(0, 60);
  if (q) {
    const safe = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digits = q.replace(/\D/g, '');
    query.$or = [{ name: { $regex: safe, $options: 'i' } }, { profileName: { $regex: safe, $options: 'i' } }, ...(digits ? [{ waId: { $regex: digits } }] : [])];
  }
  const limit = Math.min(Math.max(opts.limit || 50, 1), 200);
  const page = Math.max(opts.page || 1, 1);
  const [rows, total] = await Promise.all([
    WaContact.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WaContact.countDocuments(query),
  ]);
  return { contacts: rows.map(toPublic), total, page, pages: Math.max(1, Math.ceil(total / limit)) };
}

export async function tagSummary(businessId: string): Promise<{ tag: string; count: number }[]> {
  await dbConnect();
  const rows = await WaContact.aggregate([
    { $match: { businessId: oid(businessId) } },
    { $unwind: '$tags' },
    { $group: { _id: '$tags', count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 100 },
  ]);
  return rows.map((r: any) => ({ tag: r._id, count: r.count }));
}

export interface ImportRow {
  name?: string;
  phone?: string;
  tags?: string[] | string;
}

export interface ImportSummary {
  added: number;
  updated: number;
  invalid: number;
  invalidSamples: string[];
}

/**
 * Add or update contacts. consent = the owner confirmed these people agreed to
 * WhatsApp messages. A contact who said STOP stays opted out.
 */
export async function upsertContacts(
  businessId: string,
  rows: ImportRow[],
  opts: { tags?: string[]; consent: boolean; source: 'import' | 'manual' | 'customer'; customerIds?: (string | undefined)[] }
): Promise<ImportSummary> {
  await dbConnect();
  const summary: ImportSummary = { added: 0, updated: 0, invalid: 0, invalidSamples: [] };
  const extraTags = cleanTags(opts.tags);
  const now = new Date();
  const seen = new Set<string>();
  const ops: any[] = [];

  rows.slice(0, 5000).forEach((row, i) => {
    const phone = normalizePhoneE164(String(row.phone || ''));
    if (!phone) {
      summary.invalid++;
      if (summary.invalidSamples.length < 5) summary.invalidSamples.push(String(row.phone || '(empty)').slice(0, 30));
      return;
    }
    const waId = phone.replace(/\D/g, '');
    if (seen.has(waId)) return;
    seen.add(waId);
    const name = String(row.name || '').trim().slice(0, 120);
    const tags = [...new Set([...cleanTags(row.tags), ...extraTags])];
    const customerId = opts.customerIds?.[i];
    ops.push({
      updateOne: {
        filter: { businessId: oid(businessId), waId },
        update: {
          $setOnInsert: { phone, source: opts.source, ...(customerId && mongoose.isValidObjectId(customerId) ? { customerId: oid(customerId) } : {}) },
          ...(name ? { $set: { name } } : {}),
          ...(tags.length ? { $addToSet: { tags: { $each: tags } } } : {}),
        },
        upsert: true,
      },
    });
  });

  for (let i = 0; i < ops.length; i += 500) {
    const res = await WaContact.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    summary.added += res.upsertedCount;
    summary.updated += res.matchedCount;
  }

  if (opts.consent && seen.size) {
    // Opt in everyone named here who has not opted in yet — never someone who said STOP.
    await WaContact.updateMany(
      { businessId: oid(businessId), waId: { $in: [...seen] }, optIn: { $ne: true }, optedOutAt: { $exists: false } },
      { $set: { optIn: true, optInSource: opts.source === 'customer' ? 'existing_customer' : opts.source, optInAt: now } }
    );
  }
  return summary;
}

/** Existing customers of this workspace (the Customer list used for reviews) with a phone number. */
export async function importExistingCustomers(businessId: string, opts: { tags?: string[]; consent: boolean }): Promise<ImportSummary & { found: number }> {
  await dbConnect();
  const { default: Customer } = await import('@/models/Customer');
  const customers: any[] = await Customer.find({ businessId: oid(businessId), phone: { $type: 'string' } })
    .select('name phone tags')
    .limit(5000)
    .lean();
  const summary = await upsertContacts(
    businessId,
    customers.map((c) => ({ name: c.name, phone: c.phone, tags: c.tags })),
    { ...opts, source: 'customer', customerIds: customers.map((c) => String(c._id)) }
  );
  return { ...summary, found: customers.length };
}

export async function updateContact(businessId: string, id: string, input: { name?: unknown; tags?: unknown; optedOut?: unknown }) {
  if (!mongoose.isValidObjectId(id)) return null;
  await dbConnect();
  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  if (typeof input.name === 'string') set.name = input.name.trim().slice(0, 120);
  if (input.tags !== undefined) set.tags = cleanTags(input.tags);
  // The owner can mark someone as "do not message". Undoing a STOP is not offered.
  if (input.optedOut === true) set.optedOutAt = new Date();
  const c = await WaContact.findOneAndUpdate(
    { _id: id, businessId: oid(businessId) },
    { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { new: true }
  ).lean();
  return c ? toPublic(c) : null;
}

export async function bulkTag(businessId: string, ids: string[], tag: string, remove = false): Promise<number> {
  const clean = cleanTags([tag])[0];
  if (!clean) return 0;
  await dbConnect();
  const valid = ids.filter((id) => mongoose.isValidObjectId(id)).slice(0, 1000).map(oid);
  const res = await WaContact.updateMany(
    { _id: { $in: valid }, businessId: oid(businessId) },
    remove ? { $pull: { tags: clean } } : { $addToSet: { tags: clean } }
  );
  return res.modifiedCount;
}

/** Delete contacts that have no chat yet (a contact with a conversation is kept for the inbox). */
export async function deleteContacts(businessId: string, ids: string[]): Promise<{ deleted: number; kept: number }> {
  await dbConnect();
  const { default: WaConversation } = await import('@/models/WaConversation');
  const valid = ids.filter((id) => mongoose.isValidObjectId(id)).slice(0, 1000).map(oid);
  const withChat = await WaConversation.distinct('contactId', { businessId: oid(businessId), contactId: { $in: valid } });
  const chatSet = new Set(withChat.map(String));
  const deletable = valid.filter((id) => !chatSet.has(String(id)));
  const res = await WaContact.deleteMany({ _id: { $in: deletable }, businessId: oid(businessId) });
  return { deleted: res.deletedCount || 0, kept: valid.length - deletable.length };
}
