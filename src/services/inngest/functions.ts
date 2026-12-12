import { createAiClient, type AiClient } from '@/lib/aiClient';
import { inngest } from "./client";
import dbConnect from "@/lib/mongodb";
import Lead from "@/models/Lead";
import Conversation from "@/models/Conversation";
import Appointment from "@/models/Appointment";
import FollowUp from "@/models/FollowUp";
import MessageQueue from "@/models/MessageQueue";
import Business from "@/models/Business";
import ReviewRequest from "@/models/ReviewRequest";
import Customer from "@/models/Customer";
import Campaign from "@/models/Campaign";
import AutomationLog from "@/models/AutomationLog";
import { generateSalesResponse } from "@/services/ai";
import { GROQ_MODEL } from "@/lib/aiModel";
import twilio from "twilio";
import mongoose from "mongoose";
import { sendOutboundMessage } from "@/services/whatsapp/send";
import { AGENT_SCOPE_GUARDRAIL } from "@/lib/agentGuardrails";
import { appLink, composeOwnerMessage } from "@/lib/whatsappOutbound";
import { SALES_FOLLOW_UP_DELAY_MINUTES, SALES_FOLLOW_UP_LIMIT, SALES_INVITE_MIN_DELAY_MINUTES } from "@/lib/preSalesRules";
import { usablePersonName } from "@/lib/personName";
import {
  choosePrimaryReviewSend,
  chooseReviewTemplateRetry,
  generateReviewRequestToken,
  greetingName,
  identicalReviewTemplateCapReached,
  REVIEW_REMINDER_1_DEFAULT,
  REVIEW_REMINDER_2_DEFAULT,
  REVIEW_REQUEST_INITIAL_DEFAULT,
  syncFailureFields,
} from "@/lib/reviewRequestFlow";
import { decideFollowUpEligibility, resolveReviewFollowUpSettingsWithGlobal } from "@/lib/reviewFollowUpSettings";
import { loadReviewFollowUpPolicy } from "@/lib/reviewFollowUpPolicyStore";
import { nextIstBusinessHourStart } from "@/lib/istSchedule";
import { evaluateReviewSendEligibility } from "@/lib/reviewSendEligibility";

const FALLBACK_MESSAGE = "I'm having a little trouble connecting to my brain right now. Please hold on or call our main line!";

// 1. WhatsApp AI Worker
export const processWhatsappMessage = inngest.createFunction(
  { id: "process-whatsapp-message", retries: 3, triggers: [{ event: "whatsapp/incoming" }] },
  async ({ event, step }) => {
    const { messageSid, from, body, numMedia, leadId, threadId, tenantId, businessId, profileName } = event.data;
    
    const dbConnect = (await import("@/lib/mongodb")).default;
    await dbConnect();
    
    const { default: Conversation } = await import("@/models/Conversation");
    const { default: ConversationThread } = await import("@/models/ConversationThread");
    const { default: BusinessAIConfig } = await import("@/models/BusinessAIConfig");
    const { default: Activity } = await import("@/models/Activity");

    const phone = from.replace('whatsapp:', '');

    // 1. Log inbound message
    await step.run("log-inbound-msg", async () => {
      await Conversation.create({
        tenantId,
        businessId,
        leadId,
        threadId,
        direction: 'inbound',
        messageText: numMedia > 0 ? '[Media Attachment]' : body,
        isAI: false,
        messageStatus: 'received',
        twilioSid: messageSid
      });

      await Activity.create({
        tenantId,
        leadId,
        type: 'WhatsApp',
        content: `Received: ${numMedia > 0 ? '[Media Attachment]' : body}`,
        metadata: { direction: 'inbound' }
      });
    });

    if (numMedia > 0 && !body) return { success: true, reason: 'Media-only message ignored by AI' };

    // 2. Check Thread Config
    const thread = await step.run("fetch-thread", async () => {
      return await ConversationThread.findById(threadId);
    });

    if (!thread || !thread.aiEnabled) {
      // Human is handling this thread — push-notify the business's users so
      // the message isn't missed. Best-effort: never fail the workflow.
      if (thread) {
        await step.run("push-notify-human-inbox", async () => {
          try {
            const { sendPushToBusinessUsers } = await import("@/services/push");
            const { default: LeadModel } = await import("@/models/Lead");
            const lead = await LeadModel.findById(leadId).select('name').lean() as any;
            const name = (lead?.name && lead.name !== phone ? lead.name : profileName) || phone;
            await sendPushToBusinessUsers(businessId, {
              title: 'New WhatsApp message',
              body: `New WhatsApp message from ${name}`,
              data: { leadId: String(leadId) },
            });
          } catch (e) {
            console.error('[push] whatsapp inbox notify failed:', e);
          }
        });
      }
      return { success: true, reason: 'AI disabled for this thread' };
    }

    // 2.5 ADDITIVE — WhatsApp AI Agent: appointment lifecycle + personalized
    // context (Features 1-6, 9, 10). This is entirely opt-in per business:
    // `processAppointmentIntent` returns { handled: false } immediately (no
    // extra Groq calls) unless the business has explicitly configured and
    // enabled `whatsappBookingSettings`. When it does return handled:false,
    // execution falls straight through to the ORIGINAL, UNCHANGED sales-AI
    // flow below — every existing business behaves exactly as before.
    const appointmentOutcome = await step.run("whatsapp-agent-appointment-intent", async () => {
      const { default: BusinessModel } = await import("@/models/Business");
      const { default: LeadModel } = await import("@/models/Lead");
      const { buildCustomerContext, formatContextForPrompt } = await import("@/services/whatsapp-agent/customerContextService");
      const { processAppointmentIntent } = await import("@/services/whatsapp-agent/appointmentAgent");
      const { getRecentChatHistory, formatHistoryForPrompt } = await import("@/services/whatsapp-agent/chatHistoryService");

      const [business, lead] = await Promise.all([
        BusinessModel.findById(businessId).lean(),
        LeadModel.findById(leadId).select('name email').lean(),
      ]);

      if (!business) return { handled: false, contextBlock: '', pendingAction: thread.pendingAction || null };

      let contextBlock = '';
      try {
        const recentHistory = await getRecentChatHistory(leadId, 12);
        const conversationContext = formatHistoryForPrompt(recentHistory);
        const customerContext = await buildCustomerContext({ leadId, businessId, phone });
        contextBlock = formatContextForPrompt(customerContext);

        const threadState = { pendingAction: thread.pendingAction || null };
        const leadName = (lead as any)?.name;
        const customerName = leadName && leadName !== phone ? leadName : (profileName || phone);

        const result = await processAppointmentIntent({
          tenantId,
          businessId,
          leadId,
          business,
          thread: threadState,
          customerName,
          phone,
          email: (lead as any)?.email || null,
          incomingMessage: body,
          conversationContext,
        });

        // Persist any pendingAction change made by the agent via a direct
        // update (NOT thread.save()) since `thread` here is a step-memoized
        // object, not a live Mongoose document.
        if (JSON.stringify(threadState.pendingAction) !== JSON.stringify(thread.pendingAction || null)) {
          await ConversationThread.findByIdAndUpdate(threadId, { pendingAction: threadState.pendingAction });
        }

        return { ...result, contextBlock, pendingAction: threadState.pendingAction };
      } catch (e) {
        console.error('[whatsapp-agent] appointment-intent step error (falling back to generic AI):', e);
        return { handled: false, contextBlock, pendingAction: thread.pendingAction || null };
      }
    });

    if (appointmentOutcome.handled && appointmentOutcome.reply) {
      const aiReply = appointmentOutcome.reply;

      const outboundResult = await step.run("send-outbound-appointment-reply", async () => {
        return await sendOutboundMessage(phone, aiReply, leadId, businessId);
      });

      await step.run("log-outbound-appointment-reply", async () => {
        await Conversation.create({
          tenantId,
          businessId,
          leadId,
          threadId,
          direction: 'outbound',
          messageText: aiReply,
          isAI: true,
          messageStatus: outboundResult.success ? 'sent' : 'failed',
          twilioSid: outboundResult.sid || 'pending'
        });

        await ConversationThread.findByIdAndUpdate(threadId, {
          lastMessage: aiReply,
          lastActivityAt: new Date()
        });

        await Activity.create({
          tenantId,
          leadId,
          type: 'WhatsApp',
          content: aiReply,
          metadata: { isAI: true, whatsappAgent: 'appointment' }
        });
      });

      // Feature 8 — keep the structured conversation summary current.
      // Best-effort: failures here must never affect message delivery.
      await step.run("refresh-conversation-summary", async () => {
        try {
          const { refreshConversationSummary } = await import("@/services/whatsapp-agent/summaryService");
          const { getRecentChatHistory } = await import("@/services/whatsapp-agent/chatHistoryService");
          const history = await getRecentChatHistory(leadId, 20);
          await refreshConversationSummary({ tenantId, businessId, leadId, threadId, history });
        } catch (e) {
          console.error('[whatsapp-agent] summary refresh error:', e);
        }
      });

      return { success: true, handledBy: 'whatsapp-appointment-agent' };
    }

    // 3. Generate AI Reply
    const aiReply = await step.run("generate-ai-reply", async () => {
      // Get AI Config
      let config = await BusinessAIConfig.findOne({ businessId });
      if (!config) {
        config = {
          systemPrompt: "You are an AI WhatsApp sales agent. Qualify leads and help book demos. Keep responses under 60 words.",
          aiTone: "Professional",
          salesRules: "Never discuss competitor pricing."
        };
      }
      if (config.aiEnabled === false) return null; // Global shutoff

      // Get Chat History
      const history = await Conversation.find({ leadId })
        .sort({ timestamp: -1 })
        .limit(10);
      
      const messages = history.reverse().map((msg: any) => ({
        role: msg.direction === 'inbound' ? 'user' : 'assistant',
        content: msg.messageText
      }));

      const groq = createAiClient();
      const contextBlock = appointmentOutcome?.contextBlock;
      // AGENT_SCOPE_GUARDRAIL prepended in code — this whole PROMPT/TONE/RULES
      // string is otherwise 100% business-owner/admin-editable (BusinessAIConfig)
      // with no other floor underneath it, and this agent talks to real
      // end-customers of every business on the platform. See agentGuardrails.ts.
      const systemMessage = {
        role: 'system',
        content: `${AGENT_SCOPE_GUARDRAIL}\n\nPROMPT: ${config.systemPrompt}\nTONE: ${config.aiTone}\nRULES: ${config.salesRules}${contextBlock ? `\n\nCUSTOMER CONTEXT (use naturally to personalize your reply, don't just repeat it verbatim):\n${contextBlock}` : ''}`
      };

      try {
        const response = await groq.chat.completions.create({
          messages: [systemMessage, ...messages] as any[],
          model: GROQ_MODEL,
          temperature: 0.5,
          max_tokens: 250,
        });
        return response.choices[0]?.message?.content?.trim();
      } catch (e) {
        console.error("AI Generation Error", e);
        return null;
      }
    });

    if (!aiReply) {
      // AI handed off (config shutoff or generation failure) — a human needs
      // to pick this up. Best-effort push, never fail the workflow.
      await step.run("push-notify-ai-handoff", async () => {
        try {
          const { sendPushToBusinessUsers } = await import("@/services/push");
          const { default: LeadModel } = await import("@/models/Lead");
          const lead = await LeadModel.findById(leadId).select('name').lean() as any;
          const name = (lead?.name && lead.name !== phone ? lead.name : profileName) || phone;
          await sendPushToBusinessUsers(businessId, {
            title: 'New WhatsApp message',
            body: `New WhatsApp message from ${name}`,
            data: { leadId: String(leadId) },
          });
        } catch (e) {
          console.error('[push] whatsapp handoff notify failed:', e);
        }
      });
      return { success: true, reason: 'AI skipped or failed' };
    }

    // 4. Send Outbound
    const outboundResult = await step.run("send-outbound", async () => {
      return await sendOutboundMessage(phone, aiReply, leadId, businessId);
    });

    // 5. Log outbound message & Update Thread
    await step.run("log-outbound-msg", async () => {
      await Conversation.create({
        tenantId,
        businessId,
        leadId,
        threadId,
        direction: 'outbound',
        messageText: aiReply,
        isAI: true,
        messageStatus: outboundResult.success ? 'sent' : 'failed',
        twilioSid: outboundResult.sid || 'pending'
      });

      await ConversationThread.findByIdAndUpdate(threadId, {
        lastMessage: aiReply,
        lastActivityAt: new Date()
      });

      // Update CRM Timeline
      await Activity.create({
        tenantId,
        leadId,
        type: 'WhatsApp',
        content: aiReply,
        metadata: { isAI: true }
      });
    });

    // 6. Detect booking intent and create Appointment record if confirmed
    await step.run("detect-booking", async () => {
      const { default: LeadModel } = await import("@/models/Lead");
      const { default: AppointmentModel } = await import("@/models/Appointment");
      const { default: ActivityModel } = await import("@/models/Activity");

      const groq = createAiClient();

      let classifyResult: {
        isBooking: boolean;
        proposedDate: string | null;
        serviceInterest: string | null;
        email: string | null;
      } = { isBooking: false, proposedDate: null, serviceInterest: null, email: null };

      try {
        const resp = await groq.chat.completions.create({
          messages: [{
            role: 'user',
            content: `Given this AI sales reply: "${aiReply}" — does it confirm or propose a specific appointment or demo booking? Extract any details mentioned. Reply with valid JSON only:\n{"isBooking": boolean, "proposedDate": "ISO date string or null", "serviceInterest": "string or null", "email": "email string or null"}`
          }],
          model: GROQ_MODEL,
          max_tokens: 200,
          temperature: 0,
          response_format: { type: "json_object" }
        });
        classifyResult = JSON.parse(resp.choices[0]?.message?.content || '{}');
      } catch (e) {
        console.error("Booking classifier error:", e);
        return { booked: false };
      }

      if (!classifyResult.isBooking) return { booked: false };

      const lead = await LeadModel.findById(leadId).select('interest email').lean() as any;

      let parsedDate: Date | null = null;
      if (classifyResult.proposedDate) {
        const d = new Date(classifyResult.proposedDate);
        if (!isNaN(d.getTime())) parsedDate = d;
      }

      await AppointmentModel.create({
        leadId,
        businessId,
        tenantId,
        proposedDate: parsedDate,
        serviceInterest: classifyResult.serviceInterest || lead?.interest || null,
        email: classifyResult.email || lead?.email || null,
        source: 'WhatsApp AI',
        status: 'Pending Confirmation',
      });

      await ActivityModel.create({
        tenantId,
        leadId,
        type: 'meeting',
        content: 'AI booked a demo via WhatsApp — pending confirmation',
      });

      return { booked: true };
    });

    // Feature 8 — keep the structured conversation summary current for the
    // generic sales-chat path too. Best-effort only: any failure here is
    // logged and swallowed so it can never affect message delivery or the
    // rest of the (unmodified) WhatsApp flow above.
    await step.run("refresh-conversation-summary-generic", async () => {
      try {
        const { refreshConversationSummary } = await import("@/services/whatsapp-agent/summaryService");
        const { getRecentChatHistory } = await import("@/services/whatsapp-agent/chatHistoryService");
        const history = await getRecentChatHistory(leadId, 20);
        await refreshConversationSummary({ tenantId, businessId, leadId, threadId, history });
      } catch (e) {
        console.error('[whatsapp-agent] summary refresh error (generic path):', e);
      }
    });

    return { success: true };
  }
);

// 2. Lead Follow Up Workflow (Distributed queue replacement for synchronous cron)
//
// STATUS: INERT — this cron's lead query below can never match a row against
// the current Lead schema, so it dispatches zero jobs every hour and
// processFollowUpJob never fires. Specifically:
//   - `status: { $nin: ['Converted', 'Lost'] }` — Lead.status is an enum of
//     ['active','inactive'] (see Lead.ts). No lead is ever 'Converted'/'Lost',
//     so this clause is always satisfied but selects nothing meaningful.
//   - `lastInteractionTime: { $lte: oneDayAgo }` — there is NO
//     `lastInteractionTime` field on the Lead schema. A missing field never
//     satisfies `$lte: <date>`, so the whole query returns [].
// It is left registered (app/api/inngest/route.ts) rather than deleted per the
// stabilization brief's "do not delete legacy systems" rule — it fails safe
// (sends nothing). The real, working generic follow-up path is
// dispatchWhatsappFollowUpJob (Day 1/3/7 CRM chain) further down.
//
// DO NOT "repair" this query to lifeCycleStage/lastActivityAt without first
// building it a real test — doing so would wake a follow-up sender that has
// been dormant and unexercised, bypassing the observability this brief exists
// to establish. Note also line ~470 below writes `lead.status = 'Lost'`, which
// is an invalid enum value and would throw if that branch were ever reached.
export const followUpCron = inngest.createFunction(
  { id: "follow-up-cron", triggers: [{ cron: "0 * * * *" }] }, // Runs every hour
  async ({ step }) => {
    // Step 1: Find leads, but don't send Twilio messages here. Just dispatch jobs.
    const events = await step.run("fetch-leads-for-followup", async () => {
      await dbConnect();
      const now = new Date();
      const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const activeLeads = await Lead.find({ status: { $nin: ['Converted', 'Lost'] }, lastInteractionTime: { $lte: oneDayAgo } });

      // One query for all completed follow-ups of these leads (was a
      // findOne per lead).
      const doneRows = await FollowUp.find(
        { leadId: { $in: activeLeads.map((l: any) => l._id) }, completed: true },
        { leadId: 1, reminderType: 1 }
      ).lean();
      const doneSet = new Set(doneRows.map((r: any) => `${r.leadId}|${r.reminderType}`));

      const eventsToDispatch = [];
      for (const lead of activeLeads) {
        const interactionDelta = now.getTime() - (lead.lastInteractionTime?.getTime() || lead.updatedAt.getTime());
        let reminderType = '';
        if (interactionDelta >= 7 * 24 * 60 * 60 * 1000) reminderType = 'Final Reconnect';
        else if (interactionDelta >= 3 * 24 * 60 * 60 * 1000) reminderType = '3-Day Check-in';
        else reminderType = '24h Reminder';

        if (!doneSet.has(`${lead._id}|${reminderType}`)) {
          eventsToDispatch.push({
            name: "scheduler/follow-up",
            data: { leadId: lead._id.toString(), reminderType }
          });
        }
      }
      return eventsToDispatch;
    });

    // Step 2: Dispatch individual, retryable jobs
    if (events.length > 0) {
      await step.sendEvent("dispatch-followup-jobs", events);
    }
    
    return { success: true, dispatched: events.length };
  }
);

export const processFollowUpJob = inngest.createFunction(
  { id: "process-followup-job", retries: 3, triggers: [{ event: "scheduler/follow-up" }] },
  async ({ event, step }) => {
    const { leadId, reminderType } = event.data;

    await dbConnect();
    const lead = await Lead.findById(leadId);
    if (!lead || lead.status === 'Converted' || lead.status === 'Lost') return { skipped: true };
    // Customer CRM leads (a business's own customers) are never messaged by
    // the platform — this legacy sender is for platform prospects only.
    // Any non-platform tenant is a customer lead — including legacy rows saved
    // before leads carried a businessId.
    if (lead.tenantId !== 'gmbboost-internal') return { skipped: true, reason: 'customer-crm-lead' };

    // P0 FIX — this legacy generic CRM follow-up cron (confirmed still
    // registered and running hourly — see followUpCron above, and
    // app/api/inngest/route.ts) had ZERO awareness of the newer ownership
    // model: no check on currentAgent, humanHandoff, nurtureStatus, or
    // currentStage anywhere in this function. A lead that the new system
    // considers HUMAN-owned or opted-out/do-not-contact could still be
    // messaged by this cron as long as it also matched the old
    // Lead.status/lastInteractionTime query above. Minimal guard added —
    // reuses the SAME shared definition every live agent now uses
    // (services/agentHandoff/isHumanOwned.ts), not a new/competing
    // ownership model, and does not otherwise touch this system's own
    // (separate, and separately imperfect — see its own status-enum
    // mismatch noted elsewhere) logic.
    const { isHumanOwned, isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
    if (isHumanOwned(lead) || isOptedOutOrDoNotContact(lead)) {
      return { skipped: true, reason: 'human-owned-or-opted-out' };
    }

    let messageBody = '';
    if (reminderType === '24h Reminder') messageBody = `Hi ${lead.name !== lead.phone ? lead.name : 'there'}, just checking in to see if you had any questions about our previous chat?`;
    else if (reminderType === '3-Day Check-in') messageBody = `Hi again. Let me know if you still need help sorting out your business needs! We're here when you're ready.`;
    else messageBody = `It's been a while, so I'll close out your request for now. If you ever need help again, just reply to this message!`;

    // Try to send first
    await step.run("send-followup-message", async () => {
      await sendOutboundMessage(lead.phone, messageBody, leadId);
    });

    // Only mark completed AFTER successful send (fixes the previous fatal flaw)
    await step.run("mark-completed", async () => {
      await FollowUp.create({ leadId, scheduledAt: new Date(), completed: true, reminderType });
      if (reminderType === 'Final Reconnect') {
        lead.status = 'Lost';
        await lead.save();
      }
      await Conversation.create({ leadId, sender: 'system', message: messageBody, aiGenerated: true, messageType: 'text' });
    });

    return { success: true };
  }
);

// 3. (Retired Oct 2026) bufferMonitorWorker filtered on Business.isActive, a
// field Business never had, so it never ran; reviving it would add a daily AI
// top-up on top of weeklyContentAutopilot, which already generates content
// for paid workspaces.

// 3b. Weekly content reminder — Sunday evening in-app nudge.
// Reminds ONLY businesses that don't have a full week of content scheduled for
// the upcoming 7 days, so users who are already stocked up aren't pestered.
// This is an in-app notification (the platform's supported channel), distinct
// from weeklyContentAutopilot, which generates content.
export const weeklyContentReminder = inngest.createFunction(
  { id: "weekly-content-reminder", triggers: [{ cron: "0 13 * * 0" }] }, // Sundays ~18:30 IST (evening)
  async ({ step }) => {
    const result = await step.run("remind-low-buffer-businesses", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      const { default: Business } = await import("@/models/Business");
      const { default: Post } = await import("@/models/Post");
      const { notifyBusinessUsers } = await import("@/services/notifications");
      const { POSTS_PER_WEEK } = await import("@/lib/contentConfig");

      const now = new Date();
      const weekAhead = new Date(now);
      weekAhead.setDate(now.getDate() + 7);

      // NB: use isDeleted (a real field) — the sibling crons filter on a
      // non-existent `isActive`, which is why they never match anything.
      // Only where Google confirmed access — no "plan your content" nag for a
      // profile we can't post to (lib/googleAccess.ts).
      const { googleAccessReadyFilter } = await import("@/lib/googleAccess");
      const businesses = await Business.find({ isDeleted: { $ne: true }, ...googleAccessReadyFilter() }).select('_id').lean();

      let reminded = 0;
      for (const b of businesses as any[]) {
        const scheduled = await Post.countDocuments({
          businessId: b._id,
          status: 'scheduled',
          scheduledDate: { $gte: now, $lte: weekAhead },
        });
        if (scheduled >= POSTS_PER_WEEK) continue; // fully stocked — don't nag

        await notifyBusinessUsers(b._id.toString(), {
          type: 'content_reminder',
          title: "Plan next week's content",
          body: scheduled === 0
            ? 'You have no posts scheduled for the upcoming week. Generate next week’s content to keep your Google profile active.'
            : `Only ${scheduled} of ${POSTS_PER_WEEK} posts are scheduled for the upcoming week — generate a few more to stay active.`,
          link: '/dashboard/content',
        });
        reminded++;
      }
      return { reminded, total: businesses.length };
    });

    return { success: true, ...result };
  }
);

// 3b. Weekly content autopilot — fully autonomous. Per-BUSINESS weekly
// cadence, not a fixed calendar day: the first batch of POSTS_PER_WEEK (4)
// GBP posts fires the moment a workspace has both an active subscription AND
// a connected Google Business Profile (see maybeStartContentAutopilot in
// lib/contentAutopilot.ts, called from activateBusinessPlan and
// finalizeGbpConnection — whichever of the two conditions completes second
// fires it immediately), then every 7 days from that same moment after —
// "next week, same day" per business, anchored to when THEY started, not a
// shared Monday. No approval step, no owner action: processContentJob writes
// them status:"scheduled" and publishScheduledPostsCron publishes them (live
// when GBP_LIVE_WRITES_ENABLED is on for the platform, mock-only otherwise —
// same gate as every other publish path). This is the autonomous counterpart
// to the manual "Generate Now" button (scheduler/manual-generate) and the
// low-buffer safety net inside processContentJob.
//
// This cron is the SAFETY NET + the recurring weekly engine, not the primary
// trigger for a brand-new business — that's the two event-hook call sites
// above. Running hourly (rather than weekly) means:
//  - a business the event hooks somehow missed (call threw, or both
//    conditions were already true before this feature shipped) is picked up
//    within the hour — Business.autopilotNextRunAt being unset is exactly
//    the same "not started yet" signal in both places;
//  - each business's actual weekly recurrence fires close to its real
//    anchor time, not just "sometime Monday."
export const weeklyContentAutopilot = inngest.createFunction(
  { id: "weekly-content-autopilot", triggers: [{ cron: "0 * * * *" }] }, // hourly
  async ({ step }) => {
    const businesses = await step.run("select-due-autopilot-businesses", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      const { default: Business } = await import("@/models/Business");
      const { AUTOPILOT_INTERVAL_MS } = await import("@/lib/contentAutopilot");

      const now = new Date();

      // Due = never anchored yet (a pre-existing business from before this
      // feature existed, or the event hooks missed it — both start now), OR
      // its scheduled weekly run has arrived. Needs keywords to generate
      // anything meaningful — a business missing them just keeps getting
      // picked up here every hour until the owner completes onboarding intake.
      const { planAccessWorkspaceFilter } = await import("@/lib/billing/entitlements");
      const { googleAccessReadyFilter } = await import("@/lib/googleAccess");
      const candidates = await Business.find({
        isDeleted: { $ne: true },
        // Signed in AND Google confirmed access (not checking / limited / blocked).
        ...googleAccessReadyFilter(),
        keywords: { $exists: true, $ne: [] },
        // Paid, or an authorized free trial within its window.
        $and: [
          planAccessWorkspaceFilter(now),
          { $or: [{ autopilotNextRunAt: { $exists: false } }, { autopilotNextRunAt: { $lte: now } }] },
        ],
      })
        .select("_id autopilotNextRunAt")
        .lean();

      const out: string[] = [];
      for (const b of candidates as any[]) {
        const prev: Date | undefined = b.autopilotNextRunAt;
        let next = new Date((prev ? prev.getTime() : now.getTime()) + AUTOPILOT_INTERVAL_MS);
        // A long-unqualified gap (subscription lapsed, GBP disconnected for a
        // while) can leave the +7d-from-last-scheduled-date still in the
        // past — resync to "7 days from now" instead of firing a burst of
        // catch-up batches back-to-back to close the gap.
        if (next <= now) next = new Date(now.getTime() + AUTOPILOT_INTERVAL_MS);

        // Atomic claim, matching the EXACT autopilotNextRunAt value just
        // read (unset vs. this precise timestamp) — so this can never race
        // with another concurrent pass of this same cron, or with
        // maybeStartContentAutopilot firing for the same business at the
        // same time, into a double dispatch.
        const claimed = await Business.findOneAndUpdate(
          { _id: b._id, autopilotNextRunAt: prev ?? { $exists: false } },
          { $set: { autopilotNextRunAt: next } }
        );
        if (claimed) out.push(b._id.toString());
      }
      return out;
    });

    if (businesses.length > 0) {
      await step.sendEvent(
        "dispatch-autopilot-generation",
        businesses.map((businessId) => ({
          name: "scheduler/generate" as const,
          data: { businessId, force: true, autopilot: true },
        }))
      );
    }

    return { success: true, dispatched: businesses.length };
  }
);

// 3b-bis. Billing activation safety net — catches a paid customer who got
// stuck locked because the Razorpay webhook was late/dropped/unreachable AND
// they weren't around to trigger the self-heal in GET /api/billing/status
// (checkout tab closed before the poll finished, never opened the dashboard
// again). Runs every 30 min; bounded to businesses that touched billing in
// the last 7 days so it never turns into an unbounded full-table scan of
// long-cancelled workspaces. Reuses the exact same reconcile function the
// status endpoint calls — this is purely a "nobody was there to ask" net.
// 3b-ter. WhatsApp payment-recovery reminders (services/billing/
// recoveryRemindersService.ts). Every step is claimed atomically in MongoDB
// before sending, so overlapping or repeated runs can't send twice. Off unless
// a super admin enabled reminders with an approved template.
export const billingRecoveryRemindersCron = inngest.createFunction(
  { id: "billing-recovery-reminders-cron", triggers: [{ cron: "*/30 * * * *" }] },
  async ({ step }) => {
    const summary = await step.run("send-due-reminders", async () => {
      const { runRecoveryReminderPass } = await import("@/services/billing/recoveryRemindersService");
      return runRecoveryReminderPass();
    });
    return { success: true, ...summary };
  }
);

// Day 0 right away (sent when a new failure opens its episode).
export const billingRecoveryProcess = inngest.createFunction(
  { id: "billing-recovery-process", triggers: [{ event: "billing/recovery.process" }] },
  async ({ event, step }) => {
    const summary = await step.run("send-due-reminder", async () => {
      const { runRecoveryReminderPass } = await import("@/services/billing/recoveryRemindersService");
      return runRecoveryReminderPass({ businessId: event.data.businessId });
    });
    return { success: true, ...summary };
  }
);

export const billingActivationReconcileCron = inngest.createFunction(
  // Every 30 min: the Razorpay webhook and the GET /api/billing/status self-heal
  // handle the normal path; this is only the "nobody was there" net.
  { id: "billing-activation-reconcile-cron", triggers: [{ cron: "*/30 * * * *" }] },
  async ({ step }) => {
    const result = await step.run("reconcile-stuck-subscriptions", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      const { default: Business } = await import("@/models/Business");
      const { reconcileWorkspaceSubscription } = await import("@/lib/billing/razorpayReconcile");

      const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);
      const candidates = await Business.find({
        $or: [
          {
            razorpaySubscriptionId: { $exists: true, $ne: null },
            subscriptionStatus: { $ne: "active" },
            updatedAt: { $gte: sevenDaysAgo },
          },
          // Free trials whose first charge is due — usually untouched for months.
          { subscriptionStatus: "trial_active", trialEndsAt: { $lte: new Date(), $gte: sevenDaysAgo } },
        ],
      })
        .select("_id")
        .limit(200)
        .lean();

      let activated = 0;
      for (const b of candidates as any[]) {
        try {
          const r = await reconcileWorkspaceSubscription(b._id.toString());
          if (r.activated) activated++;
        } catch (err: any) {
          console.error(`[billing-activation-reconcile-cron] failed for business ${b._id}:`, err?.message);
        }
      }
      return { checked: candidates.length, activated };
    });

    return { success: true, ...result };
  }
);

