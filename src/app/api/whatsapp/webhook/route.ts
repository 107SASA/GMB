import { NextResponse } from 'next/server';
import crypto from 'crypto';
import dbConnect from '@/lib/mongodb';
import Lead from '@/models/Lead';
import SalesConversation from '@/models/SalesConversation';
import ConversationThread from '@/models/ConversationThread';
import Business from '@/models/Business';
import Conversation from '@/models/Conversation';
import MessageQueue from '@/models/MessageQueue';
import { inngest } from '@/services/inngest/client';
import SupportConversation from '@/models/SupportConversation';
import User from '@/models/User';
import { validateTwilioSignature } from '@/lib/twilioSignature';
import { sendOutboundMessage } from '@/services/whatsapp/send';
import type { PlaceDetailsResult } from '@/services/google/places';
import { checkRateLimit } from '@/lib/rateLimit';
import ProcessedWebhookEvent from '@/models/ProcessedWebhookEvent';
import { SUPPORT_MESSAGE } from '@/lib/whatsappCta';
import { createOrUpdateCustomerLead, PLATFORM_TENANT } from '@/services/crm/customerLeads';
import { handleInboundOptOut, isOptOutKeyword } from '@/services/messaging/inboundOptOut';
import { recordInbound } from '@/services/inbox/whatsappLog';
import { areaFilter } from '@/lib/accountArea';

export const dynamic = 'force-dynamic';

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const twimlOk = () => new NextResponse(EMPTY_TWIML, { status: 200, headers: { 'Content-Type': 'text/xml' } });

// Keyword signal that a lead mid-sales-chat now wants an actual demo booked
// rather than more nurture — same booking keywords the prospect menu below
// uses for a brand-new thread, so a lead reads as consistent whichever path
// they came in through. Deliberately keyword-based (not an extra AI call) so
// the handoff is instant and free; a bare "yes"/"2pm" reply to the agent's
// own offer of a demo isn't caught by this and still gets answered by the
// sales agent's (now link/time-fabrication-proof) prompt instead — see
// composeAgentReply in services/sales/salesAgent.ts.
const BOOKING_HANDOFF_RE = /\b(demo|book|schedule|walkthrough|screen.?share)\b/i;

/**
 * Shared by both inbound pipelines below (tenant and platform) so the STOP
 * handling and the consent gate can't drift between the two copies the way
 * the legacy Twilio route drifted from the unified handler.
 *
 * `allowBookingHandoff` — only true on the platform pipeline (see
 * processPlatformInbound), where a demo booking is a real, meaningful thing
 * to hand off to (BookingConversation/DemoBooking). The tenant pipeline has
 * no such concept for a business's own customers, so it's left false there
 * and behaves exactly as before.
 *
 * Returns true if this phone had an active SalesConversation and the message
 * was fully handled here (caller should stop processing it any further).
 */
async function handleActiveSalesConversation(
  salesConvo: any,
  body: string,
  opts: { allowBookingHandoff?: boolean } = {}
): Promise<boolean> {
  if (isOptOutKeyword(body)) {
    salesConvo.status = 'stopped';
    await salesConvo.save();
    // NOTE: the Lead-level opt-out (nurtureStatus='OPTED_OUT' + scheduled-
    // action cancellation) is handled by the caller — processPlatformInbound
    // does it for every platform STOP before this runs (see that function).
    // The tenant pipeline (allowBookingHandoff:false) has no platform Lead to
    // opt out, so nothing to do here either way.
    return true;
  }

  // Booking intent wins over more nurture: a lead who explicitly asks to
  // book/schedule a demo gets moved to the real Booking Agent (grounded
  // date/time handling, files a DemoBooking + CRM lead on completion)
  // instead of the Sales Agent improvising a meeting it can't actually keep
  // — see PRODUCTION_READINESS / Aug 2026 fix notes for the incident this
  // closes (fabricated /demo-call link, a "2 PM" offered at 11:42 PM, and no
  // booking record ever created).
  const keywordHandoff = BOOKING_HANDOFF_RE.test(body);
  let timeHandoff = false;
    if (opts.allowBookingHandoff && salesConvo.consentStatus !== 'pending' && !keywordHandoff) {
    const { parseDemoTimeRequest } = await import('@/services/calendar/demoScheduling');
    const { default: BookingAgentConfig } = await import('@/models/BookingAgentConfig');
    const schedule: any = await BookingAgentConfig.findOne({ key: 'default' }).select('automatedBookingEnabled timezone').lean();
    if (schedule?.automatedBookingEnabled === true && parseDemoTimeRequest(body, new Date(), schedule.timezone || 'Asia/Kolkata')) {
      const { normalizePhoneE164 } = await import('@/lib/phone');
      const { isHumanOwned, isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
      const lead: any = await Lead.findOne({
        phone: normalizePhoneE164(salesConvo.leadPhone) || salesConvo.leadPhone,
        tenantId: 'gmbboost-internal',
      }).select('intent nextBestAction name humanHandoff currentAgent currentStage nurtureStatus').lean();
      timeHandoff = !!lead
        && (lead.intent === 'DEMO_INTEREST' || lead.nextBestAction === 'SCHEDULE_DEMO')
        && !isHumanOwned(lead)
        && !isOptedOutOrDoNotContact(lead);
    }
  }

  if (opts.allowBookingHandoff && salesConvo.consentStatus !== 'pending' && (keywordHandoff || timeHandoff)) {
    salesConvo.status = 'handed_off';
    salesConvo.messages.push({ role: 'lead', text: body, at: new Date() });
    await salesConvo.save();

    const { phoneDedupeKey, normalizePhoneE164 } = await import('@/lib/phone');
    const { default: BookingConversation } = await import('@/models/BookingConversation');
    const leadForBooking: any = timeHandoff
      ? await Lead.findOne({
          phone: normalizePhoneE164(salesConvo.leadPhone) || salesConvo.leadPhone,
          tenantId: 'gmbboost-internal',
        }).select('name').lean()
      : null;
    const convo = await BookingConversation.create({
      leadPhone: salesConvo.leadPhone,
      phoneKey: phoneDedupeKey(salesConvo.leadPhone),
      leadName: leadForBooking?.name || salesConvo.leadName || '',
      leadId: leadForBooking?._id,
      status: 'active',
      details: {
        name: leadForBooking?.name || salesConvo.leadName || '',
        businessName: salesConvo.scores?.businessName || '',
        businessType: '',
        location: '',
        email: '',
        preferredDate: '',
        preferredTime: '',
        notes: '',
      },
      messages: [{ role: 'lead', text: body, at: new Date(), via: 'whatsapp' }],
    });
    await inngest.send({ name: 'booking/agent.reply', data: { conversationId: convo._id.toString(), body } });

    const { logLeadEvent } = await import('@/services/leadEvents');
    logLeadEvent(
      'AGENT_HANDOFF',
      { from: 'sales-agent', to: 'booking-agent', reason: 'booking_keyword_match', fromConversationId: salesConvo._id, toConversationId: convo._id },
      'sales-agent',
      { phone: salesConvo.leadPhone, conversationType: 'sales', conversationId: salesConvo._id }
    );
    return true;
  }

  if (salesConvo.consentStatus === 'pending') {
    const { isAffirmativeReply } = await import('@/lib/whatsappConsent');
    salesConvo.messages.push({ role: 'lead', text: body, at: new Date() });
    salesConvo.lastLeadReplyAt = new Date();
    if (isAffirmativeReply(body)) {
      salesConvo.consentStatus = 'granted';
      await salesConvo.save();
      await inngest.send({ name: 'sales/nurture.consented', data: { conversationId: salesConvo._id.toString() } });
    } else {
      // Not a yes, but they wrote to us — answer what they actually said
      // (a question, "who is this?", "not interested"). This never starts
      // the findings pitch or the follow-up: only a YES does that. Nothing
      // is sent unless they write.
      salesConvo.consentStatus = 'granted';
      await salesConvo.save();
      await inngest.send({ name: 'sales/agent.reply', data: { conversationId: salesConvo._id.toString(), body } });
    }
    return true;
  }

  salesConvo.messages.push({ role: 'lead', text: body, at: new Date() });
  salesConvo.lastLeadReplyAt = new Date();
  await salesConvo.save();
  await inngest.send({ name: 'sales/agent.reply', data: { conversationId: salesConvo._id.toString(), body } });
  return true;
}

// Both providers retry aggressively on anything slower than their own
// timeout, and Meta disables webhooks that keep failing — so a redelivery of
// the exact same message is a routine, expected event, not an edge case.
// Reuses the same (provider, eventId) unique-index claim pattern already
// proven for the Razorpay webhook (src/app/api/webhook/razorpay/route.ts):
// the insert IS the atomicity guarantee — a concurrent/replayed delivery
// hits the duplicate-key error and is skipped, which a "does it already
// exist" read-then-write check can't guarantee under a race. Checked before
// the rate limiter and before either processing function, so a redelivery
// never reaches Groq or a second outbound send, and never spends the
// sender's rate-limit budget either.
async function isDuplicateInboundMessage(provider: 'twilio' | 'meta', messageId: string): Promise<boolean> {
  if (!messageId) return false; // nothing to key on — never treat as a duplicate
  try {
    await ProcessedWebhookEvent.create({ provider: `whatsapp-${provider}`, eventId: messageId });
    return false; // first time we've seen this id — claimed, proceed
  } catch (err: any) {
    if (err?.code === 11000) {
      console.warn(`[whatsapp-webhook] duplicate delivery of message ${messageId} (${provider}) — skipping, no second reply.`);
      return true;
    }
    throw err;
  }
}

// Per-phone abuse cap on INBOUND processing, checked before either provider's
// message reaches processInboundMessage/processPlatformInbound — i.e. before
// any Groq call or outbound send is queued. A real conversation partner never
// approaches this; a script hammering the webhook does. Deliberately
// drop-and-log rather than reject with an error status: an error response
// would make Twilio/Meta retry the same message, compounding the flood
// instead of absorbing it — the provider still gets its normal 200/TwiML ack.
const INBOUND_MESSAGE_MAX = 10;
const INBOUND_MESSAGE_WINDOW_MS = 60 * 1000;

function isInboundMessageAllowed(phone: string, messageSid: string): boolean {
  const result = checkRateLimit(`whatsapp-inbound:${phone}`, INBOUND_MESSAGE_MAX, INBOUND_MESSAGE_WINDOW_MS);
  if (!result.allowed) {
    console.warn(
      `[whatsapp-webhook] rate limit exceeded for ${phone} — dropping message ` +
      `${messageSid || '(no sid)'}, retry after ${result.retryAfterSeconds}s. No Groq call, no outbound send.`
    );
  }
  return result.allowed;
}

/**
 * Meta webhook verification handshake: Meta calls GET with
 * hub.mode/hub.verify_token/hub.challenge when you register the webhook URL.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');

  const expected = process.env.META_WEBHOOK_VERIFY_TOKEN;
  if (mode === 'subscribe' && expected && challenge && token && timingSafeStrEqual(token, expected)) {
    return new NextResponse(challenge, { status: 200 });
  }
  return NextResponse.json({ error: 'Webhook verification failed' }, { status: 403 });
}

/** Constant-time string compare — length is not secret, contents are. */
function timingSafeStrEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export async function POST(req: Request) {
  const contentType = req.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return handleMetaWebhook(req);
  }
  return handleTwilioWebhook(req);
}

