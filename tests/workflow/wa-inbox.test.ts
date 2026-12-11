/**
 * WhatsApp Marketing inbox, run against a real (in-memory) MongoDB:
 *  - Meta webhook events for a CUSTOMER's connected number land in that
 *    workspace's inbox; any other number is left for the platform pipeline
 *  - a redelivered webhook is stored once; STOP opts the contact out
 *  - delivery ticks never move backwards
 *  - a workspace never sees another workspace's chats
 *  - replies only inside the 24-hour window, never to an opted-out contact
 * Sends are suppressed in tests (lib/outboundSuppression.ts) — nothing reaches Meta.
 * Run: npx tsx --test tests/workflow/wa-inbox.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let memoryServer: any = null;
let skipReason: string | null = null;
let m: any = {};
const ids: Record<string, any> = {};

const PNID = '111222333444';
const OTHER_PNID = '999888777666';

function messagesChange(pnid: string, messages: any[], statuses: any[] = [], contacts: any[] = []) {
  return {
    entry: { id: 'waba-1' },
    change: { field: 'messages', value: { metadata: { phone_number_id: pnid, display_phone_number: '919800000000' }, messages, statuses, contacts } },
  };
}

function textMsg(id: string, from: string, body: string, ts = Math.floor(Date.now() / 1000)) {
  return { id, from, type: 'text', timestamp: String(ts), text: { body } };
}

before(async () => {
  try {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    memoryServer = await MongoMemoryServer.create();
  } catch (err: any) {
    skipReason = `mongodb-memory-server unavailable (${err?.message})`;
    return;
  }
  process.env.MONGODB_URI = memoryServer.getUri(`gm_wa_inbox_${Date.now()}`);
  process.env.GOOGLE_TOKEN_SECRET = 'a'.repeat(64);
  process.env.QA_SUPPRESS_WHATSAPP_SENDS = 'true';
  await (await import('../../src/lib/mongodb')).default();
  m = {
    mongoose: (await import('mongoose')).default,
    crypto: await import('../../src/lib/crypto'),
    WaAccount: (await import('../../src/models/WaAccount')).default,
    WaContact: (await import('../../src/models/WaContact')).default,
    WaConversation: (await import('../../src/models/WaConversation')).default,
    WaMessage: (await import('../../src/models/WaMessage')).default,
    webhook: await import('../../src/services/wa/webhook'),
    inbox: await import('../../src/services/wa/inbox'),
  };
  await Promise.all([m.WaContact.init(), m.WaConversation.init(), m.WaMessage.init(), m.WaAccount.init()]);
  const oid = () => new m.mongoose.Types.ObjectId();
  ids.biz = oid();
  ids.otherBiz = oid();
  ids.owner = oid();
  ids.account = (await m.WaAccount.create({
    businessId: ids.biz,
    userId: ids.owner,
    wabaId: 'waba-1',
    phoneNumberId: PNID,
    displayPhone: '+91 98000 00000',
    accessTokenEnc: m.crypto.encrypt('token-1'),
    status: 'connected',
  }))._id;
});

after(async () => {
  if (m.mongoose) await m.mongoose.disconnect();
  if (memoryServer) await memoryServer.stop();
});

test('a message to another number is not claimed (platform / legacy pipeline keeps it)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { entry, change } = messagesChange(OTHER_PNID, [textMsg('wamid.x1', '919811111111', 'hi')]);
  assert.equal(await m.webhook.handleProductWebhookChange(entry, change), false);
  assert.equal(await m.WaMessage.countDocuments({}), 0);
});

test('inbound message lands in the workspace inbox once, even when Meta redelivers it', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const contacts = [{ wa_id: '919811111111', profile: { name: 'Asha' } }];
  const { entry, change } = messagesChange(PNID, [textMsg('wamid.a1', '919811111111', 'Do you deliver?')], [], contacts);
  assert.equal(await m.webhook.handleProductWebhookChange(entry, change), true);
  assert.equal(await m.webhook.handleProductWebhookChange(entry, change), true); // redelivery

  assert.equal(await m.WaMessage.countDocuments({ wamid: 'wamid.a1' }), 1);
  const contact = await m.WaContact.findOne({ businessId: ids.biz, waId: '919811111111' }).lean();
  assert.equal(contact.phone, '+919811111111');
  assert.equal(contact.profileName, 'Asha');
  const convo = await m.WaConversation.findOne({ businessId: ids.biz }).lean();
  assert.equal(convo.unreadCount, 1);
  assert.equal(convo.lastDirection, 'in');
  assert.equal(convo.lastMessageText, 'Do you deliver?');
});

test('another workspace never sees these chats', async (t) => {
  if (skipReason) return t.skip(skipReason);
  assert.equal((await m.inbox.listConversations(String(ids.otherBiz))).length, 0);
  const mine = await m.inbox.listConversations(String(ids.biz));
  assert.equal(mine.length, 1);
  assert.equal(await m.inbox.getConversation(String(ids.otherBiz), mine[0].id), null);
});

test('opening a chat clears unread; a reply inside 24h is sent and stored once per click', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const [row] = await m.inbox.listConversations(String(ids.biz));
  const detail = await m.inbox.getConversation(String(ids.biz), row.id);
  assert.equal(detail.windowOpen, true);
  assert.equal((await m.WaConversation.findById(row.id).lean()).unreadCount, 0);

  const first = await m.inbox.sendReply(String(ids.biz), row.id, { text: 'Yes, across the city', clientKey: 'k1' }, String(ids.owner));
  assert.equal(first.ok, true);
  const again = await m.inbox.sendReply(String(ids.biz), row.id, { text: 'Yes, across the city', clientKey: 'k1' }, String(ids.owner));
  assert.deepEqual(again, { ok: true, duplicate: true });
  const out = await m.WaMessage.find({ direction: 'out' }).lean();
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'sent');
  assert.ok(out[0].wamid);
});

test('delivery ticks never move backwards', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const out = await m.WaMessage.findOne({ direction: 'out' }).lean();
  const tick = (status: string) => messagesChange(PNID, [], [{ id: out.wamid, status, timestamp: String(Math.floor(Date.now() / 1000)) }]);
  for (const s of ['read', 'delivered', 'sent']) {
    const { entry, change } = tick(s);
    await m.webhook.handleProductWebhookChange(entry, change);
  }
  const after = await m.WaMessage.findById(out._id).lean();
  assert.equal(after.status, 'read');
  assert.ok(after.readAt);
});

test('STOP opts the contact out and replies are refused', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { entry, change } = messagesChange(PNID, [textMsg('wamid.a2', '919811111111', 'STOP')]);
  await m.webhook.handleProductWebhookChange(entry, change);
  const contact = await m.WaContact.findOne({ waId: '919811111111' }).lean();
  assert.ok(contact.optedOutAt);
  const [row] = await m.inbox.listConversations(String(ids.biz));
  const res = await m.inbox.sendReply(String(ids.biz), row.id, { text: 'Sorry to see you go' }, String(ids.owner));
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
});

test('outside the 24-hour window free text is refused (template required)', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const old = Math.floor((Date.now() - 30 * 60 * 60 * 1000) / 1000);
  const { entry, change } = messagesChange(PNID, [textMsg('wamid.b1', '919822222222', 'Price?', old)]);
  await m.webhook.handleProductWebhookChange(entry, change);
  const convo = await m.WaConversation.findOne({ phone: '+919822222222' }).lean();
  const res = await m.inbox.sendReply(String(ids.biz), String(convo._id), { text: 'It is ₹500' }, String(ids.owner));
  assert.equal(res.ok, false);
  assert.match(res.error, /24-hour/);
});

test('a message sent from the WhatsApp Business app (Coexistence echo) shows in the chat', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const change = {
    field: 'smb_message_echoes',
    value: {
      metadata: { phone_number_id: PNID },
      message_echoes: [{ id: 'wamid.e1', from: '919800000000', to: '919822222222', type: 'text', timestamp: String(Math.floor(Date.now() / 1000)), text: { body: 'Called you just now' } }],
    },
  };
  assert.equal(await m.webhook.handleProductWebhookChange({ id: 'waba-1' }, change), true);
  const echo = await m.WaMessage.findOne({ wamid: 'wamid.e1' }).lean();
  assert.equal(echo.sender, 'phone_app');
  assert.equal(echo.direction, 'out');
});

test('Meta removing our access disconnects the number', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const handled = await m.webhook.handleProductWebhookChange({ id: 'waba-1' }, { field: 'account_update', value: { event: 'PARTNER_REMOVED' } });
  assert.equal(handled, true);
  assert.equal((await m.WaAccount.findById(ids.account).lean()).status, 'disconnected');
});