// 3c. Subscription expiry — daily enforce-the-cutoff + countdown reminders.
// After a customer cancels, they keep access until the paid period ends (no
// refund). This cron: (a) LOCKS workspaces whose paid period has ended if the
// Razorpay webhook didn't already (safety net), and (b) sends in-app reminders
// at 10 / 5 / 3 / 2 / 1 days before the end.
export const subscriptionExpiryWorker = inngest.createFunction(
  { id: "subscription-expiry-worker", triggers: [{ cron: "0 6 * * *" }] }, // daily ~11:30 IST
  async ({ step }) => {
    const result = await step.run("enforce-and-remind", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      const { default: Business } = await import("@/models/Business");
      const { notifyBusinessUsers } = await import("@/services/notifications");
      const { cancelBusinessPlan } = await import("@/lib/billing/applyEntitlements");

      const now = new Date();
      const DAY = 86_400_000;
      const REMIND_AT = [10, 5, 3, 2, 1];

      const businesses = await Business.find({
        subscriptionCancelAtPeriodEnd: true,
        subscriptionCurrentPeriodEnd: { $exists: true, $ne: null },
      })
        .select("_id name subscriptionCurrentPeriodEnd subscriptionRemindersSent")
        .lean();

      let expired = 0;
      let reminded = 0;

      for (const b of businesses as any[]) {
        const end = new Date(b.subscriptionCurrentPeriodEnd);

        // Period ended → lock the workspace now (in case the webhook missed it).
        if (end.getTime() <= now.getTime()) {
          await cancelBusinessPlan(b._id.toString());
          expired++;
          continue;
        }

        const daysLeft = Math.ceil((end.getTime() - now.getTime()) / DAY);
        const sent: number[] = b.subscriptionRemindersSent || [];
        // Thresholds now crossed but not yet notified.
        const due = REMIND_AT.filter((t) => daysLeft <= t && !sent.includes(t));
        if (due.length === 0) continue;

        await notifyBusinessUsers(b._id.toString(), {
          type: "subscription_expiry",
          title: `Your subscription ends in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`,
          body:
            `Access to ${b.name} ends on ` +
            `${end.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}. ` +
            `Renew to keep everything unlocked — no data is lost.`,
          link: "/dashboard/billing",
        });
        // Mark every crossed threshold sent so a late cancel doesn't backfill spam.
        await Business.updateOne(
          { _id: b._id },
          { $addToSet: { subscriptionRemindersSent: { $each: due } } }
        );
        reminded++;
      }

      return { checked: businesses.length, expired, reminded };
    });

    // Free trials past their end date. A cancelled trial ends at trialEndsAt
    // (no charge — Razorpay subscription already cancelled). A trial whose
    // first charge was not confirmed within the processing window is asked
    // about again (self-heal, same rules as the webhook): a CONFIRMED failure
    // (pending/halted) or cancellation is applied there. Anything Razorpay has
    // not confirmed — including Razorpay being unreachable — is never assumed
    // to be a success or a failure: it is re-checked every run and flagged once
    // for review. Access already closed at the end of the processing window
    // (lib/billing/entitlements.ts), so waiting grants nothing.
    const trials = await step.run("finish-trials", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      const { default: Business } = await import("@/models/Business");
      const { cancelBusinessPlan, endUserPlanUnlessOtherWorkspacePaid } = await import("@/lib/billing/applyEntitlements");
      const { reconcileWorkspaceSubscription } = await import("@/lib/billing/razorpayReconcile");
      const { TRIAL_CHARGE_PROCESSING_MS } = await import("@/lib/billing/billingPolicy");
      const { flagUnconfirmedTrialCharge } = await import("@/services/billing/trialChargeVerification");

      const now = Date.now();
      const due = await Business.find({ subscriptionStatus: "trial_active", trialEndsAt: { $lte: new Date(now) } })
        .select("_id userId trialEndsAt trialCancelledAt")
        .limit(500)
        .lean();

      let ended = 0;
      let unconfirmed = 0;
      for (const b of due as any[]) {
        const id = b._id.toString();
        if (b.trialCancelledAt) {
          // An unpaid (cancelled) trial reached its end: one "trial ended"
          // WhatsApp instead of the generic "subscription cancelled" one —
          // re-checked inside (not extended, nothing paid), claimed once.
          await cancelBusinessPlan(id, { trialEnded: true });
          if (b.userId) await endUserPlanUnlessOtherWorkspacePaid(b.userId.toString(), id);
          const { syncLeadTrial } = await import("@/services/billing/leadTrialSync");
          await syncLeadTrial(b.userId ? b.userId.toString() : null, id, { kind: "ended" });
          // Credit the owner was holding opens free months now — then no "trial ended" notice.
          const { openFreeMonthsFromHeldCredit } = await import("@/services/referrals/freeMonths");
          const opened = await openFreeMonthsFromHeldCredit(id);
          if (!opened?.ok) {
            const { sendTrialExpiredNotice } = await import("@/services/billing/billingWhatsApp");
            await sendTrialExpiredNotice(id);
          }
          ended++;
          continue;
        }
        if (new Date(b.trialEndsAt).getTime() + TRIAL_CHARGE_PROCESSING_MS > now) continue;
        const check = await reconcileWorkspaceSubscription(id, { force: true }).catch((err: any) => ({
          attempted: true, activated: false, reason: `reconcile threw: ${err?.message ?? err}`,
        }));
        const fresh: any = await Business.findById(id).select("subscriptionStatus trialCancelledAt").lean();
        // A confirmed outcome was applied (paid / past due / cancelled trial).
        if (fresh?.subscriptionStatus !== "trial_active" || fresh?.trialCancelledAt) continue;
        await flagUnconfirmedTrialCharge(id, b.userId?.toString() ?? null, check);
        unconfirmed++;
      }
      return { due: due.length, ended, unconfirmed };
    });

    // One WhatsApp reminder TRIAL_REMINDER_DAYS (3) before an active, unpaid
    // trial ends — this same daily run, re-checked per workspace before sending.
    const trialReminders = await step.run("trial-ending-reminders", async () => {
      const { runTrialEndingReminders } = await import("@/services/billing/billingWhatsApp");
      return runTrialEndingReminders();
    });

    return { success: true, ...result, trials, trialReminders };
  }
);

export const manualContentGenerate = inngest.createFunction(
  { id: "manual-content-generate", triggers: [{ event: "scheduler/manual-generate" }] },
  async ({ event, step }) => {
    // Allows the UI to explicitly request generation
    await step.sendEvent("dispatch-manual-generation", {
      name: "scheduler/generate",
      data: event.data
    });
    return { success: true };
  }
);

export const processContentJob = inngest.createFunction(
  { id: "process-content-job", retries: 3, triggers: [{ event: "scheduler/generate" }] },
  async ({ event, step }) => {
    const { businessId, force } = event.data;
    // Weekly-autopilot runs space posts every OTHER day (Mon → Wed → Fri → …);
    // the manual "Generate" button keeps the original consecutive-day cadence.
    const daySpacing: number = event.data.autopilot ? 2 : 1;

    await dbConnect();
    const business = await Business.findById(businessId);
    if (!business) return { skipped: true };
    // No AI posts or images for a profile Google hasn't confirmed we can post to.
    const { hasGoogleAccess } = await import("@/lib/googleAccess");
    if (!hasGoogleAccess(business as any)) {
      return { skipped: true, reason: `Google access not confirmed (${(business as any).googleAccess?.state ?? "not connected"})` };
    }

    const MIN_SCHEDULED_POSTS = 7;
    const today = new Date();

    const futurePosts = await step.run("fetch-future-posts", async () => {
      const { default: Post } = await import("@/models/Post");
      return await Post.find({
        businessId: business._id,
        scheduledDate: { $gt: today },
        status: "scheduled"
      }).sort({ scheduledDate: 1 }).lean();
    });

    if (!force && futurePosts.length >= MIN_SCHEDULED_POSTS) {
      return { success: true, message: "Buffer Healthy" };
    }

    // Alert Admin if buffer is low during cron check
    if (!force && futurePosts.length < 4) {
      await step.run("alert-admin-low-buffer", async () => {
        console.error(`⚠️ Marketing Alert: buffer for ${business.name} is running critically low (${futurePosts.length} posts remaining). Generating new content now.`);
      });
    }

    try {
      // Guard: a real business created through onboarding always has organizationId.
      // If it's missing, that's a data bug — log and skip rather than using a fake tenant.
      const tenantId = business.organizationId?.toString();
      if (!tenantId) {
        console.error(
          `[processContentJob] Skipping businessId=${business._id} — missing organizationId. ` +
          `This business was not created through the onboarding flow.`
        );
        return { skipped: true, reason: 'missing organizationId' };
      }

      // ADDITIVE (Sep 2026) — maxPostsPerMonth was configurable in the admin
      // UI and shown to customers as a real cap, but nothing ever enforced
      // or counted it (checkUsageLimit/incrementUsage were only ever called
      // with 'audits'/'aiGenerations'). Checked here (this Post.create loop
      // is the one place both autopilot and the manual "Generate Now"/
      // "Generate extra batch now" button funnel through) against a full
      // batch (POSTS_PER_WEEK) so a business only just under its cap isn't
      // let through to generate a batch it can't fully use.
      const { checkUsageLimit, incrementUsage } = await import("@/lib/featureGating");
      const { POSTS_PER_WEEK } = await import("@/lib/contentConfig");
      if (business.userId) {
        const usage = await step.run("check-post-quota", () =>
          checkUsageLimit(business.userId!.toString(), business._id.toString(), 'posts', POSTS_PER_WEEK)
        );
        if (!usage.allowed) {
          return { skipped: true, reason: 'posts-per-month limit reached' };
        }
      }

      const batch = await step.run(`generate-and-save-buffer`, async () => {
        // Sep 2026 — the weekly engine: SEO-plan slots, verified facts only,
        // evidence gate with one regeneration, safe DRAFT fallback, customer
        // photos / customer-branded images, and per-slot idempotency
        // (unique businessId + batchKey + slot). Still POSTS_PER_WEEK posts.
        const { generateWeeklyBatch } = await import("@/services/content/weeklyBatch");
        const { contentWeekKey } = await import("@/services/content/plan");
        const lastFuture = futurePosts.length > 0
          ? new Date(futurePosts[futurePosts.length - 1].scheduledDate || new Date())
          : new Date();
        const firstDate = new Date(lastFuture.getTime() + daySpacing * 86_400_000);
        // Autopilot / buffer top-up = one batch per week (a duplicate dispatch
        // or retry fills only missing slots). An explicit "Generate" click is
        // its own batch, keyed by the event so a step retry never duplicates it.
        const batchKey = event.data.autopilot || !force
          ? contentWeekKey(new Date())
          : `manual-${(event as any).id || Date.now()}`;
        const result = await generateWeeklyBatch({
          business: business.toObject(),
          tenantId,
          firstDate,
          daySpacing,
          batchKey,
          generatedVia: force && !event.data.autopilot ? 'manual' : 'cron',
        });

        await AutomationLog.create({
          tenantId,
          businessId: business._id.toString(),
          type: 'ai_generation',
          workflow: 'content-scheduler',
          action: 'generate_post_batch',
          status: 'success',
        });
        return result;
      });
      const createdScheduled = batch.created
        .filter((p) => p.status === 'scheduled')
        .map((p) => ({ postId: p.postId, scheduledDate: p.scheduledDate }));
      const createdDrafts = batch.created.filter((p) => p.status === 'draft').length;

      if (createdDrafts > 0) {
        await step.run("notify-drafts-need-review", async () => {
          const { notifyBusinessUsers } = await import("@/services/notifications");
          await notifyBusinessUsers(business._id.toString(), {
            type: "content_draft",
            title: `${createdDrafts} post${createdDrafts === 1 ? '' : 's'} saved as draft for your review`,
            body: "These posts did not pass our fact check (or AI was unavailable), so a safe version was saved as a draft instead of being scheduled. Review and approve them in Content.",
            link: "/dashboard/content?tab=schedule",
          });
        });
      }

      if (batch.created.length > 0) {
        await step.run("increment-post-usage", () => incrementUsage(business._id, 'posts', batch.created.length));
      }
      if (createdScheduled.length > 0) {

        await step.sendEvent(
          "dispatch-buffer-scheduled-posts",
          createdScheduled.map((p) => ({
            name: "scheduler/post-scheduled" as const,
            data: p,
          }))
        );

        // Owner WhatsApp — queued to the daily digest.
        await step.run("owner-whatsapp-digest", async () => {
          const { notifyOwner } = await import("@/services/ownerNotify");
          await notifyOwner(business._id.toString(), {
            event: 'content_batch_generated',
            text: `${createdScheduled.length} new Google Business Profile ${createdScheduled.length === 1 ? 'post' : 'posts'} generated and scheduled`,
            count: createdScheduled.length,
          });
        });
      }
    } catch (error: any) {
      await step.run("alert-admin-generation-failed", async () => {
        console.error(`❌ Marketing Alert: failed to generate content for ${business.name}.`);

        const tenantIdForLog = business.organizationId?.toString() ?? business._id.toString();
        await AutomationLog.create({
          tenantId: tenantIdForLog,
          businessId: business._id.toString(),
          type: 'ai_generation',
          workflow: 'content-scheduler',
          action: 'generate_post_batch',
          status: 'failed',
          error: error.message
        });
      });
      throw error;
    }

    return { success: true };
  }
);

// Weekly offer (Sep 2026) — the owner's YES answer becomes this week's slot-4
// post (or one extra offer post when slot 4 already went out). Idempotent via
// WeeklyOffer.postId; see services/content/weeklyBatch.ts applyWeeklyOffer.
export const applyWeeklyOfferJob = inngest.createFunction(
  { id: "apply-weekly-offer", retries: 2, triggers: [{ event: "content/weekly-offer.answered" }] },
  async ({ event, step }) => {
    const result = await step.run("apply-offer", async () => {
      const { applyWeeklyOffer } = await import("@/services/content/weeklyBatch");
      return await applyWeeklyOffer({ businessId: event.data.businessId, weekKey: event.data.weekKey });
    });
    if (result.applied === "created" && result.postId) {
      const post = await step.run("load-offer-post", async () => {
        await dbConnect();
        const { default: Post } = await import("@/models/Post");
        const p: any = await Post.findById(result.postId).select("status scheduledDate").lean();
        return p ? { status: p.status as string, scheduledDate: new Date(p.scheduledDate).toISOString() } : null;
      });
      await step.run("count-offer-post", async () => {
        const { incrementUsage } = await import("@/lib/featureGating");
        await incrementUsage(event.data.businessId, "posts", 1);
      });
      if (post?.status === "scheduled") {
        await step.sendEvent("schedule-offer-post", { name: "scheduler/post-scheduled", data: { postId: result.postId, scheduledDate: post.scheduledDate } });
      }
    }
    return result;
  }
);

// 4. AI Review Campaigns (Module 9) — WhatsApp-only review requests with
// owner-configurable reminder delays, editable message templates, group
// targeting, business-hours sending, and stop-on-review.

// Free-text copy (lib/reviewRequestFlow.ts) — used only when the approved
// utility template is not configured; that template's copy is fixed.
const DEFAULT_REMINDER_1 = REVIEW_REMINDER_1_DEFAULT;
const DEFAULT_REMINDER_2 = REVIEW_REMINDER_2_DEFAULT;

interface TemplateVars { name: string; service: string; business: string; link: string; }

function fillTemplate(tpl: string, vars: TemplateVars): string {
  let msg = tpl
    .replace(/\{\{\s*name\s*\}\}/gi, vars.name)
    .replace(/\{\{\s*service\s*\}\}/gi, vars.service)
    .replace(/\{\{\s*business\s*\}\}/gi, vars.business)
    .replace(/\{\{\s*link\s*\}\}/gi, vars.link);
  // The review link must always reach the customer, even if the owner's
  // template forgot the {{link}} placeholder.
  if (!msg.includes(vars.link)) msg += `\n${vars.link}`;
  return msg;
}

/**
 * Sends a review-campaign message as free text, but falls back to the
 * approved growwmatics_review_request Content Template (fixed copy, but a
 * real "Leave Review" button) when Twilio rejects the free-text send for
 * being outside the 24h session window — which every cold review request is,
 * by definition, the first time it's sent. Only usable when the business is
 * on GrowwMatics' shared Twilio number and has a Google Place ID on file;
 * otherwise the original failure is returned untouched — the owner's custom
 * message stays the primary send, this is a last-resort recovery, not a
 * replacement for it.
 *
 * Calls the Twilio client directly rather than the provider-agnostic
 * sendOutboundMessage() so this more relevant template wins over the
 * generic growwmatics_notification fallback that wrapper applies to every
 * other flow (see src/services/whatsapp/send.ts). If review campaigns ever
 * need to run over Meta instead of Twilio, this needs revisiting.
 */
async function sendReviewRequest(...args: Parameters<typeof sendReviewRequestToCustomer>): ReturnType<typeof sendReviewRequestToCustomer> {
  // A workspace asking its own customer for a review: not one of our chats,
  // so it stays out of the Super Admin WhatsApp Inbox.
  const { withWhatsAppSendContext } = await import('@/services/inbox/whatsappLog');
  return withWhatsAppSendContext({ exclude: 'review-request' }, () => sendReviewRequestToCustomer(...args));
}

async function sendReviewRequestToCustomer(
  phone: string,
  freeTextMsg: string,
  businessId: string,
  vars: { name: string; business: string; placeId: string; token?: string }
): Promise<{ success: boolean; error?: string; errorCode?: string; sid?: string; templateSid?: string; templateKind?: 'utility' | 'legacy' | 'free_text' }> {
  // ADDITIVE (Sep 2026) — maxWhatsAppMessagesPerDay was configurable in the
  // admin UI and shown to customers as a real cap, but nothing ever enforced
  // or counted it. Checked/incremented here since every review-campaign
  // send (initial + both reminders) funnels through this one function —
  // see the matching comment on the 'whatsappMessages' case in
  // lib/featureGating.ts for why this is bucketed by day, not month.
  const { checkUsageLimit, incrementUsage } = await import('@/lib/featureGating');
  const { default: BusinessModel } = await import('@/models/Business');
  const business = await BusinessModel.findById(businessId).select('userId').lean() as any;
  if (business?.userId) {
    const usage = await checkUsageLimit(business.userId.toString(), businessId, 'whatsappMessages');
    if (!usage.allowed) {
      return { success: false, error: usage.reason || 'Daily WhatsApp message limit reached.' };
    }
  }

  // Meta first when review requests are switched to Meta (services/whatsapp/metaReview.ts).
  // Any refusal from Meta falls through to the unchanged Twilio path below.
  const { reviewWhatsAppProvider, sendReviewRequestViaMeta } = await import('@/services/whatsapp/metaReview');
  if (reviewWhatsAppProvider() === 'meta' && vars.token) {
    const viaMeta = await sendReviewRequestViaMeta(phone, { name: vars.name, business: vars.business, token: vars.token });
    if (viaMeta.success) {
      if (business?.userId) await incrementUsage(businessId, 'whatsappMessages');
      return { success: true, sid: viaMeta.sid, templateSid: viaMeta.templateSid, templateKind: 'utility' };
    }
    console.warn(`[reviewCampaign] Meta refused the review request (${viaMeta.errorCode || 'no code'}: ${viaMeta.error}) — sending through Twilio`);
  }

  const { sendOutboundMessage: sendViaTwilio, sendTemplateMessage } = await import('@/services/twilio/client');
  const { WA_TEMPLATES } = await import('@/lib/whatsappTemplates');

  const primary = choosePrimaryReviewSend({
    utilitySid: WA_TEMPLATES.reviewRequestUtility,
    token: vars.token || '',
    customerName: vars.name,
    businessName: vars.business,
  });

  if (primary.mode === 'utility') {
    const sent = await sendTemplateMessage(phone, primary.contentSid, primary.variables, businessId);
    if (sent.success && business?.userId) await incrementUsage(businessId, 'whatsappMessages');
    return {
      ...sent,
      templateSid: primary.contentSid,
      templateKind: 'utility',
    };
  }

  const result = await sendViaTwilio(phone, freeTextMsg, undefined, businessId);
  if (result.success) {
    if (business?.userId) await incrementUsage(businessId, 'whatsappMessages');
    return { ...result, templateKind: 'free_text' };
  }

  if (result.outsideWindow && result.isPlatformDefault) {
    const fallback = chooseReviewTemplateRetry({
      errorCode: '63016',
      alreadyTemplate: false,
      utilitySid: WA_TEMPLATES.reviewRequestUtility,
      legacySid: WA_TEMPLATES.reviewRequest,
      token: vars.token || '',
      placeId: vars.placeId,
      customerName: vars.name,
      businessName: vars.business,
    });
    if (fallback.mode !== 'none') {
      const retry = await sendTemplateMessage(phone, fallback.contentSid, fallback.variables, businessId);
      if (retry.success) {
        if (business?.userId) await incrementUsage(businessId, 'whatsappMessages');
        return { ...retry, templateSid: fallback.contentSid, templateKind: fallback.mode };
      }
      return {
        success: false,
        error: `${result.error} (review-template fallback also failed: ${retry.error})`,
        errorCode: retry.errorCode || result.errorCode,
        templateSid: fallback.contentSid,
        templateKind: fallback.mode,
      };
    }
  }

  return { ...result, templateKind: 'free_text' };
}

// ISO date of the next moment inside the business-hours window, or null if
// already inside it. The hours are Asia/Kolkata — never the server's own
// timezone (the droplet runs in UTC).
function nextBizHourDate(startHour: number, endHour: number): string | null {
  return nextIstBusinessHourStart(new Date(), startHour, endHour)?.toISOString() ?? null;
}

// Review campaigns at the daily WhatsApp pace: every day at 10:00 IST start
// the new requests today's limit allows, after reserving room for reminders
// due today (services/reviews/campaignQueue.ts). Launching starts day one.
export const reviewCampaignQueueCron = inngest.createFunction(
  { id: "review-campaign-queue-cron", triggers: [{ cron: "30 4 * * *" }] },
  async ({ step }) => {
    const result = await step.run("dispatch-due-campaign-requests", async () => {
      const { dispatchAllCampaignQueues } = await import("@/services/reviews/campaignQueue");
      return dispatchAllCampaignQueues();
    });
    return { success: true, ...result };
  }
);

export const processReviewCampaign = inngest.createFunction(
  { id: "process-review-campaign", retries: 3, triggers: [{ event: "campaigns/review.request.start" }] },
  async ({ event, step }) => {
    const { customerId, businessId, tenantId, campaignId } = event.data;

    await dbConnect();

    // 1. Read the persisted Super Admin policy once, when this run starts.
    //    Inngest memoizes this step. A run that already passed it keeps the
    //    delays it loaded. Saving a new policy does not rewrite that run or
    //    existing ReviewRequest documents. Campaign message text may still be
    //    used; campaign delays are not.
    const config = await step.run("load-config", async () => {
      const policy = await loadReviewFollowUpPolicy();
      if (!campaignId) return resolveReviewFollowUpSettingsWithGlobal(null, policy);
      const campaign: any = await Campaign.findById(campaignId).lean();
      return resolveReviewFollowUpSettingsWithGlobal(campaign, policy);
    });

    // 2. Fetch customer + business name; WhatsApp-only so a phone is required
    const target = await step.run("fetch-customer", async () => {
      const customer: any = await Customer.findById(customerId).lean();
      const business: any = await Business.findById(businessId).select('name placeId').lean();
      const { isWhatsAppSuppressed } = await import("@/services/messaging/inboundOptOut");
      // A number that replied STOP to this business stays suppressed even if the customer was re-added.
      const suppressed = !!customer && await isWhatsAppSuppressed(businessId, customer.phone);
      return { customer, suppressed, businessName: business?.name || 'our business', placeId: business?.placeId || '' };
    });

    const { customer, suppressed, businessName, placeId } = target as any;
    const markQueue = (sent: boolean, reason?: string) => step.run(`mark-campaign-queue-${sent ? 'sent' : 'not-sent'}`, async () => {
      const { markQueueItem } = await import("@/services/reviews/campaignQueue");
      await markQueueItem(campaignId, customerId, { sent, reason });
    });
    if (!customer || customer.optedOut || suppressed) { await markQueue(false, 'Customer opted out or not found'); return { skipped: true, reason: 'Customer opted out or not found' }; }
    if (!customer.phone) { await markQueue(false, 'No phone number'); return { skipped: true, reason: 'Customer has no phone number (WhatsApp required)' }; }

    // 3. Create the request log first so the tracking link exists
    const reviewRequest = await step.run("create-request-log", async () => {
      const req = await ReviewRequest.create({
        tenantId,
        businessId,
        customerId,
        channel: 'whatsapp',
        message: 'pending generation',
        status: 'Pending',
        token: generateReviewRequestToken(),
        ...(campaignId && { campaignId })
      });
      return req.toObject();
    });

    const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || 'http://localhost:3000';
    const trackLink = `${baseUrl}/api/campaigns/track/${reviewRequest._id}`;
    const templateVars: TemplateVars = {
      name: greetingName(customer.name),
      service: customer.service || 'visit',
      business: businessName,
      link: trackLink,
    };

    // 4. Build the initial message: the owner's edited template wins;
    //    otherwise fall back to AI generation per customer.
    const initialMessage = await step.run("build-initial-message", async () => {
      let msg = '';
      if (config.initialMessage.trim()) {
        msg = fillTemplate(config.initialMessage, templateVars);
      } else {
        try {
          const groq = createAiClient();
          const prompt = `You are a customer success assistant. Write a short, warm, 2-sentence WhatsApp review request for ${templateVars.name} from ${businessName}. Mention they recently got ${templateVars.service}. Ask them to leave a review using this link: ${trackLink}. Include: Reply STOP to opt-out.`;
          const response = await groq.chat.completions.create({
            messages: [{ role: 'system', content: prompt }],
            model: GROQ_MODEL,
            temperature: 0.7,
            max_tokens: 250,
          });
          msg = response.choices[0]?.message?.content?.trim() || '';
        } catch (e) {
          msg = '';
        }
        if (!msg) msg = fillTemplate(REVIEW_REQUEST_INITIAL_DEFAULT, templateVars);
        if (!msg.includes(trackLink)) msg += `\n${trackLink}`;
      }
      await ReviewRequest.findByIdAndUpdate(reviewRequest._id, { message: msg });
      return msg;
    });

    // 5. Respect the owner's business-hours window for the initial send
    if (config.sendOnlyBizHours) {
      const wakeAt = await step.run("compute-initial-send-time", async () =>
        nextBizHourDate(config.bizHoursStart, config.bizHoursEnd));
      if (wakeAt) await step.sleepUntil("wait-biz-hours-initial", wakeAt);
    }

    // 6. Send the initial WhatsApp message. On a Twilio rejection the request
    //    is marked Failed (never "Sent") and the reminder sequence is skipped.
    const initialSend = await step.run("send-initial-message", async () => {
      // The customer was read before any business-hours wait: a STOP received
      // since then (or a stopped request) cancels the first message too.
      const [fresh, current] = await Promise.all([
        Customer.findById(customerId).select('optedOut phone').lean() as Promise<any>,
        ReviewRequest.findById(reviewRequest._id).select('automationStatus').lean() as Promise<any>,
      ]);
      const { isWhatsAppSuppressed } = await import("@/services/messaging/inboundOptOut");
      if (!fresh || fresh.optedOut || current?.automationStatus === 'Stopped' || await isWhatsAppSuppressed(businessId, fresh.phone)) {
        await ReviewRequest.findByIdAndUpdate(reviewRequest._id, { status: 'Cancelled', automationStatus: 'Stopped' });
        return { sent: false, error: 'Customer opted out before the first message' };
      }
      const result = await sendReviewRequest(customer.phone, initialMessage, businessId, {
        name: templateVars.name, business: businessName, placeId, token: reviewRequest.token,
      });

      if (!result.success) {
        const failure = syncFailureFields(result.errorCode, result.error, new Date());
        await ReviewRequest.findByIdAndUpdate(reviewRequest._id, {
          ...failure,
          ...(result.templateSid ? { templateSid: result.templateSid } : {}),
          $push: {
            messageHistory: {
              sid: result.sid,
              templateSid: result.templateSid,
              templateKind: result.templateKind,
              stage: 'initial',
              status: 'Failed',
              errorCode: failure.errorCode,
              errorMessage: failure.errorMessage,
              failedAt: failure.failedAt,
            },
            ...(result.sid ? { messageSids: result.sid } : {}),
          },
        });
        await Customer.findByIdAndUpdate(customerId, { reviewStatus: 'Failed' });
        return { sent: false, error: result.error };
      }

      await ReviewRequest.findByIdAndUpdate(reviewRequest._id, {
        status: 'Sent',
        sentAt: new Date(),
        followUpStage: 0,
        lastMessageSid: result.sid,
        ...(result.templateSid ? { templateSid: result.templateSid } : {}),
        $push: {
          ...(result.sid ? { messageSids: result.sid } : {}),
          messageHistory: {
            sid: result.sid,
            templateSid: result.templateSid,
            templateKind: result.templateKind,
            stage: 'initial',
            sentAt: new Date(),
            status: 'Sent',
          },
        },
      });
      await Customer.findByIdAndUpdate(customerId, {
        reviewStatus: 'Requested',
        lastMessageAt: new Date(),
        $inc: { totalMessagesSent: 1 }
      });
      if (campaignId) {
        await Campaign.findByIdAndUpdate(campaignId, { $inc: { delivered: 1 } });
      }
      return { sent: true, error: undefined as string | undefined };
    });

    // Campaign queue: this customer's first message is done (or not).
    await markQueue(initialSend.sent, initialSend.sent ? undefined : String(initialSend.error || 'WhatsApp send failed'));
    if (!initialSend.sent) {
      return { success: false, reason: `WhatsApp send failed: ${initialSend.error}` };
    }

    // Follow-up gate. A click is not a review; it stops the sequence only
    // while the Super Admin "stop after a click" setting is on (read fresh
    // here, default on). reviewReceived is not a verified Google signal, so
    // it is not consulted. The sleep duration stays the one captured in
    // load-config. This check only decides whether that already-scheduled
    // follow-up may still send.
    // Why the last check said no — a full day (DAILY_LIMIT) is retried the next day.
    let lastFollowUpCode = '';
    const followUpStillEligible = async (stage: 1 | 2) => {
      lastFollowUpCode = '';
      const [policy, req, cust, business] = await Promise.all([
        loadReviewFollowUpPolicy(),
        ReviewRequest.findById(reviewRequest._id).select('status automationStatus followUpStage messageHistory businessId token clicked clickedAt').lean() as Promise<any>,
        Customer.findById(customerId).select('optedOut phone businessId').lean() as Promise<any>,
        Business.findById(businessId).select('placeId').lean() as Promise<{ placeId?: string } | null>,
      ]);
      const gate = await evaluateReviewSendEligibility({
        source: 'manual',
        businessId,
        customer: {
          _id: customerId,
          optedOut: !!cust?.optedOut,
          phone: cust?.phone,
        },
      });
      const stageName = stage === 1 ? 'reminder1' : 'reminder2';
      const alreadySent = Array.isArray(req?.messageHistory)
        && req.messageHistory.some((entry: { stage?: string; status?: string }) => entry.stage === stageName && entry.status === 'Sent');
      const requestOpen = !!req
        && req.status !== 'Failed'
        && req.status !== 'Cancelled'
        && req.automationStatus !== 'Stopped';
      const businessMatches = !!cust && String(cust.businessId) === String(req?.businessId || reviewRequest.businessId);
      if (campaignId) {
        const camp: any = await Campaign.findById(campaignId).select('status').lean();
        if (camp && camp.status !== 'ACTIVE') return false;
      }
      // With the utility template configured every stage sends the same
      // approved copy (sendReviewRequest). A customer gets it at most twice —
      // the first request and one reminder — never a third identical message.
      const { WA_TEMPLATES } = await import('@/lib/whatsappTemplates');
      // The Twilio and Meta review templates carry the same text, so they count together.
      const { reviewUtilityTemplateRefs } = await import('@/services/whatsapp/metaReview');
      const nextTemplateSids = req?.token ? reviewUtilityTemplateRefs(WA_TEMPLATES.reviewRequestUtility) : [];
      if (identicalReviewTemplateCapReached(req?.messageHistory, nextTemplateSids)) {
        console.log(`[reviewCampaign] reminder ${stage} skipped for request ${reviewRequest._id}: same template already sent twice`);
        return false;
      }
      const decision = decideFollowUpEligibility({
        stage,
        policy,
        customerExists: !!cust,
        hasPhone: !!cust?.phone,
        // The gate also sees the persistent STOP suppression (lib/reviewSendEligibility.ts).
        optedOut: !!cust?.optedOut || gate.code === 'OPTED_OUT',
        hasPlaceId: !!business?.placeId,
        businessMatches,
        dailyLimitReached: gate.code === 'DAILY_LIMIT',
        dailyLimitMessage: gate.message,
        requestOpen,
        followUpStage: req?.followUpStage ?? 0,
        alreadySentThisStage: alreadySent,
        clicked: !!(req?.clicked || req?.clickedAt),
      });
      if (decision.code === 'CLICKED') {
        console.log(`[reviewCampaign] reminder ${stage} skipped for request ${reviewRequest._id}: review link already clicked`);
      }
      lastFollowUpCode = decision.code;
      return decision.send;
    };
    // A reminder meeting a day whose WhatsApp limit is used up waits for the
    // next day (up to REMINDER_DEFER_DAYS) instead of being dropped — the
    // campaign queue reserves room for it (services/reviews/campaignQueue.ts).
    const reminderWithDayRetry = async (stage: 1 | 2): Promise<boolean> => {
      const { REMINDER_DEFER_DAYS } = await import("@/services/reviews/campaignQueue");
      for (let attempt = 0; attempt <= REMINDER_DEFER_DAYS; attempt++) {
        const check = await step.run(attempt === 0 ? `check-status-${stage}` : `check-status-${stage}-day-${attempt}`, async () => {
          const send = await followUpStillEligible(stage);
          return { send, code: lastFollowUpCode };
        });
        if (check.send) return true;
        if (check.code !== 'DAILY_LIMIT' || attempt === REMINDER_DEFER_DAYS) return false;
        const tomorrow = await step.run(`next-day-${stage}-${attempt}`, async () => {
          const d = new Date();
          // 04:30 UTC = 10:00 IST, after the daily counter resets.
          return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 4, 30)).toISOString();
        });
        console.log(`[reviewCampaign] reminder ${stage} for request ${reviewRequest._id} waits for tomorrow — today's WhatsApp limit is used`);
        await step.sleepUntil(`wait-limit-${stage}-${attempt}`, tomorrow);
      }
      return false;
    };

    const claimFollowUp = async (stageName: 'reminder1' | 'reminder2', targetStage: number) => {
      return ReviewRequest.findOneAndUpdate(
        {
          _id: reviewRequest._id,
          followUpStage: { $lt: targetStage },
          messageHistory: { $not: { $elemMatch: { stage: stageName, status: 'Sent' } } },
          $or: [{ followUpClaim: { $exists: false } }, { followUpClaim: null }],
        },
        { $set: { followUpClaim: stageName } },
        { new: true }
      );
    };

    // 7. First follow-up. The sleep is the delay captured in load-config.
    //    Saving a new policy does not change this wait. The second delay is
    //    validated to be at least the minimum interval before it is stored.
    if (config.reminder1Enabled) {
      await step.sleep("wait-reminder-1", `${config.reminder1AfterDays}d`);
      const sendRem1 = await reminderWithDayRetry(1);
      if (sendRem1) {
        if (config.sendOnlyBizHours) {
          const wakeAt = await step.run("compute-rem1-send-time", async () =>
            nextBizHourDate(config.bizHoursStart, config.bizHoursEnd));
          if (wakeAt) await step.sleepUntil("wait-biz-hours-rem1", wakeAt);
        }
        await step.run("send-reminder-1", async () => {
          if (!await followUpStillEligible(1)) return;
          const claimed = await claimFollowUp('reminder1', 1);
          if (!claimed) return;
          const currentCustomer: any = await Customer.findById(customerId).select('phone').lean();
          const phone = currentCustomer?.phone;
          if (!phone) {
            await ReviewRequest.findByIdAndUpdate(reviewRequest._id, { $unset: { followUpClaim: '' } });
            return;
          }
          // Re-read the template so owner edits made after launch still apply
          let tpl = config.reminder1Message;
          if (campaignId) {
            const camp: any = await Campaign.findById(campaignId).select('reminder1Message').lean();
            if (camp) tpl = camp.reminder1Message || '';
          }
          const msg = fillTemplate(tpl.trim() || DEFAULT_REMINDER_1, templateVars);
          const result = await sendReviewRequest(phone, msg, businessId, {
            name: templateVars.name, business: businessName, placeId, token: reviewRequest.token,
          });
          if (!result.success) {
            const failure = syncFailureFields(result.errorCode, result.error, new Date());
            await ReviewRequest.findByIdAndUpdate(reviewRequest._id, {
              $unset: { followUpClaim: '' },
              $push: {
                messageHistory: {
                  sid: result.sid,
                  templateSid: result.templateSid,
                  templateKind: result.templateKind,
                  stage: 'reminder1',
                  status: 'Failed',
                  errorCode: failure.errorCode,
                  errorMessage: failure.errorMessage,
                  failedAt: failure.failedAt,
                },
                ...(result.sid ? { messageSids: result.sid } : {}),
              },
            });
            console.warn(`[reviewCampaign] Reminder 1 failed for request ${reviewRequest._id}: ${result.error}`);
            return;
          }
          await ReviewRequest.findByIdAndUpdate(reviewRequest._id, {
            followUpStage: 1,
            status: 'Sent',
            lastMessageSid: result.sid,
            ...(result.templateSid ? { templateSid: result.templateSid } : {}),
            $unset: { followUpClaim: '' },
            $push: {
              ...(result.sid ? { messageSids: result.sid } : {}),
              messageHistory: {
                sid: result.sid,
                templateSid: result.templateSid,
                templateKind: result.templateKind,
                stage: 'reminder1',
                sentAt: new Date(),
                status: 'Sent',
              },
            },
          });
          await Customer.findByIdAndUpdate(customerId, { lastMessageAt: new Date(), $inc: { totalMessagesSent: 1 } });
        });
      }
    }

    // 8. Reminder 2 (final) — delay counts from reminder 1
    if (config.reminder2Enabled) {
      await step.sleep("wait-reminder-2", `${config.reminder2AfterDays}d`);
      const sendRem2 = await reminderWithDayRetry(2);
      if (sendRem2) {
        if (config.sendOnlyBizHours) {
          const wakeAt = await step.run("compute-rem2-send-time", async () =>
            nextBizHourDate(config.bizHoursStart, config.bizHoursEnd));
          if (wakeAt) await step.sleepUntil("wait-biz-hours-rem2", wakeAt);
        }
        await step.run("send-reminder-2", async () => {
          if (!await followUpStillEligible(2)) return;
          const claimed = await claimFollowUp('reminder2', 2);
          if (!claimed) return;
          const currentCustomer: any = await Customer.findById(customerId).select('phone').lean();
          const phone = currentCustomer?.phone;
          if (!phone) {
            await ReviewRequest.findByIdAndUpdate(reviewRequest._id, { $unset: { followUpClaim: '' } });
            return;
          }
          // Re-read the template so owner edits made after launch still apply
          let tpl = config.reminder2Message;
          if (campaignId) {
            const camp: any = await Campaign.findById(campaignId).select('reminder2Message').lean();
            if (camp) tpl = camp.reminder2Message || '';
          }
          const msg = fillTemplate(tpl.trim() || DEFAULT_REMINDER_2, templateVars);
          const result = await sendReviewRequest(phone, msg, businessId, {
            name: templateVars.name, business: businessName, placeId, token: reviewRequest.token,
          });
          if (!result.success) {
            const failure = syncFailureFields(result.errorCode, result.error, new Date());
            await ReviewRequest.findByIdAndUpdate(reviewRequest._id, {
              $unset: { followUpClaim: '' },
              $push: {
                messageHistory: {
                  sid: result.sid,
                  templateSid: result.templateSid,
                  templateKind: result.templateKind,
                  stage: 'reminder2',
                  status: 'Failed',
                  errorCode: failure.errorCode,
                  errorMessage: failure.errorMessage,
                  failedAt: failure.failedAt,
                },
                ...(result.sid ? { messageSids: result.sid } : {}),
              },
            });
            console.warn(`[reviewCampaign] Final reminder failed for request ${reviewRequest._id}: ${result.error}`);
            return;
          }
          await ReviewRequest.findByIdAndUpdate(reviewRequest._id, {
            followUpStage: 2,
            status: 'Sent',
            lastMessageSid: result.sid,
            ...(result.templateSid ? { templateSid: result.templateSid } : {}),
            $unset: { followUpClaim: '' },
            $push: {
              ...(result.sid ? { messageSids: result.sid } : {}),
              messageHistory: {
                sid: result.sid,
                templateSid: result.templateSid,
                templateKind: result.templateKind,
                stage: 'reminder2',
                sentAt: new Date(),
                status: 'Sent',
              },
            },
          });
          await Customer.findByIdAndUpdate(customerId, { lastMessageAt: new Date(), $inc: { totalMessagesSent: 1 } });
        });
      }
    }

    // 9. Close out this customer's automation (a request stopped by the
    //    customer's STOP stays 'Stopped').
    await step.run("mark-completed", async () => {
      await ReviewRequest.updateOne({ _id: reviewRequest._id, automationStatus: { $ne: 'Stopped' } }, { $set: { automationStatus: 'Completed' } });
    });

    return { success: true };
  }
);

