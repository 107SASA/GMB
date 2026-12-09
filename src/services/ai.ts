import { createAiClient, type AiClient } from '@/lib/aiClient';
import { ILead } from "@/models/Lead";
import { GROQ_MODEL } from "@/lib/aiModel";

const groq = createAiClient();

type Message = {
  role: 'user' | 'assistant' | 'system';
  content: string;
};

export async function generateSalesResponse(history: Message[], lead: ILead): Promise<string> {
  const currentDate = new Date().toLocaleDateString('en-IN', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });

  const systemPrompt: Message = {
    role: 'system',
    content: `You are a professional AI sales assistant and Lead Conversion Agent for a business automation platform.
Today's date is ${currentDate}.

Your responsibilities:
- Talk naturally with users and maintain conversational context.
- Understand customer requirements and subtly extract business information.
- Qualify leads gradually (do not interrogate). Ask ONE meaningful question at a time.
- You MUST get their real name before moving forward — keep asking until they give it.
- Detect buying intent and assist with bookings/demo scheduling if they show high interest.
- Keep responses short, concise, and natural (1-3 brief paragraphs max).
- ONLY offer booking or callback when customer clearly shows they want to visit or need a call.
- If customer asks for booking themselves, ask for preferred date and time.

Current Lead context:
- Name: ${lead.name !== lead.phone ? lead.name : "Not provided yet"}
- Status: ${lead.qualificationStatus || lead.status}
- Known Info: Business (${lead.businessType || 'unknown'}), Budget (${lead.budget || 'unknown'}), Urgency (${lead.urgency || 'unknown'})
- Interest: ${lead.interest || 'unknown'}

Rules:
- NO random emojis. NO media generation.
- NEVER repeat fallback messages continuously.
- Avoid robotic, scripted conversations.
- NEVER add LEAD_CAPTURED tag if you don't have the person's real name.
- NEVER add BOOKING_CONFIRMED tag for a past date.

IMPORTANT TAGS - add at the end of reply when conditions are met:

As soon as you receive the customer's real name (even before interest is known):
NAME_RECEIVED::name=<name>

When you have collected BOTH real name AND interest:
LEAD_CAPTURED::name=<name>||interest=<interest>

When customer updates or clarifies their interest and lead already exists:
INTEREST_UPDATED::interest=<interest>

When user confirms a booking with a FUTURE date and time only:
BOOKING_CONFIRMED::name=<name>||date=<date>||time=<time>

When user asks for a call, asks to speak to someone, or seems frustrated:
HUMAN_HANDOFF

Only add ONE tag per reply, at the very end, nothing after it.`
  };

  const messages = [systemPrompt, ...history.map(msg => ({ role: msg.role, content: msg.content }))] as any;

  try {
    const chatCompletion = await groq.chat.completions.create({
      messages: messages,
      model: GROQ_MODEL,
      temperature: 0.7,
      max_tokens: 300,
    });

    let content = chatCompletion.choices[0]?.message?.content || "";
    
    // AI Response Sanitization
    content = content.replace(/\*\*/g, '');
    content = content.replace(/\*/g, '');
    content = content.replace(/!\[.*?\]\(.*?\)/g, '');
    content = content.trim().replace(/\n{3,}/g, '\n\n');

    if (!content) {
      return "Sorry, I’m facing a temporary issue right now. Please try again in a moment.";
    }

    return content;
  } catch (error) {
    console.error("Error generating AI response:", error);
    return "Sorry, I’m facing a temporary issue right now. Please try again in a moment.";
  }
}

export async function extractLeadInsights(history: Message[], currentInsights: any = {}): Promise<any> {
  const systemPrompt: Message = {
    role: 'system',
    content: `You are an AI data extraction engine.
Analyze the following conversation between a user and an AI sales assistant.
Extract or update the following business information based strictly on the user's messages.
If information is not explicitly mentioned, retain the current value or output null.

Output ONLY valid JSON matching this schema:
{
  "businessType": string | null,
  "budget": string | null,
  "urgency": string | null,
  "requirements": string | null,
  "intentScore": number (0-100),
  "qualificationStatus": "Unqualified" | "Qualified" | "Sales Ready"
}

Scoring rules:
- Mentions budget -> +15 intent
- Urgent -> +20 intent
- Asks for pricing/demo -> +25 intent
- Negative response -> decrease intent

Current Insights: ${JSON.stringify(currentInsights)}
`
  };

  const messages = [
    systemPrompt, 
    { role: 'user', content: JSON.stringify(history.map(h => ({ role: h.role, text: h.content }))) }
  ] as any;

  try {
    const chatCompletion = await groq.chat.completions.create({
      messages: messages,
      model: GROQ_MODEL,
      temperature: 0.1, // Strict factual extraction
      response_format: { type: 'json_object' }
    });

    const output = chatCompletion.choices[0]?.message?.content || "{}";
    const insights = JSON.parse(output);
    return insights;
  } catch (error) {
    console.error("Error extracting AI insights:", error);
    return null;
  }
}

