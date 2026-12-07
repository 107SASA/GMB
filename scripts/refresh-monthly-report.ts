/**
 * Rebuild the "monthly" section of an existing monthly report from stored
 * data — e.g. to add the "Everything we did this month" work log to a report
 * made before it existed. No new measurement: no Google, DataForSEO or AI
 * call, no owner notification, no usage counted. Only auditData.monthly
 * changes; the rest of the report stays as it was.
 *
 *   Dry run (prints the new work log, writes nothing):
 *     npx tsx scripts/refresh-monthly-report.ts --audit <auditId>
 *   Apply:
 *     npx tsx scripts/refresh-monthly-report.ts --audit <auditId> --apply
 *   Latest monthly report of a business:
 *     npx tsx scripts/refresh-monthly-report.ts --business <businessId> [--apply]
 *   Every completed monthly report:
 *     npx tsx scripts/refresh-monthly-report.ts --all [--apply]
 *
 * On the droplet, prefix MONGODB_URI from .env.production (see deploy notes).
 */
import fs from 'fs';
import path from 'path';

const envPath = path.resolve(process.cwd(), '.env.local');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split('\n')) {
    const m = line.match(/^([^=]+)=(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1].trim() in process.env)) process.env[m[1].trim()] = v;
  }
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] || '' : '';
};
const APPLY = process.argv.includes('--apply');
const ALL = process.argv.includes('--all');

async function main() {
  const { default: mongoose } = await import('mongoose');
  const { default: dbConnect } = await import('../src/lib/mongodb');
  const { default: Audit } = await import('../src/models/Audit');
  await dbConnect();

  const auditId = arg('audit');
  const businessId = arg('business');
  if (!auditId && !businessId && !ALL) throw new Error('Give --audit <id>, --business <id> or --all');
  const audits: any[] = ALL
    ? await Audit.find({ auditKind: 'monthly', status: 'COMPLETED', 'auditData.monthly.period.start': { $exists: true } }).sort({ createdAt: 1 }).lean()
    : [auditId
      ? await Audit.findById(auditId).lean()
      : await Audit.findOne({ businessId, auditKind: 'monthly', status: 'COMPLETED' }).sort({ createdAt: -1 }).lean()];
  let done = 0;
  for (const audit of audits) {
    try {
      if (await refresh(audit, Audit)) done++;
    } catch (err: any) {
      console.log(`  ✗ ${audit?._id}: ${err?.message || err}`);
    }
    console.log('');
  }
  console.log(`${APPLY ? 'Saved' : 'Would save'} ${done} of ${audits.length} report(s).${APPLY ? '' : ' Dry run — nothing written. Add --apply to save.'}`);
  await mongoose.disconnect();
}

async function refresh(audit: any, Audit: any): Promise<boolean> {
  const { collectExecutions } = await import('../src/services/lifecycle/collect');
  const { buildMonthlyReport } = await import('../src/services/lifecycle/monthly');
  if (!audit) throw new Error('Report not found');
  if (audit.auditKind !== 'monthly' || audit.status !== 'COMPLETED') throw new Error(`Not a completed monthly report (${audit.auditKind}, ${audit.status})`);
  const old = audit.auditData?.monthly;
  if (!old?.period?.start || !old?.previousAuditId) throw new Error('This report has no monthly section to rebuild');

  const prev: any = await Audit.findById(old.previousAuditId).lean();
  if (!prev) throw new Error(`Previous report ${old.previousAuditId} not found`);

  // Re-judge keyword movement from the stored measurements with today's rules
  // (e.g. a better average from fewer spots is not a win). Same stored data,
  // same earlier months the audit compared with — no new search.
  const tracking = audit.auditData?.facts?.tracking;
  if (tracking?.measurements?.length) {
    const { buildKeywordMovement, monthlyHistoryAudits, RANK_HISTORY_KINDS, RANK_HISTORY_FETCH } = await import('../src/services/seo/measurements');
    const earlier: any[] = await Audit.find({
      businessId: audit.businessId, status: 'COMPLETED', fastMode: { $ne: true }, _id: { $ne: audit._id },
      createdAt: { $lt: audit.createdAt },
      auditKind: { $in: [...RANK_HISTORY_KINDS] },
      'auditData.facts.tracking.measurements': { $exists: true },
    }).sort({ createdAt: -1 }).limit(RANK_HISTORY_FETCH)
      .select('createdAt auditData.facts.tracking.measuredAt auditData.facts.tracking.measurements').lean();
    const measuredAt = tracking.measuredAt || new Date(audit.createdAt).toISOString();
    const months = monthlyHistoryAudits(
      earlier.map((a) => ({ id: String(a._id), at: a.auditData?.facts?.tracking?.measuredAt || new Date(a.createdAt).toISOString(), measurements: a.auditData?.facts?.tracking?.measurements || [] })),
      measuredAt,
    );
    tracking.changes = buildKeywordMovement({ at: measuredAt, measurements: tracking.measurements }, months);
  }

  const start = new Date(old.period.start);
  const end = new Date(old.period.end);
  const executions = await collectExecutions(String(audit.businessId), start, end);
  const monthly = buildMonthlyReport({
    periodStart: start.toISOString(),
    periodEnd: end.toISOString(),
    previousAuditId: String(old.previousAuditId),
    baselineAuditId: old.baselineAuditId ?? null,
    prevData: prev.auditData,
    curData: audit.auditData,
    executions,
    actions: audit.auditData?.planActions || [],
  });

  console.log(`Report ${audit._id} — ${audit.businessName} — ${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`);
  const log = monthly.workLog;
  const sm = monthly.summary;
  console.log('  What we did:'); for (const x of sm?.did || []) console.log(`    • ${x}`);
  console.log('  Results:'); for (const x of sm?.results || []) console.log(`    ${x.tone === 'up' ? '▲' : x.tone === 'down' ? '▼' : '●'} ${x.text}`);
  console.log('  Next:'); for (const x of sm?.next || []) console.log(`    • ${x}`);
  console.log('  Your side:'); for (const x of sm?.owner || []) console.log(`    ${x.tone === 'done' ? '✔' : '⚠'} ${x.text}`);
  const f = monthly.reviewFunnel;
  if (f) console.log(`  Review funnel: added ${f.customersAdded} → asked ${f.asked} → delivered ${f.delivered} → read ${f.read} → opened link ${f.clicked} → wrote review ${f.matched.length} | new Google reviews (anyone) ${f.newReviewsOnGoogle}${f.failed ? ` | failed ${f.failed}` : ''}`);
  console.log(`  Work log: ${log?.items.length ?? 0} items ${JSON.stringify(log?.counts ?? {})}`);
  if (!ALL) {
    for (const it of log?.items || []) {
      console.log(`    ${(it.at || '').slice(0, 10)}  ${it.type.padEnd(14)} ${it.title.slice(0, 60).padEnd(60)}  ${it.outcomeText}`);
    }
  }
  if (APPLY) {
    await Audit.updateOne({ _id: audit._id }, { $set: {
      'auditData.monthly': monthly,
      ...(tracking?.changes ? { 'auditData.facts.tracking.changes': tracking.changes } : {}),
    } });
  }
  return true;
}

main().catch((err) => { console.error(err?.message || err); process.exit(1); });