// 5. Review Autopoll
export const processReviewAutopollJob = inngest.createFunction(
  { id: "process-review-autopoll-job", retries: 3, triggers: [{ event: "scheduler/review-autopoll" }] },
  async () => {
    // In-flight events from the old heuristic must not mark a click as a
    // review or notify the owner that a review was submitted.
    return { success: true, skipped: 'clicks are not reviews' };
  }
);

// 6. Post Publishing Worker
/**
 * Fires exactly at a single post's scheduledDate instead of waiting for the
 * next polling tick — sleeps (durably, via Inngest, not a blocked thread)
 * until the exact moment, then hands off to the existing publish pipeline
 * (scheduler/publish-post -> processPublishPostJob) completely unchanged.
 *
 * cancelOn handles both ways a sleeping instance can go stale:
 *  - scheduler/post-scheduled fires again for the same postId on a
 *    reschedule (the schedule endpoint is the same for first-time-schedule
 *    and reschedule) -> the new event supersedes the old sleep.
 *  - scheduler/post-unscheduled fires when the post is deleted, manually
 *    published early, or edited to another status -> nothing left to wait for.
 *
 * processPublishPostJob's own `post.status !== "scheduled"` guard is the
 * defensive backstop for any race cancelOn doesn't win in time — this
 * function never needs to duplicate that check itself.
 */
export const scheduleSinglePostPublish = inngest.createFunction(
  {
    id: "schedule-single-post-publish",
    triggers: [{ event: "scheduler/post-scheduled" }],
    cancelOn: [
      { event: "scheduler/post-scheduled", if: "async.data.postId == event.data.postId" },
      { event: "scheduler/post-unscheduled", if: "async.data.postId == event.data.postId" },
    ],
  },
  async ({ event, step }) => {
    await step.sleepUntil("wait-for-scheduled-time", event.data.scheduledDate);
    await step.sendEvent("dispatch-publish-job", {
      name: "scheduler/publish-post",
      data: { postId: event.data.postId },
    });
    return { success: true };
  }
);

// Safety net only — scheduleSinglePostPublish (above) is the primary path
// now, firing at the exact scheduled moment. This still runs, just far less
// often, to catch anything whose triggering event failed to send (e.g. a
// transient error between post.save() and the event dispatch) so nothing
// silently sits at status:'scheduled' forever. Body deliberately untouched:
// a post scheduleSinglePostPublish already published no longer matches this
// query, so the two paths can never double-publish the same post.
export const publishScheduledPostsCron = inngest.createFunction(
  { id: "publish-scheduled-posts-cron", triggers: [{ cron: "0 * * * *" }] }, // Safety net — hourly
  async ({ step }) => {
    const events = await step.run("fetch-posts-to-publish", async () => {
      await dbConnect();
      const { default: Post } = await import("@/models/Post");
      const now = new Date();
      const { sweepStalePublishing } = await import("@/services/content/publishPost");
      await sweepStalePublishing(now);
      const due = await Post.find({
        status: "scheduled",
        scheduledDate: { $lte: now }
      }).lean();
      // A cancelled / unpaid workspace's posts stay scheduled (held) and are
      // published by this cron within the hour after it pays.
      const { businessesWithPlanAccess } = await import("@/services/billing/planAccess");
      const allowed = await businessesWithPlanAccess(due.map((p: any) => p.businessId));
      // Likewise held (not failed) while Google hasn't confirmed access; when
      // it does, recordGoogleAccess spreads the overdue ones over the next days.
      const { businessesWithGoogleAccess } = await import("@/lib/googleAccess");
      const googleOk = await businessesWithGoogleAccess(due.map((p: any) => p.businessId));
      const readyPosts = due.filter((p: any) => allowed.has(String(p.businessId)) && googleOk.has(String(p.businessId)));

      return readyPosts.map((p: any) => ({
        name: "scheduler/publish-post",
        data: { postId: p._id.toString() }
      }));
    });

    if (events.length > 0) {
      await step.sendEvent("dispatch-publish-jobs", events);
    }
    return { success: true, dispatched: events.length };
  }
);

export const processPublishPostJob = inngest.createFunction(
  { id: "process-publish-post-job", retries: 3, triggers: [{ event: "scheduler/publish-post" }] },
  async ({ event, step }) => {
    const { postId } = event.data;
    
    await step.run("publish-to-gmb", async () => {
      await dbConnect();
      const { default: Post } = await import("@/models/Post");
      // Held (left 'scheduled') while the workspace is cancelled / unpaid —
      // publishScheduledPostsCron publishes it after payment.
      const { businessHasPlanAccess } = await import("@/services/billing/planAccess");
      const target: any = await Post.findById(postId).select('businessId').lean();
      if (target && !(await businessHasPlanAccess(String(target.businessId)))) {
        console.log(`[GBP] post ${postId} held — workspace has no active plan`);
        return;
      }
      const { businessHasGoogleAccess } = await import("@/lib/googleAccess");
      if (target && !(await businessHasGoogleAccess(String(target.businessId)))) {
        console.log(`[GBP] post ${postId} held — Google access not confirmed`);
        return;
      }
      // scheduled → publishing → published (Google confirmed) | blocked (live
      // writes off — nothing reached Google) | failed (Google rejected). A
      // rejected post fails identically on every retry, so failures are
      // recorded rather than thrown (see services/content/publishPost.ts).
      const { publishPost } = await import("@/services/content/publishPost");
      const result = await publishPost(postId, { holdOnAccessRefused: true });
      if (result.outcome === "held") {
        console.log(`[GBP] post ${postId} held — Google refused access:`, result.reason);
        return;
      }
      if (result.outcome === "skipped") return;
      const post: any = await Post.findById(postId);
      if (!post) return;

      await AutomationLog.create({
        tenantId: post.tenantId?.toString(),
        businessId: post.businessId?.toString(),
        type: 'inngest_job',
        workflow: 'publish-cron',
        action: 'publish_post',
        status: result.outcome === 'published' ? 'success' : 'failed',
        ...(result.outcome !== 'published' ? { message: result.reason } : {}),
      });
      if (result.outcome === "blocked") {
        console.log(`[GBP] live writes disabled — post ${post._id} blocked (not sent to Google)`);
        return;
      }
      if (result.outcome === "failed") {
        console.error(`[GBP] Scheduled publish failed for post ${post._id}:`, result.reason);
        try {
          const { notifyBusinessUsers } = await import("@/services/notifications");
          await notifyBusinessUsers(post.businessId.toString(), {
            type: 'post_failed',
            title: 'A post could not be published',
            body: `"${post.title || 'Your post'}" was not accepted by Google: ${result.reason}`.slice(0, 300),
            link: '/dashboard/content?tab=schedule',
          });
        } catch { /* best-effort */ }
        return;
      }
      console.log(`[GBP] Published live post for business ${post.businessId}: ${post.title}`);

      // Notifications below fire only on a Google-confirmed publish.
      const businessIdStr = post.businessId.toString();
      try {
        const { sendPushToBusinessUsers } = await import("@/services/push");
        await sendPushToBusinessUsers(businessIdStr, {
          title: 'Post published',
          body: `"${post.title || 'Your post'}" is now live on your Google Business Profile`,
          data: { postId: post._id.toString() },
        });
      } catch (e) {
        console.error('[push] post-published notify failed:', e);
      }
      try {
        const { notifyBusinessUsers } = await import("@/services/notifications");
        await notifyBusinessUsers(businessIdStr, {
          type: 'post_published',
          title: 'Post published',
          body: `"${post.title || 'Your post'}" is now live on your Google Business Profile.`,
          link: '/dashboard/content?tab=schedule',
        });
      } catch (e: any) {
        console.error('[notifications] post-published notify failed:', e.message);
      }

      // Owner WhatsApp — queued to the daily digest (routine activity).
      try {
        const { notifyOwner } = await import("@/services/ownerNotify");
        await notifyOwner(businessIdStr, {
          event: 'post_published',
          text: post.title ? `Post published: ${post.title}` : 'A post was published to your Google Business Profile',
        });
      } catch (e: any) {
        console.error('[ownerNotify] post-published failed:', e.message);
      }
    });

    return { success: true };
  }
);

// 6b. Scheduled GBP media publish — same mechanism as the posts cron above
// (publishScheduledPostsCron / processPublishPostJob), but for photos
// (GbpMediaAsset.scheduledFor). Reuses gbpMediaService.publishAsset — which
// already contains the GBP_LIVE_WRITES_ENABLED gate, the LOGO/COVER
// singleton swap-out, and activity logging — instead of duplicating any of
// that here.
export const publishScheduledMediaCron = inngest.createFunction(
  { id: "publish-scheduled-media-cron", triggers: [{ cron: "*/15 * * * *" }] }, // Run every 15 minutes
  async ({ step }) => {
    const events = await step.run("fetch-media-to-publish", async () => {
      await dbConnect();
      const { default: GbpMediaAsset } = await import("@/models/GbpMediaAsset");
      const now = new Date();
      const due = await GbpMediaAsset.find({
        status: "staged",
        scheduledFor: { $lte: now },
      }).lean();
      // Held while the workspace is cancelled / unpaid; published after it pays.
      const { businessesWithPlanAccess } = await import("@/services/billing/planAccess");
      const allowed = await businessesWithPlanAccess(due.map((a: any) => a.businessId));
      // …and while Google hasn't confirmed access (lib/googleAccess.ts).
      const { businessesWithGoogleAccess } = await import("@/lib/googleAccess");
      const googleOk = await businessesWithGoogleAccess(due.map((a: any) => a.businessId));
      const ready = due.filter((a: any) => allowed.has(String(a.businessId)) && googleOk.has(String(a.businessId)));

      return ready.map((a: any) => ({
        name: "gbp-media/publish-scheduled",
        data: { assetId: a._id.toString(), businessId: a.businessId.toString() },
      }));
    });

    if (events.length > 0) {
      await step.sendEvent("dispatch-media-publish-jobs", events);
    }
    return { success: true, dispatched: events.length };
  }
);

export const processScheduledMediaPublishJob = inngest.createFunction(
  { id: "process-scheduled-media-publish-job", retries: 3, triggers: [{ event: "gbp-media/publish-scheduled" }] },
  async ({ event, step }) => {
    const { assetId, businessId } = event.data;

    await step.run("publish-media", async () => {
      await dbConnect();
      const { businessHasPlanAccess } = await import("@/services/billing/planAccess");
      if (!(await businessHasPlanAccess(String(businessId)))) {
        console.log(`[gbp-media] asset ${assetId} held — workspace has no active plan`);
        return;
      }
      const { businessHasGoogleAccess } = await import("@/lib/googleAccess");
      if (!(await businessHasGoogleAccess(String(businessId)))) {
        console.log(`[gbp-media] asset ${assetId} held — Google access not confirmed`);
        return;
      }
      const { publishAsset } = await import("@/lib/gbpMediaService");
      const { default: GbpMediaAsset } = await import("@/models/GbpMediaAsset");

      try {
        // "Scheduled publish" — a real, honest label. This is the owner's
        // own pre-set schedule firing, not an autonomous AI decision (see
        // logProfileActivity.ts's doc comment on why that distinction is
        // enforced everywhere in this codebase).
        const { liveWriteApplied } = await publishAsset(businessId, assetId, {
          name: "Scheduled publish",
        });

        if (liveWriteApplied) {
          try {
            const { notifyOwner } = await import("@/services/ownerNotify");
            await notifyOwner(businessId, {
              event: 'photo_published',
              text: 'A scheduled photo was published to your Google Business Profile',
            });
          } catch (e: any) {
            console.error('[ownerNotify] photo-published failed:', e?.message);
          }
        }

        if (!liveWriteApplied) {
          // Live writes are platform-wide disabled — publishAsset correctly
          // left the asset 'staged' rather than pretending it went live (see
          // that function's own comment). Clear scheduledFor anyway so this
          // cron doesn't keep reprocessing the exact same asset every 15
          // minutes forever with no forward progress; the owner can publish
          // it manually once live writes are enabled.
          await GbpMediaAsset.updateOne(
            { _id: assetId, businessId, status: "staged" },
            { $unset: { scheduledFor: "" } }
          );
          console.log(`[gbp-media] Scheduled publish for asset ${assetId} skipped — live writes disabled; unscheduled.`);
        }
      } catch (err: any) {
        // publishAsset already marks the asset 'failed' + failureReason
        // internally on a real Google error — nothing further to persist here.
        console.error(`[gbp-media] Scheduled publish failed for asset ${assetId}:`, err.message);
      }
    });

    return { success: true };
  }
);

// 7. Generate Audit Job
export const generateAuditJob = inngest.createFunction(
  { id: 'generate-audit', triggers: [{ event: 'audit/generate.requested' }] },
  async ({ event, step }) => {
    const { auditId } = event.data;

    // GBP Intelligence: connecting Google emits gbp/sync.requested and starts
    // the first full audit back-to-back (finalizeGbpConnection), so the audit
    // can begin before the workspace's first snapshot exists. Wait briefly —
    // durable sleeps, database reads only, no Google calls — so it uses the
    // snapshot (and, running after the worker's review import, its pre-sync
    // below is incremental instead of a second full import). Only when the
    // workspace is connected and has no snapshot for its current location.
    // Capped well inside cleanupStalePendingAudits' 5-minute PENDING limit;
    // on timeout (e.g. Google unavailable) the audit continues exactly as
    // before with its own live-read fallback.
    const snapshotCheck = await step.run('check-gbp-snapshot', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: Audit } = await import('@/models/Audit');
      const audit: any = await Audit.findById(auditId).select('businessId fastMode').lean();
      if (!audit || audit.fastMode) return { wait: false, businessId: null as string | null };
      const { gbpSnapshotReadiness } = await import('@/services/gbp/intelligence/runner');
      const r = await gbpSnapshotReadiness(String(audit.businessId));
      return { wait: r.connected && !r.ready, businessId: String(audit.businessId) };
    });
    if (snapshotCheck.wait && snapshotCheck.businessId) {
      for (let i = 0; i < 5; i++) {
        await step.sleep(`wait-gbp-snapshot-${i}`, '15s');
        const ready = await step.run(`gbp-snapshot-ready-${i}`, async () => {
          const { gbpSnapshotReadiness } = await import('@/services/gbp/intelligence/runner');
          return (await gbpSnapshotReadiness(snapshotCheck.businessId!)).ready;
        });
        if (ready) break;
      }
    }

    // Pull fresh reviews before scoring so the audit sees current data.
    // If the sync fails for any reason, we fall through and use whatever
    // reviews are already in the DB rather than blocking the whole audit.
    //
    // fastMode (lead-gen entry points — /free-report, WhatsApp report-connect,
    // see src/lib/startAudit.ts) skips this entirely. Without this check, a
    // fastMode audit paid the full cost of a first-time SerpApi sync here
    // (data_id resolve + paginated backfill, ~10 sequential calls) BEFORE
    // process-audit below even got a chance to run its own fastMode-aware
    // skip — silently defeating the "seconds instead of up to a minute"
    // trade-off that fastMode exists for. See processAuditJob's identical
    // `!audit.fastMode` gate in auditService.ts for the fast-mode path this
    // was supposed to match.
    await step.run('pre-sync-reviews', async () => {
      try {
        const dbConnect = (await import('@/lib/mongodb')).default;
        await dbConnect();
        const { default: Audit } = await import('@/models/Audit');
        const audit = await Audit.findById(auditId).select('businessId tenantId fastMode').lean();
        if (!audit) {
          console.warn(`[generate-audit] Audit ${auditId} not found for pre-sync`);
          return;
        }
        if ((audit as any).fastMode) {
          console.log(`[generate-audit] fastMode audit ${auditId} — skipping pre-sync-reviews`);
          return;
        }
        const { syncReviewsForBusiness } = await import('@/services/reviews/syncReviews');
        const { runWithMeter } = await import('@/lib/providerMeter');
        const tenantId = (audit as any).tenantId ?? (audit as any).businessId.toString();
        // Metered here and merged into the audit's providerUsage, so the
        // SerpApi review calls are part of the report's observed cost.
        const { counts, reasons } = await runWithMeter(() =>
          syncReviewsForBusiness((audit as any).businessId.toString(), tenantId));
        await Audit.updateOne({ _id: auditId }, { $set: { 'metadata.preSyncUsage': { counts, reasons } } });
        console.log(`[generate-audit] Pre-sync complete for businessId=${(audit as any).businessId}`);
      } catch (err: any) {
        console.warn('[generate-audit] Pre-sync failed — proceeding with existing reviews:', err.message);
        // Intentionally not rethrowing: a stale sync is better than a blocked audit
      }
    });

    await step.run('process-audit', async () => {
      const { processAuditJob } = await import('@/services/audit/auditService');
      await processAuditJob(auditId);
    });

    // Kick off the WhatsApp sales nurture drip (delay + follow-ups are handled
    // by the salesNurtureRequested function per the super-admin config).
    await step.sendEvent('start-sales-nurture', {
      name: 'sales/nurture.requested',
      data: { auditId },
    });

    // "Your report is ready" WhatsApp ping (see sendReportReadyNotification
    // below) — separate event so a failure/skip there can't affect the
    // sales-nurture dispatch above. That handler is scoped to fastMode
    // (lead-gen) audits only.
    await step.sendEvent('start-report-ready', {
      name: 'report/ready.requested',
      data: { auditId },
    });

    // The FIRST full report after connecting Google (connected_baseline):
    // tell the workspace owner over WhatsApp it is ready. Monthly reports send
    // their own notice (lifecycle/notify.ts), and a report the owner re-ran
    // from the dashboard is already in front of them — neither gets this one.
    // claimReportOwnerNotice makes it one notice per report across retries
    // and duplicate events. notifyOwner respects reportReadyWhatsApp.
    await step.run('owner-whatsapp-report-ready', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: Audit } = await import('@/models/Audit');
      const { notifyOwner } = await import('@/services/ownerNotify');
      const { auditKindOf } = await import('@/services/audit/optimizationPlan');
      const { claimReportOwnerNotice } = await import('@/services/lifecycle/notify');
      const audit: any = await Audit.findById(auditId).select('status fastMode businessId businessName overallScore auditKind metadata.trigger').lean();
      if (!audit || audit.status !== 'COMPLETED' || audit.fastMode) return { skip: true };
      const kind = audit.auditKind || auditKindOf(audit);
      if (kind === 'monthly') return { skip: 'monthly summary sent by the audit' };
      if (kind !== 'connected_baseline') return { skip: `no WhatsApp for a ${kind} report` };
      const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/$/, '');
      if (!/^https?:\/\//.test(base)) return { skip: 'no absolute app URL for the report link' };
      if (!(await claimReportOwnerNotice(auditId))) return { skip: 'already notified' };
      // Goes out through the notification template, whose {{2}} cannot hold
      // line breaks — so one short paragraph that reads well flattened (house
      // style, composeOwnerMessage): the score and how the plan splits between
      // GrowwMatics and the owner. The actions themselves are in the report.
      const { default: OptimizationAction } = await import('@/models/OptimizationAction');
      const { composeOwnerMessage } = await import('@/lib/whatsappOutbound');
      const actions: any[] = await OptimizationAction.find({ businessId: audit.businessId, status: { $in: ['PLANNED', 'READY'] } })
        .select('growwmaticsAction').lean();
      const ours = actions.filter((a) => a.growwmaticsAction).length;
      const yours = actions.length - ours;
      const score = typeof audit.overallScore === 'number' ? ` Your profile scores ${Math.round(audit.overallScore)}/100.` : '';
      const split = [ours && `${ours} we'll handle for you`, yours && `${yours} need${yours === 1 ? 's' : ''} you`].filter(Boolean).join(', ');
      const plan = actions.length ? ` We've built a ${actions.length}-step plan to improve it: ${split}.` : '';
      const res = await notifyOwner(audit.businessId.toString(), {
        event: 'report_ready',
        text: composeOwnerMessage({
          name: audit.businessName || 'your business',
          body: `Your first Google Business Profile report is ready.${score}${plan}`,
          linkLabel: 'See your report and plan',
          link: `${base}/dashboard/audit/${auditId}`,
          noLinkText: '',
        }),
      });
      return { whatsapp: res.status };
    });

    return { success: true, auditId };
  }
);

// 7a. "Your free report is ready" WhatsApp ping — fires once per audit right
// after it finishes generating. Scoped to fastMode audits only (the
// lead-gen entry points — /free-report, WhatsApp report-connect — see
// src/lib/startAudit.ts): a logged-in dashboard user re-running their own
// audit already has the report open and doesn't need "your FREE report is
// ready" copy. Uses growwmatics_report_ready (Content Template, since this
// is a cold business-initiated first touch, same reasoning as the sales
// nurture consent request above) — a no-op if that SID isn't configured.
export const sendReportReadyNotification = inngest.createFunction(
  { id: 'report-ready-notification', triggers: [{ event: 'report/ready.requested' }] },
  async ({ event, step }) => {
    const { auditId } = event.data;

    await step.run('send-report-ready', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: Audit } = await import('@/models/Audit');
      const { default: Business } = await import('@/models/Business');
      const { default: User } = await import('@/models/User');
      const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || '').replace(/\/$/, '');
      if (!/^https?:\/\//.test(base)) return { skip: 'no absolute app URL for the report link' as const };

      const audit: any = await Audit.findById(auditId).lean();
      if (!audit || audit.status !== 'COMPLETED') return { skip: 'audit not completed' as const };
      if (!audit.fastMode) return { skip: 'not a lead-gen audit' as const };

      const business: any = await Business.findById(audit.businessId).lean();
      if (!business) return { skip: 'no business' as const };
      if (business.reportReadySentAt) return { skip: 'already sent' as const };
      // Generated by a super admin who chose not to send it on WhatsApp.
      if (business.adminFreeReport?.sendWhatsApp === false && (!business.adminFreeReport.auditId || business.adminFreeReport.auditId === String(audit._id))) {
        return { skip: 'admin chose not to send on WhatsApp' as const };
      }
      // A report the lead connected over WhatsApp is delivered by
      // reportCardDeliver (PDF + summary with the link) — this template on top
      // would be a third message about the same report.
      const { default: ReportConversation } = await import('@/models/ReportConversation');
      if (await ReportConversation.exists({ auditId: audit._id })) return { skip: 'delivered by the report agent' as const };

      const owner: any = business.userId
        ? await User.findById(business.userId).select('fullName phone').lean()
        : null;
      const phone = owner?.phone || business.phone;
      if (!phone) return { skip: 'no phone' as const };

      // The lead asked for this report, so it goes out as a Utility message:
      // free text inside the 24h window, else the approved notification
      // template (sendOutboundMessage picks). The old report-ready template is
      // Marketing, and Meta refused ~40% of those sends (63049, Nov–Dec 2026)
      // — the lead never got the report they asked for.
      // The link opens on the lead's phone, signed out: a share token, not the audit id.
      const { sendOutboundMessage } = await import('@/services/whatsapp/send');
      const { reportReadyText } = await import('@/lib/whatsappOutbound');
      const { reportShareToken } = await import('@/services/report/reportShareLink');
      const name = usablePersonName(owner?.fullName) || business.name || 'there';
      const link = `${base}/free-report/result?auditId=${await reportShareToken(String(audit._id), 'report-ready')}`;
      const res = await sendOutboundMessage(phone, reportReadyText(name, business.name || 'your business', link), undefined, business._id.toString(), undefined, name);

      if (res.success) {
        // Send-once guard so a retried event doesn't double-message.
        await Business.updateOne({ _id: business._id }, { $set: { reportReadySentAt: new Date() } });
      } else {
        const { logWhatsAppDiagnostic, redactPhone } = await import('@/lib/whatsappDiagnostics');
        logWhatsAppDiagnostic({ event: 'whatsapp_send_failed', feature: 'report-ready', kind: res.errorKind || 'SEND_FAILED', template: 'new_growwmatics_notification', errorCode: res.errorCode, correlationId: res.correlationId, recipient: redactPhone(phone), detail: `audit ${auditId}` });
      }
      return { sent: res.success };
    });

    return { success: true };
  }
);

// 7b. Stale PENDING audit cleanup — an Audit sitting in PENDING is a
// background job a user (often a free-report lead) is actively waiting on.
// If dispatch ever silently stalls again (e.g. the Aug 2026 incident where a
// long-running dev server's /api/inngest introspection hung, so queued
// audit/generate.requested events were never picked up), the audit would
// otherwise sit in PENDING forever with the report page showing stale/empty
// data and no error. Runs every minute; deletes (not FAILs — the free-report
// route creates a brand-new audit on retry, so a leftover doc serves no
// purpose) any audit still PENDING more than 5 minutes after creation.
//
// Deleting rather than failing is also why this is safe for freeAuditUsed:
// auditService.ts only flips that flag on COMPLETED, so a business whose
// only audit gets swept here was never charged its free report and can
// resubmit immediately.
export const cleanupStalePendingAudits = inngest.createFunction(
  // Every 10 min (was every minute): the cutoff is 5 min, so cleanup within
  // ~15 min of creation is equivalent and costs 1/10th the runs.
  { id: "cleanup-stale-pending-audits", triggers: [{ cron: "*/10 * * * *" }] },
  async ({ step }) => {
    const result = await step.run("delete-stale-pending", async () => {
      await dbConnect();
      const { default: Audit } = await import("@/models/Audit");
      const cutoff = new Date(Date.now() - 5 * 60 * 1000);
      const stale = await Audit.find({ status: "PENDING", createdAt: { $lte: cutoff } })
        .select("_id businessId createdAt")
        .lean();
      if (stale.length === 0) return { deleted: 0 };

      await Audit.deleteMany({ _id: { $in: stale.map((a: any) => a._id) } });
      for (const a of stale as any[]) {
        console.warn(
          `[cleanup-stale-pending-audits] Deleted audit ${a._id} (businessId=${a.businessId}) — ` +
          `still PENDING ${Math.round((Date.now() - new Date(a.createdAt).getTime()) / 60000)}min after creation.`
        );
      }
      return { deleted: stale.length };
    });

    return { success: true, ...result };
  }
);

// 7c. Automatic audit autopilot — the ONLY way a customer audit is generated
// now that the manual "Run Audit" button is gone (see src/lib/auditAutopilot.ts
// and POST /api/audit, which is locked to the freemium one-shot + super-admin).
//
// Two jobs in one hourly pass:
//   1. FIRST report — a qualified workspace (active subscription + connected
//      Google + real category) that has never had an automatic audit
//      (auditAutopilotNextRunAt unset) gets its first full audit now and the
//      30-day anchor set. This is the safety net behind the three event hooks
//      in maybeStartAuditAutopilot (billing activation, GBP connect, intake).
//   2. MONTHLY re-audit — a workspace whose anchor is due (<= now) gets a
//      fresh full audit and its anchor rolled forward. The audit's own
//      upsertSeoPlanFromAudit keeps the SEO brain versioned (this replaced
//      the old seoPlanMonthlyReaudit, which keyed off SeoPlan.activeFrom and
//      never ran until a first audit had already created a plan).
//
// A workspace that stops qualifying (subscription lapsed, GBP disconnected)
// is skipped without moving its anchor — same non-destructive contract as
// weekly content autopilot.
export const auditAutopilotCron = inngest.createFunction(
  { id: "audit-autopilot-cron", triggers: [{ cron: "0 * * * *" }] }, // hourly
  async ({ step }) => {
    const result = await step.run("select-and-dispatch-audits", async () => {
      await dbConnect();
      const { default: Business } = await import("@/models/Business");
      const {
        AUDIT_AUTOPILOT_INTERVAL_MS,
        hasRealAuditCategory,
        claimAndDispatch,
        dispatchAuditForBusiness,
        maybeStartAuditAutopilot,
      } = await import("@/lib/auditAutopilot");

      const now = new Date();

      // Candidates: currently-qualified workspaces that are either not yet
      // anchored (first run) or due for their monthly re-audit.
      const { planAccessWorkspaceFilter } = await import("@/lib/billing/entitlements");
      const { googleAccessReadyFilter } = await import("@/lib/googleAccess");
      const candidates = await Business.find({
        isDeleted: { $ne: true },
        // Signed in AND Google confirmed access — no report built from public
        // data while Google refuses (lib/googleAccess.ts).
        ...googleAccessReadyFilter(),
        // Paid, or an authorized free trial within its window.
        $and: [
          planAccessWorkspaceFilter(now),
          { $or: [{ auditAutopilotNextRunAt: { $exists: false } }, { auditAutopilotNextRunAt: { $lte: now } }] },
        ],
      })
        .select(
          "_id name category userDefinedCategory organizationId userId website phone address city state country " +
            "auditAutopilotNextRunAt auditAutopilotCategoryNudgedAt isDeleted"
        )
        .limit(50)
        .lean();

      let firstRuns = 0;
      let reAudits = 0;
      let nudged = 0;

      for (const biz of candidates as any[]) {
        // No real category yet — can't build a full audit. maybeStart handles
        // the throttled owner nudge; never claims the anchor.
        if (!hasRealAuditCategory(biz)) {
          await maybeStartAuditAutopilot(biz._id.toString());
          nudged++;
          continue;
        }

        if (!biz.auditAutopilotNextRunAt) {
          // FIRST run — atomic claim guards against a concurrent hook/cron.
          if (await claimAndDispatch(biz._id.toString())) firstRuns++;
          continue;
        }

        // MONTHLY re-audit — roll the anchor forward first (atomically, keyed
        // to the exact value just read) so a concurrent pass can't double-fire.
        const prev: Date = new Date(biz.auditAutopilotNextRunAt);
        let next = new Date(prev.getTime() + AUDIT_AUTOPILOT_INTERVAL_MS);
        // A long unqualified gap can leave +30d still in the past — resync to
        // "30 days from now" rather than firing a burst of catch-up audits.
        if (next <= now) next = new Date(now.getTime() + AUDIT_AUTOPILOT_INTERVAL_MS);

        const claimed = await Business.findOneAndUpdate(
          { _id: biz._id, auditAutopilotNextRunAt: prev },
          { $set: { auditAutopilotNextRunAt: next } }
        );
        if (!claimed) continue; // another pass already advanced it

        if (await dispatchAuditForBusiness(biz, "audit-autopilot-monthly")) reAudits++;
      }

      return { firstRuns, reAudits, nudged, candidates: candidates.length };
    });

    // Safety net for monthly-report notices deferred out of quiet hours whose
    // 09:00 IST job never ran (lifecycle/notify.ts). Never sends at night.
    const monthlyNotices = await step.run("send-due-monthly-notices", async () => {
      const { sendDueMonthlyReportNotices } = await import("@/services/lifecycle/notify");
      return await sendDueMonthlyReportNotices();
    });

    return { success: true, ...result, monthlyNotices };
  }
);

