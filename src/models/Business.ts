import mongoose, { Schema, Document } from 'mongoose';

export interface IBusiness extends Document {
  name: string;
  category: string;
  description?: string;
  address: string;
  area?: string;
  city?: string;
  state?: string;
  country?: string;
  googleMapsUrl?: string;
  coordinates?: {
    lat: number;
    lng: number;
  };
  services?: string;
  offers?: string;
  tone?: string;
  phone?: string;
  website?: string;
  rating: number;
  reviewCount: number;
  /**
   * Point-in-time rating/review-count snapshot captured from the Google
   * Places Details API at free-report intake (see src/lib/shadowAccount.ts).
   * Distinct from `rating`/`reviewCount` above (which are meant to reflect a
   * live-synced GBP value) — these are a one-off read taken when the visitor
   * picked their listing from autocomplete, NOT kept in sync afterward.
   * Used only as a display/report fallback for businesses that have no
   * synced Review documents yet (e.g. every free-report lead, since fastMode
   * audits skip review sync — see auditService.ts). Never used to feed
   * per-review scoring (quality/keyword-coverage), which still requires
   * real Review documents.
   */
  placesRating?: number;
  placesReviewCount?: number;
  /**
   * ADDITIVE (Sep 2026) — Google's lifetime review total + current rating,
   * refreshed on every review sync from the provider's own response (GBP
   * API totalReviewCount/averageRating, or SerpApi place_info). The audit's
   * "Total reviews" comes from here (or the Places snapshot above), never
   * from counting the synced review window.
   */
  googleReviewTotals?: {
    count: number;
    rating: number | null;
    source: 'gbp_api' | 'serpapi';
    capturedAt: Date;
  };
  placeId?: string;
  serpApiDataId?: string;
  photoCount?: number;
  hasHours?: boolean;
  googlePlaceId?: string;
  googleLocationId?: string;
  userDefinedCategory?: string;
  googleAccountId?: string;
  googleTypes?: string[];
  /** The business's own Google listing (services/audit/ownListing.ts), reused for 30 days. */
  googleListing?: import('@/services/audit/ownListing').OwnListing;
  /**
   * The last free report's keyword shortlist with what it measured — the
   * first connected audit re-checks the same keywords (before / after).
   */
  freeReportKeywords?: {
    auditId: string;
    at: string;
    city: string;
    keywords: Array<{ keyword: string; service: string | null; volume: number | null; rank: number | null; measured: boolean }>;
  };
  googleConnected: boolean;
  /**
   * What Google actually allows on the connected profile (set by the GBP
   * sync — services/gbp/access). Background work runs only for `verified`;
   * absent = connected before the check existed, until its next sync.
   */
  googleAccess?: {
    state: 'checking' | 'verified' | 'limited' | 'blocked';
    reason?: string | null;
    detail?: string | null;
    canRead?: boolean;
    canPost?: boolean;
    canEdit?: boolean;
    checkedAt?: Date | null;
    /** Last time the state became `verified`. */
    verifiedAt?: Date | null;
    /** When the current limited / blocked spell started. */
    problemSince?: Date | null;
    /** The problem reason the owner was last notified about (one notice per problem). */
    noticeReason?: string | null;
  };
  keywords: string[];
  /** Owner keywords beyond the 20-keyword cap, moved here by
   *  scripts/migrate-keyword-set.ts — still researched, never deleted. */
  legacyKeywords?: string[];
  competitors: mongoose.Types.ObjectId[];
  organizationId: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  /** Growth Partner credited for this workspace: their referral link at sign-up, or a super admin's manual link. */
  partnerId?: mongoose.Types.ObjectId | null;
  partnerAttributedAt?: Date | null;
  /** Set when a super admin linked this workspace to the partner by hand — that link wins over any automatic match. */
  partnerAssignedBy?: mongoose.Types.ObjectId | null;
  integrations: {
    whatsappNumber?: string;
  };
  metaBusinessProfileUrl?: string;
  facebookPageUrl?: string;
  instagramUrl?: string;
  whatsappConfig: {
    provider: string;
    businessPhone?: string;
    metaProfileUrl?: string;
    /** Meta Cloud API Phone Number ID — maps inbound webhooks to this business. */
    phoneNumberId?: string;
    /** Meta WhatsApp Business Account (WABA) ID. */
    wabaId?: string;
    isConnected: boolean;
  };
  aiSettings: {
    tone: string;
    salesPrompt?: string;
    replyStyle?: string;
    leadQualificationBehavior?: string;
  };
  reviewAutomationSettings: {
    enabled: boolean;
    reminderDays: number;
    messageTemplate?: string;
  };
  // How incoming reviews get replied to (Review Management screen) —
  // 'manual': AI drafts a reply, the owner reviews/edits/approves before it
  // posts. 'auto' (DEFAULT): the AI agent drafts AND posts fact-checked
  // replies on its own; failing drafts wait for the owner
  // (lib/reviewReplyConsent.ts). New businesses start on 'auto'
  // (newBusinessReviewReplySettings, matching the schema default below). Read by syncReviewsForBusiness (see services/reviews/) right
  // after new reviews are upserted, and by the reply-settings route when the
  // owner switches modes (to catch up the existing backlog of unreplied
  // reviews, not just future ones).
  reviewReplySettings: {
    mode: 'manual' | 'auto';
    tone: string;
    /** Audit of the owner switching auto on themselves (set by api/reviews/reply-settings).
     *  Not required for auto to run — auto is the default. */
    autoPublishConsentAt?: Date;
    autoPublishConsentBy?: string;
  };
  kanbanColumns: string[];
  // ADDITIVE — configurable Lead Stages (sales pipeline). Main stages are
  // fixed (initial/active/converted/closed, matching Lead.lifeCycleStage);
  // owners manage sub-stages inside every main stage except 'initial'.
  // Missing config means "use DEFAULT_LEAD_STAGES" (see src/lib/leadStages.ts).
  leadStages?: {
    initialLabel: string;
    active: Array<{ id?: string; name: string; color: string }>;
    converted: Array<{ id?: string; name: string; color: string }>;
    closed: Array<{ id?: string; name: string; color: string }>;
  };
  onboardingCompleted: boolean;
  faqs?: Array<{ question: string; answer: string }>;
  isDeleted?: boolean;
  deletedAt?: Date;
  /** Personal data erased by accountHardPurgeCron; only billing identifiers remain. */
  purgedAt?: Date;
  // ADDITIVE — set only on businesses created via a shadow-account lead-gen
  // flow (see src/lib/shadowAccount.ts), e.g. 'free-report-form'. Undefined
  // for every business created through the normal onboarding wizard.
  provisionedVia?: string;
  /** Free account without a report: "get your free report" push nudges sent (max 2). */
  freeReportNudgeCount?: number;
  freeReportNudgedAt?: Date;
  /**
   * Buying-intent signals for the super-admin "Hot leads" card: how often the
   * owner asked for their free report (reused ones count too) and opened the
   * finished report (at most one view per 30 min — /api/free-report/viewed).
   */
  freeReportRequestCount?: number;
  freeReportLastRequestedAt?: Date;
  freeReportViewCount?: number;
  freeReportLastViewedAt?: Date;
  /** Products: post one product to Google every week automatically (services/products/productPosts.ts). */
  productAutoPost?: boolean;
  // ADDITIVE — per-workspace subscription gate. Each workspace (Business) must
  // have its own active subscription before its dashboard is accessible. New
  // workspaces default to 'trialing' + freeAuditUsed:false, so they get exactly
  // one free GBP audit, after which the dashboard locks until subscribed.
  // Enforced centrally in src/proxy.ts. Owner (SUPER_ADMIN) accounts bypass it.
  // 'trialing' is the never-paid default (NOT the free trial — that is
  // 'trial_active', set only by a verified Razorpay authorization of a trial
  // subscription; see lib/billing/subscriptionMachine.ts).
  subscriptionStatus?: 'trialing' | 'trial_active' | 'active' | 'past_due' | 'canceled';
  freeAuditUsed?: boolean;
  /**
   * GrowwMatics' OWN sales pipeline stage for this workspace (admin CRM) —
   * distinct from `kanbanColumns`/`Lead.pipelineStage`, which are the
   * business owner's stages for THEIR OWN customers. Unset until the free
   * audit completes (→ 'Lead'); set to 'Customer' the moment the workspace's
   * subscription activates. Free-form string so it stays in sync with
   * whatever columns the admin has configured in PlatformSettings.
   */
  pipelineStage?: string;
  razorpaySubscriptionId?: string;
  /** Razorpay mode our checkout created `subscriptionId` in. Trusted only while it
   *  names the current razorpaySubscriptionId (other writers don't record a mode). */
  razorpaySubscriptionEnv?: { subscriptionId: string; mode: 'test' | 'live' };
  subscriptionCurrentPeriodEnd?: Date;
  /** True after the owner cancels: stays 'active' until the period ends (no
   *  refund — access continues to the paid-through date), then downgrades. */
  subscriptionCancelAtPeriodEnd?: boolean;
  /** Day-thresholds (10/5/3/2/1) already reminded, so we don't double-notify. */
  subscriptionRemindersSent?: number[];
  /** Free trial (yearly offer): when it started and its fixed end (= Razorpay start_at, the first charge). */
  trialStartedAt?: Date;
  trialEndsAt?: Date;
  /** Cancelled during the trial: access continues until trialEndsAt, no charge. */
  trialCancelledAt?: Date;
  /** Billing cycle and per-cycle amount (INR) of the last verified charge — revenue reporting only, never access. */
  billingCycle?: 'monthly' | 'quarterly' | 'halfyearly' | 'yearly';
  billingAmountInr?: number;
  /** When the workspace moved to 'canceled', and whether that was an unpaid trial reaching its end. */
  subscriptionCanceledAt?: Date;
  subscriptionCanceledReason?: 'canceled' | 'trial_ended';
  /** The Razorpay subscription that currently grants access (trial or paid). Events for any other subscription can't change access. */
  billingSubscriptionId?: string;
  /** Razorpay mode billingSubscriptionId was created in — copied only from a checkout-link record naming that
   *  same id (never inferred). Trusted only while it names the current billingSubscriptionId. */
  billingSubscriptionEnv?: { subscriptionId: string; mode: 'test' | 'live' };
  /** created_at of the last Razorpay event applied — older events are ignored (out-of-order delivery). */
  billingLastEventAt?: Date;
  /** Set when a charge fails (Day 0 of recovery); cleared when a payment succeeds. */
  paymentFailedAt?: Date;
  paymentFailureReason?: string;
  /** Frozen at Day 0 from the billing policy (never changed by later policy edits): */
  paymentFailureKind?: 'first_charge' | 'renewal';
  /** Paid access continues until this instant (= paymentFailedAt when restriction is immediate). */
  paymentGraceEndsAt?: Date;
  /** Paid modules locked after the grace period. */
  paymentRestrictedModules?: string[];
  paymentRestoreOnRecovery?: boolean;
  /** Paid again, but held locked for a super-admin release (policy: restoreAccessOnRecovery false). */
  paymentAccessHold?: boolean;
  /**
   * Free month(s) started from Refer & Earn / admin credits
   * (src/lib/referralCredits.ts): the workspace has the full plan until this
   * instant, like a paid one (lib/billing/entitlements.ts creditAccessActive).
   * Nothing is charged and nothing renews; it simply runs out.
   */
  creditAccessUntil?: Date;
  /**
   * Which products this workspace shows (src/lib/wa/products.ts). Unset means
   * the original GBP product only — every workspace before the WhatsApp
   * Marketing launch. 'whatsapp' alone = a WhatsApp-only customer: GBP tabs
   * are hidden. Both = everything in one dashboard.
   */
  productLines?: ('gbp' | 'whatsapp')[];
  /**
   * WhatsApp Marketing package access, separate from the GBP plan fields
   * above (paying for one never unlocks the other). Set by a super admin for
   * now; the package's own checkout writes the same fields later.
   */
  whatsappProduct?: {
    status: 'none' | 'trial' | 'active' | 'past_due' | 'cancelled';
    /** Access ends here (trial end, or the paid period's end). Unset = no end. */
    accessUntil?: Date;
    activatedAt?: Date;
    activatedBy?: unknown;
    note?: string;
    /** manual = switched on by a super admin; razorpay = paid through checkout. */
    source?: 'manual' | 'razorpay';
    /** The paying Razorpay subscription (services/wa/billing.ts). */
    razorpaySubscriptionId?: string;
    /** A checkout opened but not paid yet; becomes razorpaySubscriptionId on activation. */
    pendingSubscriptionId?: string;
    razorpayMode?: 'test' | 'live';
    /** Razorpay's own status for the subscription (active, pending, halted, cancelled…). */
    subscriptionStatus?: string;
    currentPeriodEnd?: Date;
    /** monthly / yearly — the paying subscription's cycle (unset = monthly). */
    billingCycle?: 'monthly' | 'yearly';
    cancelAtPeriodEnd?: boolean;
    /** Newest Razorpay event applied — older deliveries are ignored. */
    lastEventAt?: Date;
  };
  /** Original subscriptions replaced by a recovery checkout — their failure/cancel events are ignored. */
  supersededSubscriptionIds?: string[];
  /** One recovery at a time (lib/billing/paymentRecovery.ts). */
  recoveryLock?: { token: string; until: Date };
  /** The open replacement checkout, reused on repeated clicks until paid or expired. */
  /** planId / amountPaise: the plan and price the replacement bills on (kept for a free-trial customer's agreed price). */
  recoveryCheckout?: { subscriptionId: string; replacesSubscriptionId?: string | null; cycle: string; createdAt: Date; expiresAt: Date; mode?: 'test' | 'live'; planId?: string; amountPaise?: number };
  /** When the post-audit WhatsApp sales nurture was sent (send-once guard). */
  auditNurtureSentAt?: Date;
  /** When the "your report is ready" WhatsApp ping was sent (send-once guard). */
  reportReadySentAt?: Date;
  /**
   * A free report a super admin generated from Admin → Generate Free Report
   * (no OTP). sendWhatsApp false = never message this business about it: the
   * "report ready" message and the sales follow-up both skip it.
   */
  adminFreeReport?: { createdBy?: unknown; createdAt?: Date; sendWhatsApp?: boolean; auditId?: string };
  /** Owner opted out of the weekly SEO-plan progress summary. */
  weeklySummaryOptOut?: boolean;
  // ADDITIVE — post-payment intake. Rich marketing info collected right after a
  // workspace subscribes, so audits, content and competitor comparison run on
  // real data instead of empty/garbage fields. `intakeCompleted` gates the
  // dashboard (src/proxy.ts) until the owner fills this in once.
  intakeCompleted?: boolean;
  /**
   * Brand used on this business's Google creatives (Sep 2026). Colour source
   * priority: manual (owner) > logo > website > website theme > neutral.
   * `manualColors` are only ever set by the owner and never overwritten.
   */
  /** The business's location as Google has it (connected profile pin, else Google Places for its
   *  place id) — the ONLY coordinates ever written into image GPS metadata. Not user-editable. */
  verifiedLocation?: { lat: number; lng: number; source: 'gbp_location' | 'google_places'; placeId?: string; verifiedAt: Date };
  brandProfile?: {
    manualColors?: string[];
    colors?: string[];
    colorSource?: 'manual' | 'logo' | 'website' | 'theme' | 'default';
    logoUrl?: string;
    logoSource?: 'customer_upload' | 'website';
    sourceUrl?: string;
    headings?: string[];
    excerpt?: string;
    fetchedAt?: Date;
  };
  intake?: {
    uniqueSellingPoints?: string;
    targetAudience?: string;
    competitorNames?: string[];
    primaryGoal?: string;
    /** Intake fields the owner accepted from a sourced suggestion (website /
     *  Google listing / measured report) — owner-confirmed from then on. */
    confirmedSuggestions?: Array<{ field: string; source: string; sourceUrl?: string; confirmedAt: Date }>;
  };
  // ADDITIVE — weekly content autopilot anchor (see weeklyContentAutopilot in
  // services/inngest/functions.ts). Set ONCE, the first time this workspace
  // has both an active subscription AND a connected Google Business Profile
  // (whichever completes second) — never reset by a later GBP disconnect/
  // reconnect or subscription lapse/resume, so the weekly cadence stays
  // anchored to that original day. Undefined means "not started yet" (either
  // genuinely new, or a pre-existing business from before this feature
  // existed — the autopilot cron treats both the same: start on its next pass).
  autopilotNextRunAt?: Date;
  /** Customer CRM ROI: what the owner says they spend per month (marketing / GrowwMatics). Absent → ROI not shown. */
  crmInvestment?: { monthlyAmount: number; currency: string; updatedAt: Date } | null;
  /** Customer CRM Monthly Growth Report: last month ('YYYY-MM') whose "report ready" notification was handled (claimed atomically). */
  crmGrowthReportNotifiedFor?: string | null;
  /** Last 15-day Google performance WhatsApp (claimed atomically before sending). */
  performanceDigestLastSentAt?: Date;
  /** Most recent routine performance-update WhatsApp sends (at most 2 kept) — the rolling 2-per-15-days limit, lib/ownerWhatsAppLimits.ts. */
  performanceUpdateSentAt?: Date[];
  /** ISO week ("2026-W43") of the last reviews-need-attention WhatsApp — one per week, claimed atomically. */
  reviewAttentionWeekKey?: string;
  /**
   * Billing WhatsApp notices already claimed for this workspace
   * (services/billing/billingWhatsApp.ts): 'payment-first:<subId>',
   * 'payment-renewal:<subId>:<paidCount>', 'trial-ending:<trialEndsAt>',
   * 'trial-expired:<trialEndsAt>'. $addToSet claim → one message per key
   * across webhook retries, reconciliation and out-of-order events.
   */
  billingNoticeKeys?: string[];
  // ADDITIVE — automatic audit autopilot anchor (see src/lib/auditAutopilot.ts
  // + auditAutopilotCron in services/inngest/functions.ts). Set the first time
  // this workspace has an active subscription + connected Google Business
  // Profile + a real category, when the first full audit is dispatched; then
  // rolled forward +30 days on every automatic re-audit. Undefined = "first
  // report not generated yet" (new workspace, or one that predates this
  // feature — the cron treats both as due on its next pass). Manual audits
  // were removed; all customer audits now flow through this.
  auditAutopilotNextRunAt?: Date;
  /** The report whose "fixes ready" popup was closed or finished (src/services/tasks) — shown once per report. */
  taskPopupDismissedAuditId?: string | null;
  /** Plan-task reminders (src/services/tasks/reminders.ts): the report they are for, and the steps already claimed. */
  taskReminderAuditId?: string | null;
  taskRemindersSent?: string[];
  /** Last time the owner was nudged (in-app + WhatsApp) to add a real business
   *  category so their automatic audit can run — throttles that nudge to once
   *  every few days. */
  auditAutopilotCategoryNudgedAt?: Date;
  /** How many category-nudge WhatsApps were sent (capped at 2; unset on
   *  businesses nudged before Oct 2026 — counted as one already sent). */
  auditAutopilotCategoryNudgeWhatsApps?: number;
  /** A monthly-report notice held back by quiet hours (21:00–09:00 IST): the
   *  hourly sweep delivers it after dueAt if the queued job never did.
   *  Cleared once the report's notice is claimed. */
  monthlyReportNoticePending?: { auditId: mongoose.Types.ObjectId; dueAt: Date };
  // ADDITIVE — WhatsApp AI Agent booking configuration (Feature 1).
  // Opt-in only: bookingEnabled defaults to false so existing businesses
  // are completely unaffected until they explicitly configure this.
  whatsappBookingSettings?: {
    bookingEnabled: boolean;
    timezone: string;
    workingDays: {
      monday: boolean;
      tuesday: boolean;
      wednesday: boolean;
      thursday: boolean;
      friday: boolean;
      saturday: boolean;
      sunday: boolean;
    };
    openingTime: string; // 24hr "HH:mm"
    closingTime: string; // 24hr "HH:mm"
    slotDurationMinutes: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

// Sub-stage of a main lead stage (see leadStages below).
const LeadSubStageSchema = new Schema(
  {
    // Stable id (Customer CRM, Oct 2026): leads reference it as Lead.subStageId,
    // so renaming or reordering a sub-stage never detaches its leads. Without
    // this path Mongoose's strict mode would silently drop the id on save.
    id: { type: String, trim: true },
    name: { type: String, required: true, trim: true },
    color: { type: String, default: 'slate' },
  },
  { _id: false }
);

const BusinessSchema: Schema = new Schema(
  {
    name: { type: String, required: true },
    category: { type: String, required: true },
    description: { type: String },
    address: { type: String, required: true },
    area: { type: String },
    city: { type: String },
    state: { type: String },
    country: { type: String },
    googleMapsUrl: { type: String },
    coordinates: {
      lat: { type: Number },
      lng: { type: Number }
    },
    services: { type: String },
    offers: { type: String },
    tone: { type: String, default: 'professional' },
    phone: { type: String },
    website: { type: String },
    rating: { type: Number, default: 0 },
    reviewCount: { type: Number, default: 0 },
    // ADDITIVE — see placesRating/placesReviewCount in IBusiness above.
    placesRating: { type: Number },
    placesReviewCount: { type: Number },
    googleReviewTotals: {
      count: { type: Number },
      rating: { type: Number },
      source: { type: String, enum: ['gbp_api', 'serpapi'] },
      capturedAt: { type: Date },
    },
    // NOT globally unique — see the compound index at the bottom of this file.
    // A single Google Business Profile can legitimately be managed by more than
    // one tenant (the owner and their agency, for example).
    placeId: { type: String, index: true },
    serpApiDataId: { type: String },
    photoCount: { type: Number },
    hasHours: { type: Boolean },
    googlePlaceId: { type: String },
    googleLocationId: { type: String },
    userDefinedCategory: { type: String },
    googleAccountId: { type: String },
    googleTypes: [{ type: String }],
    // The business's own Google listing as Maps shows it (real primary +
    // extra categories, description …), matched by Place ID — read before a
    // report searches anything; reused for 30 days (services/audit/ownListing.ts).
    googleListing: { type: Schema.Types.Mixed },
    // What the business does, as the AI read it from the listing / website
    // and the code checked it (services/audit/businessUnderstanding.ts).
    businessUnderstanding: { type: Schema.Types.Mixed },
    // The AI's same-trade verdict per competitor, for the last list judged
    // (services/audit/competitorJudge.ts); reused while the list is the same.
    competitorJudgement: { type: Schema.Types.Mixed },
    // The last free report's keyword shortlist + ranks; the first connected
    // audit re-checks the same keywords (docs/FREE_REPORT_REBUILD_PLAN.md C.2 step 9).
    freeReportKeywords: { type: Schema.Types.Mixed },
    googleConnected: { type: Boolean, default: false },
    googleAccess: {
      type: new Schema(
        {
          state: { type: String, enum: ['checking', 'verified', 'limited', 'blocked'], required: true },
          reason: { type: String, default: null },
          detail: { type: String, default: null },
          canRead: { type: Boolean },
          canPost: { type: Boolean },
          canEdit: { type: Boolean },
          checkedAt: { type: Date, default: null },
          verifiedAt: { type: Date, default: null },
          problemSince: { type: Date, default: null },
          noticeReason: { type: String, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },
    keywords: [{ type: String }],
    legacyKeywords: [{ type: String }],
    competitors: [{ type: Schema.Types.ObjectId, ref: 'Business' }],
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    partnerId: { type: Schema.Types.ObjectId, ref: 'GrowthPartner', default: null },
    partnerAttributedAt: { type: Date, default: null },
    partnerAssignedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    integrations: {
      whatsappNumber: { type: String }
    },
    metaBusinessProfileUrl: { type: String },
    facebookPageUrl: { type: String },
    instagramUrl: { type: String },
    whatsappConfig: {
      provider: { type: String, default: 'meta' },
      businessPhone: { type: String },
      metaProfileUrl: { type: String },
      phoneNumberId: { type: String },
      wabaId: { type: String },
      isConnected: { type: Boolean, default: false }
    },
    aiSettings: {
      tone: { type: String, default: 'professional' },
      salesPrompt: { type: String },
      replyStyle: { type: String },
      leadQualificationBehavior: { type: String }
    },
    reviewAutomationSettings: {
      enabled: { type: Boolean, default: false },
      reminderDays: { type: Number, default: 3 },
      messageTemplate: { type: String }
    },
    reviewReplySettings: {
      mode: { type: String, enum: ['manual', 'auto'], default: 'auto' },
      tone: { type: String, default: 'Professional' },
      autoPublishConsentAt: { type: Date },
      autoPublishConsentBy: { type: String },
    },
    kanbanColumns: [{ type: String }],
    // ADDITIVE — see leadStages in IBusiness above. No default object is
    // forced onto existing documents; routes fall back to DEFAULT_LEAD_STAGES.
    leadStages: {
      type: new Schema(
        {
          initialLabel: { type: String, default: 'Open' },
          active: { type: [LeadSubStageSchema], default: [] },
          converted: { type: [LeadSubStageSchema], default: [] },
          closed: { type: [LeadSubStageSchema], default: [] },
        },
        { _id: false }
      ),
      default: undefined,
    },
    onboardingCompleted: { type: Boolean, default: false },
    faqs: [{ question: { type: String }, answer: { type: String } }],
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
    purgedAt: { type: Date },
    // ADDITIVE — see provisionedVia in IBusiness above.
    provisionedVia: { type: String },
    // Free account without a report: "get your free report" push nudges sent (max 2 — freeAccountSignals.ts).
    freeReportNudgeCount: { type: Number },
    freeReportNudgedAt: { type: Date },
    // Free report intent signals (see IBusiness above).
    freeReportRequestCount: { type: Number },
    freeReportLastRequestedAt: { type: Date },
    freeReportViewCount: { type: Number },
    freeReportLastViewedAt: { type: Date },
    productAutoPost: { type: Boolean },
    // ADDITIVE — per-workspace subscription gate (see IBusiness above).
    subscriptionStatus: {
      type: String,
      enum: ['trialing', 'trial_active', 'active', 'past_due', 'canceled'],
      default: 'trialing',
    },
    freeAuditUsed: { type: Boolean, default: false },
    // ADDITIVE — GrowwMatics' own sales pipeline stage (see IBusiness above).
    pipelineStage: { type: String, index: true },
    razorpaySubscriptionId: { type: String, index: true, sparse: true },
    razorpaySubscriptionEnv: {
      type: new Schema({ subscriptionId: { type: String, required: true }, mode: { type: String, enum: ['test', 'live'], required: true } }, { _id: false }),
      default: undefined,
    },
    subscriptionCurrentPeriodEnd: { type: Date },
    subscriptionCancelAtPeriodEnd: { type: Boolean, default: false },
    subscriptionRemindersSent: { type: [Number], default: [] },
    // ADDITIVE — free trial + billing lifecycle (see IBusiness above).
    trialStartedAt: { type: Date },
    trialEndsAt: { type: Date },
    trialCancelledAt: { type: Date },
    billingCycle: { type: String, enum: ['monthly', 'quarterly', 'halfyearly', 'yearly'] },
    billingAmountInr: { type: Number },
    subscriptionCanceledAt: { type: Date },
    subscriptionCanceledReason: { type: String, enum: ['canceled', 'trial_ended'] },
    billingSubscriptionId: { type: String, index: true, sparse: true },
    billingSubscriptionEnv: {
      type: new Schema({ subscriptionId: { type: String, required: true }, mode: { type: String, enum: ['test', 'live'], required: true } }, { _id: false }),
      default: undefined,
    },
    billingLastEventAt: { type: Date },
    paymentFailedAt: { type: Date },
    paymentFailureReason: { type: String },
    paymentFailureKind: { type: String, enum: ['first_charge', 'renewal'] },
    paymentGraceEndsAt: { type: Date },
    paymentRestrictedModules: { type: [String], default: undefined },
    paymentRestoreOnRecovery: { type: Boolean },
    paymentAccessHold: { type: Boolean },
    creditAccessUntil: { type: Date },
    productLines: { type: [{ type: String, enum: ['gbp', 'whatsapp'] }], default: undefined },
    whatsappProduct: {
      type: new Schema(
        {
          status: { type: String, enum: ['none', 'trial', 'active', 'past_due', 'cancelled'], default: 'none' },
          accessUntil: { type: Date },
          activatedAt: { type: Date },
          activatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
          note: { type: String, maxlength: 300 },
          source: { type: String, enum: ['manual', 'razorpay'] },
          razorpaySubscriptionId: { type: String },
          pendingSubscriptionId: { type: String },
          razorpayMode: { type: String, enum: ['test', 'live'] },
          subscriptionStatus: { type: String },
          currentPeriodEnd: { type: Date },
          billingCycle: { type: String, enum: ['monthly', 'yearly'] },
          cancelAtPeriodEnd: { type: Boolean },
          lastEventAt: { type: Date },
        },
        { _id: false }
      ),
      default: undefined,
    },
    supersededSubscriptionIds: { type: [String], default: undefined },
    recoveryLock: { token: { type: String }, until: { type: Date } },
    recoveryCheckout: {
      subscriptionId: { type: String },
      replacesSubscriptionId: { type: String },
      cycle: { type: String },
      createdAt: { type: Date },
      expiresAt: { type: Date },
      mode: { type: String, enum: ['test', 'live'] },
      planId: { type: String },
      amountPaise: { type: Number },
    },
    // ADDITIVE — when the post-audit WhatsApp sales nurture was sent (send-once).
    auditNurtureSentAt: { type: Date },
    reportReadySentAt: { type: Date },
    adminFreeReport: {
      type: new Schema(
        {
          createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
          createdAt: { type: Date },
          sendWhatsApp: { type: Boolean },
          auditId: { type: String },
        },
        { _id: false }
      ),
      default: undefined,
    },
    weeklySummaryOptOut: { type: Boolean },
    // ADDITIVE — post-payment intake (see IBusiness above).
    intakeCompleted: { type: Boolean, default: false },
    verifiedLocation: {
      lat: { type: Number },
      lng: { type: Number },
      source: { type: String, enum: ['gbp_location', 'google_places'] },
      placeId: { type: String },
      verifiedAt: { type: Date },
    },
    brandProfile: {
      manualColors: [{ type: String }],
      colors: [{ type: String }],
      colorSource: { type: String, enum: ['manual', 'logo', 'website', 'theme', 'default'] },
      logoUrl: { type: String },
      logoSource: { type: String, enum: ['customer_upload', 'website'] },
      sourceUrl: { type: String },
      headings: [{ type: String }],
      excerpt: { type: String },
      fetchedAt: { type: Date },
    },
    intake: {
      uniqueSellingPoints: { type: String },
      targetAudience: { type: String },
      competitorNames: [{ type: String }],
      primaryGoal: { type: String },
      confirmedSuggestions: [{ field: String, source: String, sourceUrl: String, confirmedAt: Date, _id: false }],
    },
    // ADDITIVE — weekly content autopilot anchor (see IBusiness above).
    autopilotNextRunAt: { type: Date },
    performanceDigestLastSentAt: { type: Date },
    performanceUpdateSentAt: { type: [Date], default: undefined },
    reviewAttentionWeekKey: { type: String },
    billingNoticeKeys: { type: [String], default: undefined },
    crmInvestment: {
      monthlyAmount: { type: Number, min: 0 },
      currency: { type: String, default: 'INR' },
      updatedAt: { type: Date },
    },
    crmGrowthReportNotifiedFor: { type: String, default: null },
    // ADDITIVE — automatic audit autopilot (see IBusiness above + src/lib/auditAutopilot.ts).
    auditAutopilotNextRunAt: { type: Date },
    taskPopupDismissedAuditId: { type: String, default: null },
    taskReminderAuditId: { type: String, default: null },
    taskRemindersSent: { type: [String], default: undefined },
    auditAutopilotCategoryNudgedAt: { type: Date },
    auditAutopilotCategoryNudgeWhatsApps: { type: Number },
    monthlyReportNoticePending: {
      type: new Schema({ auditId: { type: Schema.Types.ObjectId, ref: 'Audit' }, dueAt: { type: Date } }, { _id: false }),
      default: undefined,
    },
    // ADDITIVE — see whatsappBookingSettings in IBusiness above. Not required,
    // no default object is forced onto existing documents; the WhatsApp
    // appointment agent treats a missing/disabled config as "booking off".
    whatsappBookingSettings: {
      bookingEnabled: { type: Boolean, default: false },
      timezone: { type: String, default: 'Asia/Kolkata' },
      workingDays: {
        monday: { type: Boolean, default: true },
        tuesday: { type: Boolean, default: true },
        wednesday: { type: Boolean, default: true },
        thursday: { type: Boolean, default: true },
        friday: { type: Boolean, default: true },
        saturday: { type: Boolean, default: true },
        sunday: { type: Boolean, default: false },
      },
      openingTime: { type: String, default: '09:00' },
      closingTime: { type: String, default: '18:00' },
      slotDurationMinutes: { type: Number, default: 30 },
    },
  },
  { timestamps: true }
);

// Hot lookup paths. `userId` is hit on every login (Business.findOne({ userId }))
// and by the user's business-list routes; `organizationId` (required) scopes
// almost every tenant query. Without these, those become collection scans.
BusinessSchema.index({ userId: 1 });
// A Growth Partner's referred workspaces (sparse: most have none).
BusinessSchema.index({ partnerId: 1, createdAt: -1 }, { partialFilterExpression: { partnerId: { $type: 'objectId' } } });
BusinessSchema.index({ organizationId: 1 });
// WhatsApp Marketing package: Razorpay webhooks find the workspace by subscription id.
BusinessSchema.index(
  { 'whatsappProduct.razorpaySubscriptionId': 1 },
  { partialFilterExpression: { 'whatsappProduct.razorpaySubscriptionId': { $type: 'string' } } }
);
BusinessSchema.index(
  { 'whatsappProduct.pendingSubscriptionId': 1 },
  { partialFilterExpression: { 'whatsappProduct.pendingSubscriptionId': { $type: 'string' } } }
);

/**
 * placeId is unique PER TENANT, not globally.
 *
 * It used to be `unique: true` on the field itself, which meant the first
 * customer to connect a given Google Business Profile permanently blocked every
 * other customer from connecting it — signup died with a raw
 * "E11000 duplicate key error ... placeId_1". Two different accounts managing
 * the same profile is legitimate (business owner + their agency), so the
 * constraint belongs at the organization level: it still stops one tenant
 * adding the same profile twice.
 *
 * partialFilterExpression (rather than `sparse`) so businesses without a
 * placeId — manual entries — are excluded from the constraint entirely.
 */
BusinessSchema.index(
  { organizationId: 1, placeId: 1 },
  {
    unique: true,
    partialFilterExpression: { placeId: { $type: 'string' } },
    name: 'org_placeId_unique',
  }
);

export default mongoose.models.Business || mongoose.model<IBusiness>('Business', BusinessSchema);