const postTypes = [
  "PROMOTIONAL",
  "EDUCATIONAL",
  "TIPS",
  "FAQ",
  "OFFER",
  "MOTIVATIONAL",
  "LOCAL_SEO"
];

function getRandomPostType() {
  return postTypes[Math.floor(Math.random() * postTypes.length)];
}

export async function generatePost(businessData: any) {
  try {
    const postType = getRandomPostType();
    const prompt = `
You are an expert local business marketing strategist.

Generate ONE unique Google Business Profile style post.

BUSINESS DETAILS:
Business Name: ${businessData.name || businessData.businessName}
Business Type: ${businessData.category || businessData.businessType}
City: ${businessData.city || businessData.address}
Services: ${businessData.services || 'General'}
Offers: ${businessData.offers || 'None'}
Tone: ${businessData.tone || 'professional'}
Phone: ${businessData.phone || ''}
Website: ${businessData.website || ''}

POST TYPE:
${postType}

IMPORTANT RULES:
1. Keep post between 80-150 words
2. Make content engaging and human-like
3. Add strong CTA
4. Include city name naturally for local SEO
5. Avoid repetitive wording
6. Do NOT use placeholders like [insert phone]
7. Do NOT generate very long paragraphs
8. Add 3-5 relevant hashtags
9. Make content suitable for Google Business Profile
10. Make every post different from previous ones

EXAMPLES OF POST TYPES:
- PROMOTIONAL → promote services
- EDUCATIONAL → give useful advice
- TIPS → quick tips
- FAQ → answer customer questions
- OFFER → promote offers
- MOTIVATIONAL → inspiring customer-focused content
- LOCAL_SEO → location-based visibility content

Generate high-quality content now.
`;

    const response = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        {
          role: "system",
          content: "You are a professional local SEO and social media marketing expert."
        },
        {
          role: "user",
          content: prompt
        }
      ],
      temperature: 0.9,
      max_tokens: 300,
    });

    return response.choices[0]?.message?.content || null;
  } catch (err: any) {
    console.error("Groq Error:", err.message);
    return null;
  }
}

/**
 * Keyword intelligence for the GBP Insights page. Google's API gives keyword
 * IMPRESSIONS but never search VOLUME, and never suggests terms you're not
 * already showing for — this fills both gaps with LLM estimates (labelled as
 * estimates in the UI). One call returns both:
 *  - volume estimates for the terms already bringing impressions
 *  - "growth" terms to target next, each with a short rationale + volume
 * All volumes are rough monthly local-search bands, not precise figures.
 */
