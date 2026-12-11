/**
 * WhatsApp Marketing — template text rules shared by the template builder
 * (live preview + checks as the owner types) and the server (the same checks
 * before anything is sent to Meta). Pure: no DB, no Node APIs.
 *
 * Owners write variables as friendly labels: "Hi {{Customer name}}, …".
 * Meta wants positional ones: "Hi {{1}}, …". toMetaBody converts, giving the
 * same number to every use of the same label.
 */

export const VARIABLE_RE = /\{\{\s*([^{}]{1,40}?)\s*\}\}/g;
const HAS_VARIABLE = /\{\{[^{}]*\}\}/;

export interface FriendlyVariable {
  index: number;
  label: string;
}

/** "Hi {{Customer name}}" → { body: "Hi {{1}}", variables: [{1, 'Customer name'}] }. */
export function toMetaBody(bodyDisplay: string): { body: string; variables: FriendlyVariable[] } {
  const order: string[] = [];
  const body = bodyDisplay.replace(VARIABLE_RE, (_m, raw: string) => {
    const label = raw.trim();
    const key = label.toLowerCase();
    let i = order.findIndex((l) => l.toLowerCase() === key);
    if (i === -1) {
      order.push(label);
      i = order.length - 1;
    }
    return `{{${i + 1}}}`;
  });
  return { body, variables: order.map((label, i) => ({ index: i + 1, label })) };
}

/** Fill {{1}}, {{2}}… (or friendly labels) with values for previews. */
export function fillTemplate(text: string, values: Record<string, string>): string {
  return text.replace(VARIABLE_RE, (m, raw: string) => {
    const key = raw.trim();
    const v = values[key] ?? values[key.toLowerCase()];
    return v !== undefined && v !== '' ? v : m;
  });
}

/** A Meta-safe template name from the title: lowercase, digits, underscores + a short suffix. */
export function templateNameFrom(title: string, suffix: string): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'message';
  return `${base}_${suffix}`.slice(0, 60);
}

export const LANGUAGES: { code: string; label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'Hindi' },
  { code: 'mr', label: 'Marathi' },
  { code: 'gu', label: 'Gujarati' },
  { code: 'ta', label: 'Tamil' },
  { code: 'te', label: 'Telugu' },
  { code: 'kn', label: 'Kannada' },
  { code: 'bn', label: 'Bengali' },
  { code: 'ml', label: 'Malayalam' },
  { code: 'pa', label: 'Punjabi' },
];

export const CATEGORY_HELP: Record<'MARKETING' | 'UTILITY', { label: string; help: string }> = {
  MARKETING: { label: 'Offer or promotion', help: 'Offers, new arrivals, festival wishes, events — anything that promotes your business.' },
  UTILITY: { label: 'Update for a customer', help: 'Order / booking updates, reminders and confirmations for something the customer already asked for. Meta moves promotional text to “Offer”.' },
};

export interface TemplateButtonInput {
  type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER';
  text: string;
  url?: string;
  phone?: string;
}

export interface TemplateInput {
  title: string;
  category: 'MARKETING' | 'UTILITY';
  language: string;
  headerText?: string;
  bodyDisplay: string;
  footerText?: string;
  buttons: TemplateButtonInput[];
  /** Example per friendly label — Meta reviews the template with these filled in. */
  examples: Record<string, string>;
}

/**
 * Problems Meta would reject the template for (or our own limits), in plain
 * words. Empty = ready to submit.
 */
