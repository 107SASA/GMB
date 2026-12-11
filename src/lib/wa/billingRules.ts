/**
 * WhatsApp Marketing package — what a Razorpay subscription event does to a
 * workspace's whatsappProduct. Pure (no DB, no Razorpay) so the rules are
 * tested directly; services/wa/billing.ts loads the facts and writes the result.
 *
 * Only Razorpay events for the workspace's own subscription count: the paying
 * one (razorpaySubscriptionId) or the checkout just opened
 * (pendingSubscriptionId). Anything else is ignored, so an old or foreign
 * subscription can never switch the package on or off.
 */

/** Days of access kept after the paid period ends, while Razorpay retries the renewal. */
export const WA_RENEWAL_GRACE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface WaBillingState {
  status?: string | null;
  accessUntil?: Date | null;
  razorpaySubscriptionId?: string | null;
  pendingSubscriptionId?: string | null;
  cancelAtPeriodEnd?: boolean | null;
  lastEventAt?: Date | null;
}

export interface WaBillingEvent {
  type: string;
  subscriptionId: string;
  /** Razorpay's subscription.current_end — end of the paid period. */
  currentEnd: Date | null;
  eventAt: Date;
  now: Date;
}

export type WaBillingDecision =
  | { action: 'ignore'; reason: string }
  | {
      action: 'apply';
      set: Record<string, unknown>;
      unset: string[];
      /** The workspace must show the WhatsApp tabs. */
      addWhatsAppLine: boolean;
    };

const ACTIVATING = new Set(['subscription.activated', 'subscription.charged', 'subscription.resumed']);
const ENDING = new Set(['subscription.cancelled', 'subscription.completed', 'subscription.expired']);

export function decideWaEvent(state: WaBillingState, event: WaBillingEvent): WaBillingDecision {
  const id = event.subscriptionId;
  if (!id) return { action: 'ignore', reason: 'no subscription id' };

  const isCurrent = !!state.razorpaySubscriptionId && state.razorpaySubscriptionId === id;
  const isPending = !!state.pendingSubscriptionId && state.pendingSubscriptionId === id;
  if (!isCurrent && !isPending) return { action: 'ignore', reason: 'not this workspace’s subscription' };

  if (isCurrent && state.lastEventAt && event.eventAt.getTime() < new Date(state.lastEventAt).getTime()) {
    return { action: 'ignore', reason: 'older than the last applied event' };
  }

  const stamp = { 'whatsappProduct.lastEventAt': event.eventAt };

  if (ACTIVATING.has(event.type)) {
    const periodEnd = event.currentEnd ?? new Date(event.now.getTime() + 31 * DAY_MS);
    return {
      action: 'apply',
      set: {
        ...stamp,
        'whatsappProduct.status': 'active',
        'whatsappProduct.source': 'razorpay',
        'whatsappProduct.razorpaySubscriptionId': id,
        'whatsappProduct.subscriptionStatus': 'active',
        'whatsappProduct.currentPeriodEnd': periodEnd,
        'whatsappProduct.accessUntil': new Date(periodEnd.getTime() + WA_RENEWAL_GRACE_DAYS * DAY_MS),
        // A fresh subscription starts un-cancelled; a renewal keeps the customer's choice.
        'whatsappProduct.cancelAtPeriodEnd': isPending ? false : !!state.cancelAtPeriodEnd,
        ...(isPending && !isCurrent ? { 'whatsappProduct.activatedAt': event.now } : {}),
      },
      unset: isPending ? ['whatsappProduct.pendingSubscriptionId'] : [],
      addWhatsAppLine: true,
    };
  }

  // Events below only matter for the paying subscription. A checkout that was
  // never paid just stops being pending.
  if (!isCurrent) {
    if (ENDING.has(event.type) || event.type === 'subscription.halted') {
      return { action: 'apply', set: {}, unset: ['whatsappProduct.pendingSubscriptionId'], addWhatsAppLine: false };
    }
    return { action: 'ignore', reason: 'checkout not paid yet' };
  }

  if (event.type === 'subscription.pending') {
    // Renewal failed, Razorpay is retrying: access continues until accessUntil (period end + grace).
    return {
      action: 'apply',
      set: { ...stamp, 'whatsappProduct.status': 'past_due', 'whatsappProduct.subscriptionStatus': 'pending' },
      unset: [],
      addWhatsAppLine: false,
    };
  }

  if (event.type === 'subscription.halted') {
    // Every retry failed: access ends now.
    return {
      action: 'apply',
      set: {
        ...stamp,
        'whatsappProduct.status': 'cancelled',
        'whatsappProduct.subscriptionStatus': 'halted',
        'whatsappProduct.accessUntil': event.now,
      },
      unset: [],
      addWhatsAppLine: false,
    };
  }

  if (ENDING.has(event.type)) {
    // Paid time is honoured: access runs to the end of the paid period.
    const end = event.currentEnd && event.currentEnd.getTime() > event.now.getTime() ? event.currentEnd : event.now;
    return {
      action: 'apply',
      set: {
        ...stamp,
        'whatsappProduct.status': 'cancelled',
        'whatsappProduct.subscriptionStatus': event.type.replace('subscription.', ''),
        'whatsappProduct.accessUntil': end,
      },
      unset: [],
      addWhatsAppLine: false,
    };
  }

  return { action: 'ignore', reason: `event ${event.type} not used` };
}

/**
 * Products a workspace shows once it has paid for WhatsApp: everything it
 * already had, plus WhatsApp. Buying WhatsApp never hides anything (a free
 * account keeps its CRM and free report). A customer who wants WhatsApp only
 * signs up WhatsApp-only from the start (/signup?product=whatsapp).
 * `lines` unset/empty means the original GBP-only workspace.
 */
export function linesAfterWaPurchase(lines: string[] | null | undefined): string[] {
  const current = (lines ?? []).filter((l) => l === 'gbp' || l === 'whatsapp');
  const effective = current.length ? [...new Set(current)] : ['gbp'];
  return effective.includes('whatsapp') ? effective : [...effective, 'whatsapp'];
}

/** Razorpay unix seconds → Date (null when absent). */
export function fromUnix(seconds: unknown): Date | null {
  return typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000) : null;
}
