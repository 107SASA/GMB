import { createAiClient, type AiClient } from '@/lib/aiClient';
import dbConnect from '@/lib/mongodb';
import { GROQ_MODEL } from '@/lib/aiModel';
import { usablePersonName } from '@/lib/personName';
import SalesAgentConfig from '@/models/SalesAgentConfig';
import type { ISalesConversation, ISalesScores } from '@/models/SalesConversation';
import { leadMessageFacts, leadMessageScores, resolveRankHeadline } from '@/services/audit/reportMath';
import {
  DEFAULT_FIRST_AI_PROMPT,
  DEFAULT_FIRST_TEMPLATE,
  DEFAULT_FOLLOWUPS,
  LEGACY_FIRST_AI_PROMPT,
  LEGACY_FIRST_TEMPLATE,
  LEGACY_FOLLOWUP_TEMPLATES,
  SEP_2026_FIRST_AI_PROMPT,
  SEP_2026_FIRST_TEMPLATE,
  defaultSalesAgentConfig,
  upgradeUnmodifiedDefault,
  renderTemplate,
  summariseKnowledge,
  type SalesAgentConfigShape,
  type SalesFollowUp,
} from '@/lib/salesAgentDefaults';
import { AGENT_SCOPE_GUARDRAIL } from '@/lib/agentGuardrails';
import { getBusinessNow } from '@/services/whatsapp-agent/dateTimeUtils';

/** Prepends the shared, code-level scope/safety floor — see agentGuardrails.ts. */
const withGuardrail = (persona: string) => `${AGENT_SCOPE_GUARDRAIL}\n\n${persona}`;

// GrowwMatics itself operates on IST — same default every other platform-side
// cron/agent in this codebase uses (see Business.ts's timezone default,
// businessHours.ts). Leads have no per-business timezone of their own here.
const PLATFORM_TIMEZONE = 'Asia/Kolkata';

const WEEKDAY_FULL: Record<string, string> = {
  Sun: 'Sunday', Mon: 'Monday', Tue: 'Tuesday', Wed: 'Wednesday',
  Thu: 'Thursday', Fri: 'Friday', Sat: 'Saturday',
};

/** "Thursday, 21 Aug 2026, 11:42 PM IST" — grounds the model in the actual current moment. */
function currentTimeLine(): string {
  const now = getBusinessNow(PLATFORM_TIMEZONE);
  const weekday = WEEKDAY_FULL[now.weekday];
  const month = new Date(Date.UTC(now.year, now.month - 1, now.day))
    .toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' });
  const h24 = now.hour;
  const period = h24 >= 12 ? 'PM' : 'AM';
  let h12 = h24 % 12;
  if (h12 === 0) h12 = 12;
  const time = `${h12}:${String(now.minute).padStart(2, '0')} ${period}`;
  return `Current date/time: ${weekday}, ${now.day} ${month} ${now.year}, ${time} IST.`;
}

const groq = createAiClient();

export function firstName(name?: string): string {
  const n = (name || '').trim().split(/\s+/)[0];
  return n || 'there';
}

function pct(n: unknown): number | null {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v) : null;
}

/** Pulls the numbers the messages reference out of a completed audit. */
export function extractScores(audit: any, business: any): ISalesScores {
  const d = audit?.auditData ?? {};
  // Rank/review previously read fields that never existed
  // (googleSearchRank.rank, profileScore.reviewScore), so leads were told
  // "rank 0" / "reviews 0%". See leadMessageScores in reportMath.ts.
  const headline = resolveRankHeadline(d);
  const lead = leadMessageScores(d);
  return {
    businessName: business?.name ?? audit?.businessName ?? 'your business',
    rank: headline.status === 'ok' && headline.value != null && headline.value <= 20 ? Math.round(headline.value * 10) / 10 : null,
    rankStatus: headline.status === 'ok' ? 'ok' : 'unavailable',
    profile: pct(d.profileScore?.profileCompletionScore ?? d.profileCompletion?.completionPercentage),
    seo: pct(d.seoScore?.score ?? d.profileScore?.seoScore),
    review: lead.review === 'n/a' ? null : Number(lead.review),
    ...(() => {
      const f = leadMessageFacts(d);
      return { rankText: f.rankText, profileText: f.profileText, seoText: f.seoText, reviewText: f.reviewText, verifiedIssues: f.issues };
    })(),
    competitor: d.competitors?.[0]?.name ?? d.localPackCompetitors?.[0]?.name ?? null,
    missingKeywords: (d.keywordGapAnalysis ?? [])
      .map((k: any) => k?.keyword)
      .filter((k: any): k is string => typeof k === 'string')
      .slice(0, 3),
  };
}