// ---------------------------------------------------------------------------
// Shared inbound pipeline (lead → thread → opt-out → Inngest event). The
// event payload shape is identical for both providers so downstream Inngest
// functions (AI agent, CRM hooks) are provider-agnostic.
// ---------------------------------------------------------------------------

interface InboundMessage {
  business: any;
  phone: string; // E.164 with '+'
  profileName: string;
  body: string;
  messageSid: string;
  numMedia: number;
}

async function processInboundMessage({ business, phone, profileName, body, messageSid, numMedia }: InboundMessage) {
  const tenantId = business.organizationId.toString();
  const businessId = business._id;

  // 0. Platform SALES-AGENT interception. If this phone is in an active
  // post-audit sales conversation, route it to the sales agent instead of the
  // owner's customer agent. Matched on the last-10-digits key so signup vs
  // inbound phone-format differences still collide. Takes priority while active.
  const { phoneDedupeKey } = await import('@/lib/phone');
  const salesConvo = await SalesConversation.findOne({ phoneKey: phoneDedupeKey(phone), status: 'active' });
  if (salesConvo) {
    await handleActiveSalesConversation(salesConvo, body);
    return;
  }

  // 1. Fetch or Create Lead — Customer CRM canonical path: normalized-phone
  // dedupe inside this workspace, source 'WhatsApp', AI scoring + owner alert.
  // It never messages the lead (replies come only from the owner's own agent
  // on the business's own number, below). The platform tenant never reaches
  // here (it has its own pipeline), but keep it off the customer service.
  let lead: any;
  if (tenantId === PLATFORM_TENANT) {
    lead = await Lead.findOne({ phone, businessId });
    if (!lead) return;
  } else {
    const r = await createOrUpdateCustomerLead({
      businessId: businessId.toString(),
      organizationId: tenantId,
      name: profileName || phone,
      phone,
      source: 'WhatsApp',
    });
    lead = r.lead;
    if (!lead) return;
    if (!r.created) {
      lead.lastContactedAt = new Date();
      await lead.save();
    }
  }

  // 2. Fetch or Create Conversation Thread
  let thread = await ConversationThread.findOne({ leadId: lead._id });
  if (!thread) {
    thread = await ConversationThread.create({
      tenantId,
      businessId,
      leadId: lead._id,
      unreadCount: 1,
      lastMessage: numMedia > 0 ? '[Media]' : body,
      aiEnabled: true // AI is ON by default
    });
  } else {
    thread.unreadCount += 1;
    thread.lastMessage = numMedia > 0 ? '[Media]' : body;
    thread.lastActivityAt = new Date();
    await thread.save();
  }

  // 2.5 Opt-out processing (Module 9). The opt-out itself (persistent
  // suppression, every matching Customer however its phone was stored, their
  // open review requests) was already applied durably by the webhook handler
  // before this message was claimed (services/messaging/inboundOptOut.ts).
  if (isOptOutKeyword(body)) {
    // We can also disable AI for the thread so the bot doesn't reply
    thread.aiEnabled = false;
    await thread.save();
  }

  // 3. Immediately queue async AI processing
  await inngest.send({
    name: 'whatsapp/incoming',
    data: {
      messageSid,
      from: `whatsapp:${phone}`,
      body,
      profileName,
      numMedia,
      leadId: lead._id.toString(),
      threadId: thread._id.toString(),
      tenantId,
      businessId: businessId.toString()
    }
  });
}

// ---------------------------------------------------------------------------
// Platform (GrowwMatics-owned) inbound pipeline. The public "Book a Demo" CTA,
// the post-audit sales nurture, the free-report flow, and the mobile app's
// "Help" button all run on ONE GrowwMatics WhatsApp number (owner-only line —
// never a tenant's). Any message to it routes here:
//   • active post-audit sales conversation      → SALES agent
//   • active booking/report/support thread      → that agent (or, for
//     support, just logged for a human — see SupportConversation)
//   • an existing, verified GrowwMatics customer → SUPPORT agent, always
//     (never the prospect report/demo menu below)
//   • a business's customer who was sent a review request from this number
//     → nothing (no menu, no support thread); STOP opts them out
//     (services/reviews/reviewRecipientInbound.ts)
//   • otherwise, brand-new thread                → classified by keyword/CTA
//     text into report / booking / support / unknown (menu)
// ---------------------------------------------------------------------------

/** True when an inbound message hit the GrowwMatics platform number. */
/** Creates the platform lead for a first-time WhatsApp contact (no reply, no change for a known number). */
async function capturePlatformContact(phone: string, profileName?: string): Promise<void> {
  try {
    const { normalizePhoneE164 } = await import('@/lib/phone');
    const normalized = normalizePhoneE164(phone) || phone;
    if (await Lead.exists({ tenantId: 'gmbboost-internal', phone: normalized })) return;
    const { usablePersonName } = await import('@/lib/personName');
    const lead = await Lead.create({
      tenantId: 'gmbboost-internal',
      leadType: 'Platform Prospect',
      name: usablePersonName(profileName) || normalized,
      phone: normalized,
      source: 'WhatsApp',
      captureSources: ['WhatsApp'],
      currentStage: 'NEW',
    });
    const { logLeadEvent } = await import('@/services/leadEvents');
    await logLeadEvent('LEAD_CREATED', { source: 'WhatsApp', via: 'first-message' }, 'system', { leadId: lead._id, phone: normalized });
  } catch (err: any) {
    // 11000 = a concurrent message created it first. Never blocks the reply.
    if (err?.code !== 11000) console.warn('[platform-inbound] could not capture the contact as a lead:', err?.message);
  }
}