// 7c-bis. Owner WhatsApp daily digest — the batched half of the owner
// notification system (see services/ownerNotify.ts). Routine automation
// activity (posts published, photos published, AI review replies sent,
// content batches generated) is queued to OwnerNotifyDigest instead of
// WhatsApp'd one-by-one; this fires once a day (~7pm IST) and sends each
// workspace owner a single consolidated message, then stamps the rows sent.
// High-value events (new lead, demo booking, critical review, billing,
// report ready) are sent immediately by notifyOwner and never reach here.
export const ownerWhatsAppDigestCron = inngest.createFunction(
  { id: "owner-whatsapp-digest-cron", triggers: [{ cron: "30 13 * * *" }] }, // 13:30 UTC ≈ 19:00 IST
  async ({ step }) => {
    const result = await step.run("send-owner-digests", async () => {
      await dbConnect();
      const { sendPendingOwnerDigests } = await import("@/services/ownerNotify");
      return await sendPendingOwnerDigests();
    });
    return { success: true, ...result };
  }
);

// 7d. Weekly SEO-plan progress summary for active subscribers — posts
// published + new reviews in the last 7 days, plus a nudge toward the active
// plan. Delivered as an in-app notification (notifyBusinessUsers); a cold
// business-initiated WhatsApp send would need an approved template and is
// left for a follow-up. Opt-out: Business.weeklySummaryOptOut.
// 15-day Google performance update over WhatsApp (Sep 2026) — views,
// Search/Maps split, calls, website clicks, directions and chats from the
// stored Google Performance data, compared with the previous 15 days.
// Measured numbers only (no revenue / customers inferred). Daily pass; each
// business gets at most one per 15 days (atomic claim in sendPerformanceDigest).
export const performanceDigestCron = inngest.createFunction(
  { id: "performance-digest-15-day", triggers: [{ cron: "30 4 * * *" }] }, // daily ~10:00 IST
  async ({ step }) => {
    const result = await step.run("send-due-performance-digests", async () => {
      const { runPerformanceDigestAll } = await import("@/services/lifecycle/notify");
      return await runPerformanceDigestAll();
    });
    return { success: true, ...result };
  }
);

// A STOP / UNSUBSCRIBE / CANCEL whose opt-out could not be saved while the
// webhook handled it (the message was left unprocessed for the provider to
// redeliver). Second, independent path: re-applies the same idempotent opt-out
// with retries (services/messaging/inboundOptOut.ts). Sends nothing.
export const inboundOptOutRetry = inngest.createFunction(
  { id: "whatsapp-inbound-opt-out-retry", retries: 6, triggers: [{ event: "whatsapp/opt-out.retry" }] },
  async ({ event, step }) => {
    const { line, phone, keyword, messageId } = event.data as { line: any; phone: string; keyword?: string; messageId?: string };
    const result = await step.run("apply-opt-out", async () => {
      const { applyInboundOptOut } = await import("@/services/messaging/inboundOptOut");
      return applyInboundOptOut(line, phone, { keyword: keyword || 'STOP', messageId });
    });
    return { success: true, ...result };
  }
);

// A monthly report that completed in owner quiet hours (21:00–09:00 IST):
// sleep durably until 09:00 IST, then send the one notice for that report
// (in-app + WhatsApp). Queued by deliverMonthlyReportNotice (lifecycle/notify.ts).
export const monthlyReportNotice = inngest.createFunction(
  { id: "monthly-report-notice", retries: 3, triggers: [{ event: "lifecycle/monthly-report.notice" }] },
  async ({ event, step }) => {
    const { businessId, auditId } = event.data as { businessId: string; auditId: string };
    const wakeAt = await step.run("check-quiet-hours", async () => {
      const { ownerQuietHoursDeferUntil } = await import("@/lib/istSchedule");
      return ownerQuietHoursDeferUntil(new Date())?.toISOString() ?? null;
    });
    if (wakeAt) await step.sleepUntil("wait-until-0900-ist", wakeAt);
    await step.run("notify-owner", async () => {
      await dbConnect();
      const { notifyMonthlyReport } = await import("@/services/lifecycle/notify");
      await notifyMonthlyReport(businessId, auditId);
    });
    return { success: true, deferredUntil: wakeAt };
  }
);

// Plan-task reminders: after each connected report, the fixes still waiting
// for the owner — in-app day 0, push day 1 and 5, WhatsApp day 3 and 7 — one
// step per business per day, none once everything is done
// (services/tasks/reminders.ts). 05:00 UTC ≈ 10:30 IST.
export const planTaskReminders = inngest.createFunction(
  { id: "plan-task-reminders", triggers: [{ cron: "0 5 * * *" }] },
  async ({ step }) => {
    const result = await step.run("send-due-reminders", async () => {
      const { runTaskRemindersAll } = await import("@/services/tasks/reminderRunner");
      return await runTaskRemindersAll();
    });
    return { success: true, ...result };
  }
);

export const seoPlanWeeklySummary = inngest.createFunction(
  // Id kept so the existing Inngest registration/cron is replaced, not orphaned.
  { id: "seo-plan-weekly-summary", triggers: [{ cron: "0 12 * * 1" }] }, // Mondays ~17:30 IST
  async ({ step }) => {
    // Weekly monitoring (Sep 2026): reviews, unanswered reviews, execution
    // records, measured GBP performance, comparable ranking changes and plan
    // actions — from data already stored, no paid audit (lifecycle/notify.ts).
    // In-app notifications only for new/actionable items; WhatsApp only when
    // the week is meaningful or the owner asked for every week. Idempotent
    // per business per ISO week (WeeklyMonitor unique index).
    const result = await step.run("weekly-monitoring", async () => {
      const { runWeeklyMonitoringAll } = await import("@/services/lifecycle/notify");
      return await runWeeklyMonitoringAll();
    });
    return { success: true, ...result };
  }
);

/**
 * Follow-up drip shared by salesNurtureRequested (normal path) and
 * salesNurtureConsented (post-opt-in path) — identical logic, factored out
 * so the consent gate below doesn't require a second copy to drift from.
 * `step` is passed in rather than closed over so each caller's own Inngest
 * step-name namespace is used.
 */
async function runSalesFollowUpDrip(step: any, conversationId: string, followUpCount: number) {
  // At most SALES_FOLLOW_UP_LIMIT (1) follow-up, whatever the stored config lists.
  const limit = Math.min(followUpCount, SALES_FOLLOW_UP_LIMIT);
  for (let i = 0; i < limit; i++) {
    const cfg = await step.run(`load-followup-${i}`, async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { followUpDelayMinutes } = await import('@/services/nurture/nurtureSchedule');
      const convo: any = await SalesConversation.findById(conversationId).select('nurtureTiming').lean();
      const snap = convo?.nurtureTiming?.followUps?.[i];
      if (snap) {
        if (snap.enabled === false) return { skip: true as const };
        return {
          delayMinutes: followUpDelayMinutes(snap),
          onlyIfNoReply: snap.onlyIfNoReply !== false,
          quietHours: convo.nurtureTiming.quietHours,
          timezone: convo.nurtureTiming.timezone,
        };
      }
      const { getSalesAgentConfig } = await import('@/services/sales/salesAgent');
      const config = await getSalesAgentConfig();
      const f = config.followUps[i];
      return f
        ? { delayHours: Math.max(0, f.delayHours || 0), delayMinutes: followUpDelayMinutes(f), onlyIfNoReply: f.onlyIfNoReply }
        : null;
    });
    if (!cfg || ('skip' in cfg && cfg.skip)) continue;

    // The one follow-up comes ~48h after the invitation (not the stored delay).
    const delayMinutes = SALES_FOLLOW_UP_DELAY_MINUTES;
    await step.sleep(`wait-followup-${i}`, `${delayMinutes}m`);

    const quietMinutes = await step.run(`quiet-gap-followup-${i}`, async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { minutesUntilSalesSendable } = await import('@/lib/preSalesRules');
      const convo: any = await SalesConversation.findById(conversationId).select('nurtureTiming').lean();
      return minutesUntilSalesSendable(new Date(), convo?.nurtureTiming?.quietHours, convo?.nurtureTiming?.timezone);
    });
    if (quietMinutes > 0) {
      await step.sleep(`quiet-wait-followup-${i}`, `${quietMinutes}m`);
    }

    const stop = await step.run(`send-followup-${i}`, async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { getSalesAgentConfig, composeFollowUp } = await import('@/services/sales/salesAgent');
      const { sendOutboundMessage } = await import('@/services/whatsapp/send');

      const convo: any = await SalesConversation.findById(conversationId);
      if (!convo || convo.status !== 'active') return true; // stop drip
      // Final eligibility check right before sending — the SAME function the
      // Nurturing preview uses (services/sales/preSalesPolicy.ts
      // followUpBlockedReason): any reply since the invitation, a
      // trial/payment, a demo in hand, an opt-out or "not interested", human
      // ownership, an intent that owns the next step, the follow-up step
      // switched off, or the agent / nurturing switched off. Fails closed.
      const { followUpBlockedReason } = await import('@/services/sales/preSalesPolicy');
      const { reason: dripBlocked, lead: dripLead } = await followUpBlockedReason(conversationId, i);
      if (dripBlocked) {
        const { logSalesSkip } = await import('@/services/sales/preSalesPolicy');
        await logSalesSkip({ reason: dripBlocked, category: 'follow-up', followUpIndex: i, path: 'inline', leadId: dripLead?._id, phone: convo.leadPhone, conversationId });
        return true; // stop drip — do not send this or any later follow-up in the loop
      }

      const config = await getSalesAgentConfig();
      const snapFollowUp = convo.nurtureTiming?.followUps?.[i];
      const live = config.followUps[i];
      const f = snapFollowUp
        ? {
            mode: snapFollowUp.mode || live?.mode || 'template',
            template: typeof snapFollowUp.template === 'string' ? snapFollowUp.template : live?.template || '',
            aiSystemPrompt: typeof snapFollowUp.aiSystemPrompt === 'string' ? snapFollowUp.aiSystemPrompt : live?.aiSystemPrompt || '',
            delayHours: (snapFollowUp.delayMinutes || 0) / 60,
            onlyIfNoReply: snapFollowUp.onlyIfNoReply !== false,
          }
        : live;
      if (!f) return true;

      // --- Phase 5 gate: LEAD_ENGINE_V2 + cohort, per-lead --------------------
      // SalesConversation has no leadId field (see LeadEvent.ts's file-level
      // comment) — resolved here by phone, READ-ONLY (never creates a Lead),
      // matching the same "skip silently if none exists" precedent every
      // prior phase established for this exact structural gap. When there's
      // no Lead, or the flag/cohort doesn't apply to it, this falls straight
      // through to the untouched legacy send below — byte-for-byte identical
      // to before this phase for any lead not explicitly opted into the
      // rollout.
      let gatedLeadId: string | null = null;
      if (process.env.LEAD_ENGINE_V2 === 'true') {
        // Reuse dripLead from the human-owned check above — same canonical
        // normalization + tenant scoping. A raw-phone, tenant-unscoped lookup
        // here could miss the real Lead on a format mismatch (silently dropping
        // it to the legacy path) or resolve a different tenant's Lead that
        // shares the number.
        if (dripLead) {
          const { isLeadInCohort } = await import('@/services/orchestration/outboundOrchestrator');
          if (await isLeadInCohort(dripLead._id.toString())) {
            gatedLeadId = dripLead._id.toString();
          }
        }
      }

      if (gatedLeadId) {
        // Gated path: schedule instead of sending inline. dueAt = now (the
        // step.sleep above already accounted for the configured delay), so
        // nurtureSchedulerTick picks this up on its next 15-minute pass and
        // re-validates everything fresh (ownership, stage, opt-out,
        // cooldown) before actually sending — see nurtureSchedulerTick's own
        // doc comment for why that re-validation matters.
        const { default: ScheduledAction } = await import('@/models/ScheduledAction');
        // Bucketed to the hour so a step retry (Inngest's own retry, not a
        // second real drip) can't create a duplicate row for the same
        // logical follow-up — the unique index on idempotencyKey is the
        // actual guarantee, this is just what makes the key stable.
        // One row per conversation + follow-up step, however often the step retries.
        const idempotencyKey = `${gatedLeadId}-SHOW_VALUE-${conversationId}-followup${i}`;
        try {
          await ScheduledAction.create({
            leadId: gatedLeadId,
            actionType: 'SHOW_VALUE', // the drip is a cadence, not an NBA-rule-derived action — SHOW_VALUE is the rule table's own default for "nurturing, engaged, no objection"
            dueAt: new Date(),
            status: 'PENDING',
            idempotencyKey,
            createdBy: 'sales-agent-drip',
            payload: { conversationId, followUpIndex: i },
          });
          const { logLeadEvent } = await import('@/services/leadEvents');
          logLeadEvent(
            'NURTURE_ACTION_SCHEDULED',
            { followUpIndex: i, delayMinutes: SALES_FOLLOW_UP_DELAY_MINUTES, gated: true, source: 'V2_NURTURE' },
            'sales-agent',
            { leadId: gatedLeadId, phone: convo.leadPhone, conversationType: 'sales', conversationId: convo._id }
          );
        } catch (err: any) {
          if (err?.code !== 11000) throw err; // 11000 = duplicate idempotencyKey, already scheduled — not an error
        }
        return false; // drip continues to the next follow-up on its own delay, same as the legacy path
      }

      // --- Legacy path: send inline, claimed once per follow-up ----------------
      const { claimSalesSend, releaseSalesSend } = await import('@/services/sales/preSalesPolicy');
      if (!(await claimSalesSend(conversationId, `followup-${i}`))) return true; // already sent (retry)
      const msg = await composeFollowUp(f, config, convo.scores, convo.leadName);
      const res = await sendOutboundMessage(convo.leadPhone, msg, undefined, convo.businessId.toString());
      if (!res.success) await releaseSalesSend(conversationId, `followup-${i}`);
      if (res.success) {
        convo.messages.push({ role: 'agent', text: msg, at: new Date() });
        convo.lastAgentAt = new Date();
        convo.followUpsSent = (convo.followUpsSent || 0) + 1;
        await convo.save();

        const { logLeadEvent } = await import('@/services/leadEvents');
        logLeadEvent(
          'NURTURE_ACTION_SCHEDULED',
          { followUpIndex: i, delayHours: cfg.delayHours, followUpsSent: convo.followUpsSent, source: 'LEGACY_NURTURE' },
          'sales-agent',
          { leadId: dripLead?._id, phone: convo.leadPhone, conversationType: 'sales', conversationId: convo._id }
        );
      }
      return false;
    });
    if (stop) break;
  }

  // After the configured drip finishes, wait one more last-delayHours of
  // silence, then NURTURING → UNRESPONSIVE (pure advanceQuietStage). A later
  // nurture-scheduler-tick pass moves UNRESPONSIVE → LONG_TERM_NURTURE.
  const quietCfg = await step.run('load-quiet-stage-config', async () => {
    const { getSalesAgentConfig } = await import('@/services/sales/salesAgent');
    const config = await getSalesAgentConfig();
    const followUps = config.followUps || [];
    const last = followUps.length ? followUps[followUps.length - 1] : null;
    return {
      followUpCount: followUps.length,
      lastDelayHours: Math.max(1, last?.delayHours || 72),
    };
  });
  if (quietCfg.lastDelayHours > 0) {
    await step.sleep('wait-quiet-before-unresponsive', `${quietCfg.lastDelayHours}h`);
  }
  await step.run('advance-quiet-after-drip', async () => {
    await applyQuietStageForConversation(conversationId, quietCfg);
  });
}

/** Applies advanceQuietStage for a sales conversation's platform lead. */
async function applyQuietStageForConversation(
  conversationId: string,
  quietCfg: { followUpCount: number; lastDelayHours: number }
): Promise<string | null> {
  const dbConnect = (await import('@/lib/mongodb')).default;
  await dbConnect();
  const { default: SalesConversation } = await import('@/models/SalesConversation');
  const { default: Lead } = await import('@/models/Lead');
  const { normalizePhoneE164 } = await import('@/lib/phone');
  const { advanceQuietStage } = await import('@/services/lifecycle/advanceQuietStage');
  const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');

  const convo: any = await SalesConversation.findById(conversationId);
  if (!convo) return null;
  const phone = normalizePhoneE164(convo.leadPhone) || convo.leadPhone;
  const lead: any = await Lead.findOne({ phone, tenantId: 'gmbboost-internal' });
  if (!lead) return null;

  const next = advanceQuietStage({
    currentStage: lead.currentStage,
    currentAgent: lead.currentAgent,
    nurtureStatus: lead.nurtureStatus,
    humanHandoffActive: !!lead.humanHandoff?.active,
    followUpsSent: convo.followUpsSent || 0,
    followUpCount: quietCfg.followUpCount,
    lastDelayHours: quietCfg.lastDelayHours,
    lastAgentAt: convo.lastAgentAt,
    lastLeadReplyAt: convo.lastLeadReplyAt,
  });
  if (!next) return null;
  await setLeadOwnership(
    lead._id,
    (lead.currentAgent as any) || 'SALES',
    `quiet-stage:${next}`,
    'sales-agent-drip',
    next
  );
  return next;
}

/**
 * The one sales invitation / first message (after the report, or right
 * after a YES). Re-checks eligibility immediately before sending and claims
 * the send on the conversation, so an Inngest retry or an overlapping run
 * can never send it twice.
 */
export async function sendSalesFirstMessage(conversationId: string): Promise<{ sent: boolean; reason?: string }> {
  const dbConnect = (await import('@/lib/mongodb')).default;
  await dbConnect();
  const { default: SalesConversation } = await import('@/models/SalesConversation');
  const { getSalesAgentConfig, composeFirstMessage } = await import('@/services/sales/salesAgent');
  const { sendOutboundMessage } = await import('@/services/whatsapp/send');
  const { preSalesSendBlockedReason, claimSalesSend, releaseSalesSend } = await import('@/services/sales/preSalesPolicy');

  const blocked = await preSalesSendBlockedReason({ kind: 'invite', step: 'first', conversationId });
  if (blocked) {
    // Visible on Nurturing Configuration → Skipped messages.
    const { logSalesSkip } = await import('@/services/sales/preSalesPolicy');
    await logSalesSkip({ reason: blocked, category: 'invitation', conversationId });
    return { sent: false, reason: blocked };
  }
  if (!(await claimSalesSend(conversationId, 'first'))) return { sent: false, reason: 'already-sent' };

  const convo: any = await SalesConversation.findById(conversationId);
  const config = await getSalesAgentConfig();
  const msg = await composeFirstMessage(config, convo.scores, convo.leadName);
  const res = await sendOutboundMessage(convo.leadPhone, msg, undefined, convo.businessId.toString());
  if (!res.success) {
    await releaseSalesSend(conversationId, 'first');
    return { sent: false, reason: `send-failed: ${res.error || 'unknown'}` };
  }
  convo.messages.push({ role: 'agent', text: msg, at: new Date() });
  convo.firstSentAt = new Date();
  convo.lastAgentAt = new Date();
  await convo.save();
  return { sent: true };
}

// 7b. WhatsApp Sales Nurture drip (platform → lead, after a free audit).
// Timing (first-message delay + follow-up delays) and content come from the
// super-admin SalesAgentConfig. Durable sleeps survive restarts.
//
// Consent gate: a number sourced from the public /free-report web form has
// never been verified to belong to the person who submitted it — anyone can
// type in a third party's number. If this phone has never messaged the
// platform's WhatsApp line before, the real pitch is withheld and only a
// "reply YES" consent request is sent; the real first message + follow-up
// drip only run once salesNurtureConsented (below) fires from an affirmative
// reply. A phone that HAS messaged before (booking/report-connect/an earlier
// sales reply) skips the gate — it has already engaged with the platform.
export const salesNurtureRequested = inngest.createFunction(
  { id: 'sales-nurture-requested', triggers: [{ event: 'sales/nurture.requested' }] },
  async ({ event, step }) => {
    const { auditId } = event.data;

    const prep = await step.run('prepare-nurture', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { getSalesAgentConfig, extractScores, firstName } = await import('@/services/sales/salesAgent');
      const { default: Audit } = await import('@/models/Audit');
      const { default: Business } = await import('@/models/Business');
      const { default: User } = await import('@/models/User');
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { isWorkspaceUnlocked } = await import('@/lib/workspaceAccess');
      const { hasPhoneMessagedPlatformBefore } = await import('@/lib/whatsappConsent');

      const config = await getSalesAgentConfig();
      const { nurtureSendsEnabled } = await import('@/lib/preSalesRules');
      // Switched off: record it against the report's owner so the admin can see why nothing went out.
      const switchedOff = !config.enabled ? 'agent-disabled' : !nurtureSendsEnabled(config) ? 'nurture-disabled' : null;
      if (switchedOff) {
        const offAudit: any = await Audit.findById(auditId).select('businessId status').lean();
        const offBiz: any = offAudit?.status === 'COMPLETED' && offAudit.businessId ? await Business.findById(offAudit.businessId).select('userId phone').lean() : null;
        const offOwner: any = offBiz?.userId ? await User.findById(offBiz.userId).select('phone').lean() : null;
        return { skip: switchedOff === 'agent-disabled' ? 'agent disabled' as const : 'nurture disabled' as const, log: { reason: switchedOff, phone: offOwner?.phone || offBiz?.phone || null } };
      }

      const audit: any = await Audit.findById(auditId).lean();
      if (!audit || audit.status !== 'COMPLETED') return { skip: 'audit not completed' as const };

      const business: any = await Business.findById(audit.businessId).lean();
      if (!business) return { skip: 'no business' as const };
      if (business.auditNurtureSentAt) return { skip: 'already sent' as const };
      // A super-admin report marked "don't send on WhatsApp" gets no sales message either.
      if (business.adminFreeReport?.sendWhatsApp === false && (!business.adminFreeReport.auditId || business.adminFreeReport.auditId === String(audit._id))) {
        return { skip: 'admin chose not to send on WhatsApp' as const };
      }

      const owner: any = business.userId
        ? await User.findById(business.userId).select('fullName phone subscriptionPlan').lean()
        : null;
      if (isWorkspaceUnlocked({ subscriptionStatus: business.subscriptionStatus, userSubscriptionPlan: owner?.subscriptionPlan, businessCreatedAt: business.createdAt, trialEndsAt: business.trialEndsAt, trialCancelledAt: business.trialCancelledAt, paymentGraceEndsAt: business.paymentGraceEndsAt, paymentAccessHold: business.paymentAccessHold, creditAccessUntil: business.creditAccessUntil })) {
        return { skip: 'already subscribed' as const };
      }
      const phone = owner?.phone || business.phone;
      if (!phone) return { skip: 'no phone' as const };

      // P0 FIX (post-implementation-audit) — this owner/business phone may
      // already have an existing, HUMAN-owned Lead under the platform
      // tenant from an earlier, unrelated interaction (e.g. they previously
      // messaged the Report/Booking line, or were manually flagged HUMAN) —
      // this first-touch nurture cycle had no awareness of that at all
      // before starting a brand-new SalesConversation and sending a cold
      // consent/pitch message. Checked here, before creating anything or
      // writing the send-once auditNurtureSentAt guard, so a HUMAN-owned
      // phone gets neither a new conversation nor a message; a normal,
      // never-contacted phone proceeds exactly as before.
      const { normalizePhoneE164, phoneDedupeKey } = await import('@/lib/phone');
      const { default: Lead } = await import('@/models/Lead');
      const { isHumanOwned, isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
      const {
        ensurePlatformLeadForReportPhone,
        linkPlatformLeadAudit,
      } = await import('@/services/leads/platformProspectEntry');
      const normalizedOwnerPhone = normalizePhoneE164(phone) || phone;
      // Ensure a Platform Lead exists before nurture (same upsert as free-report).
      // Free-report already created it at submit; this covers report-connect /
      // other audit paths that reach nurture without a prior form submit.
      let existingLead: any = await Lead.findOne({ phone: normalizedOwnerPhone, tenantId: 'gmbboost-internal' });
      if (!existingLead) {
        const leadId = await ensurePlatformLeadForReportPhone({
          phone: normalizedOwnerPhone,
          name: usablePersonName(owner?.fullName) || business.name || normalizedOwnerPhone,
          businessName: business.name || undefined,
        });
        if (leadId) {
          existingLead = await Lead.findById(leadId);
        }
      }
      if (existingLead && !existingLead.auditId) {
        await linkPlatformLeadAudit(existingLead._id, audit._id).catch(() => {});
      }
      if (isHumanOwned(existingLead) || isOptedOutOrDoNotContact(existingLead)) {
        return { skip: 'human-owned-or-opted-out' as const, log: { reason: isHumanOwned(existingLead) ? 'human-owned' : 'opted-out-or-do-not-contact', phone: normalizedOwnerPhone, leadId: existingLead?._id ? String(existingLead._id) : null } };
      }
      // Pre-sales eligibility (Oct 2026): no invitation for someone who has
      // started a trial or paid (checked by workspace, not only the Lead),
      // already has a demo in hand, declined, or is in another live thread.
      const { preSalesSendBlockedReason } = await import('@/services/sales/preSalesPolicy');
      const notEligible = await preSalesSendBlockedReason({ kind: 'invite', phone: normalizedOwnerPhone, leadId: existingLead?._id, businessId: business._id });
      if (notEligible) return { skip: `not eligible: ${notEligible}`, log: { reason: notEligible, phone: normalizedOwnerPhone, leadId: existingLead?._id ? String(existingLead._id) : null } };

      const phoneKey = phoneDedupeKey(phone);
      if (phoneKey && await SalesConversation.exists({ phoneKey, status: 'active' })) {
        return { skip: 'sales conversation already active' as const };
      }
      // Send-once guard, claimed atomically BEFORE the conversation exists —
      // a duplicate or concurrent run for the same business stops here.
      const claimedNurture = await Business.findOneAndUpdate(
        { _id: business._id, auditNurtureSentAt: null },
        { $set: { auditNurtureSentAt: new Date() } }
      );
      if (!claimedNurture) return { skip: 'already sent' as const };
      const priorContact = await hasPhoneMessagedPlatformBefore(phoneKey);
      const scores = extractScores(audit, business);
      const { snapshotFromStoredAgent } = await import('@/services/nurture/nurtureSchedule');
      const nurtureTiming = snapshotFromStoredAgent(config);
      const convo = await SalesConversation.create({
        businessId: business._id,
        auditId: audit._id,
        leadPhone: normalizePhoneE164(phone) || phone,
        phoneKey,
        // Business name until the owner gives theirs — never the "New User" placeholder.
        leadName: usablePersonName(owner?.fullName) || business.name || '',
        status: 'active',
        consentStatus: priorContact ? 'not_required' : 'pending',
        scores,
        nurtureConfigVersion: nurtureTiming.version,
        nurtureTiming,
      });

      return {
        conversationId: convo._id.toString(),
        phone,
        leadName: usablePersonName(owner?.fullName) || business.name || '',
        needsConsent: !priorContact,
        // Never in the same few minutes as the report itself.
        firstDelayMinutes: Math.max(SALES_INVITE_MIN_DELAY_MINUTES, config.firstMessage.delayMinutes || 0),
        followUpCount: Math.min(config.followUps.length, SALES_FOLLOW_UP_LIMIT),
      };
    });

    if ('skip' in prep) {
      const log = (prep as { log?: { reason: string; phone?: string | null; leadId?: string | null } }).log;
      if (log?.phone || log?.leadId) {
        await step.run('record-preparation-skip', async () => {
          const { logSalesSkip } = await import('@/services/sales/preSalesPolicy');
          await logSalesSkip({ category: 'preparation', reason: log.reason, phone: log.phone ?? null, leadId: log.leadId ?? undefined });
        });
      }
      return { skipped: prep.skip };
    }

    if (prep.firstDelayMinutes > 0) {
      await step.sleep('wait-before-first', `${prep.firstDelayMinutes}m`);
    }

    const quietBeforeFirst = await step.run('quiet-before-first', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { minutesUntilSalesSendable } = await import('@/lib/preSalesRules');
      const convo: any = await SalesConversation.findById(prep.conversationId).select('nurtureTiming').lean();
      const timing = convo?.nurtureTiming;
      if (timing?.firstMessage?.enabled === false) return -1;
      // Quiet hours only when switched on in Nurturing Configuration, in its timezone.
      return minutesUntilSalesSendable(new Date(), timing?.quietHours, timing?.timezone);
    });
    if (quietBeforeFirst < 0) return { skipped: 'first-message-disabled' };
    if (quietBeforeFirst > 0) {
      await step.sleep('quiet-wait-before-first', `${quietBeforeFirst}m`);
    }

    if (prep.needsConsent) {
      // Send the consent request only. No real pitch, no follow-up drip —
      // those run in salesNurtureConsented once (if) an affirmative reply
      // arrives (see the SalesConversation branch in the WhatsApp webhook).
      await step.run('send-consent-request', async () => {
        const dbConnect = (await import('@/lib/mongodb')).default;
        await dbConnect();
        const { default: SalesConversation } = await import('@/models/SalesConversation');
        const { default: Business } = await import('@/models/Business');
        const { sendOutboundMessage } = await import('@/services/whatsapp/send');
        const { sendTemplateMessage } = await import('@/services/twilio/client');
        const { CONSENT_REQUEST_MESSAGE } = await import('@/lib/whatsappConsent');
        const { WA_TEMPLATES } = await import('@/lib/whatsappTemplates');

        const convo: any = await SalesConversation.findById(prep.conversationId);
        if (!convo || convo.status !== 'active' || convo.consentStatus !== 'pending') return;
        // Final check right before sending, then a send-once claim (retries / overlapping runs).
        const { preSalesSendBlockedReason, claimSalesSend, releaseSalesSend, logSalesSkip } = await import('@/services/sales/preSalesPolicy');
        const consentBlocked = await preSalesSendBlockedReason({ kind: 'invite', step: 'consent', conversationId: prep.conversationId });
        if (consentBlocked) {
          await logSalesSkip({ reason: consentBlocked, category: 'consent', conversationId: prep.conversationId });
          return;
        }
        if (!(await claimSalesSend(prep.conversationId, 'consent'))) return;

        // This is a cold, business-initiated first touch — never inside a
        // 24h session window — so it must go out as an approved template,
        // not free text. growwmatics_sales_intro (short teaser + "YES"
        // quick-reply) is that template; it opens the session the same way
        // CONSENT_REQUEST_MESSAGE used to, so the isAffirmativeReply() gate
        // below is unchanged. Without the template nothing is sent: a cold
        // number cannot receive free text, and the generic notification
        // template must not stand in for the approved sales intro.
        let sentText = CONSENT_REQUEST_MESSAGE;
        let res;
        if (WA_TEMPLATES.salesIntro) {
          const business: any = await Business.findById(convo.businessId).select('name').lean();
          sentText = `Hi ${convo.leadName || 'there'}, this is Growwmatics AI 👋 We just completed your free Google Business Profile audit for ${business?.name || 'your business'}. Reply YES and I'll share the key findings right here on WhatsApp.`;
          res = await sendTemplateMessage(convo.leadPhone, WA_TEMPLATES.salesIntro, {
            '1': convo.leadName || 'there',
            '2': business?.name || 'your business',
          }, convo.businessId.toString());
        } else {
          const { templateConfigMissing } = await import('@/lib/whatsappDiagnostics');
          res = templateConfigMissing({ feature: 'sales-intro', template: 'copy_of_growwmatics_sales_intro', envKey: 'TWILIO_TEMPLATE_SALES_INTRO', recipient: convo.leadPhone });
        }
        if (res.success) {
          convo.messages.push({ role: 'agent', text: sentText, at: new Date() });
          convo.lastAgentAt = new Date();
          await convo.save();
        } else {
          await releaseSalesSend(prep.conversationId, 'consent');
        }
      });
      // No follow-up to an unanswered consent request: nothing is sent to a
      // number that hasn't opted in, and it isn't re-nudged.
      return { success: true, conversationId: prep.conversationId, awaitingConsent: true };
    }

    // Send first message (the one invitation).
    const firstSent = await step.run('send-first-message', () => sendSalesFirstMessage(prep.conversationId));
    // No invitation went out (blocked at send time — already recorded) → there is nothing to follow up.
    if (!firstSent.sent && firstSent.reason !== 'already-sent') return { skipped: `invitation not sent: ${firstSent.reason}` };

    await runSalesFollowUpDrip(step, prep.conversationId, prep.followUpCount);

    return { success: true, conversationId: prep.conversationId };
  }
);