/** Loads the singleton config, creating it (with sensible URL defaults) once. */
export async function getSalesAgentConfig(): Promise<SalesAgentConfigShape> {
  await dbConnect();
  const existing = await SalesAgentConfig.findOne({ key: 'default' }).lean() as any;
  if (existing) {
    const base = defaultSalesAgentConfig();
    const storedFirst = { ...base.firstMessage, ...(existing.firstMessage ?? {}) };
    return {
      ...base,
      ...existing,
      // An unmodified earlier default becomes the current one (exact match
      // only — customized copy is kept). Read-time only; nothing is written.
      firstMessage: {
        ...storedFirst,
        template: upgradeUnmodifiedDefault(storedFirst.template, [LEGACY_FIRST_TEMPLATE, SEP_2026_FIRST_TEMPLATE], DEFAULT_FIRST_TEMPLATE) ?? storedFirst.template,
        aiSystemPrompt: upgradeUnmodifiedDefault(storedFirst.aiSystemPrompt, [LEGACY_FIRST_AI_PROMPT, SEP_2026_FIRST_AI_PROMPT], DEFAULT_FIRST_AI_PROMPT) ?? storedFirst.aiSystemPrompt,
      },
      followUps: Array.isArray(existing.followUps) ? existing.followUps : base.followUps,
      // Existing configs predate the knowledge block — always hand callers a
      // real object so executor code can read config.knowledge.* unguarded.
      knowledge: { ...base.knowledge, ...(existing.knowledge ?? {}) },
    };
  }
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || '';
  const created = defaultSalesAgentConfig(
    appUrl ? `${appUrl}/dashboard/billing` : '',
    appUrl ? `${appUrl}/pricing` : ''
  );
  await SalesAgentConfig.create({ key: 'default', ...created });
  return created;
}

function buildVars(scores: ISalesScores, leadName: string, config: SalesAgentConfigShape): Record<string, string> {
  return {
    // Owner's first name once known; until then the business name (a shadow
    // account is "New User", whose first name would read "Hi New").
    name: usablePersonName(leadName, scores.businessName) ? firstName(leadName) : scores.businessName || 'there',
    business: scores.businessName,
    rank: scores.rank != null ? String(scores.rank) : scores.rankStatus === 'unavailable' ? 'not measured yet' : 'beyond 20',
    // 'n/a' — never a placeholder 0 — when a value wasn't measured.
    profile: scores.profile != null ? String(scores.profile) : 'n/a',
    seo: scores.seo != null ? String(scores.seo) : 'n/a',
    review: scores.review != null ? String(scores.review) : 'n/a',
    competitor: scores.competitor || 'other local businesses',
    keywords: scores.missingKeywords.length
      ? scores.missingKeywords.map((k) => `"${k}"`).join(', ')
      : 'the terms your customers search',
    subscribeUrl: config.subscribeUrl || '',
    shopUrl: config.shopUrl || '',
    rankText: scores.rankText || (scores.rank != null ? `#${scores.rank}` : 'not measured yet'),
    profileText: scores.profileText || (scores.profile != null ? `${scores.profile}%` : 'not measured'),
    seoText: scores.seoText || (scores.seo != null ? `${scores.seo}%` : 'not measured'),
    reviewText: scores.reviewText || 'not measured',
    issuesBlock: scores.verifiedIssues?.length
      ? `What we found:\n${scores.verifiedIssues.map((t, i) => `${i + 1}. ${t}`).join('\n')}\n`
      : '',
  };
}

