import dbConnect from '@/lib/mongodb';
import { sameCustomerName, summarizeContent, type ExecutionRecords } from './monthly';
import { formatValue, kindLabel } from '@/app/dashboard/profile-optimization/presentation';

/** Long values (a description, a service list) stay readable in a report row. */
const clip = (s: string, max = 400) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);


/**
 * Execution records for a business in [from, to) — database reads only, never
 * a provider call. A GrowwMatics action counts only when the record shows the
 * write actually reached Google (liveWriteApplied / publishedVia).
 */
export async function collectExecutions(businessId: string, from: Date, to: Date): Promise<ExecutionRecords> {
  await dbConnect();
  const [{ default: Post }, { default: Review }, { default: ProfileActivity }, { default: GbpMediaAsset }, { default: ReviewRequest }, { default: GbpProfileChange }, { default: Customer }] = await Promise.all([
    import('@/models/Post'),
    import('@/models/Review'),
    import('@/models/ProfileActivity'),
    import('@/models/GbpMediaAsset'),
    import('@/models/ReviewRequest'),
    import('@/models/GbpProfileChange'),
    import('@/models/Customer'),
  ]);
  const inRange = { $gte: from, $lt: to };
  const [posts, replies, edits, photos, reqSentRows, reqFailed, newReviews, contentRows, allPosts, profileChanges, funnelRows, customersAdded] = await Promise.all([
    Post.find({ businessId, status: 'published', publishedAt: inRange, liveWriteApplied: true }).select('publishedAt aiGenerated automationMetadata title').lean(),
    Review.find({ businessId, replyStatus: 'POSTED', replyPostedAt: inRange }).select('replyPostedAt replyPostedBy replyLiveWriteApplied rating').lean(),
    ProfileActivity.find({ businessId, type: 'profile_updated', createdAt: inRange }).select('createdAt metadata updatedBy').lean(),
    GbpMediaAsset.find({ businessId, status: 'published', publishedVia: 'growwmatics', publishedAt: inRange }).select('publishedAt category').lean(),
    // A read message was sent too — counting only Sent/Delivered dropped every request the customer opened.
    ReviewRequest.find({ businessId, status: { $in: ['Sent', 'Delivered', 'Read'] }, sentAt: inRange }).select('sentAt').lean(),
    ReviewRequest.countDocuments({ businessId, status: 'Failed', createdAt: inRange }),
    Review.find({ businessId, postedAt: inRange }).select('postedAt rating response replyCheckedAt replyStatus reviewer').lean(),
    Post.find({ businessId, contentMeta: { $exists: true }, scheduledDate: inRange }).select('status liveWriteApplied contentMeta').lean(),
    // Work log: every post due or published in the period, whatever happened to it.
    Post.find({ businessId, $or: [{ publishedAt: inRange }, { scheduledDate: inRange }] })
      .select('title status liveWriteApplied failureReason publishedAt scheduledDate contentMeta.keyword').lean(),
    // Work log: every profile change made or decided in the period.
    GbpProfileChange.find({ businessId, $or: [{ createdAt: inRange }, { updatedAt: inRange }] })
      .select('kind status error before proposed after source createdAt updatedAt verifiedAt executedAt').lean(),
    // Review funnel: every request sent (or attempted) in the period, with its customer's name.
    ReviewRequest.find({ businessId, $or: [{ sentAt: inRange }, { createdAt: inRange }], status: { $ne: 'Cancelled' } })
      .select('status sentAt createdAt deliveredAt readAt clicked assist customerId').populate('customerId', 'name').lean(),
    Customer.countDocuments({ businessId, createdAt: inRange }),
  ]);
  const fr = funnelRows as any[];
  const sentRows = fr.filter((r) => r.status !== 'Pending' && r.status !== 'Failed');
  const asked = new Map<string, { name: string; at: number }>();
  for (const r of sentRows) {
    const key = String(r.customerId?._id ?? r.customerId ?? r._id);
    const at = new Date(r.sentAt || r.createdAt).getTime();
    const prev = asked.get(key);
    if (!prev || at < prev.at) asked.set(key, { name: String(r.customerId?.name ?? ''), at });
  }
  const askedList = [...asked.values()];
  const matched = (newReviews as any[])
    .filter((rv) => askedList.some((c) => c.name && c.at <= new Date(rv.postedAt).getTime() && sameCustomerName(c.name, rv.reviewer)))
    .map((rv) => ({ at: new Date(rv.postedAt).toISOString(), rating: typeof rv.rating === 'number' ? rv.rating : null, name: String(rv.reviewer || '') }));
  const reviewFunnel = {
    customersAdded: customersAdded as number,
    asked: asked.size,
    delivered: sentRows.filter((r) => r.deliveredAt || r.readAt || r.status === 'Delivered' || r.status === 'Read').length,
    read: sentRows.filter((r) => r.readAt || r.status === 'Read').length,
    clicked: sentRows.filter((r) => r.clicked).length,
    starsTapped: sentRows.filter((r) => r.assist?.rating).length,
    privateNotes: sentRows.filter((r) => r.assist?.feedback).length,
    failed: fr.filter((r) => r.status === 'Failed').length,
    matched,
  };
  return {
    posts: (posts as any[]).map((p) => ({ at: new Date(p.publishedAt).toISOString(), autopilot: !!p.aiGenerated && !!p.automationMetadata?.generatedVia, title: p.title })),
    replies: (replies as any[])
      // Our replies count only when they reached Google; external ones are Google's own record.
      .filter((r) => r.replyPostedBy === 'external' || r.replyLiveWriteApplied === true)
      .map((r) => ({ at: r.replyPostedAt ? new Date(r.replyPostedAt).toISOString() : null, by: r.replyPostedBy || 'external' })),
    profileEdits: (edits as any[]).map((e) => ({
      at: new Date(e.createdAt).toISOString(),
      fields: Array.isArray(e.metadata?.fields) ? e.metadata.fields : [],
      values: e.metadata?.values,
      liveWriteApplied: typeof e.metadata?.liveWriteApplied === 'boolean' ? e.metadata.liveWriteApplied : null,
      actor: e.metadata?.actor === 'growwmatics' ? 'growwmatics' : 'owner',
      by: e.updatedBy,
      ...(e.metadata?.changeId ? { changeId: String(e.metadata.changeId) } : {}),
      ...(e.metadata?.reverted === true ? { reverted: true } : {}),
    })),
    photos: (photos as any[]).map((p) => ({ at: new Date(p.publishedAt).toISOString() })),
    reviewRequests: { sent: (reqSentRows as any[]).length, failed: reqFailed, sentAt: (reqSentRows as any[]).map((r) => new Date(r.sentAt).toISOString()) },
    newReviews: (newReviews as any[]).map((r) => ({
      at: new Date(r.postedAt).toISOString(),
      rating: r.rating,
      replied: r.response || r.replyStatus === 'POSTED' ? true : r.replyCheckedAt ? false : null,
    })),
    content: summarizeContent(contentRows as any[]),
    reviewFunnel,
    detail: {
      posts: (allPosts as any[]).map((p) => ({
        at: new Date(p.publishedAt || p.scheduledDate).toISOString(),
        title: String(p.title || ''),
        keyword: p.contentMeta?.keyword ?? null,
        status: String(p.status || ''),
        liveWriteApplied: typeof p.liveWriteApplied === 'boolean' ? p.liveWriteApplied : null,
        reason: p.failureReason ?? null,
      })),
      profileChanges: (profileChanges as any[]).map((c) => ({
        at: new Date(c.verifiedAt || c.executedAt || c.updatedAt || c.createdAt).toISOString(),
        what: kindLabel(String(c.kind)),
        before: clip(formatValue(String(c.kind), c.before)),
        after: clip(formatValue(String(c.kind), c.after ?? c.proposed)),
        status: String(c.status),
        reason: c.error ?? null,
        byOwner: c.source === 'owner',
      })),
      photos: (photos as any[]).map((p) => ({ at: new Date(p.publishedAt).toISOString(), category: p.category ?? null })),
      replies: (replies as any[])
        .filter((r) => (r.replyPostedBy === 'growwmatics_auto' || r.replyPostedBy === 'growwmatics_owner_approved') && r.replyLiveWriteApplied === true)
        .map((r) => ({ at: r.replyPostedAt ? new Date(r.replyPostedAt).toISOString() : null, rating: typeof r.rating === 'number' ? r.rating : null, by: r.replyPostedBy })),
    },
  };
}