function isPlatformNumber(displayNumber?: string, phoneNumberId?: string): boolean {
  const pid = process.env.META_WHATSAPP_PHONE_NUMBER_ID;
  if (phoneNumberId && pid && phoneNumberId === pid) return true;

  const configured = (process.env.PLATFORM_WHATSAPP_NUMBER || process.env.NEXT_PUBLIC_WHATSAPP_NUMBER || '')
    .replace(/[^\d]/g, '');
  if (!configured) return false;
  const incoming = (displayNumber || '').replace(/[^\d]/g, '');
  return incoming.length > 0 && incoming === configured;
}

interface PlatformInbound {
  phone: string; // E.164 with '+'
  profileName: string;
  body: string;
  messageSid: string;
}

/**
 * First-touch intent for a phone with no active conversation of any kind.
 * Matches the distinct CTA strings first (bookDemoLink / boostProfileLink in
 * src/lib/whatsappCta.ts), then falls back to loose keyword matching so a
 * reply to the menu (e.g. "1", "report") still routes correctly.
 */
function isSupportRequest(body: string): boolean {
  const text = (body || '').trim().toLowerCase();
  if (!text) return false;
  return text === SUPPORT_MESSAGE.toLowerCase() || /\b(help|support|issue|problem)\b/.test(text) || text.includes('not working');
}

async function processPlatformInbound({ phone, profileName, body }: PlatformInbound) {
  const { phoneDedupeKey, normalizePhoneE164 } = await import('@/lib/phone');
  // This message opens/extends the 24h window for every reply sent below.
  const { noteInboundMessage } = await import('@/services/whatsapp/send');
  noteInboundMessage(phone);
  // Every person who writes to us is a lead in the super admin CRM from their
  // first message (stage New) — not only once they pick a report or a demo.
  await capturePlatformContact(phone, profileName);
  const key = phoneDedupeKey(phone);
  const isOptOut = isOptOutKeyword(body);

  // A platform-line STOP was already applied durably by the webhook handler
  // before this message was claimed (services/messaging/inboundOptOut.ts):
  // the Lead-level opt-out, and — review requests go out on this number too —
  // the business customers asked for a review at this number, their open
  // requests and a persistent suppression. Every branch below that handles
  // isOptOut only stands down its own conversation.

  // Support intake (Segment 4A, services/support/supportIntake.ts): one fixed
  // acknowledgement per issue, no AI, no sales content.
  const support = await import('@/services/support/supportIntake');

  // The app's "workspace isn't active" button. An unpaid sender gets the
  // fixed "complete your payment" reply, ahead of every other thread; a paid
  // or trial sender falls through to support as a real access problem.
  const { isAppAccessMessage, appAccessReplyText } = await import('@/services/whatsapp/appAccessHelp');
  if (!isOptOut && isAppAccessMessage(body)) {
    const { trialOrPaidForPhone } = await import('@/services/sales/preSalesPolicy');
    if (!(await trialOrPaidForPhone(phone))) {
      const { getSalesAgentConfig } = await import('@/services/sales/salesAgent');
      const config = await getSalesAgentConfig().catch(() => null);
      // Free CRM account (never paid): its own reply + a pricing-question
      // signal on the sales lead so the team calls. Others: "complete your payment".
      const { freeCrmContextForPhone, freeCrmAccessReplyText } = await import('@/services/whatsapp/appAccessHelp');
      const freeCtx = await freeCrmContextForPhone(phone).catch(() => ({ free: false, reportUrl: null }));
      if (freeCtx.free) {
        await sendOutboundMessage(phone, freeCrmAccessReplyText({ reportUrl: freeCtx.reportUrl, subscribeUrl: config?.subscribeUrl }));
        try {
          const [{ default: Lead }, { normalizePhoneE164 }, { applyFormSignal }] = await Promise.all([
            import('@/models/Lead'),
            import('@/lib/phone'),
            import('@/services/leadIntelligence/formSignals'),
          ]);
          const lead: any = await Lead.findOne({ phone: normalizePhoneE164(phone) || phone, tenantId: 'gmbboost-internal' }).select('_id').lean();
          if (lead) {
            await applyFormSignal(lead._id, 'PRICING_QUESTION', 'app-unlock-request');
            // Shown at once in Admin → Leads ("Needs a call"); the daily sync keeps it 14 days.
            await Lead.updateOne(
              { _id: lead._id },
              { $set: { 'freeAccount.unlockRequestedAt': new Date() }, $addToSet: { 'freeAccount.callReasons': 'Asked to unlock on WhatsApp' } },
            );
          }
        } catch (err) {
          console.warn('[whatsapp] free CRM unlock signal failed:', (err as Error)?.message);
        }
        return;
      }
      await sendOutboundMessage(phone, appAccessReplyText(config?.subscribeUrl));
      return;
    }
  }

  if (isOptOut) {
    await support.closeSupportIssuesOnOptOut(phone);
  } else {
    // 0. An ongoing support issue keeps every message, even while a sales,
    //    demo or report thread is open — captured, not acknowledged again.
    const ongoing = await support.findOngoingSupportIssue(phone);
    if (ongoing) {
      await support.captureSupportMessage({ phone, profileName, body, match: ongoing.matchedBy || 'support_request' });
      return;
    }
  }
  // An explicit request for help wins over an active sales / demo / report
  // thread (strict matcher: "no problem, 3pm works" is not one).
  const explicitSupport = !isOptOut && support.isExplicitSupportRequest(body);
  const openSupportIssue = async (match: 'verified_user' | 'paying_customer' | 'support_request') => {
    const sender = await support.identifySupportSender(phone);
    await support.captureSupportMessage({ phone, profileName, body, match: sender.match || match, sender });
  };

  // 1. Post-audit SALES nurture takes priority while active.
  const salesConvo = await SalesConversation.findOne({ phoneKey: key, status: 'active' });
  if (salesConvo) {
    if (explicitSupport) {
      await openSupportIssue('support_request');
      return;
    }
    await handleActiveSalesConversation(salesConvo, body, { allowBookingHandoff: true });
    return;
  }

  // 2. An active demo-booking thread wins next.
  const { default: BookingConversation } = await import('@/models/BookingConversation');
  const activeBooking = await BookingConversation.findOne({
    phoneKey: key,
    status: { $in: ['active', 'awaiting_slot_selection', 'booked'] },
  }).sort({ updatedAt: -1 });
  if (activeBooking) {
    if (isOptOut) {
      activeBooking.status = 'stopped';
      await activeBooking.save();
      return;
    }
    if (explicitSupport) {
      await openSupportIssue('support_request');
      return;
    }
    if (!activeBooking.leadName && profileName) activeBooking.leadName = profileName;
    activeBooking.messages.push({ role: 'lead', text: body, at: new Date(), via: 'whatsapp' });
    await activeBooking.save();
    // The free report asked for mid-booking (or the answer to its business /
    // city question) is served here; the demo stays exactly as it is.
    if (await serveReportDuringBooking(activeBooking, phone, profileName, body)) return;
    await inngest.send({ name: 'booking/agent.reply', data: { conversationId: activeBooking._id.toString(), body } });
    return;
  }

  // 3. An active (not yet claimed/stopped) report thread wins next.
  const { default: ReportConversation } = await import('@/models/ReportConversation');
  const activeReport = await ReportConversation.findOne({ phoneKey: key, status: { $ne: 'stopped' } });
  if (activeReport) {
    if (isOptOut) {
      activeReport.status = 'stopped';
      await activeReport.save();
      return;
    }
    if (explicitSupport) {
      await openSupportIssue('support_request');
      return;
    }
    // Report threads aren't in the Inbox: a human-owned lead's message goes
    // where the team can see it, and the report agent stays silent.
    {
      const { isHumanOwned } = await import('@/services/agentHandoff/isHumanOwned');
      const reportLead = await Lead.findOne({ phone: normalizePhoneE164(phone) || phone, tenantId: 'gmbboost-internal' }).select('name phone currentAgent humanHandoff').lean() as any;
      if (isHumanOwned(reportLead)) {
        const { saveHumanOwnedInbound } = await import('@/services/inbox/platformInbox');
        await saveHumanOwnedInbound({ phone, body, profileName, lead: reportLead });
        return;
      }
    }
    if (!activeReport.leadName && profileName) activeReport.leadName = profileName;
    const { classifyProspectChoice, pickProfileReply } = await import('@/services/whatsapp/prospectChoice');
    // While picking their Google listing, "1" means listing 1, not "book a demo".
    const pickingProfile = activeReport.intakePhase === 'pick-profile' && pickProfileReply(body, activeReport.intakeProfiles?.length || 0) !== null;
    if (!pickingProfile && classifyProspectChoice(body, 'new') === 'demo') {
      activeReport.status = 'stopped';
      await activeReport.save();
      await openDemoThread(phone, profileName, body);
      return;
    }
    if (activeReport.intakePhase) {
      activeReport.messages.push({ role: 'lead', text: body, at: new Date() });
      await continueReportIntake(activeReport, phone, profileName);
      return;
    }
    if (classifyProspectChoice(body, 'report-ready') === 'view-report') {
      const { loadPlatformProspectFacts } = await import('@/services/leads/beginFreeReport');
      const facts = await loadPlatformProspectFacts(phone);
      if (facts.reportStatus === 'completed' && facts.auditId) {
        activeReport.messages.push({ role: 'lead', text: body, at: new Date() });
        await activeReport.save();
        await sendExistingReport(phone, facts);
        return;
      }
    }
    activeReport.messages.push({ role: 'lead', text: body, at: new Date() });
    await activeReport.save();
    await inngest.send({ name: 'report/agent.reply', data: { conversationId: activeReport._id.toString(), body } });
    return;
  }

  // 3.5. (An ongoing support issue is handled above, before sales.)
  if (isOptOut) return; // Nothing active to stop.

  // 3.7. An existing, verified GrowwMatics customer messaging this line —
  // always route to support, even if their wording doesn't match the
  // support keywords below (a real customer should never see the "want a
  // free report or a demo?" menu meant for prospects).
  const existingUser = await User.findOne({ phone: normalizePhoneE164(phone) || phone, isPhoneVerified: true, ...areaFilter('customer') })
    .select('_id activeBusinessId')
    .lean() as any;

  // 3.8. A business's customer replying to a review request sent from this
  // number: not a Growwmatics prospect or support case, so no sales menu, no
  // support thread and no automatic reply. (A verified Growwmatics user keeps
  // the support path below.)
  if (!existingUser) {
    const { isRecentReviewRecipient } = await import('@/services/reviews/reviewRecipientInbound');
    if (await isRecentReviewRecipient(phone)) {
      console.log('[platform-inbound] reply from a review-request recipient — no automatic message');
      return;
    }
    // A business owner's staff login (Settings → Team, lib/businessStaff.ts) —
    // e.g. replying to their login code. Not a prospect: never send them
    // anything automatically.
    if (await User.exists({ phone: normalizePhoneE164(phone) || phone, ...areaFilter('business-staff') })) {
      console.log('[platform-inbound] message from a business staff login — no automatic message');
      return;
    }
  }

  // Verified customers, paying / trial customers found by this phone (even
  // with an unverified phone — context flagged unverified), and support
  // wording all go to support intake. None of them sees the free-report /
  // demo menu.
  if (existingUser) {
    await openSupportIssue('verified_user');
    return;
  }
  const sender = await support.identifySupportSender(phone);
  if (sender.customer || isSupportRequest(body)) {
    await support.captureSupportMessage({ phone, profileName, body, match: sender.match || 'support_request', sender });
    return;
  }

  const { isHumanOwned } = await import('@/services/agentHandoff/isHumanOwned');
  const menuLead = await Lead.findOne({ phone: normalizePhoneE164(phone) || phone, tenantId: 'gmbboost-internal' }).select('name phone currentAgent humanHandoff').lean() as any;
  if (isHumanOwned(menuLead)) {
    // A human owns this lead: no AI or menu reply — but the message must
    // reach the team (it used to be dropped here, unsaved).
    const { saveHumanOwnedInbound } = await import('@/services/inbox/platformInbox');
    await saveHumanOwnedInbound({ phone, body, profileName, lead: menuLead });
    return;
  }

  const { loadPlatformProspectFacts } = await import('@/services/leads/beginFreeReport');
  const {
    classifyProspectChoice, modeFor, menuFor, REPORT_PROCESSING_MESSAGE,
  } = await import('@/services/whatsapp/prospectChoice');
  const facts = await loadPlatformProspectFacts(phone);
  const mode = modeFor(facts.reportStatus);
  const choice = classifyProspectChoice(body, mode);

  if (choice === 'demo') {
    await openDemoThread(phone, profileName, body, facts);
    return;
  }
  if (choice === 'view-report' && facts.auditId) {
    await sendExistingReport(phone, facts);
    return;
  }
  if (choice === 'report') {
    await startReportOrAsk(phone, profileName, body, facts);
    return;
  }
  if (choice === 'wait') {
    await sendOutboundMessage(phone, REPORT_PROCESSING_MESSAGE);
    return;
  }

  // A returning lead whose sales thread was handed to the demo flow (a demo
  // that was cancelled or is over) goes back to the Sales agent with that
  // history, instead of the menu meant for a first contact.
  if (menuLead) {
    const { salesReplyBlockedReason } = await import('@/services/agentHandoff/isHumanOwned');
    const fullLead = await Lead.findById(menuLead._id).select('currentAgent currentStage nurtureStatus humanHandoff').lean() as any;
    const previous = !salesReplyBlockedReason(fullLead)
      ? await SalesConversation.findOne({ phoneKey: key, status: 'handed_off' }).sort({ updatedAt: -1 })
      : null;
    if (previous) {
      previous.status = 'active';
      await previous.save();
      await handleActiveSalesConversation(previous, body, { allowBookingHandoff: true });
      return;
    }
  }

  await sendOutboundMessage(phone, menuFor(mode));
}