// 7b-ii. Fires once a lead who was gated behind the consent request (above)
// replies affirmatively — sends the real pitch immediately (no delay; they
// just actively opted in) and then runs the same follow-up drip.
export const salesNurtureConsented = inngest.createFunction(
  { id: 'sales-nurture-consented', triggers: [{ event: 'sales/nurture.consented' }] },
  async ({ event, step }) => {
    const { conversationId } = event.data;

    const prep = await step.run('prepare-consented-nurture', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { getSalesAgentConfig } = await import('@/services/sales/salesAgent');

      const convo: any = await SalesConversation.findById(conversationId);
      if (!convo || convo.status !== 'active' || convo.consentStatus !== 'granted') {
        return { skip: 'not eligible' as const };
      }

      // P0 FIX (post-implementation-audit) — time passes between the
      // original consent request and this affirmative-reply trigger firing
      // (the lead has to actually reply), during which the lead could have
      // been handed off to HUMAN via any other agent. Same read-only,
      // never-creates-a-Lead resolution as every other platform-side check
      // in this file.
      const { normalizePhoneE164 } = await import('@/lib/phone');
      const { default: Lead } = await import('@/models/Lead');
      const { isHumanOwned, isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
      const normalizedConsentedPhone = normalizePhoneE164(convo.leadPhone) || convo.leadPhone;
      const consentedLead: any = await Lead.findOne({ phone: normalizedConsentedPhone, tenantId: 'gmbboost-internal' });
      if (isHumanOwned(consentedLead) || isOptedOutOrDoNotContact(consentedLead)) {
        return { skip: 'human-owned-or-opted-out' as const };
      }

      const config = await getSalesAgentConfig();
      if (!config.enabled) return { skip: 'agent disabled' as const };
      return { followUpCount: Math.min(config.followUps.length, SALES_FOLLOW_UP_LIMIT) };
    });

    if ('skip' in prep) return { skipped: prep.skip };

    // They just replied YES — the findings go out now (a response, not a cold pitch).
    const firstSent = await step.run('send-first-message-after-consent', () => sendSalesFirstMessage(conversationId));
    if (!firstSent.sent && firstSent.reason !== 'already-sent') return { skipped: `first message not sent: ${firstSent.reason}` };

    await runSalesFollowUpDrip(step, conversationId, prep.followUpCount);

    return { success: true, conversationId };
  }
);

// Shared fallback for salesAgentReply/bookingAgentReply below: a lead who
// just texted an agent that's currently turned off used to get nothing back
// at all — no menu, no acknowledgement. This fires every time a reply would
// otherwise be produced but the config says the agent is disabled.
const AGENT_DISABLED_FALLBACK_MESSAGE = "Thanks for reaching out — a team member will get back to you shortly.";
// Sent once when a lead says they're not interested — no further sales messages follow.
const SALES_DECLINED_ACK_MESSAGE = "No problem — thanks for letting us know. We won't send you any more follow-ups. If you ever want help with your Google profile, just message us here.";

// 7c. Live inbound reply from a sales lead → AI sales-agent response.
export const salesAgentReply = inngest.createFunction(
  { id: 'sales-agent-reply', retries: 2, triggers: [{ event: 'sales/agent.reply' }] },
  async ({ event, step }) => {
    const { conversationId, body } = event.data;
    await step.run('reply', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { getSalesAgentConfig, composeAgentReply } = await import('@/services/sales/salesAgent');
      const { sendOutboundMessage } = await import('@/services/whatsapp/send');

      const convo: any = await SalesConversation.findById(conversationId);
      if (!convo || convo.status !== 'active') return;

      // Converted out of pre-sales (Oct 2026): a workspace that started a
      // trial or paid is a customer even if no platform Lead matches this
      // phone. Close the sales thread and hand the message to support — the
      // same path the webhook takes for a customer with no sales thread.
      const { trialOrPaidForPhone, cancelGenericSalesActions, claimSalesSend, releaseSalesSend } = await import('@/services/sales/preSalesPolicy');
      if (await trialOrPaidForPhone(convo.leadPhone, convo.businessId)) {
        convo.status = 'completed';
        await convo.save();
        // Segment 4A: deterministic support intake — the message is captured
        // and acknowledged once (no AI, no sales content).
        const { identifySupportSender, captureSupportMessage } = await import('@/services/support/supportIntake');
        const sender = await identifySupportSender(convo.leadPhone);
        await captureSupportMessage({
          phone: convo.leadPhone,
          profileName: convo.leadName || '',
          body: body || '',
          match: 'sales_handoff',
          sender: { ...sender, businessId: sender.businessId || convo.businessId },
        });
        return;
      }

      // P0 FIX — SalesConversation has no leadId field at all (confirmed:
      // it's keyed by businessId+phone, not Lead — see LeadEvent.ts's
      // file-level comment), which made the OLD `if (convo.leadId && body)`
      // guard permanently dead code: it never ran for any Sales
      // conversation, so a HUMAN-owned lead kept receiving AI replies from
      // this agent indefinitely. Fixed by resolving the Lead the SAME way
      // customerActivation.ts and supportAgentReply already do — a
      // read-only lookup by phone under the platform tenant, never creating
      // a Lead as a side effect of this safety check (a Sales conversation
      // with no matching Lead simply has nothing to be human-owned by, and
      // proceeds normally).
      //
      // checkHandoffTriggers() itself already covers BOTH "already
      // HUMAN-owned" (re-notifies, returns handedOff:true, changes
      // nothing) and "a trigger fires on THIS turn" (explicit request /
      // low-confidence streak / stuck-hot-lead) — used whenever there's a
      // message body to evaluate. A bare isHumanOwned() check is ALSO run
      // unconditionally (not gated on `body`) as a defensive fallback: an
      // empty/falsy body must never be a way to skip the "already
      // HUMAN-owned" stop, even though every real inbound message has one.
      const { normalizePhoneE164 } = await import('@/lib/phone');
      const { default: Lead } = await import('@/models/Lead');
      const normalizedSalesPhone = normalizePhoneE164(convo.leadPhone) || convo.leadPhone;
      const salesLead: any = await Lead.findOne({ phone: normalizedSalesPhone, tenantId: 'gmbboost-internal' });

      // P0 STOP conditions for the ENTIRE sales-agent turn — checked before
      // extraction, NBA, AND the generic composeAgentReply fallback below.
      // Previously only isHumanOwned was checked here; a lead that had
      // converted (currentAgent IN_HOUSE / currentStage CUSTOMER after
      // payment) or opted out still got an AI sales reply from the generic
      // fallback path (the NBA executor's own re-check only gates the
      // executor branch, not the fallback). salesReplyBlockedReason unions
      // all three — see its doc comment.
      const { salesReplyBlockedReason } = await import('@/services/agentHandoff/isHumanOwned');
      const blockedReason = salesReplyBlockedReason(salesLead);
      if (blockedReason) {
        const { logLeadEvent } = await import('@/services/leadEvents');
        logLeadEvent(
          'NURTURE_ACTION_SKIPPED',
          { reason: blockedReason, agent: 'sales-agent', category: 'live-reply' },
          'sales-agent',
          { leadId: salesLead?._id, phone: convo.leadPhone, conversationType: 'sales', conversationId: convo._id }
        );
        return;
      }

      // A reply supersedes anything still queued for this lead: the live
      // agent answers it now, and no generic follow-up or next-best-action
      // message fires on top of that reply later.
      if (salesLead?._id && body) await cancelGenericSalesActions(salesLead._id, 'lead-replied');

      if (salesLead && body) {
        const { checkHandoffTriggers } = await import('@/services/agentHandoff/checkHandoffTriggers');
        const handoff = await checkHandoffTriggers(salesLead._id, body, 'sales-agent');
        if (handoff.handedOff) return;
      }

      // One reply per inbound message: an Inngest retry of this step after the
      // reply already went out finds the claim and sends nothing more.
      const replyKey = event.id ? `reply:${event.id}` : null;
      if (replyKey && !(await claimSalesSend(conversationId, replyKey))) return;
      const giveBackReplyClaim = async () => { if (replyKey) await releaseSalesSend(conversationId, replyKey); };
      try {

      // A reply exits silence stages back to NURTURING / SALES (unless human,
      // opted out, or already CUSTOMER — those are blocked above).
      if (
        salesLead &&
        body &&
        (salesLead.currentStage === 'UNRESPONSIVE' || salesLead.currentStage === 'LONG_TERM_NURTURE')
      ) {
        const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');
        await setLeadOwnership(
          salesLead._id,
          'SALES',
          'lead-replied-resume-nurture',
          'sales-agent',
          'NURTURING'
        ).catch((err: any) => console.warn('[salesAgentReply] resume NURTURING failed:', err?.message));
        salesLead.currentStage = 'NURTURING';
        salesLead.currentAgent = 'SALES';
      }

      const config = await getSalesAgentConfig();
      if (!config.enabled) {
        const res = await sendOutboundMessage(convo.leadPhone, AGENT_DISABLED_FALLBACK_MESSAGE, undefined, convo.businessId.toString());
        if (res.success) {
          convo.messages.push({ role: 'agent', text: AGENT_DISABLED_FALLBACK_MESSAGE, at: new Date() });
          convo.lastAgentAt = new Date();
          await convo.save();
        } else {
          await giveBackReplyClaim();
        }
        return;
      }

      const history = convo.messages
        .slice(-10)
        .map((m: any) => ({ role: m.role === 'lead' ? 'lead' as const : 'agent' as const, text: m.text }));

      // --- Lead intelligence: extract NOW (awaited) so the NBA executor
      // below acts on THIS message's intent/score/objections, not stale
      // state. Still safe if it fails (extractLeadIntelligence never throws —
      // returns null) — we just fall through to the generic reply.
      //
      // This whole handler is a single step.run('reply', …), so an Inngest
      // retry of a later failure (compose/send/save) re-runs this extraction
      // too. That's now harmless for scoring: applyExtraction dedupes each
      // (signal, message) behavioral signature via Lead.scoredSignalKeys, so
      // a re-processed DEMO_REQUESTED/PRICING_QUESTION/etc no longer stacks
      // another +N onto leadScore. Intent/objections merges were already
      // idempotent (set-if-changed / merge-by-type).
      if (salesLead && body) {
        try {
          const { extractLeadIntelligence } = await import('@/services/leadIntelligence/extract');
          await extractLeadIntelligence(salesLead._id, body, history);
        } catch (err: any) {
          console.warn('[salesAgentReply] lead intelligence extraction failed:', err?.message);
        }
      }

      // Declined ("not interested"): one short acknowledgement instead of
      // another pitch, and this sales thread ends. A later message from them
      // starts fresh through the normal menu / demo / report routing.
      if (salesLead && body) {
        const { default: Lead } = await import('@/models/Lead');
        const now: any = await Lead.findById(salesLead._id).select('intent').lean();
        if (now?.intent === 'NOT_INTERESTED') {
          const res = await sendOutboundMessage(convo.leadPhone, SALES_DECLINED_ACK_MESSAGE, undefined, convo.businessId.toString());
          if (res.success) convo.messages.push({ role: 'agent', text: SALES_DECLINED_ACK_MESSAGE, at: new Date() });
          else await giveBackReplyClaim();
          convo.status = 'stopped';
          convo.lastAgentAt = new Date();
          await convo.save();
          await cancelGenericSalesActions(salesLead._id, 'not-interested');
          return;
        }
      }

      // --- NBA EXECUTION: for a fresh Lead whose decided next action is one
      // the executor handles deterministically better than a generic
      // conversational reply (approved pricing block, objection response,
      // demo nudge, human handoff, signup link), let the executor own the
      // reply. Everything else falls through to composeAgentReply below.
      // decideNextAction already ran inside extractLeadIntelligence and wrote
      // Lead.nextBestAction; re-read the lead to get it.
      const NBA_OWNS_REPLY = new Set([
        'SEND_PRICING', 'HANDLE_OBJECTION', 'OFFER_DEMO', 'SCHEDULE_DEMO',
        'HUMAN_HANDOFF', 'OFFER_SUBSCRIPTION', 'FOLLOW_UP_AFTER_DEMO', 'REENGAGE',
        // Stored educate/value/qualify actions must send as decided, not only
        // via the generic composer fall-through.
        'EDUCATE', 'SHOW_VALUE', 'SHARE_USE_CASE', 'ANSWER_QUESTION', 'ASK_QUALIFICATION',
      ]);
      if (salesLead && body) {
        const { default: Lead } = await import('@/models/Lead');
        const fresh: any = await Lead.findById(salesLead._id).select('nextBestAction currentAgent').lean();
        const nba = fresh?.nextBestAction as string | undefined;
        if (nba && NBA_OWNS_REPLY.has(nba)) {
          const { executeNextAction } = await import('@/services/nba/executeNextAction');
          const result = await executeNextAction(salesLead._id, nba as any, {
            trigger: 'reply',
            lastInboundText: body,
            history,
            businessId: convo.businessId?.toString(),
          });
          if (result.outcome === 'sent' || result.outcome === 'handoff') {
            // Executor produced the reply / did the transition. Record its
            // text into the conversation transcript so the next turn's
            // history is complete, then stop here.
            if (result.outcome === 'sent' && result.text) {
              convo.messages.push({ role: 'agent', text: result.text, at: new Date() });
            }
            convo.lastAgentAt = new Date();
            await convo.save();
            return;
          }
          // skipped/noop/deferred → fall through to the generic reply below.
        }
      }

      // Continuity beyond this thread: their latest demo booking and the
      // most recent demo-booking conversation (e.g. a cancelled or held demo).
      const replyContext = await (async () => {
        const { phoneDedupeKey } = await import('@/lib/phone');
        const { default: BookingConversation } = await import('@/models/BookingConversation');
        const { default: DemoBooking } = await import('@/models/DemoBooking');
        const key = phoneDedupeKey(convo.leadPhone);
        const [lastBooking, lastDemo]: any[] = await Promise.all([
          key ? BookingConversation.findOne({ phoneKey: key }).sort({ updatedAt: -1 }).select('messages').lean() : null,
          salesLead?._id ? DemoBooking.findOne({ leadId: salesLead._id }).sort({ updatedAt: -1 }).select('status date timeSlot meetingLink').lean() : null,
        ]);
        return {
          demo: lastDemo ? { status: lastDemo.status, whenLabel: lastDemo.date && lastDemo.timeSlot ? `${lastDemo.date} at ${lastDemo.timeSlot}` : null, meetingLink: lastDemo.meetingLink ?? null } : null,
          earlier: lastBooking?.messages?.length ? { label: 'demo-booking conversation', messages: lastBooking.messages } : null,
        };
      })().catch(() => undefined);
      const reply = await composeAgentReply(config, convo, replyContext);
      const res = await sendOutboundMessage(convo.leadPhone, reply, undefined, convo.businessId.toString());
      if (res.success) {
        convo.messages.push({ role: 'agent', text: reply, at: new Date() });
        convo.lastAgentAt = new Date();
        await convo.save();

        const { logLeadEvent } = await import('@/services/leadEvents');
        logLeadEvent('MESSAGE_SENT', { channel: 'whatsapp', conversationStatus: convo.status, source: 'AGENT_REPLY' }, 'sales-agent', {
          leadId: salesLead?._id,
          phone: convo.leadPhone,
          conversationType: 'sales',
          conversationId: convo._id,
        });
      } else {
        await giveBackReplyClaim();
      }
      } catch (err) {
        await giveBackReplyClaim();
        throw err;
      }
    });
    return { success: true };
  }
);

// 7d. Live inbound from a demo prospect → AI BOOKING-agent response.
// GrowwMatics-owned, owner-only line. The agent qualifies the prospect
// (name + business), then hands off to a DETERMINISTIC slot-offering step
// backed by real Google Calendar availability (Phase 6 — see
// services/calendar/googleCalendar.ts and bookingAgent.ts's
// pickSlotFromReply) rather than letting the LLM invent or confirm a
// specific time. Files the CRM lead once name+business are known; files the
// DemoBooking only once a real calendar event is actually created.
export const bookingAgentReply = inngest.createFunction(
  { id: 'booking-agent-reply', retries: 2, triggers: [{ event: 'booking/agent.reply' }] },
  async ({ event, step }) => {
    // `body` (the raw inbound text) was already being sent alongside
    // conversationId by every caller of this event but wasn't read here
    // until now — needed as the message to classify for intelligence
    // extraction below.
    const { conversationId, body } = event.data;

    await step.run('reply', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: BookingConversation } = await import('@/models/BookingConversation');
      const { default: Lead } = await import('@/models/Lead');
      const { default: Activity } = await import('@/models/Activity');
      const { getBookingAgentConfig } = await import('@/services/booking/bookingAgent');
      const { sendOutboundMessage } = await import('@/services/whatsapp/send');

      const convo: any = await BookingConversation.findById(conversationId);
      if (!convo || convo.status === 'stopped') return;

      // Opt-out stays silent. A human handoff does not: the customer still
      // gets one reply, and a message that names a time is still booked.
      if (convo.leadId) {
        const { isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
        const bookingLead: any = await Lead.findById(convo.leadId).select('nurtureStatus currentStage');
        if (isOptedOutOrDoNotContact(bookingLead)) {
          const { logLeadEvent } = await import('@/services/leadEvents');
          logLeadEvent(
            'NURTURE_ACTION_SKIPPED',
            { reason: 'opted-out-or-do-not-contact', agent: 'demo-agent' },
            'demo-agent',
            { leadId: convo.leadId, phone: convo.leadPhone, conversationType: 'booking', conversationId: convo._id }
          );
          return;
        }
      }

      const config = await getBookingAgentConfig();
      if (!config.enabled) {
        const res = await sendOutboundMessage(convo.leadPhone, AGENT_DISABLED_FALLBACK_MESSAGE, convo.leadId?.toString());
        if (res.success) {
          convo.messages.push({ role: 'agent', text: AGENT_DISABLED_FALLBACK_MESSAGE, at: new Date() });
          await convo.save();
        }
        return;
      }

      // A message naming a day or time goes straight to the booking steps,
      // before the human-handoff check, so "Today 2 pm" still gets today's
      // times to tap.
      const { parseDemoTimeRequest, parseDemoDate } = await import('@/services/calendar/demoScheduling');
      const timezone = config.timezone || 'Asia/Kolkata';
      const namedTime = parseDemoTimeRequest(body || '', new Date(), timezone)
        || parseDemoDate(body || '', new Date(), timezone);
      // Twilio sends a tapped list row as its id ("2") and the "Another day"
      // row as 'other-date' — a tap on a list the bot just sent is booked
      // too, even after a handoff.
      const { pickOfferedSlotIndex, isOtherDateChoice } = await import('@/services/whatsapp/slotButtons');
      const tapped = convo.status === 'awaiting_slot_selection' && (
        isOtherDateChoice(body || '')
        || pickOfferedSlotIndex(body || '', (convo.offeredSlots || []).map((s: any) => ({ date: s.date, time: s.time }))) !== null
      );
      if ((namedTime || tapped) && convo.status !== 'booked') {
        convo.schedulingHandoffAt = undefined;
        if (convo.status === 'awaiting_slot_selection') await handleSlotSelection(convo, body, config);
        else await handleCollecting(convo, body, config, Lead, Activity);
        await convo.save();
        return;
      }

      // Phase 8 — human-handoff check, BEFORE generating any AI reply.
      // Only runs once convo.leadId exists (set once name+business are
      // collected in handleCollecting) — the very first turn or two of a
      // brand-new booking conversation has no Lead yet to hand off.
      if (convo.leadId && body) {
        const { checkHandoffTriggers } = await import('@/services/agentHandoff/checkHandoffTriggers');
        const handoff = await checkHandoffTriggers(convo.leadId, body, 'demo-agent');
        if (handoff.handedOff) {
          // A person already owns this chat: stay silent — the message is
          // saved on the conversation and the team was just notified. The
          // "a team member will help" line is sent only when the handoff
          // happens, never again on every later message.
          if (!handoff.alreadyHuman) {
            const { SCHEDULE_HANDOFF_ONCE } = await import('@/services/whatsapp/prospectChoice');
            await deliverBookingReply(convo, SCHEDULE_HANDOFF_ONCE);
          }
          await convo.save();
          return;
        }
      }

      if (convo.status === 'booked') {
        await handleBookedReply(convo, body, config);
      } else if (convo.status === 'awaiting_slot_selection') {
        await handleSlotSelection(convo, body, config);
      } else {
        await handleCollecting(convo, body, config, Lead, Activity);
      }
      await convo.save();

      // Fire-and-forget — NOT awaited, so a slow/failed Groq extraction call
      // can never delay or affect the WhatsApp reply already sent above.
      // Only fires once convo.leadId exists — earlier turns have no Lead
      // yet to extract onto, same reasoning as the Sales agent above.
      if (convo.leadId && body) {
        const history = convo.messages
          .slice(-10)
          .map((m: any) => ({ role: m.role === 'lead' ? 'lead' as const : 'agent' as const, text: m.text }));
        import('@/services/leadIntelligence/extract')
          .then(({ extractLeadIntelligence }) => extractLeadIntelligence(convo.leadId, body, history))
          .catch((err) => console.warn('[bookingAgentReply] lead intelligence extraction failed:', err?.message));
      }
    });

    return { success: true };
  }
);

/**
 * `active` — ask which day (Today / Tomorrow / Other date), then list that day's open times.
 * A typed time is never booked directly: the lead taps one of the listed times.
 * Known lead/audit fields are reused and are not asked again.
 */
async function handleCollecting(convo: any, body: string, config: any, Lead: any, _activity: any): Promise<void> {
  const { parseDemoDate } = await import('@/services/calendar/demoScheduling');
  const { isOtherDateChoice, ASK_DAY, ASK_CUSTOM_DATE } = await import('@/services/whatsapp/slotButtons');

  await hydrateBookingDetails(convo, Lead);
  await ensureBookingLead(convo, Lead);

  if (isOtherDateChoice(body || '')) {
    await askCustomDate(convo, ASK_CUSTOM_DATE);
    return;
  }
  const date = parseDemoDate(body || '', new Date(), config.timezone || 'Asia/Kolkata', { expectingDate: Boolean(convo.datePrompt) });
  if (date) {
    await offerDay(convo, date);
    return;
  }
  if (convo.datePrompt === 'custom-date') {
    await askCustomDate(convo, `Sorry, I couldn't read that date. ${ASK_CUSTOM_DATE}`);
    return;
  }
  await askDemoDay(convo, convo.datePrompt ? `Sorry, I didn't catch that. ${ASK_DAY}` : ASK_DAY);
}

/** Sends Today / Tomorrow / Other date buttons. Hands off to a person when no salesperson calendar is connected. */
async function askDemoDay(convo: any, intro: string): Promise<void> {
  const { hasConnectedCalendar } = await import('@/services/calendar/bookDemoOnCalendar');
  if (!(await hasConnectedCalendar())) {
    await pauseAutomatedScheduling(convo, 'no-salesperson-calendar');
    return;
  }
  const { DAY_CHOICE_BUTTONS, dayChoiceText } = await import('@/services/whatsapp/slotButtons');
  convo.status = 'active';
  convo.datePrompt = 'day-choice';
  convo.offeredSlots = [];
  await sendButtonsOrText(convo, intro, DAY_CHOICE_BUTTONS, dayChoiceText(intro));
}

/** Asks the lead to type a date. The next bare number ("12") is then read as the 12th. */
async function askCustomDate(convo: any, text: string): Promise<void> {
  convo.status = 'active';
  convo.datePrompt = 'custom-date';
  convo.offeredSlots = [];
  await deliverBookingReply(convo, text);
}

/** Lists the open times on one day, or offers the next open days when that day has none. */
async function offerDay(convo: any, date: string): Promise<void> {
  const { openTimesOnDay } = await import('@/services/calendar/bookDemoOnCalendar');
  const { spreadSlots } = await import('@/services/calendar/demoScheduling');
  const { MAX_LISTED_SLOTS, ASK_DAY, dateButtons, dateLabel } = await import('@/services/whatsapp/slotButtons');

  const day = await openTimesOnDay(date);
  if (!day.connected) {
    await pauseAutomatedScheduling(convo, 'no-salesperson-calendar');
    return;
  }
  const label = dateLabel(date);
  if (day.slots.length) {
    await presentSlots(convo, spreadSlots(day.slots, MAX_LISTED_SLOTS), `Open times on ${label}. Tap one to book your demo.`);
    return;
  }
  if (day.problem === 'past' || day.problem === 'too-far') {
    const why = day.problem === 'past' ? `${label} has already passed.` : `${label} is too far ahead to book right now.`;
    await askDemoDay(convo, `${why} ${ASK_DAY}`);
    return;
  }
  if (!day.nextDates.length) {
    await pauseAutomatedScheduling(convo, 'no-open-slot');
    return;
  }
  const intro = `There are no open times on ${label}. Pick another day.`;
  convo.status = 'active';
  convo.datePrompt = 'day-choice';
  convo.offeredSlots = [];
  await sendButtonsOrText(
    convo,
    intro,
    dateButtons(day.nextDates),
    `${intro}\n\n${day.nextDates.map(dateLabel).join('\n')}\n\nType one of these dates, or any other date.`
  );
}

/** Quick-reply buttons, or the given text when buttons cannot be sent (e.g. outside the 24-hour window). */
async function sendButtonsOrText(convo: any, body: string, buttons: { id: string; title: string }[], fallback: string): Promise<void> {
  const { sendButtonChoice } = await import('@/services/whatsapp/send');
  const res = await sendButtonChoice(convo.leadPhone, body, buttons, convo.leadId?.toString());
  if (res.success) {
    convo.messages.push({ role: 'agent', text: `${body} [${buttons.map((button) => button.title).join(' | ')}]`, at: new Date() });
    return;
  }
  // Same choices as text (an in-session reply) — logged so the button failure is visible.
  const { logWhatsAppDiagnostic, redactPhone } = await import('@/lib/whatsappDiagnostics');
  logWhatsAppDiagnostic({ event: 'whatsapp_send_failed', feature: 'booking-buttons', kind: res.errorKind || 'SEND_FAILED', errorCode: res.errorCode, correlationId: res.correlationId, recipient: redactPhone(convo.leadPhone), detail: `sending the same choices as text: ${res.error || ''}` });
  await deliverBookingReply(convo, fallback);
}

async function hydrateBookingDetails(convo: any, Lead: any): Promise<void> {
  const details = {
    name: '', businessName: '', businessType: '', location: '',
    email: '', preferredDate: '', preferredTime: '', notes: '',
    ...(convo.details || {}),
  };
  const { normalizePhoneE164 } = await import('@/lib/phone');
  const phone = normalizePhoneE164(convo.leadPhone) || convo.leadPhone;
  const lead: any = convo.leadId
    ? await Lead.findById(convo.leadId).lean()
    : await Lead.findOne({ phone, tenantId: 'gmbboost-internal' }).lean();
  if (lead) {
    if (!details.name && lead.name && lead.name !== 'New User' && lead.name !== phone) details.name = lead.name;
    if (!details.businessName && lead.businessType && lead.businessType !== phone) details.businessName = lead.businessType;
    if (lead.auditId && (!details.businessName || !details.location)) {
      const { default: Audit } = await import('@/models/Audit');
      const audit: any = await Audit.findById(lead.auditId).select('businessName city location address').lean();
      if (audit?.businessName && !details.businessName) details.businessName = audit.businessName;
      if (!details.location) details.location = audit?.city || audit?.location || audit?.address || '';
    }
  }
  if (!details.name && convo.leadName && convo.leadName !== 'New User') details.name = convo.leadName;
  convo.details = details;
}

async function ensureBookingLead(convo: any, Lead: any): Promise<any> {
  const { normalizePhoneE164 } = await import('@/lib/phone');
  const { isConvertedCustomer } = await import('@/services/agentHandoff/isHumanOwned');
  const phone = normalizePhoneE164(convo.leadPhone) || convo.leadPhone;
  const tenantId = 'gmbboost-internal';
  let lead: any = convo.leadId ? await Lead.findById(convo.leadId) : await Lead.findOne({ phone, tenantId });
  if (!lead) {
    lead = await Lead.create({
      tenantId,
      name: convo.details?.name || convo.leadName || phone,
      phone,
      source: 'WhatsApp',
      leadType: 'Platform Prospect',
      status: 'active',
      businessType: convo.details?.businessName || undefined,
    });
  }
  convo.leadId = lead._id;
  if (lead.currentAgent !== 'DEMO' && lead.currentAgent !== 'HUMAN' && !isConvertedCustomer(lead)) {
    const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');
    await setLeadOwnership(lead._id, 'DEMO', 'demo-requested', 'demo-agent', 'DEMO_REQUESTED').catch((err: any) => {
      console.warn('[bookingAgent] demo ownership failed:', err?.message);
    });
  }
  return lead;
}

/** Marks the lead human-owned and stops further automated booking replies. Does not send. */
async function markSchedulingPaused(convo: any, reason: string, detail?: string): Promise<void> {
  if (convo.schedulingHandoffAt) return;
  console.warn(`[bookingAgent] demo handed to a person (${reason})${detail ? `: ${detail}` : ''} — conversation ${convo._id}`);
  convo.schedulingHandoffAt = new Date();
  if (!convo.leadId) return;
  const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');
  const { default: Lead } = await import('@/models/Lead');
  const { logLeadEvent } = await import('@/services/leadEvents');
  await setLeadOwnership(convo.leadId, 'HUMAN', reason, 'demo-agent').catch((err: any) => {
    console.warn('[bookingAgent] scheduling handoff ownership failed:', err?.message);
  });
  await Lead.updateOne(
    { _id: convo.leadId },
    { $set: { humanHandoff: { active: true, reason, since: new Date() } } }
  );
  logLeadEvent(
    'HUMAN_HANDOFF',
    { reason, ...(detail ? { detail: detail.slice(0, 300) } : {}) },
    'demo-agent',
    { leadId: convo.leadId, phone: convo.leadPhone, conversationType: 'booking', conversationId: convo._id }
  );
}

/** Sends the scheduling handoff once, then marks the lead human-owned so later replies stay silent. */
async function pauseAutomatedScheduling(convo: any, reason: string): Promise<void> {
  if (convo.schedulingHandoffAt) return; // already told them once — the team takes it from here
  const { SCHEDULE_HANDOFF_ONCE } = await import('@/services/whatsapp/prospectChoice');
  await deliverBookingReply(convo, SCHEDULE_HANDOFF_ONCE);
  const toldThem = (convo.messages || []).some((message: any) => message.role === 'agent' && message.text === SCHEDULE_HANDOFF_ONCE);
  if (toldThem) await markSchedulingPaused(convo, reason);
}

async function deliverBookingReply(
  convo: any,
  message: string,
  options?: { confirmation?: boolean }
): Promise<void> {
  const { sendOutboundMessage } = await import('@/services/whatsapp/send');
  const send = async (text: string) => sendOutboundMessage(convo.leadPhone, text, convo.leadId?.toString());
  const claimAndSend = async (text: string) => {
    if (!(options?.confirmation && convo.bookingId)) return send(text);
    const { claimDemoConfirmationSend, releaseDemoConfirmationSend } = await import('@/services/demo/confirmationClaim');
    const claim = await claimDemoConfirmationSend(convo.bookingId);
    if (claim === 'skip') return { success: false, error: 'already-sent' };
    const res = await send(text);
    if (!res.success) await releaseDemoConfirmationSend(convo.bookingId);
    return res;
  };
  let res = await claimAndSend(message);
  if (!res.success && /[\r\n\t]/.test(message)) {
    const flat = message.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
    if (flat && flat !== message) res = await claimAndSend(flat);
  }
  if (res.success) convo.messages.push({ role: 'agent', text: message, at: new Date() });
}

/** Sends the open times as a WhatsApp list with an "Another day" row. Plain numbered text is used only if the list cannot be sent. */
async function presentSlots(convo: any, slots: any[], intro: string): Promise<void> {
  const { MAX_LISTED_SLOTS, slotListItems, slotOfferText } = await import('@/services/whatsapp/slotButtons');
  const { sendListChoice } = await import('@/services/whatsapp/send');
  const offered = (slots || []).slice(0, MAX_LISTED_SLOTS);
  convo.offeredSlots = offered;
  convo.status = 'awaiting_slot_selection';
  convo.datePrompt = undefined;
  const items = slotListItems(offered);
  const res = await sendListChoice(convo.leadPhone, intro, 'See times', items, convo.leadId?.toString());
  if (res.success) {
    convo.messages.push({ role: 'agent', text: `${intro} [${items.map((row) => row.item).join(' | ')}]`, at: new Date() });
    return;
  }
  const { logWhatsAppDiagnostic, redactPhone } = await import('@/lib/whatsappDiagnostics');
  logWhatsAppDiagnostic({ event: 'whatsapp_send_failed', feature: 'booking-slot-list', kind: res.errorKind || 'SEND_FAILED', errorCode: res.errorCode, correlationId: res.correlationId, recipient: redactPhone(convo.leadPhone), detail: `sending the same times as text: ${res.error || ''}` });
  await deliverBookingReply(convo, slotOfferText(intro, offered));
}

/** A slot taken between listing and tapping gets a fresh list. Anything else (confirmation, handoff) is sent as text. */
async function sendBookingOutcome(convo: any, outcome: { message: string; success: boolean; retry?: boolean }): Promise<void> {
  if (outcome.retry && convo.offeredSlots?.length) {
    await presentSlots(convo, convo.offeredSlots, 'That time was just taken. Please pick another one.');
    return;
  }
  await deliverBookingReply(convo, outcome.message, { confirmation: outcome.success });
}

/**
 * `awaiting_slot_selection` — books only a time that was actually listed (tap, number, or that clock time).
 * A new day ("tomorrow", "15 oct", "Another day") lists that day instead. Anything else re-sends the list.
 * On any Calendar failure: human handoff, never a fabricated link/time.
 */
