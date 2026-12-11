/**
 * WhatsApp Marketing package billing through the REAL Razorpay webhook route:
 * a WhatsApp subscription event switches the package on/off and never reaches
 * the GBP plan's state machine. In-memory MongoDB; no Razorpay API calls.
 *
 * Run: npx tsx --test tests/workflow/wa-billing-webhook.test.ts
 */
import { startMemoryDb, stopMemoryDb } from '../helpers/adminRouteHarness';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

for (const k of Object.keys(process.env)) if (/^(RAZORPAY|TWILIO|META_WHATSAPP|RESEND|SENDGRID|GROQ|OPENAI|INNGEST)_/.test(k)) delete process.env[k];
const SECRET = 'whsec_wa_test_not_real';
process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;

let skipReason: string | null = null;
let m: any = {};

before(async () => {
  skipReason = await startMemoryDb('wa_billing_webhook');
  if (skipReason) return;
  m = {
    mongoose: (await import('mongoose')).default,
    route: await import('../../src/app/api/webhook/razorpay/route'),
    Business: (await import('../../src/models/Business')).default,
    BillingEvent: (await import('../../src/models/BillingEvent')).default,
  };
});
after(async () => {
  if (!skipReason) await stopMemoryDb();
});

const sign = (raw: string) => crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
let seq = 0;
const deliver = (payload: unknown) => {
  const raw = JSON.stringify(payload);
  return m.route.POST(
    new Request('https://app.example.test/api/webhook/razorpay', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(raw), 'x-razorpay-event-id': `evt_wa_${++seq}` },
      body: raw,
    })
  );
};

const subEvent = (event: string, subId: string, businessId: string, createdAt = Math.floor(Date.now() / 1000)) => ({
  event,
  created_at: createdAt,
  payload: {
    subscription: {
      entity: { id: subId, status: 'active', current_end: Math.floor(Date.now() / 1000) + 30 * 86400, notes: { product: 'whatsapp', businessId, userId: 'u' } },
    },
    payment: { entity: { id: `pay_${subId}_${seq}`, amount: 99_900, currency: 'INR', status: 'captured' } },
  },
});

async function gbpWorkspace(pendingSubId: string, gbpStatus = 'active') {
  const b = await m.Business.create({
    name: `WA ${++seq}`,
    category: 'Bakery',
    address: 'Pune',
    userId: new m.mongoose.Types.ObjectId(),
    organizationId: new m.mongoose.Types.ObjectId(),
    subscriptionStatus: gbpStatus,
    whatsappProduct: { status: 'none', pendingSubscriptionId: pendingSubId },
  } as any);
  return String(b._id);
}

test('paying the WhatsApp plan switches the package on, keeps GBP, and never touches GBP billing', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const id = await gbpWorkspace('sub_wa_1');
  const res = await deliver(subEvent('subscription.charged', 'sub_wa_1', id));
  assert.equal(res.status, 200);

  const b: any = await m.Business.findById(id).lean();
  assert.equal(b.whatsappProduct.status, 'active');
  assert.equal(b.whatsappProduct.source, 'razorpay');
  assert.equal(b.whatsappProduct.razorpaySubscriptionId, 'sub_wa_1');
  assert.equal(b.whatsappProduct.pendingSubscriptionId, undefined);
  assert.ok(new Date(b.whatsappProduct.accessUntil).getTime() > Date.now() + 29 * 86400_000);
  assert.deepEqual([...b.productLines].sort(), ['gbp', 'whatsapp']);
  // GBP plan untouched, and no GBP billing decision recorded.
  assert.equal(b.subscriptionStatus, 'active');
  assert.equal(b.razorpaySubscriptionId, undefined);
  assert.equal(await m.BillingEvent.countDocuments({ subscriptionId: 'sub_wa_1' }), 0);
});

test('cancelling the WhatsApp plan keeps access to the end of the paid month', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const id = await gbpWorkspace('sub_wa_2');
  await deliver(subEvent('subscription.activated', 'sub_wa_2', id, Math.floor(Date.now() / 1000) - 10));
  await deliver(subEvent('subscription.cancelled', 'sub_wa_2', id));
  const b: any = await m.Business.findById(id).lean();
  assert.equal(b.whatsappProduct.status, 'cancelled');
  assert.ok(new Date(b.whatsappProduct.accessUntil).getTime() > Date.now() + 29 * 86400_000);
});

test('a WhatsApp event for a subscription no workspace opened changes nothing', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const id = await gbpWorkspace('sub_wa_3');
  const res = await deliver(subEvent('subscription.charged', 'sub_unknown', id));
  assert.equal(res.status, 200);
  const b: any = await m.Business.findById(id).lean();
  assert.equal(b.whatsappProduct.status, 'none');
  assert.equal(b.subscriptionStatus, 'active');
});

test('a WhatsApp-only workspace stays WhatsApp-only after paying, and a free GBP account keeps GBP', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const waOnly = await gbpWorkspace('sub_wa_4', 'trialing');
  await m.Business.updateOne({ _id: waOnly }, { $set: { productLines: ['whatsapp'] } });
  await deliver(subEvent('subscription.activated', 'sub_wa_4', waOnly));
  assert.deepEqual([...(await m.Business.findById(waOnly).lean()).productLines], ['whatsapp']);

  const freeGbp = await gbpWorkspace('sub_wa_5', 'trialing');
  await deliver(subEvent('subscription.activated', 'sub_wa_5', freeGbp));
  assert.deepEqual([...(await m.Business.findById(freeGbp).lean()).productLines].sort(), ['gbp', 'whatsapp']);
});

test('a yearly WhatsApp subscription is recorded as yearly with a year of access', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const id = await gbpWorkspace('sub_wa_6');
  const ev: any = subEvent('subscription.activated', 'sub_wa_6', id);
  ev.payload.subscription.entity.notes.cycle = 'yearly';
  ev.payload.subscription.entity.current_end = Math.floor(Date.now() / 1000) + 365 * 86400;
  await deliver(ev);
  const b: any = await m.Business.findById(id).lean();
  assert.equal(b.whatsappProduct.status, 'active');
  assert.equal(b.whatsappProduct.billingCycle, 'yearly');
  assert.ok(new Date(b.whatsappProduct.accessUntil).getTime() > Date.now() + 364 * 86400_000);

  // A monthly checkout (no cycle note) is recorded as monthly.
  const monthly = await gbpWorkspace('sub_wa_7');
  await deliver(subEvent('subscription.activated', 'sub_wa_7', monthly));
  assert.equal(((await m.Business.findById(monthly).lean()) as any).whatsappProduct.billingCycle, 'monthly');
});