async function openDemoThread(
  phone: string,
  profileName: string,
  body: string,
  facts?: { name?: string; businessName?: string; location?: string }
): Promise<void> {
  const { phoneDedupeKey, normalizePhoneE164 } = await import('@/lib/phone');
  const { default: BookingConversation } = await import('@/models/BookingConversation');
  const known = facts || await (await import('@/services/leads/beginFreeReport')).loadPlatformProspectFacts(phone);
  const convo = await BookingConversation.create({
    leadPhone: normalizePhoneE164(phone) || phone,
    phoneKey: phoneDedupeKey(phone),
    leadName: known.name || profileName || '',
    status: 'active',
    details: {
      name: known.name || profileName || '',
      businessName: known.businessName || '',
      businessType: '',
      location: known.location || '',
      email: '',
      preferredDate: '',
      preferredTime: '',
      notes: '',
    },
    messages: [{ role: 'lead', text: body, at: new Date(), via: 'whatsapp' }],
  });
  await inngest.send({ name: 'booking/agent.reply', data: { conversationId: convo._id.toString(), body } });
}

/**
 * Answers a person who just messaged us asking for their report. It is a
 * reply inside the 24h window they just opened, so it is ordinary free text
 * with the link — deliberately, not as a substitute for a failed template
 * (no template is attempted here, so none can fail silently).
 */
async function sendExistingReport(phone: string, facts: { name: string; businessName: string; auditId: string | null }): Promise<void> {
  const base = (process.env.NEXT_PUBLIC_APP_URL || 'https://growwmatics.com').replace(/\/$/, '');
  // The person opening this is not signed in — link with a share token, not the audit id.
  const { reportShareToken } = await import('@/services/report/reportShareLink');
  const link = facts.auditId
    ? `${base}/free-report/result?auditId=${await reportShareToken(facts.auditId, 'whatsapp-report')}`
    : `${base}/free-report`;
  await sendOutboundMessage(phone, `Your free Google Business Profile report is ready.\n\nView Report: ${link}`);
}