export function templateProblems(t: TemplateInput): string[] {
  const out: string[] = [];
  const body = (t.bodyDisplay || '').trim();
  if (!t.title?.trim()) out.push('Give the template a name.');
  if (!body) out.push('Write the message.');
  if (!LANGUAGES.some((l) => l.code === t.language)) out.push('Pick a language.');
  if (t.category !== 'MARKETING' && t.category !== 'UTILITY') out.push('Pick what kind of message this is.');

  const { body: metaBody, variables } = toMetaBody(body);
  if (metaBody.length > 1024) out.push(`The message is too long (${metaBody.length} of 1024 characters).`);
  if (/^\s*\{\{\d+\}\}/.test(metaBody) || /\{\{\d+\}\}[\s.!?]*$/.test(metaBody)) {
    out.push('The message cannot start or end with a {{variable}} — add some words before / after it.');
  }
  if (/\{\{\d+\}\}\s*\{\{\d+\}\}/.test(metaBody)) out.push('Two {{variables}} cannot sit next to each other — put words between them.');
  if (variables.length > 10) out.push('Use at most 10 different {{variables}}.');
  const words = metaBody.replace(/\{\{\d+\}\}/g, '').trim().split(/\s+/).filter(Boolean).length;
  if (variables.length && words < variables.length * 3) out.push('Add more words around the {{variables}} — Meta rejects messages that are mostly variables.');
  if (/\n{3,}/.test(body)) out.push('Use at most one empty line in a row.');
  for (const v of variables) {
    if (!(t.examples?.[v.label] || '').trim()) out.push(`Give an example for {{${v.label}}} (e.g. a real customer's value).`);
  }

  const header = (t.headerText || '').trim();
  if (header.length > 60) out.push('The heading can be at most 60 characters.');
  if (HAS_VARIABLE.test(header)) out.push('The heading cannot have {{variables}}.');
  const footer = (t.footerText || '').trim();
  if (footer.length > 60) out.push('The footer can be at most 60 characters.');
  if (HAS_VARIABLE.test(footer)) out.push('The footer cannot have {{variables}}.');

  const buttons = t.buttons || [];
  if (buttons.length > 3) out.push('Add at most 3 buttons.');
  if (buttons.filter((b) => b.type === 'URL').length > 1) out.push('Add at most one website button.');
  if (buttons.filter((b) => b.type === 'PHONE_NUMBER').length > 1) out.push('Add at most one call button.');
  for (const b of buttons) {
    if (!b.text?.trim()) out.push('Every button needs a label.');
    else if (b.text.trim().length > 25) out.push(`Button “${b.text.trim()}” is too long (25 characters max).`);
    if (b.type === 'URL' && !/^https?:\/\/[^\s.]+\.[^\s]+$/i.test((b.url || '').trim())) out.push('The website button needs a full link, like https://yourshop.com');
    if (b.type === 'PHONE_NUMBER' && !/^\+\d{8,15}$/.test((b.phone || '').replace(/[\s-]/g, ''))) out.push('The call button needs a number with country code, like +919876543210');
  }
  return [...new Set(out)];
}

/** The components array Meta's create-template API expects. */
export function metaTemplateComponents(t: TemplateInput): Record<string, unknown>[] {
  const { body, variables } = toMetaBody(t.bodyDisplay.trim());
  const components: Record<string, unknown>[] = [];
  if (t.headerText?.trim()) components.push({ type: 'HEADER', format: 'TEXT', text: t.headerText.trim() });
  components.push({
    type: 'BODY',
    text: body,
    ...(variables.length ? { example: { body_text: [variables.map((v) => (t.examples[v.label] || '').trim())] } } : {}),
  });
  if (t.footerText?.trim()) components.push({ type: 'FOOTER', text: t.footerText.trim() });
  if (t.buttons?.length) {
    components.push({
      type: 'BUTTONS',
      buttons: t.buttons.map((b) =>
        b.type === 'URL'
          ? { type: 'URL', text: b.text.trim(), url: (b.url || '').trim() }
          : b.type === 'PHONE_NUMBER'
            ? { type: 'PHONE_NUMBER', text: b.text.trim(), phone_number: (b.phone || '').replace(/[\s-]/g, '') }
            : { type: 'QUICK_REPLY', text: b.text.trim() }
      ),
    });
  }
  return components;
}

// ── Starters ────────────────────────────────────────────────────────────────

export interface TemplateStarter {
  id: string;
  title: string;
  emoji: string;
  category: 'MARKETING' | 'UTILITY';
  headerText?: string;
  bodyDisplay: string;
  footerText?: string;
  buttons: TemplateButtonInput[];
  examples: Record<string, string>;
}

export const STOP_BUTTON: TemplateButtonInput = { type: 'QUICK_REPLY', text: 'Stop promotions' };