async function handleSlotSelection(convo: any, body: string, config: any): Promise<void> {
  const { pickSlotFromReply } = await import('@/services/booking/bookingAgent');
  const { confirmsSingleSlot } = await import('@/services/whatsapp/prospectChoice');
  const { parseDemoDate } = await import('@/services/calendar/demoScheduling');
  const { isOtherDateChoice, ASK_DAY, ASK_CUSTOM_DATE } = await import('@/services/whatsapp/slotButtons');

  // Plain values — spreading a stored sub-document copies Mongoose internals,
  // not date/time, which made every tapped time unmatched (and crashed on
  // date.split in the title match).
  const offeredSlots = (convo.offeredSlots || []).map((s: any) => ({ date: s.date, time: s.time, startUtc: new Date(s.startUtc) }));
  const date = parseDemoDate(body || '', new Date(), config.timezone || 'Asia/Kolkata');
  const picked = offeredSlots.length === 1 && confirmsSingleSlot(body || '')
    ? offeredSlots[0]
    : pickSlotFromReply(body, offeredSlots);
  // "tomorrow 3 pm" while today's list is open means tomorrow, not today's 3 PM.
  if (picked && (!date || date === picked.date)) {
    const outcome = await bookConfirmedSlot(convo, picked, config);
    await sendBookingOutcome(convo, outcome);
    return;
  }
  if (isOtherDateChoice(body || '')) {
    await askCustomDate(convo, ASK_CUSTOM_DATE);
    return;
  }
  if (date) {
    await offerDay(convo, date);
    return;
  }
  if (!offeredSlots.length) {
    await askDemoDay(convo, ASK_DAY);
    return;
  }
  await presentSlots(convo, offeredSlots, 'Please tap one of these times, or pick another day.');
}

/**
 * Shared by the initial booking flow and the reschedule flow: creates the
 * real Calendar event, files/updates the DemoBooking, schedules reminders +
 * the no-show check. On ANY Calendar failure, hands the lead off to a
 * HUMAN (never fabricates a link/time) per the task's explicit requirement.
 */
async function bookConfirmedSlot(
  convo: any,
  slot: { date: string; time: string; startUtc: Date },
  config: any
): Promise<{ message: string; success: boolean; retry?: boolean }> {
  const { CalendarError, SlotUnavailableError } = await import('@/services/calendar/googleCalendar');
  const { bookDemoOnCalendar, suggestWhenBusy } = await import('@/services/calendar/bookDemoOnCalendar');
  const { confirmationCopy } = await import('@/services/calendar/demoScheduling');
  const { renderConfirmation, formatOfferedSlots } = await import('@/services/booking/bookingAgent');
  const { default: DemoBooking } = await import('@/models/DemoBooking');
  const { default: Activity } = await import('@/models/Activity');
  const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');
  const { logLeadEvent } = await import('@/services/leadEvents');
  const { friendlyDateLabel, friendlyTimeLabel } = await import('@/services/whatsapp-agent/dateTimeUtils');

  const details = convo.details || {};
  const name = details.name || convo.leadName || convo.leadPhone;
  const durationMinutes = config.demoDurationMinutes || 30;

  let eventId: string;
  let meetingLink: string;
  let bookedMeta: { salespersonUserId?: string; googleEmail?: string; calendarId?: string; idempotencyKey?: string } = {};
  try {
    const created = await bookDemoOnCalendar({
      leadId: String(convo.leadId),
      name,
      phone: convo.leadPhone,
      dateLabel: friendlyDateLabel(slot.date),
      timeLabel: friendlyTimeLabel(slot.time),
      title: `Growwmatics AI Demo — ${details.businessName || name}`,
      description: `Lead: ${name}\nBusiness: ${details.businessName || ''}\nPhone: ${convo.leadPhone}\nBooked by the Growwmatics AI demo agent.`,
      start: slot.startUtc,
      durationMinutes,
      attendeeEmail: details.email || undefined,
      preferredUserId: (slot as any).salespersonUserId,
    });
    eventId = created.eventId;
    meetingLink = created.meetingLink;
    bookedMeta = created;
    if (!confirmationCopy({ whenLabel: `${friendlyDateLabel(slot.date)} at ${friendlyTimeLabel(slot.time)}`, meetingLink })) {
      throw new CalendarError('Calendar event created but no Meet link was returned');
    }
  } catch (err) {
    // createDemoEvent() only ever throws CalendarError (per its own doc
    // comment) — re-throwing anything else here would be a bug surfacing
    // as a silent human-handoff instead of a loud failure, so this checks
    // the type explicitly rather than treating every catch as "the
    // calendar failed."
    if (err instanceof SlotUnavailableError) {
      const alternatives = await suggestWhenBusy(slot.startUtc).catch(() => []);
      if (alternatives.length) {
        convo.offeredSlots = alternatives.map((item) => ({ date: item.date, time: item.time, startUtc: item.startUtc }));
        convo.status = 'awaiting_slot_selection';
        return {
          success: false,
          retry: true,
          message: `${friendlyTimeLabel(slot.time)} is not available. I can offer:\n${formatOfferedSlots(convo.offeredSlots)}\n\nWhich works better?`,
        };
      }
      const { SCHEDULE_HANDOFF_ONCE } = await import('@/services/whatsapp/prospectChoice');
      await markSchedulingPaused(convo, 'no-open-slot', `${(err as Error).message} — requested ${slot.date} ${slot.time}`);
      return { success: false, message: SCHEDULE_HANDOFF_ONCE };
    }
    // Anything else (network, token refresh, database) used to be rethrown,
    // which failed the Inngest run and left the lead with no reply at all.
    // It is logged with its stack and handed off like a Calendar failure.
    if (!(err instanceof CalendarError)) {
      console.error('[bookingAgent] unexpected booking failure — handing off:', err);
    } else {
      console.warn('[bookingAgent] calendar booking failed:', err.message);
    }

    // Never fabricate a link/time — hand off to a human instead, per the
    // task's explicit requirement.
    await markSchedulingPaused(convo, 'calendar-api-failure', `${(err as Error)?.message || 'unknown'} — requested ${slot.date} ${slot.time}`);
    return {
      success: false,
      message: `Thanks! I'm having trouble confirming that time automatically right now — a team member will personally confirm ${friendlyDateLabel(slot.date)} at ${friendlyTimeLabel(slot.time)} with you shortly.`,
    };
  }

  const tenantId = 'gmbboost-internal';
  const dateStr = friendlyDateLabel(slot.date);
  const timeStr = friendlyTimeLabel(slot.time);

  let booking: any = bookedMeta.idempotencyKey
    ? await DemoBooking.findOne({ idempotencyKey: bookedMeta.idempotencyKey })
    : null;
  if (!booking && convo.bookingId) booking = await DemoBooking.findById(convo.bookingId);
  if (booking) {
    // Reschedule path — reuse the existing DemoBooking row. A new calendar
    // event means a new time and Meet link, so the lead must get a new
    // confirmation; the one-per-booking claim is reset for it.
    if (booking.calendarEventId !== eventId) booking.whatsappConfirmationSentAt = undefined;
    booking.date = dateStr;
    booking.timeSlot = timeStr;
    booking.status = 'Confirmed';
    booking.calendarEventId = eventId;
    booking.meetingLink = meetingLink;
    booking.startUtc = slot.startUtc;
    booking.endUtc = new Date(slot.startUtc.getTime() + durationMinutes * 60 * 1000);
    booking.timezone = 'Asia/Kolkata';
    if (bookedMeta.salespersonUserId) booking.salespersonUserId = bookedMeta.salespersonUserId;
    if (bookedMeta.googleEmail) booking.googleEmail = bookedMeta.googleEmail;
    if (bookedMeta.calendarId) booking.calendarId = bookedMeta.calendarId;
    if (bookedMeta.idempotencyKey) booking.idempotencyKey = bookedMeta.idempotencyKey;
  } else {
    booking = new DemoBooking({
      leadId: convo.leadId,
      name,
      email: details.email || undefined,
      phone: convo.leadPhone,
      company: details.businessName || name,
      businessType: details.businessType || undefined,
      location: details.location || undefined,
      challenges: details.notes || undefined,
      date: dateStr,
      timeSlot: timeStr,
      status: 'Confirmed',
      channel: 'whatsapp',
      calendarEventId: eventId,
      meetingLink,
      salespersonUserId: bookedMeta.salespersonUserId,
      googleEmail: bookedMeta.googleEmail,
      calendarId: bookedMeta.calendarId,
      startUtc: slot.startUtc,
      endUtc: new Date(slot.startUtc.getTime() + durationMinutes * 60 * 1000),
      timezone: 'Asia/Kolkata',
      idempotencyKey: bookedMeta.idempotencyKey,
    });
  }

  await booking.save();

  if (!convo.bookingId) {
    await Activity.create({
      // 'meeting' — Activity.type's enum has no 'Demo' value (the legacy
      // pre-Phase-6 code used 'Demo' here, which isn't valid and would
      // throw a ValidationError on every booking; 'meeting' is the closest
      // real fit and doesn't require widening Activity's own schema for
      // this one call site).
      tenantId, leadId: convo.leadId, type: 'meeting',
      content: `Booked a demo via WhatsApp for ${dateStr} at ${timeStr}.`,
    });
    await inngest.send({ name: 'demo/booked', data: { bookingId: booking._id.toString() } });
  }

  convo.status = 'booked';
  convo.bookedAt = new Date();
  convo.bookingId = booking._id;

  if (convo.leadId) {
    // A handoff made only because automatic scheduling failed ends once the
    // demo is booked — left active, it would skip every demo reminder. A
    // team member's own takeover is left alone.
    const { default: Lead } = await import('@/models/Lead');
    const { SCHEDULING_HANDOFF_REASONS } = await import('@/services/whatsapp/prospectChoice');
    await Lead.updateOne(
      { _id: convo.leadId, 'humanHandoff.active': true, 'humanHandoff.reason': { $in: SCHEDULING_HANDOFF_REASONS } },
      { $set: { 'humanHandoff.active': false } }
    );
    await setLeadOwnership(convo.leadId, 'DEMO', 'demo-scheduled', 'demo-agent', 'DEMO_SCHEDULED');
  }

  // After ownership: setLeadOwnership cancels pending actions when the stage
  // changes, so reminders created before that call would be cancelled immediately.
  const reminderActionIds = await scheduleDemoReminders(convo.leadId, booking, slot.startUtc, durationMinutes);
  booking.reminderActionIds = reminderActionIds;
  await booking.save();

  logLeadEvent(
    'DEMO_SCHEDULED',
    { date: dateStr, timeSlot: timeStr, bookingId: booking._id, meetingLink },
    'booking-agent',
    { leadId: convo.leadId, phone: convo.leadPhone, conversationType: 'booking', conversationId: convo._id }
  );

  return { success: true, message: renderConfirmation(config, details, slot, meetingLink, config.timezone) };
}

/**
 * Schedules the 24h-before + 1h-before DEMO_REMINDER ScheduledActions and
 * one NO_SHOW_CHECK shortly after the demo's end time. Returns the created
 * ScheduledAction ids for DemoBooking.reminderActionIds. Best-effort per
 * row — a failure scheduling one reminder doesn't block the others or the
 * booking itself (the booking is already real at this point; a missing
 * reminder is a lesser failure than an unbooked demo).
 */
export async function scheduleDemoReminders(
  leadId: any,
  booking: any,
  startUtc: Date,
  durationMinutes: number
): Promise<any[]> {
  const { default: ScheduledAction } = await import('@/models/ScheduledAction');
  const ids: any[] = [];

  const reminderSpecs: { reminderType: '24h' | '1h' | '15m'; dueAt: Date }[] = [
    { reminderType: '24h', dueAt: new Date(startUtc.getTime() - 24 * 60 * 60 * 1000) },
    { reminderType: '1h', dueAt: new Date(startUtc.getTime() - 60 * 60 * 1000) },
    { reminderType: '15m', dueAt: new Date(startUtc.getTime() - 15 * 60 * 1000) },
  ];

  for (const spec of reminderSpecs) {
    if (spec.dueAt <= new Date()) continue; // demo is already less than that far away — skip a reminder that would fire in the past
    try {
      const action = await ScheduledAction.create({
        leadId,
        actionType: 'DEMO_REMINDER',
        dueAt: spec.dueAt,
        status: 'PENDING',
        idempotencyKey: `${leadId}-DEMO_REMINDER-${spec.reminderType}-${booking._id}-${startUtc.toISOString()}`,
        createdBy: 'demo-agent',
        payload: { bookingId: booking._id.toString(), reminderType: spec.reminderType, startUtc: startUtc.toISOString() },
      });
      ids.push(action._id);
    } catch (err: any) {
      if (err?.code !== 11000) console.warn('[bookingAgent] failed to schedule reminder:', err?.message);
    }
  }

  const noShowCheckAt = new Date(startUtc.getTime() + durationMinutes * 60 * 1000 + 15 * 60 * 1000); // 15 min after the demo would have ended
  try {
    const action = await ScheduledAction.create({
      leadId,
      actionType: 'NO_SHOW_CHECK',
      dueAt: noShowCheckAt,
      status: 'PENDING',
        idempotencyKey: `${leadId}-NO_SHOW_CHECK-${booking._id}-${startUtc.toISOString()}`,
      createdBy: 'demo-agent',
      payload: { bookingId: booking._id.toString() },
    });
    ids.push(action._id);
  } catch (err: any) {
    if (err?.code !== 11000) console.warn('[bookingAgent] failed to schedule no-show check:', err?.message);
  }

  return ids;
}

/** `booked` — reschedule and cancel stay keyword-based. Any other message gets a reply, including the Meet link when the booking has one. */
async function handleBookedReply(convo: any, body: string, config: any): Promise<void> {
  const { classifyBookedReplyIntent } = await import('@/services/booking/bookingAgent');
  const { sendOutboundMessage } = await import('@/services/whatsapp/send');
  const { default: DemoBooking } = await import('@/models/DemoBooking');

  const intent = classifyBookedReplyIntent(body);
  if (intent === 'none') {
    // The webhook already stored this inbound message on the conversation.
    const booking: any = convo.bookingId ? await DemoBooking.findById(convo.bookingId).select('date timeSlot meetingLink status').lean() : null;
    const { bookedStatusReply } = await import('@/services/whatsapp/prospectChoice');
    const when = booking?.date && booking?.timeSlot ? `${booking.date} at ${booking.timeSlot}` : '';
    // Never describe a demo that is no longer on as booked.
    if (booking?.status === 'Cancelled') {
      convo.status = 'stopped';
      await deliverBookingReply(convo, `Your Growwmatics AI demo${when ? ` on ${when}` : ''} was cancelled. If you'd still like one, reply DEMO and we'll find a new time.`);
      return;
    }
    if (booking?.status === 'Rescheduled') {
      await deliverBookingReply(convo, `Your Growwmatics AI demo${when ? ` on ${when}` : ''} needs a new time. Reply RESCHEDULE and I'll share the open slots.`);
      return;
    }
    // Answer what they actually asked (grounded, never moving the booking) —
    // unless a human owns the lead; the fixed status reply is the fallback.
    const answer = await (async () => {
      const { default: Lead } = await import('@/models/Lead');
      const { isHumanOwned } = await import('@/services/agentHandoff/isHumanOwned');
      const lead: any = convo.leadId ? await Lead.findById(convo.leadId).select('currentAgent humanHandoff').lean() : null;
      if (isHumanOwned(lead)) return null;
      const { getSalesAgentConfig, composeBookedQuestionReply } = await import('@/services/sales/salesAgent');
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const sales: any = convo.phoneKey ? await SalesConversation.findOne({ phoneKey: convo.phoneKey }).sort({ updatedAt: -1 }).select('scores messages').lean() : null;
      return composeBookedQuestionReply(await getSalesAgentConfig(), {
        leadName: convo.leadName,
        scores: sales?.scores ?? null,
        demo: { whenLabel: when || null, meetingLink: booking?.meetingLink ?? null },
        messages: convo.messages || [],
        earlier: sales?.messages?.length ? { label: 'sales conversation', messages: sales.messages } : null,
        persona: config?.agentSystemPrompt, // the Booking Agent's own instructions
      });
    })().catch((err: any) => {
      console.warn('[bookingAgent] booked-question answer failed:', err?.message);
      return null;
    });
    await deliverBookingReply(convo, answer || bookedStatusReply({ whenLabel: when, meetingLink: booking?.meetingLink }));
    return;
  }

  const booking: any = convo.bookingId ? await DemoBooking.findById(convo.bookingId) : null;

  if (intent === 'cancel') {
    if (booking) {
      await cancelBookingCalendarAndReminders(booking);
      booking.status = 'Cancelled';
      await booking.save();
    }
    const msg = `No problem — your demo has been cancelled. Just message us here whenever you'd like to book a new time!`;
    const res = await sendOutboundMessage(convo.leadPhone, msg, convo.leadId?.toString());
    if (res.success) convo.messages.push({ role: 'agent', text: msg, at: new Date() });
    convo.status = 'stopped';
    // Hand the lead back to SALES — without this it stays currentAgent='DEMO'
    // / currentStage='DEMO_SCHEDULED' with its BookingConversation stopped, so
    // no agent ever re-engages it. Mirrors the post-demo-completed handback in
    // postDemoAnalysis. Best-effort — a stopped booking conversation with the
    // demo cancelled is the important state; the ownership sync is secondary.
    if (convo.leadId) {
      try {
        const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');
        await setLeadOwnership(convo.leadId, 'SALES', 'demo-cancelled-by-lead', 'demo-agent', 'NURTURING');
      } catch (err: any) {
        console.warn('[bookingAgent] handback to SALES after cancel failed:', err?.message);
      }
    }
    return;
  }

  // Reschedule: cancel the old event + reminders, then pick a day again.
  // "reschedule to friday" goes straight to Friday's times.
  // The row is marked Rescheduled so it doesn't stay Confirmed with a deleted
  // event if the lead never picks a new time; booking again sets Confirmed.
  if (booking) {
    await cancelBookingCalendarAndReminders(booking);
    booking.status = 'Rescheduled';
    await booking.save();
  }
  const { parseDemoDate } = await import('@/services/calendar/demoScheduling');
  const { ASK_DAY } = await import('@/services/whatsapp/slotButtons');
  const date = parseDemoDate(body || '', new Date(), config.timezone || 'Asia/Kolkata');
  if (date) {
    convo.status = 'active';
    await offerDay(convo, date);
    return;
  }
  await askDemoDay(convo, `No problem, let's find a new time. ${ASK_DAY}`);
}

/** Cancels a booking's calendar event (best-effort — a Calendar failure here doesn't block the reschedule/cancel from proceeding on the WhatsApp/DB side) and its reminder + no-show ScheduledActions. */
async function cancelBookingCalendarAndReminders(booking: any): Promise<void> {
  if (booking.calendarEventId) {
    const { cancelBookedEvent } = await import('@/services/calendar/bookDemoOnCalendar');
    try {
      await cancelBookedEvent(booking);
    } catch (err: any) {
      console.warn('[bookingAgent] cancelBookedEvent failed (proceeding anyway):', err?.message);
    }
  }
  const { cancelScheduledActions } = await import('@/services/scheduler/cancelScheduledActions');
  if (booking.leadId) {
    await cancelScheduledActions(booking.leadId, 'demo-rescheduled-or-cancelled');
  }
}

// 7d. Live inbound support request (platform line).
// Segment 4A: support on the platform line is a deterministic intake
// (services/support/supportIntake.ts) — the webhook captures each message and
// sends the one fixed acknowledgement itself. This job no longer calls the AI
// agents; it stays registered so an event queued before the change is
// handled the same way: at most one acknowledgement per issue, nothing else.
export const supportAgentReply = inngest.createFunction(
  { id: 'support-agent-reply', retries: 2, triggers: [{ event: 'support/agent.reply' }] },
  async ({ event, step }) => {
    const { conversationId } = event.data;
    const acknowledgement = await step.run('acknowledge', async () => {
      const { acknowledgeSupportIssue } = await import('@/services/support/supportIntake');
      return acknowledgeSupportIssue(conversationId);
    });
    return { success: true, acknowledgement };
  }
);

// 7e. Live inbound from a WhatsApp report prospect → AI REPORT-agent response
// ("D3"). GrowwMatics-owned, owner-only line. Sends the Google-connect link
// deterministically on the first message; after that, answers questions with
// the AI persona (no structured fields to collect, unlike booking). Once
// connected, replies are simple deterministic status messages — the actual
// report delivery is a separate function (reportCardDeliver) triggered by
// report/deliver.requested from src/lib/reportConnect.ts's finalize step.
export const reportAgentReply = inngest.createFunction(
  { id: 'report-agent-reply', retries: 2, triggers: [{ event: 'report/agent.reply' }] },
  async ({ event, step }) => {
    // `body` was already being sent alongside conversationId by both
    // dispatch sites in the webhook route but was never read here — needed
    // for the P0 human-handoff check below (checkHandoffTriggers needs the
    // message text to evaluate the explicit-request/low-confidence
    // triggers, same as every other live agent).
    const { conversationId, body } = event.data;

    await step.run('reply', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: ReportConversation } = await import('@/models/ReportConversation');
      const { getReportAgentConfig, composeIntroMessage, composeAgentReply } = await import('@/services/report/reportAgent');
      const { mintReportConnectToken } = await import('@/lib/reportConnect');
      const { sendOutboundMessage } = await import('@/services/whatsapp/send');

      const convo: any = await ReportConversation.findById(conversationId);
      if (!convo || convo.status === 'stopped') return;

      // P0 FIX — reportAgentReply previously had ZERO Lead/handoff
      // awareness of any kind (confirmed: no Lead lookup, no
      // checkHandoffTriggers call anywhere in this function). Resolved by
      // phone the same read-only way Sales/Support already do — never
      // creates a Lead as a side effect (a report conversation with no
      // matching Lead simply proceeds normally, same precedent as
      // everywhere else this structural gap appears).
      const { normalizePhoneE164 } = await import('@/lib/phone');
      const { default: Lead } = await import('@/models/Lead');
      const { isHumanOwned } = await import('@/services/agentHandoff/isHumanOwned');
      const normalizedReportPhone = normalizePhoneE164(convo.leadPhone) || convo.leadPhone;
      const reportLead: any = await Lead.findOne({ phone: normalizedReportPhone, tenantId: 'gmbboost-internal' });

      if (isHumanOwned(reportLead)) {
        if (body) {
          const { checkHandoffTriggers } = await import('@/services/agentHandoff/checkHandoffTriggers');
          await checkHandoffTriggers(reportLead._id, body, 'demo-agent');
        }
        const { logLeadEvent } = await import('@/services/leadEvents');
        logLeadEvent(
          'NURTURE_ACTION_SKIPPED',
          { reason: 'human-owned', agent: 'report-agent' },
          'report-agent',
          { leadId: reportLead._id, phone: convo.leadPhone, conversationType: 'report', conversationId: convo._id }
        );
        return;
      }

      if (reportLead && body) {
        const { checkHandoffTriggers } = await import('@/services/agentHandoff/checkHandoffTriggers');
        const handoff = await checkHandoffTriggers(reportLead._id, body, 'demo-agent');
        if (handoff.handedOff) return;
      }

      const config = await getReportAgentConfig();
      if (!config.enabled) return;

      // Post-connection chat is intentionally simple/deterministic — the
      // interesting conversational work happens before they connect.
      if (convo.status !== 'awaiting_connection') {
        const reply =
          convo.status === 'connected'
            ? "Your report is generating — I'll send it here as soon as it's ready! 🚀"
            : 'You already have your report above! Let me know if you have questions. 🙂';
        const res = await sendOutboundMessage(convo.leadPhone, reply);
        if (res.success) {
          convo.messages.push({ role: 'agent', text: reply, at: new Date() });

          const { logLeadEvent } = await import('@/services/leadEvents');
          logLeadEvent('MESSAGE_SENT', { channel: 'whatsapp', conversationStatus: convo.status, source: 'AGENT_REPLY' }, 'report-agent', {
            phone: convo.leadPhone,
            conversationType: 'report',
            conversationId: convo._id,
          });
        }
        await convo.save();
        return;
      }

      const connectToken = await mintReportConnectToken({
        reportConversationId: convo._id.toString(),
        phone: convo.leadPhone,
      });
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
      const connectLink = `${baseUrl}/api/report-connect/${connectToken}`;

      // Just the inbound message pushed by the webhook route means this is
      // the very first turn — send the deterministic intro, no LLM call.
      const isFirstMessage = convo.messages.length === 1;
      const reply = isFirstMessage
        ? composeIntroMessage(config, connectLink)
        : await composeAgentReply(config, convo, connectLink);

      const res = await sendOutboundMessage(convo.leadPhone, reply);
      if (res.success) {
        convo.messages.push({ role: 'agent', text: reply, at: new Date() });

        const { logLeadEvent } = await import('@/services/leadEvents');
        logLeadEvent('MESSAGE_SENT', { channel: 'whatsapp', isFirstMessage, source: 'AGENT_REPLY' }, 'report-agent', {
          phone: convo.leadPhone,
          conversationType: 'report',
          conversationId: convo._id,
        });

        // ReportConversation has no leadId field (keyed by phone only — see
        // LeadEvent.ts's file-level comment), so there's no Lead to extract
        // intelligence onto here today. Same deliberate no-op as the Sales
        // and Support agents above.
      }
      await convo.save();
    });

    return { success: true };
  }
);

// 7f. Delivers the report-card image + personalized summary once a report
// conversation is connected (see finalizeReportConnection in
// src/lib/reportConnect.ts). Polls the audit rather than hooking into
// processAuditJob, so src/services/audit/auditService.ts stays untouched.
export const reportCardDeliver = inngest.createFunction(
  { id: 'report-card-deliver', retries: 1, triggers: [{ event: 'report/deliver.requested' }] },
  async ({ event, step }) => {
    const { conversationId } = event.data;

    await step.run('deliver', async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: ReportConversation } = await import('@/models/ReportConversation');
      const { default: Audit } = await import('@/models/Audit');
      const { default: Business } = await import('@/models/Business');
      const { default: User } = await import('@/models/User');
      const { default: ReportShare } = await import('@/models/ReportShare');
      const { default: LoginLink } = await import('@/models/LoginLink');
      const { getReportAgentConfig, composeSummaryMessage, extractReportScores } = await import('@/services/report/reportAgent');
      const { sendOutboundMessage } = await import('@/services/whatsapp/send');
      const { launchBrowser } = await import('@/lib/pdf/browser');
      const { uploadPublicObject } = await import('@/lib/storage');
      const crypto = await import('crypto');

      const convo: any = await ReportConversation.findById(conversationId);
      if (!convo || convo.status !== 'connected' || !convo.auditId) return;

      const config = await getReportAgentConfig();
      if (!config.enabled) return;

      // Opt-out guard. This is deterministic fulfilment of an explicit request
      // (the lead connected their own report via Google OAuth), so a
      // HUMAN-ownership check would be wrong here — delivering a report a
      // person asked for to a human-owned lead is fine. But an explicit STOP /
      // DO_NOT_CONTACT must still be honored: if they opted out between
      // connecting and delivery, don't send.
      {
        const { default: Lead } = await import('@/models/Lead');
        const { isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
        const { normalizePhoneE164 } = await import('@/lib/phone');
        const rptLead: any = convo.leadPhone
          ? await Lead.findOne({ phone: normalizePhoneE164(convo.leadPhone) || convo.leadPhone, tenantId: 'gmbboost-internal' })
          : null;
        if (isOptedOutOrDoNotContact(rptLead)) {
          const { logLeadEvent } = await import('@/services/leadEvents');
          logLeadEvent(
            'NURTURE_ACTION_SKIPPED',
            { reason: 'opted-out', agent: 'report-agent', context: 'report-card-deliver' },
            'report-agent',
            { leadId: rptLead?._id, phone: convo.leadPhone, conversationType: 'report', conversationId: convo._id }
          );
          return;
        }
      }

      // Bounded polling (not durable step.sleep) — audits typically complete
      // in well under this window in practice; if not, apologize and stop
      // rather than tying up the function indefinitely.
      let audit: any = null;
      for (let attempt = 0; attempt < 24; attempt++) {
        audit = await Audit.findById(convo.auditId).lean();
        if (audit?.status === 'COMPLETED' || audit?.status === 'FAILED') break;
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      if (!audit || audit.status !== 'COMPLETED') {
        await sendOutboundMessage(
          convo.leadPhone,
          "Your report is taking a bit longer than usual — I'll send it here as soon as it's ready. Thanks for your patience! 🙏"
        );
        return;
      }

      const business: any = await Business.findById(convo.businessId).lean();
      const user: any = business?.userId ? await User.findById(business.userId).lean() : null;

      // Same share-token shape as /api/audit/[id]/share/route.ts, reused
      // unmodified by the public /print/report-card/[token] route.
      const shareToken = crypto.randomBytes(24).toString('hex');
      await ReportShare.create({
        auditId: audit._id,
        token: shareToken,
        createdBy: 'report-agent',
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });

      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
      const cardUrl = `${baseUrl}/print/report-card/${shareToken}`;

      // A real PDF (not a screenshot) — same launchBrowser()+page.pdf() pattern
      // already proven in src/app/api/audit/[id]/pdf/route.ts, applied to the
      // same public /print/report-card/[token] page this used to screenshot.
      let pdfUrl: string | null = null;
      let browser: any = null;
      try {
        browser = await launchBrowser();
        const page = await browser.newPage();
        await page.setViewport({ width: 600, height: 800 });
        const response = await page.goto(cardUrl, { waitUntil: 'networkidle2', timeout: 30_000 });
        if (!response?.ok()) throw new Error(`Report card page returned ${response?.status()}`);
        await new Promise((resolve) => setTimeout(resolve, 400)); // web-font settle
        const buffer = await page.pdf({
          format: 'A4',
          printBackground: true,
          margin: { top: '10mm', right: '12mm', bottom: '10mm', left: '12mm' },
        });
        // Stored under the business so an account purge can find and erase it.
        pdfUrl = await uploadPublicObject(buffer as Buffer, 'application/pdf', convo.businessId ? `report-cards/${convo.businessId}` : 'report-cards');
      } catch (err: any) {
        console.error('[reportCardDeliver] PDF render failed:', err?.message);
      } finally {
        await browser?.close().catch(() => {});
      }

      const scores = extractReportScores(audit, business);

      if (pdfUrl) {
        await sendOutboundMessage(
          convo.leadPhone,
          `Your free report for ${scores.businessName} 📊`,
          undefined,
          convo.businessId?.toString(),
          { url: pdfUrl, type: 'document' }
        );
      }

      // Single-use, short-lived login link (NOT a reusable session JWT — see
      // src/models/LoginLink.ts for why: WhatsApp links get forwarded,
      // screenshotted, and cached, so a multi-use 30-day bearer token
      // embedded in a URL sent over that channel is a real takeover risk).
      let dashboardLink = baseUrl;
      if (user) {
        const rawToken = crypto.randomBytes(32).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        await LoginLink.create({
          tokenHash,
          userId: user._id,
          expiresAt: new Date(Date.now() + 30 * 60 * 1000), // 30 minutes
        });
        dashboardLink = `${baseUrl}/api/auth/session-link/${rawToken}`;
      }

      const summary = composeSummaryMessage(config, scores, convo.leadName, dashboardLink);
      const res = await sendOutboundMessage(convo.leadPhone, summary, undefined, convo.businessId?.toString());

      convo.status = 'report_sent';
      convo.reportSentAt = new Date();
      if (res.success) convo.messages.push({ role: 'agent', text: summary, at: new Date() });
      await convo.save();
    });

    return { success: true };
  }
);

// 8. (Retired Oct 2026) reviewSyncWorker filtered on Business.isActive, a
// field Business never had, so it never ran. Reviews are synced every 6 hours
// by gbpSyncWorker (gbpNightlySyncScheduler), for workspaces with plan access.
// processReviewSyncJob below still serves the admin "sync reviews" trigger.

export const processReviewSyncJob = inngest.createFunction(
  { id: "process-review-sync-job", retries: 3, triggers: [{ event: "reviews/sync" }] },
  async ({ event, step }) => {
    const { businessId } = event.data;
    await step.run("sync-reviews-from-provider", async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: Business } = await import('@/models/Business');
      const business = await Business.findById(businessId).select('organizationId').lean();
      const tenantId = (business as any)?.organizationId?.toString() ?? businessId;
      const { syncReviewsForBusiness } = await import('@/services/reviews/syncReviews');
      await syncReviewsForBusiness(businessId, tenantId);
    });
    return { success: true };
  }
);

// 8b. Review reply batch — fired (1) after a sync for newly fetched reviews
// without a reply and (2) once for the backlog when an owner switches
// auto-reply on (reviews/reply-settings/route.ts). Every review gets a
// fact-checked draft; a reply is PUBLISHED only in auto-reply mode (the
// default) and when the draft passed the check (services/reviews/autoReply.ts).
// Otherwise the owner is told drafts are waiting for approval.
//
// Runs sequentially (not Promise.all) deliberately: each review is one or two
// Groq calls (+ one Google call when publishing).
export const processAutoReplyBatchJob = inngest.createFunction(
  { id: "process-auto-reply-batch-job", retries: 2, triggers: [{ event: "reviews/auto-reply-batch" }] },
  async ({ event, step }) => {
    const { businessId, reviewIds } = event.data as { businessId: string; reviewIds: string[] };

    // No AI replies for a cancelled / unpaid workspace: the reviews stay "No
    // reply yet" and are queued again when it pays (planAccess.resumeHeldWork).
    const hasPlan = await step.run("check-plan-access", async () => {
      const { businessHasPlanAccess } = await import('@/services/billing/planAccess');
      return businessHasPlanAccess(businessId);
    });
    if (!hasPlan) return { success: true, skipped: 'no-plan-access', count: reviewIds.length };

    const result = await step.run("draft-and-maybe-publish", async () => {
      const dbConnect = (await import('@/lib/mongodb')).default;
      await dbConnect();
      const { default: Review } = await import('@/models/Review');
      const { autoReplyToReview } = await import('@/services/reviews/autoReply');

      for (const reviewId of reviewIds) {
        const review = await Review.findOne({ _id: reviewId, businessId });
        if (!review) continue;
        try {
          await autoReplyToReview(businessId, review);
        } catch (err: any) {
          console.error(`[auto-reply] review ${reviewId} failed:`, err?.message);
        }
      }
      // Counted from the records: POSTED = Google confirmed.
      const [posted, awaiting] = await Promise.all([
        Review.countDocuments({ _id: { $in: reviewIds }, businessId, replyStatus: 'POSTED', replyLiveWriteApplied: true }),
        Review.find({ _id: { $in: reviewIds }, businessId, replyStatus: { $in: ['DRAFT', 'NEEDS_REVIEW', 'APPROVED'] } }).select('_id').lean(),
      ]);
      return { posted, awaiting: (awaiting as any[]).map((r) => String(r._id)) };
    });

    if (result.posted > 0) {
      await step.run("owner-whatsapp-digest", async () => {
        const { notifyOwner } = await import("@/services/ownerNotify");
        await notifyOwner(businessId, {
          event: 'review_reply_sent',
          text: result.posted > 1 ? `${result.posted} fact-checked review replies posted automatically` : 'A fact-checked review reply was posted automatically',
          count: result.posted,
        });
      });
    }
    if (result.awaiting.length > 0) {
      await step.sendEvent("notify-drafts-awaiting-approval", {
        name: "reviews/reply-drafted",
        data: { businessId, reviewId: result.awaiting[0], count: result.awaiting.length },
      });
    }

    return { success: true, count: reviewIds.length, posted: result.posted, awaitingApproval: result.awaiting.length };
  }
);

