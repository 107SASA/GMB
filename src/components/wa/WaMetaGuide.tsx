'use client';

import { MaterialIcon } from '@/components/ui/MaterialIcon';

/**
 * Plain-words guide to WhatsApp's (Meta's) rules and the template types, so
 * owners don't lose their number or get templates rejected. Shown on the
 * WhatsApp Number tab (rules) and the Templates tab (template types).
 * Rules as Meta publishes them (Dec 2026); prices are not quoted because Meta
 * changes them — customers see their exact charges in WhatsApp Manager.
 */

function Section({ title, icon, children, open = false }: { title: string; icon: string; children: React.ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group rounded-2xl border border-outline-variant bg-surface-container-lowest p-4 card-shadow">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3">
        <span className="flex items-center gap-2 text-sm font-bold text-on-surface">
          <MaterialIcon name={icon} size={18} className="text-primary" /> {title}
        </span>
        <MaterialIcon name="expand_more" size={20} className="text-on-surface-variant transition-transform group-open:rotate-180" />
      </summary>
      <div className="mt-3 space-y-3 text-sm text-on-surface">{children}</div>
    </details>
  );
}

const Rule = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <div>
    <p className="font-semibold">{title}</p>
    <p className="text-on-surface-variant">{children}</p>
  </div>
);

/** WhatsApp's rules for businesses. */
export function WaMetaRules({ open = false }: { open?: boolean }) {
  return (
    <Section title="WhatsApp’s rules — read before you send" icon="gavel" open={open}>
      <Rule title="1. Only message people who agreed">
        Send only to customers who gave you their number and agreed to hear from you on WhatsApp — for example a form or
        checkbox, a bill counter sign-up, or they messaged you first. Never use bought or scraped number lists.
      </Rule>
      <Rule title="2. The 24-hour reply window">
        When a customer messages you, you can reply freely — any text, photos, files — for 24 hours. These replies are free.
        After 24 hours, or to start a new chat, you must use a template WhatsApp has approved.
      </Rule>
      <Rule title="3. Templates for everything you start">
        Campaigns, reminders and any message you send first must use an approved template (see the Templates tab for
        Marketing vs Utility).
      </Rule>
      <Rule title="4. Let people stop">
        Add the “Stop promotions” button to marketing templates. When someone taps it or replies STOP, we stop sending them
        campaigns automatically — don’t add them back.
      </Rule>
      <Rule title="5. Your quality rating decides your limits">
        If many people block or report your messages, WhatsApp lowers your quality (Green → Yellow → Red), can reduce your
        daily limit and in bad cases restricts the number. Send useful messages, not too often, to people who expect them.
      </Rule>
      <Rule title="6. Daily limit for new conversations">
        Before business verification you can start chats with 250 different people a day. After verification it becomes
        1,000 and then grows (10,000 → 100,000 → unlimited) as you send more with good quality. Replies to customers who
        message you are never limited.
      </Rule>
      <Rule title="7. Who pays for messages">
        Our plan covers the software. WhatsApp (Meta) charges separately, per template message delivered, to the card in
        your WhatsApp Manager: Marketing costs the most, Utility much less (and is free inside the 24-hour window), replies
        to customers are free. Meta sets the rates and changes them; your exact charges are in WhatsApp Manager → Insights.
      </Rule>
      <Rule title="8. Things WhatsApp doesn’t allow">
        Selling or promoting alcohol, tobacco, drugs, weapons, gambling, adult content, or anything illegal; misleading
        offers; and pretending to be another business. Breaking these can get the number banned.
      </Rule>
      <p className="rounded-lg bg-surface-container px-3 py-2 text-xs text-on-surface-variant">
        Full rules: WhatsApp Business Messaging Policy and Commerce Policy on whatsapp.com/legal. Meta can update them at
        any time.
      </p>
    </Section>
  );
}

/** Marketing vs Utility (and Authentication) templates, with approval tips. */
export function WaTemplateTypesGuide({ open = false }: { open?: boolean }) {
  return (
    <Section title="Marketing or Utility? How to pick, and how to get approved fast" icon="lightbulb" open={open}>
      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-xl border border-outline-variant p-3">
          <p className="font-semibold">📣 Marketing</p>
          <p className="mt-1 text-on-surface-variant">Anything that promotes or sells.</p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-on-surface-variant">
            <li>Offers, discounts, festival sales</li>
            <li>New products or services, launches</li>
            <li>Greetings with a promotion, newsletters</li>
            <li>“We miss you — come back” messages</li>
          </ul>
          <p className="mt-2 text-xs text-on-surface-variant">
            Highest Meta charge. Only to people who agreed to promotions. Always add the “Stop promotions” button. WhatsApp may
            not deliver too many marketing messages to the same person in a short time.
          </p>
        </div>
        <div className="rounded-xl border border-outline-variant p-3">
          <p className="font-semibold">🧾 Utility</p>
          <p className="mt-1 text-on-surface-variant">About something the customer already did or asked for.</p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-on-surface-variant">
            <li>Booking or appointment reminders</li>
            <li>Order confirmation, delivery update</li>
            <li>Payment received, invoice, due date</li>
            <li>Service or account alerts</li>
          </ul>
          <p className="mt-2 text-xs text-on-surface-variant">
            Much cheaper, and free when sent inside the 24-hour reply window. Usually approved within minutes.
          </p>
        </div>
      </div>

      <div className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">
        <b>Important:</b> a Utility template must not sell anything. If it contains an offer, discount or “buy now”, WhatsApp
        changes it to Marketing (and charges marketing rates) or rejects it. Keep reminders and updates purely informational.
      </div>

      <p className="text-xs text-on-surface-variant">
        <b>Authentication</b> templates are only for one-time login codes (OTP). Most businesses don’t need them, so they
        aren’t offered here.
      </p>

      <div>
        <p className="font-semibold">Get approved faster</p>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-on-surface-variant">
          <li>Write a real business message — templates like “test” or “hi” are often held back or rejected.</li>
          <li>Give a realistic sample for every blank like {'{{1}}'} (e.g. a customer’s name, a date).</li>
          <li>Don’t start or end the message with a blank, and don’t put two blanks side by side.</li>
          <li>Use full links to your own website — no shortened links (bit.ly etc.).</li>
          <li>Pick the right type. Choosing Utility for an offer slows approval down.</li>
          <li>Approval usually takes minutes; WhatsApp allows itself up to 24–48 hours for new accounts.</li>
        </ul>
      </div>

      <div>
        <p className="font-semibold">Good examples</p>
        <div className="mt-1 grid gap-2 md:grid-cols-2">
          <p className="rounded-lg bg-surface-container px-3 py-2 text-xs">
            <b>Utility:</b> Hi {'{{1}}'}, this is a reminder of your appointment on {'{{2}}'}. Reply YES to confirm or call us to
            reschedule.
          </p>
          <p className="rounded-lg bg-surface-container px-3 py-2 text-xs">
            <b>Marketing:</b> Hi {'{{1}}'}, our Diwali sale is on! Get 20% off all services till {'{{2}}'}. Visit us or reply to
            book.
          </p>
        </div>
      </div>
    </Section>
  );
}