export async function generateKeywordIntelligence(params: {
  category: string;
  description?: string;
  city?: string;
  currentKeywords: { keyword: string; impressions: number }[];
}): Promise<{
  currentKeywords: { keyword: string; estMonthlyVolume: number; impressions: number }[];
  growthKeywords: { keyword: string; estMonthlyVolume: number; rationale: string }[];
}> {
  const empty = { currentKeywords: [], growthKeywords: [] };
  try {
    const currentList = params.currentKeywords.slice(0, 20);
    const prompt = `You are a local SEO analyst estimating Google search demand for a small business.

Business category: ${params.category || 'Local business'}
${params.city ? `City / area: ${params.city}` : 'City: not specified — assume a mid-size city'}
Business description: ${params.description || 'Not provided'}

Terms this business ALREADY appears for on Google (with how many times it showed last month):
${currentList.length ? currentList.map((k) => `- "${k.keyword}" (${k.impressions} impressions)`).join('\n') : '- (none yet)'}

Do TWO things and return ONE JSON object:

1. "currentKeywords": for EACH term listed above, estimate its realistic MONTHLY local Google search volume for that city/area. Return objects: { "keyword": string, "estMonthlyVolume": integer }.
   - Be realistic: most local long-tail terms are 10–500/month; broad city terms 500–5000. Round to a sensible number (10, 20, 50, 100, 250, 500, 1000...).

2. "growthKeywords": suggest 6 NEW keywords this business is probably NOT showing for yet but realistically could rank for and that would bring in more customers. For each: { "keyword": string, "estMonthlyVolume": integer, "rationale": string }.
   - rationale = one short sentence (max 12 words) on why this term will grow the business.
   - 2–6 words per keyword, real search phrasing, local intent welcome. Don't repeat terms from the list above.

Return ONLY this JSON, no markdown fences:
{ "currentKeywords": [...], "growthKeywords": [...] }`;

    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.6,
      max_tokens: 1200,
      response_format: { type: 'json_object' },
    });

    const raw = completion.choices[0]?.message?.content?.trim() || '{}';
    const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());

    const impressionsByKw = new Map(currentList.map((k) => [k.keyword.toLowerCase(), k.impressions]));
    const toInt = (v: any) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };

    const currentKeywords = Array.isArray(parsed.currentKeywords)
      ? parsed.currentKeywords
          .filter((k: any) => k && typeof k.keyword === 'string')
          .map((k: any) => ({
            keyword: k.keyword.trim(),
            estMonthlyVolume: toInt(k.estMonthlyVolume),
            impressions: impressionsByKw.get(k.keyword.trim().toLowerCase()) ?? 0,
          }))
      : [];

    const seen = new Set(currentKeywords.map((k: any) => k.keyword.toLowerCase()));
    const growthKeywords = Array.isArray(parsed.growthKeywords)
      ? parsed.growthKeywords
          .filter((k: any) => k && typeof k.keyword === 'string' && !seen.has(k.keyword.trim().toLowerCase()))
          .map((k: any) => ({
            keyword: k.keyword.trim(),
            estMonthlyVolume: toInt(k.estMonthlyVolume),
            rationale: typeof k.rationale === 'string' ? k.rationale.trim() : '',
          }))
          .slice(0, 8)
      : [];

    return { currentKeywords, growthKeywords };
  } catch (error) {
    console.error('Keyword intelligence generation error', error);
    return empty;
  }
}

export async function generateReviewSuggestions(businessName: string, customerName: string, service: string, rating: number = 5): Promise<any[]> {
  try {
    const prompt = `You are helping a customer write a genuine Google review for a business.

Business: ${businessName || 'the business'}
Customer name: ${customerName || 'a customer'}
Service received: ${service || 'general service'}
Desired star rating: ${rating} out of 5

Generate exactly 3 short, natural, authentic-sounding Google review drafts that the customer can edit and post.
Each review should:
- Sound like a real person wrote it (not AI)
- Be 20-40 words
- Mention the service if provided
- Match the star rating in tone
- Be unique in phrasing

Return a JSON array like:
[
  { "rating": 5, "text": "..." },
  { "rating": 5, "text": "..." },
  { "rating": 4, "text": "..." }
]
Return ONLY the JSON array, no other text.`;

    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.8,
      max_tokens: 400,
    });

    const raw = completion.choices[0]?.message?.content?.trim() || "[]";
    const json = raw.replace(/```json|```/g, '').trim();
    return JSON.parse(json);
  } catch (err) {
    console.error("Error generating review suggestions:", err);
    return [];
  }
}

export async function personalizeReviewMessage(businessName: string, customerName: string, service: string, channel: string = 'whatsapp'): Promise<string | null> {
  try {
    const prompt = `Write a short, friendly ${channel} message to ${customerName || 'the customer'} asking them to leave a Google review for ${businessName || 'our business'} after their ${service || 'recent visit'}.

Rules:
- Warm and personal, not salesy
- Under 60 words
- Include a placeholder {{review_link}} where the link goes
- Use 1-2 emojis max
- Do NOT include subject lines
Return only the message text.`;

    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 250,
    });

    return completion.choices[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.error("Error personalizing message:", err);
    return null;
  }
}

export async function generateAIReply(reviewText: string, rating: number, reviewerName: string, tone: string = 'Professional'): Promise<string> {
  try {
    const prompt = `You are a professional customer service representative for a business.
Generate a polite, empathetic and professional reply to the following customer review.

Reviewer: ${reviewerName}
Rating: ${rating}/5
Review: ${reviewText || 'No text provided'}
Tone: ${tone}

Guidelines:
- Keep the reply under 80 words
- Be professional and friendly
- Address the specific points mentioned
- If rating is low (1-3), apologize and offer to improve
- If rating is high (4-5), thank them warmly
- Do not use generic, robotic responses
- Tone specific instructions:
  - Professional: Formal, polite, and brand-safe.
  - Friendly: Warm, engaging, use 1-2 emojis.
  - Apology: Empathetic, sincere, focused on resolving the issue.

Reply:`;

    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 250,
    });

    return completion.choices[0]?.message?.content?.trim() || `Thank you for your feedback, ${reviewerName}. We truly value your thoughts and will use them to improve our services.`;
  } catch (error) {
    console.error('AI Reply generation error', error);
    return `Thank you for your feedback, ${reviewerName}. We truly value your thoughts and will use them to improve our services.`;
  }
}

