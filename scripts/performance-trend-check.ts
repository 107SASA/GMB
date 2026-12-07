/**
 * Read-only: are paid profiles really dropping on Google, or is it only the
 * last few days Google hasn't reported yet?
 *
 * For every paid workspace (subscriptionStatus "active") it prints the last 8
 * full weeks of Google Performance data from GBPInsights, ending on the last
 * day Google actually reported, plus the profile activity we caused in each
 * week (posts published, photos published, approved profile changes). Writes
 * nothing.
 *
 *   npx tsx scripts/performance-trend-check.ts
 *
 * On the droplet, prefix MONGODB_URI from .env.production (see deploy notes).
 * Run a manual "Sync Now" (or wait for the nightly sync) first so the last
 * 28 days are fresh.
 */
import mongoose from 'mongoose';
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

const DAY = 86_400_000;
const WEEKS = 8;
const iso = (d: Date) => d.toISOString().slice(0, 10);

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;

  const businesses = await db.collection('businesses')
    .find({ isDeleted: { $ne: true }, subscriptionStatus: 'active' })
    .project({ name: 1, city: 1 })
    .toArray();
  console.log(`Paid profiles: ${businesses.length}\n`);

  for (const b of businesses) {
    const id = b._id;
    const idStr = String(id);
    const byId = { $in: [id, idStr] };
    console.log(`=== ${b.name}${b.city ? ` (${b.city})` : ''} — ${idStr}`);

    const token = await db.collection('gbptokens').findOne({ businessId: byId }, { projection: { lastSyncAt: 1, connectedAt: 1 } });
    if (!token) { console.log('  No Google connection (no GBPToken).\n'); continue; }
    console.log(`  Connected ${token.connectedAt ? iso(new Date(token.connectedAt)) : '?'}, last sync ${token.lastSyncAt ? new Date(token.lastSyncAt).toISOString() : 'never'}`);

    const rows = await db.collection('gbpinsights')
      .find({ businessId: byId, date: { $gte: new Date(Date.now() - (WEEKS * 7 + 21) * DAY) } })
      .sort({ date: 1 })
      .toArray();
    const reported = rows.filter((r) => (r.views || 0) + (r.callClicks || 0) + (r.directionRequests || 0) + (r.websiteClicks || 0) > 0);
    if (!reported.length) { console.log('  No reported days in the last ~11 weeks.\n'); continue; }
    const last = new Date(reported[reported.length - 1].date);
    const zeroTail = rows.filter((r) => new Date(r.date) > last).length;
    console.log(`  Google data up to ${iso(last)} (${zeroTail} later day(s) stored as zero — not reported yet)`);

    console.log('  Week ending   Views  Search  Maps  Calls  Web  Dirs  | Posts  Photos  ProfileEdits');
    for (let w = WEEKS - 1; w >= 0; w--) {
      const end = new Date(last.getTime() - w * 7 * DAY);
      const start = new Date(end.getTime() - 6 * DAY);
      const inWeek = rows.filter((r) => { const t = new Date(r.date).getTime(); return t >= start.getTime() && t <= end.getTime(); });
      const sum = (f: string) => inWeek.reduce((a, r) => a + (r[f] || 0), 0);
      const until = new Date(end.getTime() + DAY);
      const [posts, photos, edits] = await Promise.all([
        db.collection('posts').countDocuments({ businessId: byId, status: 'published', $or: [{ publishedAt: { $gte: start, $lt: until } }, { publishedAt: { $exists: false }, scheduledDate: { $gte: start, $lt: until } }] }),
        db.collection('gbpmediaassets').countDocuments({ businessId: byId, status: 'published', publishedAt: { $gte: start, $lt: until } }),
        db.collection('gbpprofilechanges').countDocuments({ businessId: byId, status: { $in: ['APPLIED', 'VERIFIED'] }, updatedAt: { $gte: start, $lt: until } }),
      ]);
      const pad = (v: number | string, n: number) => String(v).padStart(n);
      console.log(`  ${iso(end)}  ${pad(sum('views'), 6)}  ${pad(sum('viewsSearch'), 6)}  ${pad(sum('viewsMaps'), 4)}  ${pad(sum('callClicks'), 5)}  ${pad(sum('websiteClicks'), 3)}  ${pad(sum('directionRequests'), 4)}  | ${pad(posts, 5)}  ${pad(photos, 6)}  ${pad(edits, 12)}`);
    }

    const changes = await db.collection('gbpprofilechanges')
      .find({ businessId: byId, updatedAt: { $gte: new Date(Date.now() - WEEKS * 7 * DAY) } })
      .project({ kind: 1, status: 1, updatedAt: 1 })
      .sort({ updatedAt: 1 })
      .toArray();
    if (changes.length) {
      console.log('  Profile changes in this period:');
      for (const c of changes) console.log(`    ${iso(new Date(c.updatedAt))}  ${c.kind || '?'}  ${c.status}`);
    }
    console.log('');
  }
  await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