/** Appended to every sales-AI system prompt in code, so even an older
 *  stored prompt can't produce claims the audit doesn't support. */
const FACT_GUARD = `\n\nFACT RULES (always apply): use only the audit values and verified issues provided. A value "not measured" / "n/a" is unknown — never guess it or call it zero. Never claim what caused a ranking, never predict rankings, never say competitors use Growwmatics AI, and never mention a problem that is not in the verified issues.`;

/** Unmodified pre-Sep-2026 defaults are upgraded to the fact-based ones. */
function upgradeLegacy(text: string | undefined, legacy: string, current: string): string | undefined {
  return text?.trim() === legacy.trim() ? current : text;
}

async function aiMessage(systemPrompt: string, context: string): Promise<string | null> {
  try {
    const res = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: context },
      ],
      temperature: 0.7,
      // gpt-oss is a reasoning model: hidden reasoning shares this budget,
      // and 600 truncated the first message mid-sentence in a live check.
      max_tokens: 1500,
      reasoning_effort: 'low',
    });
    const text = res.choices?.[0]?.message?.content?.trim();
    return text && text.length > 20 ? text : null;
  } catch (err: any) {
    console.warn('[salesAgent] AI message failed:', err?.message);
    return null;
  }
}

/** Composes the first-touch message (AI or template per config). */
export async function composeFirstMessage(
  config: SalesAgentConfigShape,
  scores: ISalesScores,
  leadName: string
): Promise<string> {
  const vars = buildVars(scores, leadName, config);
  const aiPrompt = upgradeLegacy(config.firstMessage.aiSystemPrompt, LEGACY_FIRST_AI_PROMPT, DEFAULT_FIRST_AI_PROMPT);
  if (config.firstMessage.mode === 'ai' && aiPrompt) {
    const context =
      `Lead first name: ${vars.name}\nBusiness: ${vars.business}\nGoogle Maps rank: ${vars.rankText}\n` +
      `Profile completion: ${vars.profileText}\nProfile SEO score: ${vars.seoText}\nReviews: ${vars.reviewText}\n` +
      `Verified issues: ${scores.verifiedIssues?.length ? scores.verifiedIssues.join('; ') : 'none'}\n` +
      `Business shown above them in searches: ${scores.competitor || 'unknown'}`;
    const ai = await aiMessage(withGuardrail(aiPrompt + FACT_GUARD), context);
    if (ai) return ai;
  }
  return renderTemplate(upgradeLegacy(config.firstMessage.template, LEGACY_FIRST_TEMPLATE, DEFAULT_FIRST_TEMPLATE) || DEFAULT_FIRST_TEMPLATE, vars);
}

/** Composes a follow-up drip message (AI or template per config). */
export async function composeFollowUp(
  followUp: SalesFollowUp,
  config: SalesAgentConfigShape,
  scores: ISalesScores,
  leadName: string
): Promise<string> {
  const vars = buildVars(scores, leadName, config);
  if (followUp.mode === 'ai' && followUp.aiSystemPrompt) {
    const context = `Lead: ${vars.name}, business ${vars.business}, Google Maps rank ${vars.rankText}, profile completion ${vars.profileText}, reviews ${vars.reviewText}. Verified issues: ${scores.verifiedIssues?.join('; ') || 'none'}. Subscribe link: ${vars.subscribeUrl}`;
    const ai = await aiMessage(withGuardrail(followUp.aiSystemPrompt + FACT_GUARD), context);
    if (ai) return ai;
  }
  const legacyIdx = LEGACY_FOLLOWUP_TEMPLATES.findIndex((t) => t.trim() === followUp.template?.trim());
  const template = legacyIdx >= 0 ? DEFAULT_FOLLOWUPS[legacyIdx]?.template ?? followUp.template : followUp.template;
  return renderTemplate(template, vars);
}