export const criticalAlertWorker = inngest.createFunction(
  { id: "critical-review-alert-worker", triggers: [{ event: "reviews/critical-alert" }] },
  async ({ event, step }) => {
    // rating/reviewId are additive fields on the event (older events may omit them)
    const { businessId, rating, reviewId } = event.data;

    const dbConnect = (await import("@/lib/mongodb")).default;
    await dbConnect();
    const { default: Business } = await import("@/models/Business");
    const business = await Business.findById(businessId);
    if (!business) return { skipped: true, reason: "Business not found" };

    // Mobile push to every user of this business — best-effort.
    await step.run("send-push-alert", async () => {
      try {
        const { sendPushToBusinessUsers } = await import("@/services/push");
        await sendPushToBusinessUsers(businessId, {
          title: 'Reputation alert',
          body:
            typeof rating === 'number'
              ? `New ${rating}★ review needs your attention`
              : 'New critical review needs your attention',
          data: reviewId ? { reviewId: String(reviewId) } : {},
        });
      } catch (e) {
        console.error('[push] critical review notify failed:', e);
      }
    });

    // In-app dashboard notification (bell icon) — best-effort.
    await step.run("create-dashboard-notification", async () => {
      const { notifyBusinessUsers } = await import("@/services/notifications");
      await notifyBusinessUsers(businessId, {
        type: 'critical_review',
        title: 'Critical review received',
        body:
          typeof rating === 'number'
            ? `${business.name} received a ${rating}★ review — respond quickly to protect your rating.`
            : `${business.name} received a critical review — respond quickly to protect your rating.`,
        link: '/dashboard/reviews',
      });
    });

    // Owner WhatsApp — immediate (high-value). notifyOwner resolves the
    // owner's account phone (falling back to business.phone), respects the
    // criticalReviewWhatsApp preference, and no-ops if neither phone exists.
    await step.run("send-owner-whatsapp-alert", async () => {
      const { notifyOwner } = await import("@/services/ownerNotify");
      await notifyOwner(business._id.toString(), {
        event: 'critical_review',
        text: composeOwnerMessage({
          name: business.name || 'there',
          body: `${business.name || 'Your business'} just received a ${typeof rating === 'number' ? `${rating}★` : 'critical'} review on Google. A quick, polite reply can help protect your rating.`,
          linkLabel: 'View reviews',
          link: appLink('/dashboard/reviews'),
          noLinkText: 'Open Reviews in your Growwmatics AI dashboard to reply.',
        }),
      });
    });

    return { success: true };
  }
);

// 8b. Push alert when AI drafts a review reply that awaits human approval.
// Emitted by services/reviews.ts processNewReviews (same service→event
// pattern as reviews/critical-alert above).
export const reviewReplyDraftedWorker = inngest.createFunction(
  { id: "review-reply-drafted-worker", triggers: [{ event: "reviews/reply-drafted" }] },
  async ({ event, step }) => {
    const { businessId, reviewId, count } = event.data;

    await step.run("send-push-reply-drafted", async () => {
      try {
        const { sendPushToBusinessUsers } = await import("@/services/push");
        await sendPushToBusinessUsers(businessId, {
          title: 'Review reply ready',
          body:
            typeof count === 'number' && count > 1
              ? `${count} review replies are ready for approval`
              : 'Review reply ready for approval',
          data: reviewId ? { reviewId: String(reviewId) } : {},
        });
      } catch (e) {
        console.error('[push] reply-drafted notify failed:', e);
      }
    });

    await step.run("create-dashboard-notification", async () => {
      const { notifyBusinessUsers } = await import("@/services/notifications");
      await notifyBusinessUsers(businessId, {
        type: 'reply_drafted',
        title: 'Review reply ready for approval',
        body:
          typeof count === 'number' && count > 1
            ? `${count} AI-drafted review replies are waiting for your approval.`
            : 'An AI-drafted review reply is waiting for your approval.',
        link: '/dashboard/reviews',
      });
    });

    await step.run("owner-whatsapp-digest", async () => {
      const { notifyOwner } = await import("@/services/ownerNotify");
      const n = typeof count === 'number' && count > 1 ? count : 1;
      await notifyOwner(businessId, {
        event: 'review_reply_drafted',
        text:
          n > 1
            ? `${n} AI-drafted review replies are waiting for your approval`
            : 'An AI-drafted review reply is waiting for your approval',
        count: n,
      });
    });

    return { success: true };
  }
);

// 9. Customer CRM — what happens after a lead is created (Oct 2026).
//
// Only the owner's WhatsApp alert for organic leads. No AI call: Customer CRM
// AI lead scoring was removed (Oct 2026). NOTHING is sent to the lead: the old
// Day 1 / Day 3 / Day 7 automatic WhatsApp follow-ups were REMOVED — they
// went out from GrowwMatics' own number (no businessId on the send) to
// people the business had only imported. Follow-ups are now owner tasks
// (services/crm/followUps.ts). The function id and the owner-alert step name
// are kept so runs that were already sleeping toward Day 3 / Day 7 finish
// without dispatching anything.
export const scheduleLeadFollowUpsJob = inngest.createFunction(
  { id: "schedule-lead-follow-ups", triggers: [{ event: "crm/lead-created" }] },
  async ({ event, step }) => {
    const { leadId } = event.data as { leadId: string; notifyOwner?: boolean };

    // Owner WhatsApp — immediate, ONLY for organically-captured leads (the
    // person contacted the business). Imports / manual rows never alert.
    await step.run("owner-whatsapp-new-lead", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      const { default: Lead } = await import("@/models/Lead");
      const { notifyOwner } = await import("@/services/ownerNotify");
      const { ORGANIC_SOURCES } = await import("@/services/crm/sources");
      const lead: any = await Lead.findById(leadId).select('name source businessId phone tenantId').lean();
      if (!lead || !lead.businessId) return;
      if (lead.tenantId === 'gmbboost-internal') return;
      const organic = typeof (event.data as any).notifyOwner === 'boolean' ? (event.data as any).notifyOwner : ORGANIC_SOURCES.has(lead.source);
      if (!organic) return;
      const { default: BusinessModel } = await import("@/models/Business");
      const biz: any = await BusinessModel.findById(lead.businessId).select('name').lean();
      await notifyOwner(lead.businessId.toString(), {
        event: 'new_lead',
        text: composeOwnerMessage({
          name: biz?.name || 'there',
          body: `You have a new lead: ${lead.name || lead.phone || 'a new contact'} (via ${lead.source}). Following up soon gives you the best chance of winning them.`,
          linkLabel: 'View lead',
          link: appLink('/dashboard/crm'),
          noLinkText: 'Open your Growwmatics AI CRM to follow up.',
        }),
      });
    });

    return { success: true, autoMessagesToLead: 0 };
  }
);

// LEGACY consumer of "crm/dispatch-whatsapp" (the removed Day 1/3/7 chain).
// Kept registered so any event still queued is consumed — and dropped. It
// must never message a customer's lead (Oct 2026).
export const dispatchWhatsappFollowUpJob = inngest.createFunction(
  { id: "dispatch-crm-whatsapp", triggers: [{ event: "crm/dispatch-whatsapp" }] },
  async ({ event }) => {
    const { handleLegacyCrmDispatch } = await import("@/services/crm/legacyDispatch");
    return handleLegacyCrmDispatch(event.data as any);
  }
);

// Customer CRM — due follow-up task reminders to the owner/team (in-app +
// push). Never contacts the lead. Every 15 minutes.
export const crmFollowUpReminderCron = inngest.createFunction(
  { id: "crm-follow-up-reminders", triggers: [{ cron: "*/15 * * * *" }] },
  async ({ step }) => {
    const customers = await step.run("send-due-reminders", async () => {
      const { sendDueFollowUpReminders } = await import("@/services/crm/followUps");
      return await sendDueFollowUpReminders();
    });
    // Super admin CRM follow-ups (platform leads) — same cadence, same once-only claim.
    const platform = await step.run("send-due-platform-reminders", async () => {
      const { sendDuePlatformFollowUpReminders } = await import("@/services/admin/platformCrmActivity");
      return await sendDuePlatformFollowUpReminders();
    });
    return { ...customers, platform };
  }
);

// Customer CRM — "you haven't followed up with X for 5 days" reminders to the
// owner/team (in-app + push), from CRM data only: open/active leads with no
// contact for 5+ days and no pending follow-up task. Once per lead per silent
// period. Never contacts the lead; no AI. Daily, 10:00 Asia/Kolkata:
// Inngest evaluates cron triggers in UTC on its own servers (our server's
// timezone is irrelevant); 04:30 UTC = 10:00 IST all year (India has no DST).
// Same convention as performanceDigestCron.
export const crmStaleLeadReminderCron = inngest.createFunction(
  { id: "crm-stale-lead-reminders", triggers: [{ cron: "30 4 * * *" }] },
  async ({ step }) => {
    return await step.run("send-stale-lead-reminders", async () => {
      const { sendStaleLeadReminders } = await import("@/services/crm/followUps");
      return await sendStaleLeadReminders();
    });
  }
);

// Customer CRM — "Your <Month> Growth Report is ready" (in-app + push), once
// per business per month after that month has completed in the business's
// timezone. Daily at 04:45 UTC (10:15 IST) so non-IST businesses are picked up
// the day their month closes. The report itself is calculated on request.
export const crmGrowthReportReadyCron = inngest.createFunction(
  { id: "crm-growth-report-ready", triggers: [{ cron: "45 4 * * *" }] },
  async ({ step }) => {
    return await step.run("notify-growth-report-ready", async () => {
      const { sendGrowthReportReadyNotifications } = await import("@/services/crm/growthReportData");
      return await sendGrowthReportReadyNotifications();
    });
  }
);

// 10. Demo Booking Notifications Worker
export const processDemoBooking = inngest.createFunction(
  { id: "process-demo-booking", retries: 3, triggers: [{ event: "demo/booked" }] },
  async ({ event, step }) => {
    const { bookingId } = event.data;

    await step.run("send-demo-emails", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      await dbConnect();
      
      const { default: DemoBooking } = await import("@/models/DemoBooking");
      const booking = await DemoBooking.findById(bookingId).lean();
      
      if (!booking) return;

      // Was a raw fetch() straight to SendGrid with an empty SENDGRID_API_KEY
      // and no status check — the 401 "succeeded" silently. sendTransactionalEmail
      // (services/email.ts) is the same Resend-first, status-checked sender
      // already used for OTP and billing-lifecycle email; every call below is
      // now checked, not fire-and-forget.
      const { sendTransactionalEmail } = await import("@/services/email");

      // Admin Alert
      if (process.env.ADMIN_EMAIL) {
        const result = await sendTransactionalEmail(
          process.env.ADMIN_EMAIL,
          `New Demo Booking - ${booking.name} from ${booking.company}`,
          `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
              <h2 style="color: #2563eb;">New Demo Booking!</h2>
              <table style="width: 100%; border-collapse: collapse;">
                <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><b>Name</b></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${booking.name}</td></tr>
                <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><b>Email</b></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${booking.email}</td></tr>
                <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><b>Phone</b></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${booking.phone}</td></tr>
                <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><b>Company</b></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${booking.company}</td></tr>
                <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><b>Date</b></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${booking.date}</td></tr>
                <tr><td style="padding: 8px; border-bottom: 1px solid #eee;"><b>Time</b></td><td style="padding: 8px; border-bottom: 1px solid #eee;">${booking.timeSlot}</td></tr>
              </table>
            </div>
          `
        );
        if (!result.success) {
          console.error(`[demo-booking] admin alert email to ${process.env.ADMIN_EMAIL} FAILED:`, (result as any).error);
        }
      } else {
        console.warn(`[demo-booking] ADMIN_EMAIL is not set — no one was alerted about booking ${bookingId}. Check /admin/demo-bookings manually.`);
      }

      // Customer Confirmation (WhatsApp bookings may have no email — skip then;
      // the booking agent already sent a WhatsApp confirmation).
      // Include the real Meet link only when calendar created one — never invent.
      if (booking.email) {
        const { buildDemoConfirmationEmailHtml } = await import('@/services/demo/demoConfirmationEmail');
        const result = await sendTransactionalEmail(
          booking.email,
          'Demo Booking Confirmed - Growwmatics AI',
          buildDemoConfirmationEmailHtml({
            name: booking.name || 'there',
            date: booking.date || '',
            timeSlot: booking.timeSlot || '',
            meetingLink: (booking as any).meetingLink || null,
          })
        );
        if (!result.success) {
          console.error(`[demo-booking] customer confirmation email to ${booking.email} FAILED:`, (result as any).error);
        }
      }
    });

    return { success: true };
  }
);



// ── GBP nightly sync cron ─────────────────────────────────────────────────────

// FR-3.3: every connected business syncs at least every 6 hours. The id is
// kept (it was the nightly scheduler) so Inngest replaces the schedule
// instead of orphaning it; the worker throttles the daily-grade steps itself.
export const gbpNightlySyncScheduler = inngest.createFunction(
  { id: "gbp-nightly-sync-scheduler", triggers: [{ cron: "0 */6 * * *" }] },
  async ({ step }) => {
    const { default: dbConnect } = await import("@/lib/mongodb");
    const { default: BusinessModel } = await import("@/models/Business");
    await dbConnect();

    const connected = await BusinessModel.find(
      {
        googleConnected: true,
        googleLocationId: { $exists: true, $nin: [null, ''] },
        isDeleted: { $ne: true },
      },
      { _id: 1 }
    ).lean();
    // Paid, trial or grace only: a cancelled / unpaid workspace stops being
    // synced (and its new reviews stop getting AI replies) until it pays. The
    // sync on first Google connect is not gated — the free report needs it.
    const { businessesWithPlanAccess } = await import("@/services/billing/planAccess");
    const allowed = await businessesWithPlanAccess(connected.map((b: any) => b._id));
    const connectedBusinesses = connected.filter((b: any) => allowed.has(String(b._id)));

    // One batched sendEvent per chunk (not one step per business) — the
    // dispatched events are identical, but this costs ceil(N/500) steps
    // instead of N.
    const CHUNK = 500;
    for (let i = 0; i < connectedBusinesses.length; i += CHUNK) {
      await step.sendEvent(
        `gbp-sync-dispatch-${i / CHUNK}`,
        connectedBusinesses.slice(i, i + CHUNK).map((b: any) => ({
          name: "gbp/sync.requested",
          data: { businessId: b._id.toString(), reason: "scheduled" },
        }))
      );
    }

    return { dispatched: connectedBusinesses.length, skippedNoPlan: connected.length - connectedBusinesses.length };
  }
);

export const gbpSyncWorker = inngest.createFunction(
  {
    id: "gbp-sync-worker",
    triggers: [{ event: "gbp/sync.requested" }],
    retries: 2,
    // One sync per business at a time (manual + scheduled never overlap or
    // double-refresh the token), and a global cap so the 6-hourly fan-out
    // stays inside Google's per-project quotas (NFR-5). The global cap must not
    // exceed the Inngest plan's concurrency limit (5) or the app sync is rejected.
    concurrency: [{ limit: 5 }, { key: "event.data.businessId", limit: 1 }],
  },
  async ({ event, step }) => {
    const { businessId } = event.data;
    // connect (finalizeGbpConnection sends no reason) | scheduled | manual
    const reason: "connect" | "scheduled" | "manual" =
      event.data.reason === "scheduled" || event.data.reason === "manual" ? event.data.reason : "connect";

    // A Google refusal here (403 — the account isn't Owner/Manager, or the
    // profile isn't verified) used to throw and abort the whole sync, so the
    // snapshot and access check below never ran and the dashboard showed
    // "Connected" with zeros. Errors are now returned, never thrown: every
    // step still runs and check-google-access records what Google allowed.
    const metrics = await step.run("sync-gbp-data", async () => {
      const { default: dbConnect } = await import("@/lib/mongodb");
      const { default: GBPTokenModel } = await import("@/models/GBPToken");
      const { default: GBPInsightsModel, insightMetricValues } = await import("@/models/GBPInsights");
      const { default: GBPKeywordModel } = await import("@/models/GBPKeyword");
      const { fetchDailyMetrics, fetchSearchKeywords, GBPAuthError } =
        await import("@/lib/gbpClient");
      const { default: BusinessModel } = await import("@/models/Business");

      await dbConnect();

      const tokenDoc = await GBPTokenModel.findOne({ businessId });
      if (!tokenDoc) return { skipped: true, reason: "No token" };

      const now = new Date();
      // Daily metrics and monthly search keywords don't change within a day:
      // scheduled 6-hourly runs reuse the last pull for 20h (fewer API calls);
      // connect and manual syncs always refresh.
      if (reason === "scheduled" && tokenDoc.lastSyncAt && now.getTime() - new Date(tokenDoc.lastSyncAt).getTime() < 20 * 3_600_000) {
        return { skipped: true, reason: "Metrics refreshed within 20h" };
      }
      const endDate = new Date(now);
      endDate.setDate(endDate.getDate() - 1);
      const startDate = new Date(endDate);
      startDate.setDate(startDate.getDate() - 27);

      let dailyData: any[] = [];
      try {
        dailyData = await fetchDailyMetrics(businessId, startDate, endDate);
      } catch (err: any) {
        if (err instanceof GBPAuthError) {
          await BusinessModel.findByIdAndUpdate(businessId, { googleConnected: false });
          console.error(`[GBP Sync] Token revoked for ${businessId}`, err.message);
          return { skipped: true, reason: "Token revoked" };
        }
        // lastSyncAt stays unset, so the next run tries again.
        const { classifyGoogleError, sanitizeErrorMessage } = await import("@/services/gbp/intelligence/errors");
        const httpStatus = typeof err?.httpStatus === "number" ? err.httpStatus : null;
        const metricsError = {
          category: classifyGoogleError(httpStatus, String(err?.message || "")),
          httpStatus,
          message: sanitizeErrorMessage(String(err?.message || err)),
        };
        console.error(`[GBP Sync] Metrics read failed for ${businessId} (${httpStatus ?? "no status"}):`, metricsError.message);
        return { failed: true, metricsError };
      }

      await Promise.all(
        dailyData.map((d: any) =>
          GBPInsightsModel.findOneAndUpdate(
            { businessId, date: new Date(d.date) },
            {
              $set: {
                businessId,
                organizationId: tokenDoc.organizationId,
                date: new Date(d.date),
                ...insightMetricValues(d),
                syncedAt: now,
              },
            },
            { upsert: true }
          )
        )
      );

      // Google publishes a month's search terms only a few days after the
      // month ends — so the current month is usually empty and, early in a
      // month, so is the previous one. Ask for the current month and the two
      // before it (free API), and record what came back (and any Google
      // error) instead of silently treating an error as "no keywords".
      const months = [0, 1, 2].map((back) => {
        const d = new Date(now.getFullYear(), now.getMonth() - back, 1);
        return { year: d.getFullYear(), month: d.getMonth() + 1 };
      });
      const results = await Promise.all(months.map(async (m) => {
        try {
          return { ...m, keywords: await fetchSearchKeywords(businessId, m.year, m.month), error: null as string | null };
        } catch (err: any) {
          return { ...m, keywords: [] as any[], error: String(err?.message || err).slice(0, 300) };
        }
      }));
      const allKeywords = results.flatMap((r) => r.keywords.map((k: any) => ({ ...k, year: r.year, month: r.month })));
      await GBPTokenModel.updateOne({ businessId }, { $set: { keywordSync: {
        checkedAt: now,
        months: results.map((r) => ({ year: r.year, month: r.month, count: r.keywords.length, ...(r.error ? { error: r.error } : {}) })),
      } } });

      await Promise.all(
        allKeywords.map((k: any) =>
          GBPKeywordModel.findOneAndUpdate(
            { businessId, keyword: k.keyword, month: k.month, year: k.year },
            {
              $set: {
                businessId,
                organizationId: tokenDoc.organizationId,
                keyword: k.keyword,
                impressions: k.impressions,
                month: k.month,
                year: k.year,
                type: k.type,
                syncedAt: now,
              },
            },
            { upsert: true }
          )
        )
      );

      await GBPTokenModel.findOneAndUpdate({ businessId }, { $set: { lastSyncAt: now } });
      return { daysProcessed: dailyData.length, keywordsProcessed: allKeywords.length };
    });

    // Pulls real, reply-capable reviews from the official GBP API now that a
    // connection exists (finalizeGbpConnection already purged any stale
    // SerpApi-sourced reviews for this business — see src/lib/gbpConnect.ts).
    // Runs on every gbp/sync.requested firing (connect + the periodic
    // re-sync dispatcher above), so reviews stay current the same way
    // insights/keywords do. Best-effort: a failure here shouldn't fail the
    // insights/keywords sync that already succeeded above.
    await step.run("sync-gbp-reviews", async () => {
      const dbConnect = (await import("@/lib/mongodb")).default;
      const { default: BusinessModel } = await import("@/models/Business");
      const { default: GBPTokenModel } = await import("@/models/GBPToken");
      const { syncReviewsForBusiness } = await import("@/services/reviews/syncReviews");
      await dbConnect();
      const token = await GBPTokenModel.findOne({ businessId }).select('_id').lean();
      if (!token) return { skipped: true, reason: "No token" };
      const business = await BusinessModel.findById(businessId).select('organizationId').lean() as any;
      const tenantId = business?.organizationId?.toString() ?? businessId;
      try {
        await syncReviewsForBusiness(businessId, tenantId);
      } catch (err: any) {
        console.error(`[GBP Sync] Review sync failed for ${businessId}:`, err.message);
      }
    });

    // Corrects Business.category (and fills in a few other fields if still
    // empty) from the AUTHORITATIVE Google Business Profile. Before a
    // workspace connects Google, its category is only ever a guess from the
    // Places API (services/google/places.ts) — a different, coarser taxonomy
    // than GBP's own category list, and the two can genuinely disagree (e.g.
    // Places guessing generic "Services" for a listing GBP itself classifies
    // as "Software company"). Once connected, GBP's own category is the real
    // answer, so it always overwrites the earlier guess here — unlike
    // description/phone/website/address below, which only fill gaps rather
    // than clobber something the owner deliberately entered in our dashboard.
    // Runs on every gbp/sync.requested firing (a fresh connect AND every
    // nightly re-sync), so it also self-heals a workspace whose category was
    // already wrong before this existed, not just newly-connected ones.
    // GBP Intelligence (FR-3.2 → FR-3.6): ONE read of the full listing
    // (profile, hours, categories, services, attributes, verification, media,
    // posts, Google-updated fields, duplicates) → GbpLocationSnapshot, change
    // detection and health. Reviews are not re-fetched: the step above already
    // synced them and this summarizes the stored result. Never throws for a
    // Google failure — those are recorded per section on the snapshot.
    const intelligence = await step.run("sync-gbp-intelligence", async () => {
      const { syncCompleteGbpIntelligence } = await import("@/services/gbp/intelligence/runner");
      try {
        return await syncCompleteGbpIntelligence(businessId, { reason, force: reason === "manual" });
      } catch (err: any) {
        console.error(`[GBP Sync] Intelligence sync failed for ${businessId}:`, err.message);
        return { ok: false as const, error: String(err?.message || err).slice(0, 300), profileForBusiness: null };
      }
    });

    // Plan tasks the owner fixed directly in Google show as done before the
    // next audit (refreshTasksLive reads the snapshot written just above).
    await step.run("refresh-plan-tasks", async () => {
      const { refreshTasksLive } = await import("@/services/lifecycle/actionsSync");
      try {
        return await refreshTasksLive(businessId);
      } catch (err: any) {
        console.warn(`[GBP Sync] Plan task refresh failed for ${businessId}:`, err?.message);
        return { updated: 0 };
      }
    });

    // Last step: profile gap-fill, history backfill, then the Google access
    // check (one step, not three — Inngest bills per step).
    const access = await step.run("sync-gbp-profile-and-backfill", async () => {
      const { default: BusinessModel } = await import("@/models/Business");
      const { fetchLocationProfile, GBPAuthError } = await import("@/lib/gbpClient");
      try {
        // Reuse the location the intelligence step just read (no second
        // Google call); fall back to the original live read if it failed.
        const profile = intelligence?.profileForBusiness ?? await fetchLocationProfile(businessId);
        const business = await BusinessModel.findById(businessId)
          .select('category description phone website address')
          .lean() as any;
        if (!business) return;

        const update: Record<string, unknown> = {};
        if (profile.primaryCategory && profile.primaryCategory !== business.category) {
          update.category = profile.primaryCategory;
        }
        if (!business.description && profile.description) update.description = profile.description;
        if (!business.phone && profile.primaryPhone) update.phone = profile.primaryPhone;
        if (!business.website && profile.website) update.website = profile.website;
        if (!business.address && profile.address) update.address = profile.address;

        if (Object.keys(update).length > 0) {
          await BusinessModel.findByIdAndUpdate(businessId, { $set: update });
        }
      } catch (err: any) {
        // GBPAuthError (expired/revoked token) is already handled by the
        // daily-metrics step above — nothing more to do for it here.
        if (!(err instanceof GBPAuthError)) {
          console.error(`[GBP Sync] Profile sync failed for ${businessId}:`, err.message);
        }
      }


    // One-time 6-month GBPInsights history backfill — see
    // services/gbpInsightsBackfill.ts and GBPToken.historyBackfilledAt for
    // the full reasoning. No-ops instantly (one indexed read, no API calls)
    // for any business already backfilled, so safe to run on every sync.
    {
      const { default: BusinessModel } = await import("@/models/Business");
      const { backfillGbpInsightsIfNeeded } = await import("@/services/gbpInsightsBackfill");
      const business = await BusinessModel.findById(businessId).select('organizationId').lean() as any;
      const tenantId = business?.organizationId?.toString() ?? businessId;
      try {
        await backfillGbpInsightsIfNeeded(businessId, tenantId);
      } catch (err: any) {
        console.error(`[GBP Sync] History backfill failed for ${businessId}:`, err.message);
      }
    }

    // What did Google actually allow? Business.googleAccess gates every
    // background job (lib/googleAccess.ts). Becoming verified starts the
    // first report and posts; a refusal pauses them and tells the owner once.
    // Reads the snapshot written above — no extra Google calls.
    {
      const { checkGoogleAccessAfterSync } = await import("@/services/gbp/access/record");
      try {
        const r = await checkGoogleAccessAfterSync(businessId, {
          metricsError: (metrics as any)?.metricsError ?? null,
        });
        return { state: r.state, reason: r.verdict?.reason ?? null, becameVerified: r.becameVerified, noticeSent: r.noticeSent };
      } catch (err: any) {
        console.error(`[GBP Sync] Access check failed for ${businessId}:`, err?.message);
        return { state: null, error: String(err?.message || err).slice(0, 300) };
      }
    }
    });

    return { metrics, access };
  }
);

/**
 * Deletes signups that were started but never actually used, so the database
 * does not slowly fill with dead accounts from abandoned or bot signups.
 *
 * Two rules, both deliberately conservative:
 *   1. Never confirmed their email after 7 days  -> nothing of value was created.
 *   2. Confirmed, but never ran their one free audit after 30 days -> they
 *      signed up and walked away before receiving any value.
 *
 * A user who DID run their free report is never touched, paid or not — they had
 * real value from us and are a live lead worth keeping.
 *
 * Hard safety rails (a bug here deletes paying customers):
 *   - SUPER_ADMIN accounts are excluded outright.
 *   - Only accounts carrying `freemiumAuditGate.active` are eligible, which is
 *     set exclusively on brand-new signups — every pre-existing account
 *     predates that field and is therefore invisible to this job.
 *   - Anyone with a paid/active subscription is excluded.
 */
export const cleanupAbandonedSignups = inngest.createFunction(
  { id: "cleanup-abandoned-signups", triggers: [{ cron: "0 4 * * *" }] }, // daily 04:00
  async ({ step }) => {
    const { default: dbConnect } = await import("@/lib/mongodb");
    const { default: User } = await import("@/models/User");
    const { default: Organization } = await import("@/models/Organization");
    const { default: BusinessModel } = await import("@/models/Business");
    const { default: Subscription } = await import("@/models/Subscription");
    const { default: Audit } = await import("@/models/Audit");
    await dbConnect();

    const now = Date.now();
    // Was 7 days keyed on isEmailVerified — but email verification is dead
    // for phone-OTP accounts (see User.ts: isPhoneVerified is the real gate,
    // isEmailVerified stays false forever for every phone-only signup,
    // verified or not). That meant this branch matched EVERY free-tier
    // phone-OTP account older than 7 days regardless of verification status,
    // relying entirely on the paid/hasAudit guards below to save real users.
    // Fixed to key off isPhoneVerified, and shortened to 24h since its actual
    // job is just freeing up a squatted phone number from a truly-abandoned
    // signup, not a broader inactivity sweep.
    const UNVERIFIED_AFTER = new Date(now - 24 * 60 * 60 * 1000);
    const NO_AUDIT_AFTER = new Date(now - 30 * 24 * 60 * 60 * 1000);

    const candidates = await step.run("find-abandoned", async () => {
      const base = {
        role: { $ne: "SUPER_ADMIN" },
        "freemiumAuditGate.active": true,
      };

      const unverified = await User.find(
        { ...base, isPhoneVerified: false, createdAt: { $lt: UNVERIFIED_AFTER } },
        { _id: 1, email: 1 }
      ).lean();

      const neverAudited = await User.find(
        {
          ...base,
          // NOTE: kept as isEmailVerified (not isPhoneVerified) on purpose —
          // out of scope for this fix. This branch is effectively dead code
          // for phone-OTP accounts (isEmailVerified never becomes true for
          // them), which is inert rather than dangerous, so it's left as-is.
          isEmailVerified: true,
          "freemiumAuditGate.auditUsed": { $ne: true },
          createdAt: { $lt: NO_AUDIT_AFTER },
        },
        { _id: 1, email: 1 }
      ).lean();

      return [...unverified, ...neverAudited].map((u: any) => ({
        id: u._id.toString(),
        email: u.email,
      }));
    });

    if (candidates.length === 0) return { deleted: 0 };

    const deleted = await step.run("delete-abandoned", async () => {
      const removed: string[] = [];

      for (const c of candidates) {
        // Last-line guard: never remove anyone who has paid, and never anyone
        // who somehow has an audit on record despite the flag.
        const paid = await Subscription.findOne({
          userId: c.id,
          billingStatus: "Active",
          planType: { $ne: "Free" },
        }).lean();
        if (paid) continue;

        const hasAudit = await Audit.findOne({ userId: c.id }).select("_id").lean();
        if (hasAudit) continue;
        // Free CRM tier (unpaid accounts keep the CRM): never remove an
        // account whose workspace has CRM leads — that is real data in use.
        const ownedBizIds = (await BusinessModel.find({ userId: c.id }).select("_id").lean()).map((b: any) => b._id);
        if (ownedBizIds.length && (await Lead.exists({ businessId: { $in: ownedBizIds } }))) continue;

        await BusinessModel.deleteMany({ userId: c.id });
        await Organization.deleteMany({ ownerId: c.id });
        await Subscription.deleteMany({ userId: c.id });
        await User.deleteOne({ _id: c.id });
        removed.push(c.email);
      }

      return removed;
    });

    console.log(`[cleanup-abandoned-signups] removed ${deleted.length} account(s)`);
    return { deleted: deleted.length, emails: deleted };
  }
);