export const TEMPLATE_STARTERS: TemplateStarter[] = [
  {
    id: 'offer',
    title: 'Special offer',
    emoji: '🎁',
    category: 'MARKETING',
    headerText: 'A special offer for you',
    bodyDisplay: 'Hi {{Customer name}}, we have a special offer for you: {{Offer}}.\n\nValid till {{Last date}}. Reply to this message to book or order.',
    footerText: 'Reply STOP to stop offers',
    buttons: [{ type: 'QUICK_REPLY', text: 'I am interested' }, STOP_BUTTON],
    examples: { 'Customer name': 'Rahul', Offer: '20% off on all services', 'Last date': '31 December' },
  },
  {
    id: 'festival',
    title: 'Festival wishes + offer',
    emoji: '🪔',
    category: 'MARKETING',
    bodyDisplay: 'Hi {{Customer name}}, wishing you and your family a very happy {{Festival}}! 🎉\n\nTo celebrate, enjoy {{Offer}} this week. We would love to see you soon.',
    footerText: 'Reply STOP to stop offers',
    buttons: [{ type: 'QUICK_REPLY', text: 'Tell me more' }, STOP_BUTTON],
    examples: { 'Customer name': 'Priya', Festival: 'Diwali', Offer: 'flat ₹500 off' },
  },
  {
    id: 'new-arrival',
    title: 'New arrivals / new service',
    emoji: '✨',
    category: 'MARKETING',
    bodyDisplay: 'Hi {{Customer name}}, something new just arrived: {{What is new}}.\n\nVisit us or reply here to know more.',
    footerText: 'Reply STOP to stop offers',
    buttons: [{ type: 'QUICK_REPLY', text: 'Send details' }, STOP_BUTTON],
    examples: { 'Customer name': 'Amit', 'What is new': 'our winter collection' },
  },
  {
    id: 'come-back',
    title: 'We miss you',
    emoji: '👋',
    category: 'MARKETING',
    bodyDisplay: 'Hi {{Customer name}}, it has been a while since your last visit and we miss you!\n\nCome back this month and get {{Offer}} on your visit. We would love to see you!',
    footerText: 'Reply STOP to stop offers',
    buttons: [{ type: 'QUICK_REPLY', text: 'Book a visit' }, STOP_BUTTON],
    examples: { 'Customer name': 'Neha', Offer: '15% off your next visit' },
  },
  {
    id: 'reminder',
    title: 'Appointment reminder',
    emoji: '⏰',
    category: 'UTILITY',
    bodyDisplay: 'Hi {{Customer name}}, this is a reminder of your appointment on {{Date and time}}.\n\nReply YES to confirm or call us to change it.',
    buttons: [{ type: 'QUICK_REPLY', text: 'Yes, confirmed' }, { type: 'QUICK_REPLY', text: 'Need to change' }],
    examples: { 'Customer name': 'Sunita', 'Date and time': '12 Jan at 4:00 PM' },
  },
  {
    id: 'thanks',
    title: 'Thank you + feedback',
    emoji: '🙏',
    category: 'UTILITY',
    bodyDisplay: 'Hi {{Customer name}}, thank you for choosing us today. We hope you loved it!\n\nHow was your experience? Just reply to this message — we read every reply.',
    buttons: [{ type: 'QUICK_REPLY', text: 'Loved it' }, { type: 'QUICK_REPLY', text: 'Could be better' }],
    examples: { 'Customer name': 'Vikram' },
  },
];

// ── Cost + limits ───────────────────────────────────────────────────────────

/**
 * Approximate Meta price per delivered message in India, incl. 18% GST
 * (Meta rate card, Jan 2026: marketing ₹0.8631, utility ₹0.115). Meta bills
 * the customer's own Meta account; this is only the estimate shown before
 * sending.
 */
export const META_RATE_INR: Record<string, number> = {
  MARKETING: Math.round(0.8631 * 1.18 * 100) / 100,
  UTILITY: Math.round(0.115 * 1.18 * 1000) / 1000,
};

export function estimateCostInr(category: string, recipients: number): number {
  const rate = META_RATE_INR[category] ?? META_RATE_INR.MARKETING;
  return Math.round(rate * recipients * 100) / 100;
}

/** Meta's daily limit on NEW people messaged, by tier. */
export const TIER_LIMIT: Record<string, number> = {
  TIER_50: 50,
  TIER_250: 250,
  TIER_1K: 1000,
  TIER_2K: 2000,
  TIER_10K: 10000,
  TIER_100K: 100000,
};

export const MAX_CAMPAIGN_RECIPIENTS = 10000;