/** What else we know about this person beyond the sales thread itself. */
export interface ReplyContext {
  /** Their latest demo booking, if any. */
  demo?: { status: string; whenLabel?: string | null; meetingLink?: string | null } | null;
  /** The most recent other conversation with them (e.g. the demo-booking thread), last few messages. */
  earlier?: { label: string; messages: Array<{ role: string; text: string }> } | null;
}

function contextBlock(context?: ReplyContext): string {
  if (!context) return '';
  let block = '';
  if (context.demo) {
    block += `\nDEMO BOOKING: status ${context.demo.status}${context.demo.whenLabel ? `, ${context.demo.whenLabel}` : ''}` +
      `${context.demo.meetingLink ? `, meeting link ${context.demo.meetingLink}` : ''}. Never change or promise a different time — ` +
      `to move it they reply RESCHEDULE, to cancel they reply CANCEL.\n`;
  }
  if (context.earlier?.messages?.length) {
    block += `\nEARLIER ${context.earlier.label.toUpperCase()} (for continuity — don't repeat it):\n` +
      context.earlier.messages.slice(-6).map((m) => `${m.role === 'lead' ? 'Lead' : 'You'}: ${m.text}`).join('\n') + '\n';
  }
  return block;
}

/**
 * Appended after whatever persona is saved in Super Admin. The goal of every
 * reply is the subscription: questions are welcome when their answer is used
 * to show why the plan helps, never as an interview. (The Booking Agent
 * persona once said "qualify them, collect one question at a time", and the
 * post-booking chat asked a new, unused question on every message.)
 */
export function salesReplyRules(subscribeUrl?: string | null): string {
  // Without a configured link the AI must not promise one.
  const start = subscribeUrl ? 'share the Subscribe link' : 'offer to have our team help them get started';
  return (
    `\nREPLY RULES (these override the persona above). Your goal is to get them to subscribe — smartly, not pushily:\n` +
    `- Every reply moves them one step closer: answer what they said, link it to a specific finding from their report or to what they told you, then give one clear next step.\n` +
    `- Ask a question only when you will use the answer in your next reply to show how Growwmatics AI solves it (their main problem, goal or doubt). At most one question per reply.\n` +
    `- When they answer, use it — e.g. "0 calls from Google" → explain how fixing their profile/reviews/ranking brings calls, then recommend the plan. Never just move on to another question.\n` +
    `- Never ask for anything already known from the report, the booking or this conversation (business, what it does, city, website).\n` +
    `- After two of your questions have been answered, stop asking: recommend the plan and ${start}.\n` +
    `- When they show interest, agree with a benefit, or ask about price or how to start — ${start} right away.\n` +
    `- If they say you ask too many questions, apologise in a few words, stop asking, and give the recommendation (${start}).\n`
  );
}