/** Asks for the business name / city it still needs, then for the exact Google listing. */
async function startReportOrAsk(
  phone: string,
  profileName: string,
  body: string,
  facts: { name: string; businessName: string; location: string }
): Promise<void> {
  const { phoneDedupeKey, normalizePhoneE164 } = await import('@/lib/phone');
  const { reportIntakeQuestion } = await import('@/services/whatsapp/prospectChoice');
  const question = reportIntakeQuestion(facts);
  const { default: ReportConversation } = await import('@/models/ReportConversation');
  const convo = await ReportConversation.create({
    leadPhone: normalizePhoneE164(phone) || phone,
    phoneKey: phoneDedupeKey(phone),
    leadName: facts.name || profileName || '',
    status: 'awaiting_connection',
    intakePhase: question?.phase ?? null,
    intakeBusinessName: facts.businessName,
    intakeLocation: facts.location,
    messages: [
      { role: 'lead', text: body, at: new Date() },
      ...(question ? [{ role: 'agent', text: question.text, at: new Date() }] : []),
    ],
  });
  await convo.save();
  if (!question) {
    await offerProfileChoices(convo, phone, profileName, facts);
    return;
  }
  await sendOutboundMessage(phone, question.text);
}

/**
 * The WhatsApp version of the website's business dropdown: searches Google
 * for "<name> <location>" and lets the lead pick their exact listing, so the
 * report is about their profile and not the first text match. Without a
 * Places key (or if Places errors) the report starts from the typed text, as
 * before. Two empty searches or "not in the list" answers send the lead to
 * the website search instead of looping.
 */
async function offerProfileChoices(
  convo: any,
  phone: string,
  profileName: string,
  facts: { name: string; businessName: string; location: string }
): Promise<void> {
  const { PROFILE_OPTIONS_MAX, profileChoiceMessage } = await import('@/services/whatsapp/prospectChoice');
  let options: Array<{ placeId: string; name: string; address: string }> | null = null;
  if (process.env.GOOGLE_MAPS_API_KEY) {
    try {
      const { GooglePlacesService } = await import('@/services/google/places');
      const found = await GooglePlacesService.autocomplete(`${facts.businessName} ${facts.location}`.trim());
      options = found.slice(0, PROFILE_OPTIONS_MAX).map((p) => ({ placeId: p.placeId, name: p.mainText, address: p.secondaryText }));
    } catch (err: any) {
      console.warn('[whatsapp] profile search failed, starting the report from the typed name:', err?.message);
    }
  }
  if (options === null) {
    convo.intakePhase = null;
    await convo.save();
    await startReportFromFacts(phone, profileName, facts);
    return;
  }
  if (!options.length) {
    await profileNotFound(convo, phone);
    return;
  }
  const text = profileChoiceMessage(options);
  convo.intakePhase = 'pick-profile';
  convo.intakeProfiles = options;
  convo.messages.push({ role: 'agent', text, at: new Date() });
  await convo.save();
  await sendOutboundMessage(phone, text);
}

/** Nothing matched, or the lead said their listing is not in the list. */
async function profileNotFound(convo: any, phone: string): Promise<void> {
  const { PROFILE_NOT_FOUND, profileSearchOnWebsite } = await import('@/services/whatsapp/prospectChoice');
  convo.intakeMisses = (convo.intakeMisses || 0) + 1;
  convo.intakeProfiles = undefined;
  let text: string;
  if (convo.intakeMisses >= 2) {
    const base = (process.env.NEXT_PUBLIC_APP_URL || 'https://growwmatics.com').replace(/\/$/, '');
    text = profileSearchOnWebsite(`${base}/free-report`);
    convo.intakePhase = null;
    convo.status = 'stopped';
  } else {
    text = PROFILE_NOT_FOUND;
    convo.intakePhase = 'need-both';
    convo.intakeBusinessName = '';
    convo.intakeLocation = '';
  }
  convo.messages.push({ role: 'agent', text, at: new Date() });
  await convo.save();
  await sendOutboundMessage(phone, text);
}

/** The lead's answer to the listing choice. */
async function continueProfilePick(convo: any, phone: string, profileName: string, reply: string): Promise<void> {
  const { pickProfileReply, PROFILE_PICK_AGAIN } = await import('@/services/whatsapp/prospectChoice');
  const options: Array<{ placeId: string; name: string; address: string }> = convo.intakeProfiles || [];
  const pick = pickProfileReply(reply, options.length);
  if (pick === 'none') {
    await profileNotFound(convo, phone);
    return;
  }
  if (pick === null || !options[pick]) {
    convo.messages.push({ role: 'agent', text: PROFILE_PICK_AGAIN, at: new Date() });
    await convo.save();
    await sendOutboundMessage(phone, PROFILE_PICK_AGAIN);
    return;
  }
  const chosen = options[pick];
  const { GooglePlacesService } = await import('@/services/google/places');
  const details = await GooglePlacesService.getDetails(chosen.placeId).catch((err: any) => {
    console.warn('[whatsapp] place details failed, starting the report with the listing id only:', err?.message);
    return null;
  });
  convo.intakePhase = null;
  convo.intakeProfiles = undefined;
  await convo.save();
  const { usablePersonName } = await import('@/lib/personName');
  await startReportFromFacts(phone, profileName, {
    name: usablePersonName(convo.leadName) || usablePersonName(profileName) || '',
    businessName: details?.name || chosen.name,
    location: details?.formattedAddress || chosen.address || convo.intakeLocation,
    place: { ...(details || {}), placeId: chosen.placeId },
  });
}

/**
 * Someone with a demo being booked (or booked) asks for the free report, or
 * answers the report's business / city question. A time tap, a date, or a
 * reschedule / cancel stays with the booking agent (returns false), and so
 * does a chat a team member took over — a handoff made only because
 * scheduling failed does not stop the report.
 */
async function serveReportDuringBooking(booking: any, phone: string, profileName: string, body: string): Promise<boolean> {
  const { phoneDedupeKey, normalizePhoneE164 } = await import('@/lib/phone');
  const { asksForReport, SCHEDULING_HANDOFF_REASONS, reportProcessingDuringDemo, pickProfileReply } = await import('@/services/whatsapp/prospectChoice');
  const { default: ReportConversation } = await import('@/models/ReportConversation');
  const intake: any = await ReportConversation.findOne({
    phoneKey: phoneDedupeKey(phone),
    status: { $ne: 'stopped' },
    intakePhase: { $nin: [null, ''] },
    updatedAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }, // asked just now, not a stale thread
  }).sort({ updatedAt: -1 });
  // Just sent the Google listing choice: "2" is listing 2, not the second demo time.
  const pickingProfile = intake?.intakePhase === 'pick-profile' && pickProfileReply(body, intake.intakeProfiles?.length || 0) !== null;
  if (!pickingProfile && await isBookingReply(booking, body)) return false;
  if (!intake && !asksForReport(body)) return false;

  const { isHumanOwned } = await import('@/services/agentHandoff/isHumanOwned');
  const lead: any = await Lead.findOne({ phone: normalizePhoneE164(phone) || phone, tenantId: 'gmbboost-internal' })
    .select('currentAgent humanHandoff').lean();
  const schedulingHandoff = SCHEDULING_HANDOFF_REASONS.includes(lead?.humanHandoff?.reason);
  if (isHumanOwned(lead) && !schedulingHandoff) return false;

  if (intake) {
    intake.messages.push({ role: 'lead', text: body, at: new Date() });
    await continueReportIntake(intake, phone, profileName);
    return true;
  }
  const { loadPlatformProspectFacts } = await import('@/services/leads/beginFreeReport');
  const facts = await loadPlatformProspectFacts(phone);
  if (facts.reportStatus === 'completed' && facts.auditId) {
    await sendExistingReport(phone, facts);
    return true;
  }
  if (facts.reportStatus === 'processing') {
    await sendOutboundMessage(phone, reportProcessingDuringDemo(booking.status === 'booked'));
    return true;
  }
  // The booking already knows the business and often the city.
  await startReportOrAsk(phone, profileName, body, {
    name: facts.name || booking.details?.name || '',
    businessName: facts.businessName || booking.details?.businessName || '',
    location: facts.location || booking.details?.location || '',
  });
  return true;
}