export async function analyzeSentiment(reviewText: string, rating: number): Promise<string> {
  if (!reviewText) {
    return rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative';
  }
  try {
    const prompt = `Analyze the sentiment of this customer review:
"${reviewText}"
Rating: ${rating}/5

Categorize the sentiment as EXACTLY ONE of the following words:
positive
neutral
negative
critical

(If it's extremely angry, threatening, or claims food poisoning/scam, label it "critical").
Return ONLY the category word.`;

    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      max_tokens: 150,
    });

    const sentiment = completion.choices[0]?.message?.content?.trim().toLowerCase() || 'neutral';
    if (['positive', 'neutral', 'negative', 'critical'].includes(sentiment)) {
      return sentiment;
    }
    return rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative';
  } catch (error) {
    console.error('Sentiment analysis error', error);
    return rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative';
  }
}

/**
 * Target-keyword suggestions for the post-payment intake form
 * (dashboard/onboarding/intake). Called twice per session, typically:
 *  1. Initial suggestions from category + description alone.
 *  2. "More like this" — once the user picks one or more, pass them back as
 *     `selectedKeywords` so the next batch leans into that theme instead of
 *     just repeating generic category terms.
 * `excludeKeywords` should be every keyword already shown across BOTH calls
 * (selected or not) so the second batch doesn't just repeat the first.
 */
export async function suggestTargetKeywords(
  category: string,
  description: string,
  selectedKeywords: string[] = [],
  excludeKeywords: string[] = [],
  location: { city?: string; area?: string } = {}
): Promise<string[]> {
  try {
    const place = [location.area, location.city].filter(Boolean).join(', ');
    const prompt = `You are a local SEO strategist helping a small business pick Google search keywords.

Business category: ${category || 'Local business'}
Business description: ${description || 'Not provided'}
Business location: ${place || 'Not provided'}
${selectedKeywords.length > 0
  ? `The business owner has already picked these keywords — suggest MORE keywords in a similar theme (close variations, related services, nearby search intent), not a completely different direction:\n${selectedKeywords.join(', ')}`
  : 'Suggest a good starting mix: a few broad category keywords and a few more specific long-tail ones.'}

Rules:
- Each keyword is 2-6 words, realistic, and something a real customer would actually type into Google to find a business like this.
- Local-intent phrasing is good (e.g. "near me", "<service> <city>"). Use ONLY the business location given above; if none is given, do not invent a city.
- Only services that fit the category/description — never invent services the business may not offer. No brand names.
- Do NOT suggest any of these — they've already been shown:
${excludeKeywords.length > 0 ? excludeKeywords.join(', ') : '(none yet)'}
- Return exactly 8 keywords.
- Return ONLY JSON: {"keywords": ["keyword one", "keyword two"]}`;

    // gpt-oss-120b is a reasoning model: its hidden reasoning counts against
    // max_tokens. The old 300-token cap was used up by reasoning alone, the
    // answer came back empty, and the "Suggest keywords" button silently did
    // nothing. Low effort + room for the answer + JSON mode fixes that.
    const completion: any = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.7,
      max_tokens: 2000,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    } as any);

    const raw = completion.choices[0]?.message?.content?.trim() || '';
    if (!raw) throw new Error(`empty AI response (finish_reason=${completion.choices[0]?.finish_reason})`);
    const json = JSON.parse(raw.replace(/```json|```/g, '').trim());
    const parsed = Array.isArray(json) ? json : json?.keywords;
    if (!Array.isArray(parsed)) return [];

    const excludeLower = new Set([...selectedKeywords, ...excludeKeywords].map((k) => k.toLowerCase().trim()));
    return parsed
      .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      .map((k) => k.trim())
      .filter((k) => !excludeLower.has(k.toLowerCase()))
      .slice(0, 8);
  } catch (error) {
    console.error('Keyword suggestion error', error);
    return [];
  }
}