/** Composes a live reply to an inbound lead message, using the full history. */
export async function composeAgentReply(
  config: SalesAgentConfigShape,
  convo: Pick<ISalesConversation, 'scores' | 'leadName' | 'messages'>,
  context?: ReplyContext
): Promise<string> {
  const vars = buildVars(convo.scores, convo.leadName, config);

  // Compact, approved business knowledge — grounds the persona so it answers
  // as GrowwMatics-the-business, not with a generic one-liner. Only non-empty
  // configured fields appear; capped so it can't blow the prompt budget.
  // Empty string when nothing is configured — the persona then behaves
  // exactly as before.
  const knowledge = summariseKnowledge(config.knowledge, { maxItems: 6, includeFaqs: true });
  const knowledgeBlock = knowledge
    ? `\nGROWWMATICS BUSINESS KNOWLEDGE (approved — convey these facts; never add a price, ` +
      `feature, integration, guarantee, statistic or customer number that is NOT below):\n${knowledge}\n`
    : '';

  const contextHeader =
    `${currentTimeLine()}\n` +
    knowledgeBlock +
    `\nAUDIT CONTEXT — Business: ${vars.business}, Google rank: ${vars.rank}, profile ${vars.profile}%, ` +
    `SEO ${vars.seo}%, reviews ${vars.review}%, top competitor ${vars.competitor}, missing keywords ${vars.keywords}.\n` +
    `Subscribe link: ${vars.subscribeUrl || '(none)'} · Platform link: ${vars.shopUrl || '(none)'}.\n` +
    `You have no other links, no demo video, and no ability to schedule or confirm a specific meeting time — ` +
    `never invent one. If the lead wants a live demo, call, or walkthrough, tell them you'll get a specific ` +
    `time booked for them and hand them to booking — don't propose times or links yourself.\n` +
    contextBlock(context) +
    salesReplyRules(vars.subscribeUrl) +
    `\nReply to the lead's latest message. Conversation so far:\n` +
    convo.messages
      .slice(-10)
      .map((m) => `${m.role === 'lead' ? 'Lead' : 'You'}: ${m.text}`)
      .join('\n');

  const ai = await aiMessage(withGuardrail(config.agentSystemPrompt), contextHeader);
  return (
    ai ||
    `Thanks ${vars.name}! I'd love to help you fix your Google visibility and get ahead of ${vars.competitor}. ` +
      (vars.subscribeUrl ? `You can get started here: ${vars.subscribeUrl}` : `Reply here and I'll guide you.`)
  );
}

/**
 * A real answer for someone who has a demo booked and writes something that
 * is not a cancel / reschedule request (a question about the demo, the
 * product, their report). Grounded in the approved business knowledge, their
 * report scores and the booking itself; it never offers or confirms another
 * time. Null when the AI is unavailable — the caller then sends the fixed
 * "you're booked for…" reply.
 */
export async function composeBookedQuestionReply(
  config: SalesAgentConfigShape,
  input: {
    leadName?: string | null;
    scores?: ISalesScores | null;
    demo: { whenLabel?: string | null; meetingLink?: string | null };
    messages: Array<{ role: string; text: string }>;
    earlier?: ReplyContext['earlier'];
    /** Booking Agent → Agent persona. Empty → the Sales Agent's instructions. */
    persona?: string | null;
  }
): Promise<string | null> {
  const knowledge = summariseKnowledge(config.knowledge, { maxItems: 6, includeFaqs: true });
  const scores = input.scores;
  const context =
    `${currentTimeLine()}\n` +
    (knowledge ? `\nGROWWMATICS BUSINESS KNOWLEDGE (approved — never add a price, feature, guarantee or number that is NOT below):\n${knowledge}\n` : '') +
    (scores?.businessName ? `\nTHEIR FREE REPORT: business ${scores.businessName}, Google rank ${scores.rankText || scores.rank || 'not measured'}, profile ${scores.profileText || 'n/a'}, reviews ${scores.reviewText || 'n/a'}.\n` : '') +
    (config.subscribeUrl ? `Subscribe link: ${config.subscribeUrl}\n` : '') +
    contextBlock({ demo: { status: 'booked', whenLabel: input.demo.whenLabel, meetingLink: input.demo.meetingLink }, earlier: input.earlier }) +
    `\nThey already have this demo booked. Answer their latest message briefly and warmly. Mention the booked time only if it helps. ` +
    `Never offer, suggest or confirm another demo time or meeting link. If they want a different time, tell them to reply RESCHEDULE; to cancel, reply CANCEL.\n` +
    `Their contact details are already collected — don't ask for name, business or city again. If they ask for a demo, remind them of the booked one.` +
    (config.subscribeUrl ? ` They don't have to wait for the demo: when they're keen, they can start right away with the Subscribe link.\n` : `\n`) +
    salesReplyRules(config.subscribeUrl) + `\n` +
    `Conversation so far:\n` +
    input.messages.slice(-10).map((m) => `${m.role === 'lead' ? 'Lead' : 'You'}: ${m.text}`).join('\n');
  return aiMessage(withGuardrail((input.persona || '').trim() || config.agentSystemPrompt), context);
}