/** A tap on the offered times, a day or date, "another day", or a reschedule / cancel of the booked demo. */
async function isBookingReply(booking: any, body: string): Promise<boolean> {
  const { pickOfferedSlotIndex, isOtherDateChoice } = await import('@/services/whatsapp/slotButtons');
  const { parseDemoDate, parseDemoTimeRequest } = await import('@/services/calendar/demoScheduling');
  const { classifyBookedReplyIntent, getBookingAgentConfig } = await import('@/services/booking/bookingAgent');
  const text = body || '';
  const timezone = (await getBookingAgentConfig()).timezone || 'Asia/Kolkata';
  const now = new Date();
  if (isOtherDateChoice(text) || parseDemoDate(text, now, timezone) || parseDemoTimeRequest(text, now, timezone)) return true;
  if (booking.status === 'awaiting_slot_selection') {
    const offered = (booking.offeredSlots || []).map((s: any) => ({ date: s.date, time: s.time }));
    if (pickOfferedSlotIndex(text, offered) !== null) return true;
  }
  return booking.status === 'booked' && classifyBookedReplyIntent(text) !== 'none';
}

async function startReportFromFacts(
  phone: string,
  profileName: string,
  facts: { name: string; businessName: string; location: string; place?: Partial<PlaceDetailsResult> & { placeId: string } }
): Promise<void> {
  const { beginFreeReport } = await import('@/services/leads/beginFreeReport');
  const { REPORT_PROCESSING_MESSAGE, reportProcessingDuringDemo } = await import('@/services/whatsapp/prospectChoice');
  const { usablePersonName } = await import('@/lib/personName');
  const started = await beginFreeReport({
    phone,
    name: usablePersonName(facts.name) || usablePersonName(profileName) || '',
    businessName: facts.businessName,
    location: facts.location,
    place: facts.place,
  });
  if (!started.ok) {
    await sendOutboundMessage(phone, "Sure — I'll have a team member help you with the report. Our team will message you here shortly.");
    return;
  }
  // The report is under way without connecting Google, so close the intake
  // chat: left open ('awaiting_connection'), the next message went to the
  // Report Agent, which asks them to connect Google with a link. Later
  // messages get the platform menu (view report / book a demo) instead.
  {
    const { phoneDedupeKey } = await import('@/lib/phone');
    const { default: ReportConversation } = await import('@/models/ReportConversation');
    await ReportConversation.updateMany(
      { phoneKey: phoneDedupeKey(phone), status: 'awaiting_connection' },
      { $set: { status: 'stopped', intakePhase: null } }
    );
  }
  if (started.status === 'COMPLETED') {
    await sendExistingReport(phone, { name: started.name, businessName: started.businessName, auditId: started.auditId });
    return;
  }
  // Someone with a demo open is not asked "wait or book a demo?".
  const { phoneDedupeKey } = await import('@/lib/phone');
  const { default: BookingConversation } = await import('@/models/BookingConversation');
  const demo: any = await BookingConversation.findOne({ phoneKey: phoneDedupeKey(phone), status: { $in: ['active', 'awaiting_slot_selection', 'booked'] } })
    .sort({ updatedAt: -1 }).select('status').lean();
  await sendOutboundMessage(phone, demo ? reportProcessingDuringDemo(demo.status === 'booked') : REPORT_PROCESSING_MESSAGE);
}

async function continueReportIntake(activeReport: any, phone: string, profileName: string): Promise<void> {
  const { applyReportIntake } = await import('@/services/whatsapp/prospectChoice');
  const latest = [...(activeReport.messages || [])].reverse().find((message: any) => message.role === 'lead');
  if (activeReport.intakePhase === 'pick-profile') {
    await continueProfilePick(activeReport, phone, profileName, latest?.text || '');
    return;
  }
  const next = applyReportIntake(activeReport.intakePhase, latest?.text || '', {
    businessName: activeReport.intakeBusinessName,
    location: activeReport.intakeLocation,
  });
  activeReport.intakeBusinessName = next.businessName;
  activeReport.intakeLocation = next.location;
  if (next.question) {
    activeReport.intakePhase = next.question.phase;
    activeReport.messages.push({ role: 'agent', text: next.question.text, at: new Date() });
    await activeReport.save();
    await sendOutboundMessage(phone, next.question.text);
    return;
  }
  const { usablePersonName } = await import('@/lib/personName');
  await offerProfileChoices(activeReport, phone, profileName, {
    name: usablePersonName(activeReport.leadName) || usablePersonName(profileName) || '',
    businessName: next.businessName,
    location: next.location,
  });
}

// ---------------------------------------------------------------------------
// Shadow-mode ownership observation (LEAD_ENGINE_V2 groundwork). Called AFTER
// processPlatformInbound() above has fully executed — it does NOT change,
// short-circuit, or feed back into that function's routing decision in any
// way; it independently re-queries the same four legacy collections
// (read-only, same pattern processPlatformInbound itself uses) to see which
// one is active *now* that processing has finished, and records that onto
// Lead.currentAgent via setLeadOwnership().
//
// This write happens unconditionally (it's just data collection, not a
// decision) — LEAD_ENGINE_V2 is irrelevant to whether this function runs.
// process.env.LEAD_ENGINE_V2 only matters to code that has not been written
// yet: any FUTURE phase that reads Lead.currentAgent/currentStage to decide
// which agent actually replies to a lead MUST check
// `process.env.LEAD_ENGINE_V2 === 'true'` before doing so. Do not skip that
// check just because this observer already runs unconditionally today.
//
// Wrapped in its own try/catch and never awaited by the caller's critical
// path in a way that could change the HTTP response — a failure here must
// never affect the real reply that already went out.
async function observeLeadOwnershipShadow(phone: string): Promise<void> {
  try {
    const { phoneDedupeKey, normalizePhoneE164 } = await import('@/lib/phone');
    const key = phoneDedupeKey(phone);
    if (!key) return;

    // No Lead yet for this phone (true for most platform-agent conversations
    // until a demo is actually booked — see LeadEvent.ts's file-level
    // comment) — nothing to observe onto. Deliberately does NOT create one:
    // this phase only records ownership for Leads that already exist by
    // some other, unrelated flow.
    //
    // Scoped to tenantId 'gmbboost-internal' (the platform funnel's own tenant,
    // set at free-report/start, book-demo and handleCollecting) — without it a
    // tenant customer whose phone happens to collide with a platform inbound
    // would have setLeadOwnership() silently overwrite their Lead's
    // currentAgent/currentStage and cancel their pending nurture. Every other
    // platform-side Lead lookup in this codebase already scopes this way.
    const lead = await Lead.findOne({
      phone: normalizePhoneE164(phone) || phone,
      tenantId: 'gmbboost-internal',
    }).select('_id currentAgent currentStage humanHandoff').lean() as any;
    if (!lead) return;

    // Never overwrite human ownership — shadow sync observes agent routing
    // only when AI still owns the thread.
    if (lead.currentAgent === 'HUMAN' || lead.humanHandoff?.active || lead.currentStage === 'HUMAN_HANDOFF') {
      return;
    }
    if (lead.currentStage === 'CUSTOMER' || lead.currentAgent === 'IN_HOUSE') {
      return;
    }
    if (lead.currentStage === 'DO_NOT_CONTACT') {
      return;
    }

    const { default: BookingConversation } = await import('@/models/BookingConversation');
    const { default: ReportConversation } = await import('@/models/ReportConversation');
    const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');

    // Same priority order as processPlatformInbound's own routing checks
    // above, re-read post-processing rather than threaded through as a
    // return value, so this function can be added without touching any of
    // that function's existing branches/returns.
    let agent: 'NONE' | 'SALES' | 'DEMO' | 'IN_HOUSE' | 'HUMAN' = 'NONE';
    const activeSales = await SalesConversation.findOne({ phoneKey: key, status: 'active' }).select('_id').lean();
    if (activeSales) {
      agent = 'SALES';
    } else {
      // A demo being scheduled or already booked is the demo agent's lead.
      const activeBooking = await BookingConversation.findOne({ phoneKey: key, status: { $in: ['active', 'awaiting_slot_selection', 'booked'] } }).select('_id').lean();
      if (activeBooking) {
        agent = 'DEMO';
      } else {
        const activeReport = await ReportConversation.findOne({ phoneKey: key, status: { $ne: 'stopped' } }).select('_id').lean();
        if (activeReport) {
          agent = 'DEMO'; // report/connect flow is a pre-demo prospect touchpoint, not a Sales or in-house one
        } else {
          // A support conversation says nothing about who owns the lead:
          // asking for help never makes a prospect a customer (IN_HOUSE is
          // set only by payment activation) — leave the classification as is.
          const activeSupport = await SupportConversation.findOne({ phoneKey: key, status: 'active' }).select('_id').lean();
          if (activeSupport) return;
        }
      }
    }

    await setLeadOwnership(lead._id, agent, 'platform_inbound_shadow_sync', 'system');
  } catch (err: any) {
    console.warn('[whatsapp-webhook] shadow ownership observation failed:', err?.message);
  }
}

