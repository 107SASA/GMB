/**
 * WhatsApp Marketing templates, contacts and campaigns against a real
 * (in-memory) MongoDB. Sends are suppressed — nothing reaches Meta.
 *  - template approval webhook updates the workspace's template
 *  - imports never undo a STOP; only confirmed contacts are reachable
 *  - a campaign needs an APPROVED template, reaches only reachable contacts,
 *    never messages anyone twice on a retried batch, and every message shows
 *    in that person's chat
 *  - a STOP between scheduling and sending skips that person
 *  - pause stops sending; the report counts replies
 *  - inbox: a template can be sent after the 24-hour window closes
 * Run: npx tsx --test tests/workflow/wa-campaigns.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let memoryServer: any = null;
let skipReason: string | null = null;
let m: any = {};
const ids: Record<string, any> = {};
const PNID = '555000111222';

before(async () => {
  try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
  } catch (err: any) {
    skipReason = `mongodb-memory-server unavailable (${err?.message})`;
    return;
  }
  process.env.MONGODB_URI = memoryServer.getUri(`gm_wa_campaigns_${Date.now()}`);
  process.env.GOOGLE_TOKEN_SECRET = 'b'.repeat(64);
  process.env.QA_SUPPRESS_WHATSAPP_SENDS = 'true';
  await (await import('../../src/lib/mongodb')).default();
  m = {
    mongoose: (await import('mongoose')).default,
    crypto: await import('../../src/lib/crypto'),
    WaAccount: (await import('../../src/models/WaAccount')).default,
    WaContact: (await import('../../src/models/WaContact')).default,
    WaConversation: (await import('../../src/models/WaConversation')).default,
    WaMessage: (await import('../../src/models/WaMessage')).default,
    WaTemplate: (await import('../../src/models/WaTemplate')).default,
    WaCampaign: (await import('../../src/models/WaCampaign')).default,
    WaCampaignRecipient: (await import('../../src/models/WaCampaignRecipient')).default,
    contacts: await import('../../src/services/wa/contacts'),
    campaigns: await import('../../src/services/wa/campaigns'),
    templates: await import('../../src/services/wa/templates'),
    webhook: await import('../../src/services/wa/webhook'),
    inbox: await import('../../src/services/wa/inbox'),
  };
  for (const k of ['WaAccount', 'WaContact', 'WaConversation', 'WaMessage', 'WaTemplate', 'WaCampaign', 'WaCampaignRecipient']) await m[k].init();
  const oid = () => new m.mongoose.Types.ObjectId();
  ids.biz = oid();
  ids.owner = oid();
  const account = await m.WaAccount.create({
    businessId: ids.biz, userId: ids.owner, wabaId: 'waba-c', phoneNumberId: PNID,
    displayPhone: '+91 90000 00000', accessTokenEnc: m.crypto.encrypt('tok'), status: 'connected', messagingLimitTier: 'TIER_1K',
  });
  ids.account = account._id;
  const t = await m.WaTemplate.create({
    businessId: ids.biz, accountId: account._id, wabaId: 'waba-c', title: 'Diwali offer', name: 'diwali_offer_abc123', language: 'en',
    category: 'MARKETING', bodyDisplay: 'Hi {{Customer name}}, enjoy {{Offer}} this week.', body: 'Hi {{1}}, enjoy {{2}} this week.',
    variables: [{ index: 1, label: 'Customer name', example: 'Rahul' }, { index: 2, label: 'Offer', example: '20% off' }],
    buttons: [], metaTemplateId: 'meta-t-1', status: 'PENDING',
  });
  ids.template = t._id;
});

after(async () => {
  if (m.mongoose) await m.mongoose.disconnect();
  if (memoryServer) await memoryServer.stop();
});

const biz = () => String(ids.biz);

test('template approval arrives by webhook', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const handled = await m.webhook.handleProductWebhookChange(
    { id: 'waba-c' },
    { field: 'message_template_status_update', value: { event: 'APPROVED', message_template_id: 'meta-t-1', message_template_name: 'diwali_offer_abc123' } }
  );
  assert.equal(handled, true);
  assert.equal((await m.WaTemplate.findById(ids.template).lean()).status, 'APPROVED');
  // An id that is not a product template is left for the platform alert.
  const other = await m.webhook.handleProductWebhookChange({ id: 'x' }, { field: 'message_template_status_update', value: { event: 'PAUSED', message_template_id: 'platform-1' } });
  assert.equal(other, false);
});

test('template checks run before anything reaches Meta', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const res = await m.templates.submitTemplate(biz(), String(ids.owner), { title: 'Bad', bodyDisplay: '{{Customer name}}', examples: {} });
  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
  assert.ok(res.problems.length > 0);
});

test('import: only confirmed contacts are reachable, and a STOP is never undone', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const r1 = await m.contacts.upsertContacts(biz(), [
    { name: 'Asha Rao', phone: '9811111111', tags: 'VIP' },
    { name: 'Bina', phone: '+91 98222 22222' },
    { name: 'Bad', phone: '12' },
    { name: 'Asha dup', phone: '09811111111' },
  ], { consent: true, source: 'import' });
  assert.equal(r1.added, 2);
  assert.equal(r1.invalid, 1);
  await m.contacts.upsertContacts(biz(), [{ name: 'Chetan', phone: '9833333333' }], { consent: false, source: 'import' });
  await m.contacts.upsertContacts(biz(), [{ name: 'Dev', phone: '9844444444' }], { consent: true, source: 'import' });
  await m.WaContact.updateOne({ waId: '919844444444' }, { $set: { optedOutAt: new Date() } });
  await m.contacts.upsertContacts(biz(), [{ name: 'Dev', phone: '9844444444' }], { consent: true, source: 'import' });
  assert.ok((await m.WaContact.findOne({ waId: '919844444444' }).lean()).optedOutAt, 'still opted out');

  const all = await m.contacts.audienceCounts(biz(), { type: 'all', tags: [] });
  assert.deepEqual(all, { total: 4, optedOut: 1, notOptedIn: 1, eligible: 2 });
  const vip = await m.contacts.audienceCounts(biz(), { type: 'tags', tags: ['VIP'] });
  assert.equal(vip.eligible, 1);
});

test('a campaign needs an approved template and a filled-in offer', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await m.WaTemplate.updateOne({ _id: ids.template }, { $set: { status: 'PAUSED' } });
  const paused = await m.campaigns.createCampaign(biz(), String(ids.owner), { name: 'x', templateId: String(ids.template), variables: [], audience: { type: 'all' } });
  assert.equal(paused.ok, false);
  await m.WaTemplate.updateOne({ _id: ids.template }, { $set: { status: 'APPROVED' } });
  const missing = await m.campaigns.createCampaign(biz(), String(ids.owner), {
    name: 'x', templateId: String(ids.template), variables: [{ index: 1, source: 'contact_name', text: 'there' }, { index: 2, source: 'text', text: '' }], audience: { type: 'all' },
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Offer/);
});

test('campaign sends once to each reachable contact and each message lands in their chat', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const created = await m.campaigns.createCampaign(biz(), String(ids.owner), {
    name: 'Diwali blast',
    templateId: String(ids.template),
    variables: [{ index: 1, source: 'contact_name', text: 'there' }, { index: 2, source: 'text', text: '20% off' }],
    audience: { type: 'all' },
  });
  assert.equal(created.ok, true);
  ids.campaign = created.campaignId;
  // Bina says STOP after the campaign was created, before it starts.
  await m.WaContact.updateOne({ waId: '919822222222' }, { $set: { optedOutAt: new Date() } });

  assert.equal(await m.campaigns.startCampaign(ids.campaign), true);
  assert.equal(await m.campaigns.startCampaign(ids.campaign), true, 'a retried start carries on');
  assert.equal(await m.WaCampaignRecipient.countDocuments({ campaignId: ids.campaign }), 1, 'opted-out and unconfirmed people are not on the list');

  // Put Bina back on the list as if she was added before her STOP: she must be skipped at send time.
  const bina = await m.WaContact.findOne({ waId: '919822222222' }).lean();
  await m.WaCampaignRecipient.create({ campaignId: ids.campaign, businessId: ids.biz, contactId: bina._id, phone: bina.phone, name: bina.name });

  const r1 = await m.campaigns.sendCampaignBatch(ids.campaign);
  assert.equal(r1.remaining, 0);
  const r2 = await m.campaigns.sendCampaignBatch(ids.campaign);
  assert.equal(r2.stopped, true, 'completed campaign sends nothing more');

  const msgs = await m.WaMessage.find({ campaignId: new m.mongoose.Types.ObjectId(ids.campaign) }).lean();
  assert.equal(msgs.length, 1, 'one message, never twice');
  assert.equal(msgs[0].text, 'Hi Asha, enjoy 20% off this week.');
  assert.equal(msgs[0].sender, 'campaign');
  const convo = await m.WaConversation.findById(msgs[0].conversationId).lean();
  assert.equal(convo.phone, '+919811111111');

  const c = await m.WaCampaign.findById(ids.campaign).lean();
  assert.equal(c.status, 'completed');
  assert.deepEqual({ sent: c.counts.sent, skipped: c.counts.skipped, failed: c.counts.failed }, { sent: 1, skipped: 1, failed: 0 });
});

test('report counts delivered, read and replies', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const msg = await m.WaMessage.findOne({ campaignId: new m.mongoose.Types.ObjectId(ids.campaign) }).lean();
  const ts = String(Math.floor(Date.now() / 1000) + 5);
  await m.webhook.handleProductWebhookChange({ id: 'waba-c' }, { field: 'messages', value: { metadata: { phone_number_id: PNID }, statuses: [{ id: msg.wamid, status: 'read', timestamp: ts }] } });
  await m.webhook.handleProductWebhookChange({ id: 'waba-c' }, {
    field: 'messages',
    value: { metadata: { phone_number_id: PNID }, messages: [{ id: 'wamid.reply1', from: '919811111111', type: 'text', timestamp: ts, text: { body: 'Is it valid on Sunday?' } }] },
  });
  const detail = await m.campaigns.campaignDetail(biz(), ids.campaign);
  assert.equal(detail.campaign.stats.read, 1);
  assert.equal(detail.campaign.stats.delivered, 1);
  assert.equal(detail.campaign.stats.replied, 1);
  assert.equal(await m.campaigns.campaignDetail(String(new m.mongoose.Types.ObjectId()), ids.campaign), null, 'other workspace cannot read it');
});

test('pause stops sending; resume continues', async (t) => {
  if (skipReason) return t.skip(skipReason);
  await m.contacts.upsertContacts(biz(), [{ name: 'Esha', phone: '9855555555' }], { consent: true, source: 'manual' });
  const created = await m.campaigns.createCampaign(biz(), String(ids.owner), {
    name: 'Second', templateId: String(ids.template),
    variables: [{ index: 1, source: 'contact_name', text: 'there' }, { index: 2, source: 'text', text: 'a free gift' }], audience: { type: 'all' },
  });
  await m.campaigns.startCampaign(created.campaignId);
  assert.equal((await m.campaigns.controlCampaign(biz(), created.campaignId, 'pause')).ok, true);
  const paused = await m.campaigns.sendCampaignBatch(created.campaignId);
  assert.equal(paused.stopped, true);
  assert.equal(await m.WaMessage.countDocuments({ campaignId: new m.mongoose.Types.ObjectId(created.campaignId) }), 0);
  assert.equal((await m.campaigns.controlCampaign(biz(), created.campaignId, 'resume')).ok, true);
  await m.campaigns.sendCampaignBatch(created.campaignId);
  assert.equal(await m.WaMessage.countDocuments({ campaignId: new m.mongoose.Types.ObjectId(created.campaignId) }), 2);
});

test('inbox: a template can restart a chat after the 24-hour window', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const old = String(Math.floor((Date.now() - 30 * 3600 * 1000) / 1000));
  await m.webhook.handleProductWebhookChange({ id: 'waba-c' }, {
    field: 'messages',
    value: { metadata: { phone_number_id: PNID }, messages: [{ id: 'wamid.old1', from: '919866666666', type: 'text', timestamp: old, text: { body: 'Hello' } }] },
  });
  const convo = await m.WaConversation.findOne({ phone: '+919866666666' }).lean();
  const free = await m.inbox.sendReply(biz(), String(convo._id), { text: 'Hi!' }, String(ids.owner));
  assert.equal(free.ok, false);
  const missing = await m.inbox.sendTemplateReply(biz(), String(convo._id), { templateId: String(ids.template), values: ['Farah'] }, String(ids.owner));
  assert.equal(missing.ok, false, 'every blank must be filled');
  const sent = await m.inbox.sendTemplateReply(biz(), String(convo._id), { templateId: String(ids.template), values: ['Farah', '10% off'] }, String(ids.owner));
  assert.equal(sent.ok, true);
  const last = await m.WaMessage.findOne({ conversationId: convo._id, direction: 'out' }).lean();
  assert.equal(last.text, 'Hi Farah, enjoy 10% off this week.');
});