// Phase 5: picks up every PENDING ScheduledAction whose dueAt has passed and
// either fires it (via the SAME orchestrator gate every other LEAD_ENGINE_V2
// send goes through — never a separate, duplicated copy of those checks) or
// marks it SKIPPED with a reason. Re-validates EVERYTHING fresh at fire
// time rather than trusting whatever was true when the row was scheduled —
// a lead's ownership/stage/opt-out state can change in the gap between
// scheduling and firing (demo booked, opted out, handed to a human, moved
// to a different agent, etc), and requestOutboundMessage's own Steps 2-6
// already re-check all of that against the CURRENT Lead document. This
// function only adds: finding due rows, building the right message for the
// row's actionType/payload, and recording the outcome back onto the row.
//
// Runs every 15 minutes regardless of LEAD_ENGINE_V2 — there is simply
// nothing to do when the flag is off, since nothing creates a
// ScheduledAction in that case (see the gated branch of
// runSalesFollowUpDrip above). Not gating the cron itself keeps this
// function simple and matches every other cron in this file, which also
// don't no-op based on a feature flag.
export const nurtureSchedulerTick = inngest.createFunction(
  { id: 'nurture-scheduler-tick', triggers: [{ cron: '*/15 * * * *' }] },
  async ({ step }) => {
    // A row claimed by a tick that then crashed before recording an outcome
    // stays PENDING with a stale claimedAt — reclaim it after this long.
    const CLAIM_STALE_MS = 10 * 60 * 1000;

    const dueIds = await step.run('find-due-actions', async () => {
      await dbConnect();
      const { default: ScheduledAction } = await import('@/models/ScheduledAction');
      const staleCutoff = new Date(Date.now() - CLAIM_STALE_MS);
      const due = await ScheduledAction.find({
        status: 'PENDING',
        dueAt: { $lte: new Date() },
        $or: [{ claimedAt: null }, { claimedAt: { $lte: staleCutoff } }],
      })
        .select('_id')
        .limit(200) // safety cap per tick — the next tick 15 minutes later picks up any remainder
        .lean();
      return due.map((d: any) => d._id.toString());
    });

    let executed = 0;
    let skipped = 0;

    // Process due actions in batches of 10 per step (was one step per action).
    // Each action is still individually claimed atomically below, so a batch
    // retry can never double-send: already-handled rows return early.
    const processAction = async (actionId: string): Promise<'executed' | 'skipped' | 'already-handled'> => {
      {
        await dbConnect();
        const { default: ScheduledAction } = await import('@/models/ScheduledAction');
        const { requestOutboundMessage } = await import('@/services/orchestration/outboundOrchestrator');

        // Atomic claim: flip claimedAt only if this row is still PENDING and
        // either unclaimed or claimed long enough ago to be considered stale.
        // If findOneAndUpdate returns null, another overlapping tick already
        // owns this row (or it was cancelled / already processed) — skip it.
        // This closes the race between find-due-actions above and this step.
        const staleCutoff = new Date(Date.now() - CLAIM_STALE_MS);
        const action: any = await ScheduledAction.findOneAndUpdate(
          {
            _id: actionId,
            status: 'PENDING',
            $or: [{ claimedAt: null }, { claimedAt: { $lte: staleCutoff } }],
          },
          { $set: { claimedAt: new Date() } },
          { new: true }
        );
        if (!action) return 'already-handled';

        // EXECUTE_NBA (proactive next-best-action) is retired (Oct 2026): it
        // was armed by every inbound reply, so a lead who wrote to us got the
        // live answer AND an unsolicited AI message 15–45 minutes later.
        // Replies are still answered inline by salesAgentReply (including the
        // NBA executor's pricing/objection/demo actions). A row still queued
        // from before is skipped, never sent.
        if (action.actionType === 'EXECUTE_NBA') {
          action.status = 'SKIPPED';
          action.reason = 'proactive-nba-retired';
          await action.save();
          return 'skipped';
        }

        // One post-demo message (attended follow-up or missed-demo reschedule),
        // re-checked at fire time — services/sales/preSalesPolicy.ts.
        if (action.actionType === 'FOLLOW_UP_AFTER_DEMO') {
          try {
            const { sendPostDemoFollowUp } = await import('@/services/sales/preSalesPolicy');
            const result = await sendPostDemoFollowUp(action);
            action.status = result.sent ? 'EXECUTED' : 'SKIPPED';
            if (!result.sent) action.reason = result.reason;
          } catch (err: any) {
            action.status = 'SKIPPED';
            action.reason = `post-demo-threw: ${err?.message || 'unknown error'}`;
          }
          await action.save();
          return action.status === 'EXECUTED' ? 'executed' : 'skipped';
        }

        // Phase 6: NO_SHOW_CHECK is NOT a message send — it runs a status
        // check instead. Handled entirely separately from the
        // requestOutboundMessage path below; see runNoShowCheck's own doc
        // comment for why this one actionType breaks the "every row sends a
        // message" pattern every other actionType follows.
        if (action.actionType === 'NO_SHOW_CHECK') {
          try {
            await runNoShowCheck(action);
            action.status = 'EXECUTED';
            await action.save();
            return 'executed';
          } catch (err: any) {
            action.status = 'SKIPPED';
            action.reason = `no-show-check-threw: ${err?.message || 'unknown error'}`;
            await action.save();
            return 'skipped';
          }
        }

        // DEMO_REMINDER is a real transactional demo reminder, NOT a
        // LEAD_ENGINE_V2 experimental nurture message — a booked demo must get
        // its 24h/1h reminder whether or not the flag is on. Routing it
        // through requestOutboundMessage (which returns FALL_BACK_TO_LEGACY
        // whenever LEAD_ENGINE_V2 !== 'true') would silently SKIP every
        // reminder in production today. Send it directly here, with the same
        // ownership + human-handoff + opt-out re-checks the orchestrator would
        // have done, fresh against the current Lead.
        if (action.actionType === 'DEMO_REMINDER') {
          const { default: Lead } = await import('@/models/Lead');
          const { isHumanOwned, isOptedOutOrDoNotContact } = await import('@/services/agentHandoff/isHumanOwned');
          const { sendOutboundMessage } = await import('@/services/whatsapp/send');
          const { logLeadEvent } = await import('@/services/leadEvents');
          const remLead: any = await Lead.findById(action.leadId);

          const skip = (reason: string) => {
            action.status = 'SKIPPED';
            action.reason = reason;
            logLeadEvent('NURTURE_ACTION_SKIPPED', { reason, agent: 'demo-agent', actionType: 'DEMO_REMINDER', category: 'demo-reminder' }, 'demo-agent', {
              leadId: action.leadId, phone: remLead?.phone,
            });
          };

          if (!remLead) { skip('lead-not-found'); await action.save(); return 'skipped'; }
          if (isHumanOwned(remLead) || isOptedOutOrDoNotContact(remLead)) { skip('human-owned-or-opted-out'); await action.save(); return 'skipped'; }
          // The demo could have been completed/cancelled or ownership moved on
          // (back to SALES post-demo, to IN_HOUSE after payment) between
          // scheduling and now — only remind while the lead is still a
          // DEMO-owned prospect awaiting this demo.
          if ((remLead.currentAgent || 'NONE') !== 'DEMO') { skip('no-longer-demo-owned'); await action.save(); return 'skipped'; }

          let msg: string;
          try {
            msg = await buildMessageForAction(action);
          } catch (err: any) {
            skip(`builder-threw: ${err?.message || 'unknown error'}`);
            await action.save();
            return 'skipped';
          }

          try {
            const res = await sendOutboundMessage(remLead.phone, msg, String(remLead._id), remLead.businessId?.toString());
            if (res.success) {
              action.status = 'EXECUTED';
              await action.save();
              logLeadEvent('MESSAGE_SENT', { channel: 'whatsapp', agent: 'DEMO', isReply: false, sid: res.sid, source: 'DEMO_REMINDER' }, 'demo-agent', {
                leadId: remLead._id, phone: remLead.phone,
              });
              return 'executed';
            }
            skip(`send-failed: ${res.error || 'unknown'}`);
            await action.save();
            return 'skipped';
          } catch (err: any) {
            skip(`send-threw: ${err?.message || 'unknown error'}`);
            await action.save();
            return 'skipped';
          }
        }

        // Every row left here is a generic sales follow-up (the gated drip).
        // It obeys EXACTLY the rules of the inline drip: the same eligibility
        // check (followUpBlockedReason), quiet hours re-checked now, the same
        // send-once claim on the conversation, and skips recorded as
        // NURTURE_ACTION_SKIPPED so they show on Nurturing Configuration.
        const followUpConversationId = action.payload?.conversationId ? String(action.payload.conversationId) : null;
        const followUpIndex = Number(action.payload?.followUpIndex ?? 0);
        const {
          followUpBlockedReason, claimSalesSend, releaseSalesSend, logSalesSkip,
        } = await import('@/services/sales/preSalesPolicy');
        const skipFollowUp = async (reason: string) => {
          action.status = 'SKIPPED';
          action.reason = `pre-sales: ${reason}`;
          await action.save();
          await logSalesSkip({ reason, category: 'follow-up', followUpIndex, path: 'scheduled', leadId: action.leadId, conversationId: followUpConversationId });
          return 'skipped' as const;
        };
        if (!followUpConversationId) return skipFollowUp('no-conversation-to-check');
        if (followUpIndex >= SALES_FOLLOW_UP_LIMIT) return skipFollowUp('follow-up-limit');
        {
          const { reason } = await followUpBlockedReason(followUpConversationId, followUpIndex);
          if (reason) return skipFollowUp(reason);
        }
        {
          // Quiet hours (only when switched on for this sequence): wait, don't skip.
          const { default: SalesConversation } = await import('@/models/SalesConversation');
          const { minutesUntilSalesSendable } = await import('@/lib/preSalesRules');
          const timingConvo: any = await SalesConversation.findById(followUpConversationId).select('nurtureTiming').lean();
          const waitMinutes = minutesUntilSalesSendable(new Date(), timingConvo?.nurtureTiming?.quietHours, timingConvo?.nurtureTiming?.timezone);
          if (waitMinutes > 0) {
            action.dueAt = new Date(Date.now() + waitMinutes * 60_000);
            action.claimedAt = null;
            await action.save();
            return 'already-handled';
          }
        }
        if (!(await claimSalesSend(followUpConversationId, `followup-${followUpIndex}`))) {
          action.status = 'SKIPPED';
          action.reason = 'already-sent';
          await action.save();
          return 'skipped';
        }

        // Captured so the SalesConversation update below (after a confirmed
        // send) can reuse the exact text that went out, rather than
        // recomposing — recomposing could theoretically produce different
        // text on a second call (an AI-mode followUp), which would then not
        // match what the lead actually received.
        let builtMessage: string | undefined;
        const messageBuilder = async () => {
          builtMessage = await buildMessageForAction(action);
          return builtMessage;
        };

        // NO_SHOW_CHECK and DEMO_REMINDER are both handled above, before this
        // point — every actionType that reaches requestOutboundMessage here is
        // a sales-drip nurture message, so the owning agent is always SALES.
        // Extend this mapping if a future phase routes another agent's
        // scheduled sends through the flag-gated orchestrator.
        const agentForAction: 'SALES' | 'DEMO' = 'SALES';

        let result;
        try {
          result = await requestOutboundMessage({
            leadId: action.leadId.toString(),
            agent: agentForAction,
            messageBuilder,
            isReply: false, // every ScheduledAction is by definition agent-initiated/proactive, never a reply
            idempotencyKey: action.idempotencyKey,
          });
        } catch (err: any) {
          await releaseSalesSend(followUpConversationId, `followup-${followUpIndex}`);
          action.status = 'SKIPPED';
          action.reason = `builder-or-send-threw: ${err?.message || 'unknown error'}`;
          await action.save();
          return 'skipped';
        }

        if (result.decision === 'SENT') {
          action.status = 'EXECUTED';
          await action.save();
          // Keep SalesConversation's own record (messages[], followUpsSent,
          // lastAgentAt) consistent regardless of which path actually sent
          // the message — the legacy inline path updates these itself, but
          // the gated path's send happens here instead, so this tick must
          // do the same bookkeeping the legacy path would have.
          await recordSentIntoSalesConversation(action, builtMessage);
          return 'executed';
        }

        // Both REJECTED and the (should-be-rare-here, since LEAD_ENGINE_V2
        // was already true when this row was created) FALL_BACK_TO_LEGACY
        // outcome mean this row does not get to fire — mark it SKIPPED
        // rather than leaving it PENDING forever.
        // Not sent: give the send-once claim back and record why.
        await releaseSalesSend(followUpConversationId, `followup-${followUpIndex}`);
        const notSent = result.decision === 'REJECTED' ? result.reason : 'flag-or-cohort-no-longer-applies';
        action.status = 'SKIPPED';
        action.reason = notSent;
        await action.save();
        // A REJECTED decision is already recorded by the orchestrator itself.
        if (result.decision !== 'REJECTED') {
          await logSalesSkip({ reason: notSent, category: 'follow-up', followUpIndex, path: 'scheduled', leadId: action.leadId, conversationId: followUpConversationId });
        }
        return 'skipped';
      }
    };

    const BATCH = 10;
    for (let i = 0; i < dueIds.length; i += BATCH) {
      const batchIds = dueIds.slice(i, i + BATCH);
      const outcomes = await step.run(`process-actions-batch-${i / BATCH}`, async () => {
        const out: string[] = [];
        for (const id of batchIds) {
          try {
            out.push(await processAction(id));
          } catch (err: any) {
            // One bad row must not abort (and retry) the rest of the batch.
            console.error(`[nurture-scheduler-tick] action ${id} threw:`, err?.message);
            out.push('skipped');
          }
        }
        return out;
      });
      for (const o of outcomes) {
        if (o === 'executed') executed++;
        else if (o === 'skipped') skipped++;
      }
    }

    // Silence progression: NURTURING → UNRESPONSIVE → LONG_TERM_NURTURE using
    // SalesAgentConfig's last follow-up delay (not a hardcoded 72).
    const quietAdvanced = await step.run('advance-quiet-stages', async () => {
      await dbConnect();
      const { default: Lead } = await import('@/models/Lead');
      const { default: SalesConversation } = await import('@/models/SalesConversation');
      const { getSalesAgentConfig } = await import('@/services/sales/salesAgent');
      const { advanceQuietStage } = await import('@/services/lifecycle/advanceQuietStage');
      const { setLeadOwnership } = await import('@/services/leadOwnership/setLeadOwnership');
      const { normalizePhoneE164, phoneDedupeKey } = await import('@/lib/phone');

      const config = await getSalesAgentConfig();
      const followUps = config.followUps || [];
      const lastDelayHours = Math.max(1, followUps[followUps.length - 1]?.delayHours || 72);
      const followUpCount = followUps.length;

      const candidates = await Lead.find({
        tenantId: 'gmbboost-internal',
        currentStage: { $in: ['NURTURING', 'QUALIFYING', 'NEW', 'UNRESPONSIVE'] },
        nurtureStatus: { $ne: 'OPTED_OUT' },
        currentAgent: { $nin: ['HUMAN', 'IN_HOUSE'] },
        'humanHandoff.active': { $ne: true },
      })
        .select('_id phone currentStage currentAgent nurtureStatus humanHandoff lastMeaningfulInteractionAt')
        .limit(100)
        .lean();

      let advanced = 0;
      for (const lead of candidates as any[]) {
        const phone = normalizePhoneE164(lead.phone) || lead.phone;
        const phoneKey = phone ? phoneDedupeKey(phone) : '';
        const convo: any = phone
          ? await SalesConversation.findOne({
              $or: [{ leadPhone: phone }, ...(phoneKey ? [{ phoneKey }] : [])],
            })
              .sort({ updatedAt: -1 })
              .lean()
          : null;
        const next = advanceQuietStage({
          currentStage: lead.currentStage,
          currentAgent: lead.currentAgent,
          nurtureStatus: lead.nurtureStatus,
          humanHandoffActive: !!lead.humanHandoff?.active,
          followUpsSent: convo?.followUpsSent || 0,
          followUpCount,
          lastDelayHours,
          lastAgentAt: convo?.lastAgentAt || lead.lastMeaningfulInteractionAt,
          lastLeadReplyAt: convo?.lastLeadReplyAt || null,
        });
        if (!next) continue;
        await setLeadOwnership(
          lead._id,
          (lead.currentAgent as any) || 'SALES',
          `quiet-stage-tick:${next}`,
          'nurture-scheduler',
          next
        );
        advanced++;
      }
      return advanced;
    });

    return { success: true, due: dueIds.length, executed, skipped, quietAdvanced };
  }
);

// Proactive NBA scheduler — RETIRED (Oct 2026). decideNextAction stamps
// Lead.nextActionAt = now on every inbound message, so this cron turned each
// reply into an unsolicited AI message 15–45 minutes after the live answer.
// Replies are answered inline (salesAgentReply); the only automated sales
// messages are the post-report invitation, one follow-up, and the post-demo
// message (services/sales/preSalesPolicy.ts). Kept registered (same id) so
// Inngest replaces the schedule instead of orphaning it; it schedules nothing.
export const proactiveNbaScheduler = inngest.createFunction(
  { id: 'proactive-nba-scheduler', triggers: [{ cron: '*/30 * * * *' }] },
  async () => {
    return { success: true, skipped: 'proactive NBA retired — replies are answered inline', scheduled: 0 };
  }
);

/**
 * Builds the actual message text for a due ScheduledAction. Extend this
 * per-actionType/per-payload-shape as future phases schedule other kinds of
 * actions.
 */
async function buildMessageForAction(action: any): Promise<string> {
  if (action.actionType === 'DEMO_REMINDER') {
    const bookingId = action.payload?.bookingId;
    const reminderType = action.payload?.reminderType; // '24h' | '1h'
    if (!bookingId) throw new Error('DEMO_REMINDER ScheduledAction has no bookingId in payload');
    const { default: DemoBooking } = await import('@/models/DemoBooking');
    const booking: any = await DemoBooking.findById(bookingId);
    // Only a still-scheduled demo deserves a "your demo is tomorrow" nudge —
    // a demo marked Completed early, or Cancelled / No Show, must not.
    if (!booking || ['Cancelled', 'Completed', 'No Show', 'Rescheduled'].includes(booking.status)) {
      throw new Error(`DEMO_REMINDER references a missing or no-longer-scheduled DemoBooking (${booking?.status ?? 'missing'}): ${bookingId}`);
    }
    if (action.payload?.startUtc && booking.startUtc && new Date(booking.startUtc).toISOString() !== action.payload.startUtc) {
      throw new Error('DEMO_REMINDER is for a previous booking time');
    }
    const { firstName } = await import('@/services/booking/bookingAgent');
    const { displayTimezone } = await import('@/lib/whatsappOutbound');
    const when = reminderType === '15m' ? 'in about 15 minutes' : reminderType === '1h' ? 'in about an hour' : 'tomorrow';
    const tz = displayTimezone(booking.timezone);
    const linkLine = booking.meetingLink ? `\n\nJoin here: ${booking.meetingLink}` : '';
    return `Hi ${firstName(booking.name)}! Just a reminder that your Growwmatics AI demo is ${when} (${booking.date} at ${booking.timeSlot} ${tz}).${linkLine}`;
  }

  const conversationId = action.payload?.conversationId;
  const followUpIndex = action.payload?.followUpIndex;
  if (conversationId !== undefined && followUpIndex !== undefined) {
    const { default: SalesConversation } = await import('@/models/SalesConversation');
    const { getSalesAgentConfig, composeFollowUp } = await import('@/services/sales/salesAgent');
    const convo: any = await SalesConversation.findById(conversationId);
    if (!convo) throw new Error(`ScheduledAction references a missing SalesConversation: ${conversationId}`);
    const config = await getSalesAgentConfig();
    const f = config.followUps[followUpIndex];
    if (!f) throw new Error(`ScheduledAction references a missing followUp index: ${followUpIndex}`);
    return composeFollowUp(f, config, convo.scores, convo.leadName);
  }
  throw new Error(`buildMessageForAction: no known payload shape for actionType ${action.actionType}`);
}

/**
 * NO_SHOW_CHECK — runs shortly after a demo's scheduled end. If nobody has
 * recorded an outcome yet, the booking is marked 'No Show' (kept for the
 * existing views and analytics) with attendance 'unconfirmed' / source
 * 'auto-timeout'. A timeout is NOT attendance data: it sends nothing, does
 * not run the post-demo analysis, and leaves the Lead as it is (no
 * "demo completed" claim) until a person confirms the outcome from the
 * Demos page (services/sales/preSalesPolicy.ts confirmDemoAttendance).
 * Atomic and conditional on status 'Confirmed', so it never overwrites an
 * outcome a person recorded first.
 */
async function runNoShowCheck(action: any): Promise<void> {
  const bookingId = action.payload?.bookingId;
  if (!bookingId) throw new Error('NO_SHOW_CHECK ScheduledAction has no bookingId in payload');
  const { default: DemoBooking } = await import('@/models/DemoBooking');
  const booking: any = await DemoBooking.findOneAndUpdate(
    // A staff confirmation always moves status off 'Confirmed', so this never
    // overwrites one; a stale record from before a reschedule is replaced.
    { _id: bookingId, status: 'Confirmed' },
    { $set: { status: 'No Show', attendance: { outcome: 'unconfirmed', source: 'auto-timeout', at: new Date() } } },
    { returnDocument: 'after' }
  ).lean();
  if (!booking) return; // deleted, or already Completed / No Show / Cancelled / Rescheduled
  // The unconfirmed record belongs to this demo time (forStartUtc), like a staff one.
  if (booking.startUtc) await DemoBooking.updateOne({ _id: booking._id }, { $set: { 'attendance.forStartUtc': booking.startUtc } });

  const { logLeadEvent } = await import('@/services/leadEvents');
  logLeadEvent(
    'DEMO_NO_SHOW',
    { bookingId: booking._id, date: booking.date, timeSlot: booking.timeSlot, confirmed: false, source: 'auto-timeout' },
    'demo-agent',
    { leadId: booking.leadId, phone: booking.phone }
  );
}

/**
 * After nurtureSchedulerTick confirms a send for a sales-drip
 * ScheduledAction, mirrors the exact bookkeeping the legacy inline path in
 * runSalesFollowUpDrip performs on its own successful send — so
 * SalesConversation.messages[]/followUpsSent/lastAgentAt stay accurate
 * regardless of which path actually did the sending. No-ops quietly for any
 * ScheduledAction whose payload isn't the sales-drip shape (future
 * action-type producers will need their own equivalent here).
 */
async function recordSentIntoSalesConversation(action: any, sentText: string | undefined): Promise<void> {
  const conversationId = action.payload?.conversationId;
  if (conversationId === undefined || !sentText) return;
  try {
    const { default: SalesConversation } = await import('@/models/SalesConversation');
    const convo: any = await SalesConversation.findById(conversationId);
    if (!convo) return;
    convo.messages.push({ role: 'agent', text: sentText, at: new Date() });
    convo.lastAgentAt = new Date();
    convo.followUpsSent = (convo.followUpsSent || 0) + 1;
    await convo.save();
  } catch (err: any) {
    console.warn('[nurtureSchedulerTick] recordSentIntoSalesConversation failed:', err?.message);
  }
}

// ===========================================================================
// Data-retention cleanup — the state-conditional half of the retention
// policy (Sep 2026). The pure "delete the whole document after N days"
// collections use native MongoDB TTL indexes instead (defined on their
// schemas): ProcessedWebhookEvent, LoginLink, AdminInvite, ReportConversation,
// LeadEvent, Activity, AIUsageLog, AutomationLog, ReviewMonitorLog,
// ContentGenerationLog, ProfileActivity, Notification, OwnerNotifyDigest,
// KeywordVolumeCache, PendingGbpConnection.
//
// This cron covers what a TTL index can't express:
//   1. OTP / password-reset field sweep on the User document — never delete
//      the User, only $unset the temporary auth fields whose expiry has
//      already passed (defence-in-depth; the auth routes already clear these
//      on successful verification).
//   2. MessageQueue / JobQueue — delete only genuinely-terminal rows
//      (MessageQueue status SENT, JobQueue status COMPLETED) older than 30
//      days. PENDING / PROCESSING / FAILED rows — which may still run, retry,
//      or be needed to debug a delivery failure — are never touched.
//   3. ScheduledAction — delete only terminal rows (EXECUTED/SKIPPED/
//      CANCELLED) older than 90 days. PENDING actions are never touched.
//   4. Conversation message-array cap — atomically trim the embedded
//      messages[] on Sales/Booking/Support/Report conversations to the most
//      recent 500 via a `$slice` aggregation-pipeline update (no read-modify-
//      write, so concurrent inbound messages can't clobber each other).
//
// Core business records (Lead, Customer, Business, Organization, User,
// completed Audit, Subscription, SeoPlan) are NEVER deleted by this job.
// Runs daily ~03:15 UTC.
const DAY_MS = 24 * 60 * 60 * 1000;
export const dataRetentionCleanupCron = inngest.createFunction(
  { id: "data-retention-cleanup-cron", triggers: [{ cron: "15 3 * * *" }] },
  async ({ step }) => {
    // 1. Expired OTP / password-reset fields on User — clear, never delete the user.
    const otpSwept = await step.run("sweep-expired-otp-fields", async () => {
      await dbConnect();
      const { default: User } = await import("@/models/User");
      const now = new Date();
      const [email, phone, reset, resetToken] = await Promise.all([
        User.updateMany(
          { emailOtpExpiry: { $lt: now } },
          { $unset: { emailOtpHash: "", emailOtpExpiry: "" } }
        ),
        User.updateMany(
          { phoneOtpExpiry: { $lt: now } },
          { $unset: { phoneOtpHash: "", phoneOtpExpiry: "" } }
        ),
        User.updateMany(
          { passwordResetExpiry: { $lt: now } },
          { $unset: { passwordResetOtp: "", passwordResetExpiry: "", passwordResetAttempts: "" } }
        ),
        User.updateMany(
          { passwordResetTokenExpiry: { $lt: now } },
          { $unset: { passwordResetTokenHash: "", passwordResetTokenExpiry: "" } }
        ),
      ]);
      return {
        emailOtp: email.modifiedCount ?? 0,
        phoneOtp: phone.modifiedCount ?? 0,
        passwordResetOtp: reset.modifiedCount ?? 0,
        passwordResetToken: resetToken.modifiedCount ?? 0,
      };
    });

    // 2. Terminal MessageQueue / JobQueue rows older than 30 days.
    const queuesPruned = await step.run("prune-terminal-queue-rows", async () => {
      await dbConnect();
      const { default: MessageQueue } = await import("@/models/MessageQueue");
      const { default: JobQueue } = await import("@/models/JobQueue");
      const cutoff = new Date(Date.now() - 30 * DAY_MS);
      const [mq, jq] = await Promise.all([
        MessageQueue.deleteMany({ status: "SENT", updatedAt: { $lt: cutoff } }),
        JobQueue.deleteMany({ status: "COMPLETED", updatedAt: { $lt: cutoff } }),
      ]);
      return { messageQueue: mq.deletedCount ?? 0, jobQueue: jq.deletedCount ?? 0 };
    });

    // 3. Terminal ScheduledAction rows older than 90 days.
    const scheduledActionsPruned = await step.run("prune-terminal-scheduled-actions", async () => {
      await dbConnect();
      const { default: ScheduledAction } = await import("@/models/ScheduledAction");
      const cutoff = new Date(Date.now() - 90 * DAY_MS);
      const res = await ScheduledAction.deleteMany({
        status: { $in: ["EXECUTED", "SKIPPED", "CANCELLED"] },
        updatedAt: { $lt: cutoff },
      });
      return res.deletedCount ?? 0;
    });

    // 4. Cap embedded conversation message arrays at 500 (atomic $slice).
    const conversationsTrimmed = await step.run("trim-conversation-messages", async () => {
      await dbConnect();
      const models = await Promise.all([
        import("@/models/SalesConversation"),
        import("@/models/BookingConversation"),
        import("@/models/SupportConversation"),
        import("@/models/ReportConversation"),
      ]);
      const CAP = 500;
      let trimmed = 0;
      for (const m of models) {
        const Model: any = m.default;
        const res = await Model.updateMany(
          { $expr: { $gt: [{ $size: { $ifNull: ["$messages", []] } }, CAP] } },
          [{ $set: { messages: { $slice: ["$messages", -CAP] } } }],
          // Mongoose rejects an aggregation-pipeline update unless this is set.
          { updatePipeline: true }
        );
        trimmed += res.modifiedCount ?? 0;
      }
      return trimmed;
    });

    const summary = {
      otpFieldsSwept: otpSwept,
      queuesPruned,
      scheduledActionsPruned,
      conversationsTrimmed,
    };
    console.log("[data-retention-cleanup]", JSON.stringify(summary));
    return { success: true, ...summary };
  }
);

// ===========================================================================
// Account hard-purge (Sep 2026) — permanent erasure of a deleted account's
// personal data PURGE_GRACE_DAYS (30) after the owner deleted it. The
// promise made publicly at /delete-account.
//
// THIS IS THE ONE JOB AUTHORIZED TO DELETE CORE BUSINESS RECORDS (leads,
// customers, reviews, conversations, audits, …) — every other cleanup job,
// including dataRetentionCleanupCron above, explicitly never does. That
// boundary is crossed here on purpose, only for accounts their owner deleted;
// it is not a precedent to extend elsewhere.
//
// Hard safety rails (a bug here destroys a live customer's data) — enforced
// inside services/account/hardPurge.ts, not by this wrapper:
//   - SUPER_ADMIN accounts are refused outright, whatever their state.
//   - Only isDeleted: true AND deletedAt older than the grace period AND not
//     already purged — re-read from the database per account.
//   - Only businesses the user OWNS that are themselves deleted.
//   - Default mode is a DRY RUN (counts only, zero writes). Real deletion
//     needs ACCOUNT_PURGE_MODE=live on the server; a manual event cannot
//     force it. Review a dry run against production data before enabling.
//   - One collection failing never aborts the run; that account stays
//     un-purged and is retried next day. Tombstones only after success.
//   - Audit trail: AccountPurgeLog (ids + counts only, no personal data).
// Also: retries the Razorpay cancellation for deleted accounts (a deleted
// account must never be charged) and expires billing records of purged
// accounts after BILLING_RETENTION_YEARS.
// Runs daily ~03:45 UTC.
// Free accounts (CRM + card scan): refresh each prospect's usage and "needs a
// call" reasons in Admin → Leads (docs/FREE_ACCOUNT_REGISTRATION_PLAN.md).
// Daily ~04:15 UTC (09:45 IST), before the sales team starts.
export const freeAccountSignalsCron = inngest.createFunction(
  { id: "free-account-signals", retries: 1, triggers: [{ cron: "15 4 * * *" }, { event: "free-account/signals.requested" }] },
  async ({ step }) => {
    // Every free account is a sales lead first, then usage + call reasons.
    const leads = await step.run("ensure-free-account-leads", async () => {
      const { ensureFreeAccountLeads } = await import("@/services/leads/freeAccountSignals");
      const res = await ensureFreeAccountLeads();
      console.log(`[free-account-leads] checked=${res.checked} filed=${res.filed}`);
      return res;
    });
    const signals = await step.run("sync-free-account-signals", async () => {
      const { syncFreeAccountSignals } = await import("@/services/leads/freeAccountSignals");
      const res = await syncFreeAccountSignals();
      console.log(`[free-account-signals] checked=${res.checked} updated=${res.updated} cleared=${res.cleared}`);
      return res;
    });
    // Free accounts with no report yet: "get your free report" push (day 1, day 3).
    const nudges = await step.run("free-report-nudges", async () => {
      const { nudgeFreeReport } = await import("@/services/leads/freeAccountSignals");
      const res = await nudgeFreeReport();
      console.log(`[free-report-nudge] checked=${res.checked} sent=${res.sent}`);
      return res;
    });
    return { leads, signals, nudges };
  }
);

// 90-day clean-up of never-verified shadow accounts (old website free reports).
// Dry run unless SHADOW_CLEANUP_MODE=live (services/account/shadowCleanup.ts).
// Daily ~03:30 UTC, before accountHardPurgeCron.
export const shadowAccountCleanupCron = inngest.createFunction(
  { id: "shadow-account-cleanup", retries: 1, triggers: [{ cron: "30 3 * * *" }] },
  async ({ step }) => {
    return step.run("cleanup-stale-shadow-accounts", async () => {
      const { cleanupStaleShadowAccounts, shadowCleanupModeFromEnv } = await import("@/services/account/shadowCleanup");
      const res = await cleanupStaleShadowAccounts({ mode: shadowCleanupModeFromEnv() });
      console.log(`[shadow-cleanup] ${res.mode} candidates=${res.candidates} ${res.mode === "live" ? "removed" : "would-remove"}=${res.removed} skipped=${res.skipped}`);
      return res;
    });
  }
);

export const accountHardPurgeCron = inngest.createFunction(
  { id: "account-hard-purge", retries: 1, triggers: [{ cron: "45 3 * * *" }, { event: "account/purge.requested" }] },
  async ({ event, step }) => {
    const { purgeModeFromEnv, findUsersDueForPurge, purgeAccount, expireBillingRecords } = await import("@/services/account/hardPurge");
    const envMode = purgeModeFromEnv();
    // A manual event may only ask for a dry run of a live-configured server, never the reverse.
    const requestedLive = (event as any)?.data?.live === true;
    const mode = envMode === "live" && (event?.name !== "account/purge.requested" || requestedLive) ? "live" : "dry_run";
    const onlyUser: string | undefined = (event as any)?.data?.userId;

    const billing = await step.run("retry-billing-cancel", async () => {
      const { retryBillingCancelForDeletedAccounts } = await import("@/lib/billing/deletionCancel");
      // Stopping charges for deleted accounts is not gated on the purge mode.
      return retryBillingCancelForDeletedAccounts({ mode: "live" });
    });

    const due = await step.run("find-due-accounts", async () =>
      onlyUser ? [onlyUser] : findUsersDueForPurge(new Date())
    );

    const results: Array<{ userId: string; refused?: string; complete: boolean; errors: number; total: number }> = [];
    for (const userId of due) {
      const r = await step.run(`purge-${userId}`, async () => {
        const res = await purgeAccount(userId, { mode });
        const total = Object.values(res.counts).reduce((a, n) => a + (n || 0), 0);
        // Counts only — never the purged data.
        console.log(`[account-purge] ${mode} user=${userId} businesses=${res.businessIds.length} docs=${total} files=${res.storageObjects}${res.refused ? ` refused=${res.refused}` : ""}${res.errors.length ? ` errors=${res.errors.length}` : ""}`, JSON.stringify(res.counts));
        return { userId, refused: res.refused, complete: res.complete, errors: res.errors.length, total };
      });
      results.push(r);
    }

    const billingExpired = await step.run("expire-billing-records", () => expireBillingRecords({ mode }));

    const summary = { mode, billing, accounts: results.length, purged: results.filter((r) => r.complete && !r.refused).length, refused: results.filter((r) => r.refused).length, withErrors: results.filter((r) => r.errors > 0).length, billingExpired };
    console.log("[account-purge]", JSON.stringify(summary));
    return summary;
  }
);

// Products autopilot: for workspaces with "keep my products fresh" on, posts
// the product that has gone longest without a post — at most one a week.
// Posts are created 'scheduled' and published by the normal post pipeline.
export const productAutopilotCron = inngest.createFunction(
  { id: "product-autopilot-cron", retries: 1, triggers: [{ cron: "30 5 * * *" }] }, // daily ~11:00 IST
  async ({ step }) => {
    const result = await step.run("schedule-product-posts", async () => {
      const { runProductAutopilot } = await import("@/services/products/productPosts");
      return runProductAutopilot();
    });
    return { success: true, ...result };
  }
);