/**
 * Map an inbound business phone number to a Business. Numbers may arrive
 * with/without '+' or 'whatsapp:' prefix depending on provider.
 */
async function findBusinessByNumber(rawNumber: string, phoneNumberId?: string) {
  const stripped = rawNumber.replace(/^whatsapp:/i, '').trim();
  const digits = stripped.replace(/[^\d]/g, '');
  const candidates = [...new Set([stripped, digits, `+${digits}`])].filter(Boolean);

  const or: any[] = [
    { 'integrations.whatsappNumber': { $in: candidates } },
    { 'whatsappConfig.businessPhone': { $in: candidates } },
  ];
  if (phoneNumberId) or.unshift({ 'whatsappConfig.phoneNumberId': phoneNumberId });

  return Business.findOne({ $or: or });
}

// ---------------------------------------------------------------------------
// Meta WhatsApp Cloud API (JSON payloads)
// ---------------------------------------------------------------------------

/**
 * Two Meta apps can post here: the platform app (META_APP_SECRET, review
 * requests) and the Tech Provider app for the WhatsApp Marketing product
 * (META_ES_APP_SECRET). A payload signed by either is accepted.
 */
function verifyMetaSignature(rawBody: string, signatureHeader: string | null): boolean {
  const secrets = [process.env.META_APP_SECRET, process.env.META_ES_APP_SECRET].filter(
    (s): s is string => !!s
  );
  if (secrets.length === 0) {
    if (process.env.NODE_ENV === 'production') return false;
    console.warn('[meta-webhook] META_APP_SECRET not set — skipping signature validation in development');
    return true;
  }
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const received = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  return secrets.some((secret) => {
    const expected = Buffer.from(crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex'), 'hex');
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
  });
}

/** Meta delivery receipts → keep Conversation/MessageQueue statuses current. */
async function applyMetaStatus(status: any) {
  const wamid = status?.id;
  const state = status?.status; // sent | delivered | read | failed
  if (!wamid || !state) return;

  if (['delivered', 'read', 'failed'].includes(state)) {
    await Conversation.updateMany({ twilioSid: wamid }, { messageStatus: state });
  }
  const { interpretMetaStatus } = await import('@/lib/reviewRequestFlow');
  const interpreted = interpretMetaStatus(status);
  const now = new Date();
  if (interpreted.kind === 'failed') {
    await MessageQueue.updateMany(
      { 'payload.sid': wamid },
      { status: 'FAILED', failedReason: interpreted.failedReason, errorCode: interpreted.errorCode }
    );
    console.error(`[meta-webhook] message ${wamid} failed: ${interpreted.failedReason}`);
  } else if (interpreted.kind === 'delivered') {
    await MessageQueue.updateMany({ 'payload.sid': wamid, deliveredAt: { $exists: false } }, { $set: { deliveredAt: now } });
  } else if (interpreted.kind === 'read') {
    await MessageQueue.updateMany({ 'payload.sid': wamid, readAt: { $exists: false } }, { $set: { readAt: now } });
    await MessageQueue.updateMany({ 'payload.sid': wamid, deliveredAt: { $exists: false } }, { $set: { deliveredAt: now } });
  }

  // Review requests sent through Meta: Sent → Delivered → Read / Failed, and a
  // failed one is resent once through Twilio (services/reviews/reviewDeliveryStatus.ts).
  const { applyReviewDeliveryStatus, retryReviewViaTwilio } = await import('@/services/reviews/reviewDeliveryStatus');
  await applyReviewDeliveryStatus(
    wamid,
    interpreted,
    (r) => retryReviewViaTwilio(r, wamid, interpreted.kind === 'failed' ? interpreted.errorCode : undefined, { fromMeta: true }),
    now
  );
}

/**
 * Meta's message_template_status_update webhook field — payload shape per
 * Meta's WhatsApp Business Platform docs:
 *   { event: 'APPROVED'|'PAUSED'|'DISABLED'|'REJECTED'|..., message_template_id,
 *     message_template_name, message_template_language, reason? }
 * Only alerts when the paused/disabled/rejected template is the specific
 * one META_UTILITY_TEMPLATE_NAME points at — that's the only template this
 * codebase's own retry logic (services/whatsapp/send.ts's 24h-window
 * fallback) actually depends on; any other template pausing is Meta/WABA
 * housekeeping this codebase has no dependency on.
 */
const CONCERNING_TEMPLATE_EVENTS = new Set(['PAUSED', 'DISABLED', 'REJECTED']);

async function handleTemplateStatusUpdate(value: any): Promise<void> {
  const event = value?.event;
  const templateName = value?.message_template_name;
  if (!event || !templateName) return;

  console.log(`[meta-webhook] template status update: "${templateName}" -> ${event}`);

  const watchedTemplate = process.env.META_UTILITY_TEMPLATE_NAME;
  if (!watchedTemplate || templateName !== watchedTemplate) return;
  if (!CONCERNING_TEMPLATE_EVENTS.has(event)) return;

  const reason = value?.reason ? ` (reason: ${value.reason})` : '';
  console.error(`[meta-webhook] ALERT: the 24h-window retry template "${templateName}" is now ${event}${reason} — business-initiated sends outside the session window will start failing.`);

  try {
    const { sendPushToSuperAdmins } = await import('@/services/push');
    await sendPushToSuperAdmins({
      title: 'WhatsApp template alert',
      body: `Template "${templateName}" (used for the 24h-window retry fallback) is now ${event}${reason}.`,
      data: { templateName, event, reason: value?.reason || null },
    });
  } catch (e: any) {
    console.error('[meta-webhook] template status alert push failed:', e?.message);
  }
}

async function handleMetaWebhook(req: Request) {
  let retryDelivery = false; // an opt-out in this delivery could not be saved
  try {
    const rawBody = await req.text();

    if (!verifyMetaSignature(rawBody, req.headers.get('x-hub-signature-256'))) {
      const { logSecurityEvent } = await import('@/services/security/securityLog');
      await logSecurityEvent(req, { type: 'webhook.signature_invalid', outcome: 'blocked', status: 403, detail: 'Meta WhatsApp', metadata: { provider: 'meta' } });
      return NextResponse.json({ error: 'Invalid Meta signature' }, { status: 403 });
    }

    const payload = JSON.parse(rawBody);
    if (payload.object !== 'whatsapp_business_account') {
      return NextResponse.json({ ok: true });
    }

    await dbConnect();

    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        // WhatsApp Marketing product: events for a customer's own connected
        // number (Embedded Signup) go to its own inbox, never to the platform
        // or legacy tenant pipelines below. Anything else returns false.
        try {
          const { handleProductWebhookChange } = await import('@/services/wa/webhook');
          if (await handleProductWebhookChange(entry, change)) continue;
        } catch (e) {
          console.error('[meta-webhook] product number handling error:', e);
        }

        // Meta can pause or reject an approved message template at any
        // time (policy violation, low quality rating, etc) — this
        // silently breaks the 24h-window retry fallback in
        // services/whatsapp/send.ts (which resends via
        // META_UTILITY_TEMPLATE_NAME once a free-text send is rejected for
        // being outside the session window) with no visible symptom other
        // than that fallback itself starting to fail. Alerts the team
        // specifically when the PAUSED/DISABLED/REJECTED template is the
        // one that fallback actually depends on — a different template
        // being paused doesn't affect anything this codebase relies on.
        if (change.field === 'message_template_status_update') {
          try {
            await handleTemplateStatusUpdate(change.value || {});
          } catch (e) {
            console.error('[meta-webhook] template status update error:', e);
          }
          continue;
        }

        if (change.field !== 'messages') continue;
        const value = change.value || {};

        // Delivery receipts for outbound messages
        for (const status of value.statuses || []) {
          try {
            await applyMetaStatus(status);
          } catch (e) {
            console.error('[meta-webhook] status update error:', e);
          }
        }

        const messages = value.messages || [];
        if (!messages.length) continue;

        const displayNumber = value.metadata?.display_phone_number || '';
        const phoneNumberId = value.metadata?.phone_number_id;

        // GrowwMatics-owned line → sales/booking agents. Otherwise a tenant.
        const platform = isPlatformNumber(displayNumber, phoneNumberId);
        const business = platform ? null : await findBusinessByNumber(displayNumber, phoneNumberId);
        if (!platform && !business) {
          console.error(`[meta-webhook] No business mapped to WhatsApp number ${displayNumber} (phone_number_id: ${phoneNumberId})`);
          continue;
        }

        for (const message of messages) {
          const waId = message.from || '';
          if (!waId) continue;
          const phone = `+${waId.replace(/[^\d]/g, '')}`;
          const contact = (value.contacts || []).find((c: any) => c.wa_id === waId) || value.contacts?.[0];
          const profileName = contact?.profile?.name || '';

          const isText = message.type === 'text';
          const buttonId = message.interactive?.button_reply?.id || message.interactive?.list_reply?.id || message.button?.payload || '';
          const body = buttonId || (isText
            ? message.text?.body || ''
            : message[message.type]?.caption || message.button?.text || message.interactive?.button_reply?.title || '');
          const numMedia = ['image', 'video', 'audio', 'document', 'sticker'].includes(message.type) ? 1 : 0;

          // STOP / UNSUBSCRIBE / CANCEL: durable opt-out before the id is
          // claimed, outside the ordinary rate limit. A failure leaves this
          // message unclaimed and makes the whole delivery retryable (the
          // other messages in it are claimed, so a redelivery skips them).
          const optOut = isOptOutKeyword(body);
          if (optOut) {
            const outcome = await handleInboundOptOut({
              provider: 'meta',
              messageId: message.id || '',
              line: platform ? { kind: 'platform' } : { kind: 'tenant', businessId: String(business._id) },
              phone,
              body,
            });
            if (outcome === 'retry') { retryDelivery = true; continue; }
            if (outcome === 'flood_skipped') continue;
          }

          if (await isDuplicateInboundMessage('meta', message.id || '')) continue;
          if (!optOut && !isInboundMessageAllowed(phone, message.id || '')) continue;

          if (platform) {
            // The Inbox shows what the person saw: a tapped row's title, not its id.
            await recordInbound({
              phone,
              profileName,
              body: message.interactive?.list_reply?.title || message.interactive?.button_reply?.title || message.button?.text || body,
              providerMessageId: message.id ? `meta:${message.id}` : undefined,
              mediaCount: numMedia,
            });
            await processPlatformInbound({ phone, profileName, body, messageSid: message.id || '' });
            // Shadow-mode only — see observeLeadOwnershipShadow's own doc
            // comment. Does not affect the routing/reply decision above.
            await observeLeadOwnershipShadow(phone);
          } else {
            await processInboundMessage({
              business,
              phone,
              profileName,
              body,
              messageSid: message.id || '',
              numMedia,
            });
          }
        }
      }
    }

    // An opt-out that could not be saved: ask Meta to redeliver (only that
    // message is unclaimed). Otherwise always 200 — Meta retries aggressively
    // and disables webhooks that keep failing.
    if (retryDelivery) return NextResponse.json({ ok: false, retry: 'opt-out not saved' }, { status: 500 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('[meta-webhook] Error:', error);
    if (retryDelivery) return NextResponse.json({ ok: false, retry: 'opt-out not saved' }, { status: 500 });
    return NextResponse.json({ ok: true });
  }
}

// ---------------------------------------------------------------------------
// Legacy Twilio webhook (form-encoded) — kept for provider rollback
// ---------------------------------------------------------------------------

export async function handleTwilioWebhook(req: Request) {
  try {
    // Twilio sends form data
    const formData = await req.formData();

    const messageSid = formData.get('MessageSid') as string;
    const from = formData.get('From') as string;
    const toPayload = formData.get('To') as string;
    // A tapped button or list row arrives as its id, so the booking flow never has to guess from the title.
    const buttonPayload = String(formData.get('ButtonPayload') || formData.get('ListId') || '').trim();
    const body = buttonPayload || (formData.get('Body') as string) || '';
    const profileName = formData.get('ProfileName') as string;
    const numMedia = parseInt(formData.get('NumMedia') as string || '0', 10);

    if (!from) return twimlOk();

    const phone = from.replace('whatsapp:', '');

    await dbConnect();

    // GrowwMatics-owned line → sales/booking agents. Otherwise a tenant.
    const platform = isPlatformNumber(toPayload || '');
    const business = platform ? null : await findBusinessByNumber(toPayload || '');
    if (!platform && !business) {
      console.error(`No business found mapped to WhatsApp number: ${toPayload}`);
      return twimlOk();
    }

    const authToken = platform
      ? process.env.TWILIO_AUTH_TOKEN
      : (business!.integrations as any)?.twilioAuthToken;
    const verification = await validateTwilioSignature(req, formData, authToken);
    if (!verification.ok) return verification.response;

    // STOP / UNSUBSCRIBE / CANCEL: applied durably BEFORE the message id is
    // claimed, and outside the ordinary rate limit (services/messaging/
    // inboundOptOut.ts). On failure the id stays unclaimed and Twilio gets a
    // 500 (its fallback URL / a redelivery retries it; a retry job is queued too).
    const optOut = isOptOutKeyword(body);
    if (optOut) {
      const outcome = await handleInboundOptOut({
        provider: 'twilio',
        messageId: messageSid || '',
        line: platform ? { kind: 'platform' } : { kind: 'tenant', businessId: String(business!._id) },
        phone,
        body,
      });
      if (outcome === 'retry') return new NextResponse(EMPTY_TWIML, { status: 500, headers: { 'Content-Type': 'text/xml' } });
      if (outcome === 'flood_skipped') return twimlOk();
    }

    // Dedup BEFORE the rate limiter — a rejected/forged request never reaches
    // here (signature already verified above), so claiming the id only after
    // that check can't be used to suppress a real, later redelivery of the
    // same message from ever being processed.
    if (await isDuplicateInboundMessage('twilio', messageSid || '')) return twimlOk();
    if (!optOut && !isInboundMessageAllowed(phone, messageSid || '')) return twimlOk();

    if (platform) {
      // The Inbox shows what the person saw: a tapped row's title, not its id.
      await recordInbound({
        phone,
        profileName: profileName || '',
        body: (formData.get('Body') as string) || body || '',
        providerMessageId: messageSid ? `twilio:${messageSid}` : undefined,
        mediaCount: numMedia,
      });
      await processPlatformInbound({
        phone,
        profileName: profileName || '',
        body: body || '',
        messageSid: messageSid || '',
      });
      // A message on our own line with a checked Twilio signature proves the
      // sender owns this number (the free-trial rule needs a verified phone).
      // After processing, so an account created by this very message counts.
      // Never on the development skip, where nothing was checked.
      if (verification.signatureChecked) {
        const { markPhoneVerifiedBySender } = await import('@/services/auth/phoneVerification');
        await markPhoneVerifiedBySender(phone).catch((err) =>
          console.warn('[whatsapp/webhook] phone verification mark failed:', err?.message)
        );
      }
      // Shadow-mode only — see observeLeadOwnershipShadow's own doc comment.
      // Does not affect the routing/reply decision above.
      await observeLeadOwnershipShadow(phone);
    } else {
      await processInboundMessage({
        business,
        phone,
        profileName: profileName || '',
        body: body || '',
        messageSid: messageSid || '',
        numMedia,
      });
    }

    // Return instant 200 OK to Twilio (Empty TwiML)
    return twimlOk();
  } catch (error) {
    console.error('Webhook Error:', error);
    // Still return 200 to prevent Twilio retry loops
    return twimlOk();
  }
}
