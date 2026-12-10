import mongoose, { Schema, Document } from 'mongoose';

export interface INotificationPreferences {
  newLeadWhatsApp: boolean;
  newLeadEmail: boolean;
  newReviewEmail: boolean;
  criticalReviewWhatsApp: boolean;
  weeklyDigestEmail: boolean;
  campaignCompletedEmail: boolean;
  schedulerLowBufferEmail: boolean;

  // WhatsApp notification channel for platform activity on the owner's
  // workspace — read by services/ownerNotify.ts. `whatsAppNotificationsEnabled`
  // is the master switch; `dailyDigestWhatsApp` additionally gates every
  // digest-mode event (posts/photos/review-replies). The two older keys above
  // (newLeadWhatsApp, criticalReviewWhatsApp) existed before but nothing read
  // them until now — they are the per-event toggles for those two events.
  whatsAppNotificationsEnabled: boolean;
  dailyDigestWhatsApp: boolean;
  demoBookingWhatsApp: boolean;
  billingWhatsApp: boolean;
  postPublishedWhatsApp: boolean;
  reviewReplyWhatsApp: boolean;
  reportReadyWhatsApp: boolean;
  /** Weekly monitoring summary over WhatsApp — only sent when the week has something new or actionable. */
  weeklyUpdateWhatsApp: boolean;
  /** Send the weekly summary every week even when nothing changed (explicit opt-in). */
  weeklyReportAlwaysWhatsApp: boolean;
  /** Google performance numbers (views, calls, clicks, directions) every 15 days. */
  performanceDigestWhatsApp: boolean;
}

export type TeamPermission = 'blog' | 'cms';
export const TEAM_PERMISSIONS: TeamPermission[] = ['blog', 'cms'];

export interface IUser extends Document {
  fullName: string;
  email: string;
  phone: string;
  passwordHash?: string;
  /** GROWTH_PARTNER: a Growth Partner login (see models/GrowthPartner.ts) — never a customer workspace. */
  role: 'SUPER_ADMIN' | 'CLIENT' | 'GROWTH_PARTNER' | 'TEAM_MEMBER' | 'BUSINESS_STAFF';
  /**
   * BUSINESS_STAFF only: the business owner (a CLIENT user) who added this
   * staff login. Staff sign in with their own phone + WhatsApp OTP and work
   * inside the owner's workspaces as the owner — see src/lib/businessStaff.ts.
   */
  staffOwnerId?: mongoose.Types.ObjectId;
  /** Business owner's Refer & Earn code, e.g. GM-7K2QXA (src/lib/referralCredits.ts). Set on first use. */
  referralCode?: string;
  /**
   * TEAM_MEMBER only: which Content Studio areas (/studio) this person may use.
   * 'blog' = write/edit blog posts, 'cms' = edit website page SEO and FAQs.
   * A team member never reaches /admin, the customer dashboard or any
   * customer data — every change they make waits for Super Admin approval.
   */
  teamPermissions?: TeamPermission[];
  companyName?: string;

  // Verification states
  isEmailVerified: boolean;
  // Signup identity verification for phone/WhatsApp-OTP-only accounts — see
  // POST /api/onboarding and /api/auth/verify-phone-otp. isEmailVerified stays
  // false for these accounts (never gates anything for them); this is the
  // real gate instead.
  isPhoneVerified?: boolean;
  onboardingCompleted: boolean;

  // Platform context
  organizationId?: mongoose.Types.ObjectId;
  activeBusinessId?: mongoose.Types.ObjectId;
  subscriptionPlan?: string;

  // OTP Fields (Hashed values)
  emailOtpHash?: string;
  emailOtpExpiry?: Date;
  passwordResetOtp?: string;
  passwordResetExpiry?: Date;
  passwordResetAttempts?: number;
  passwordResetLastSentAt?: Date;
  passwordResetTokenHash?: string;
  passwordResetTokenExpiry?: Date;
  failedOtpAttempts: number;
  emailVerifiedAt?: Date;
  phoneVerifiedAt?: Date;
  /** How the phone was proven: signup/login WhatsApp code, or a signature-verified inbound WhatsApp message. */
  phoneVerifiedVia?: 'whatsapp_otp' | 'whatsapp_inbound';

  // Phone + OTP login (WhatsApp-delivered) — separate from the email-based
  // OTP fields above since a user can attempt both flows independently.
  phoneOtpHash?: string;
  phoneOtpExpiry?: Date;

  // Security fields
  failedLoginAttempts: number;
  accountLockedUntil?: Date;
  lastLoginAt?: Date;
  /** Last time the owner used the dashboard or app (throttled, see src/lib/auth.ts). Never touched by admin "login as". */
  lastSeenAt?: Date;
  lastSeenClient?: 'web' | 'mobile';

  // Server-side session invalidation ("session epoch"). Every issued session
  // JWT / mobile bearer token embeds the value this field held at sign-in
  // time; requireClient()/requireSuperAdmin()/proxy.ts reject any token whose
  // embedded value doesn't match the current one. Bumped to Date.now() by
  // invalidateUserSessions() on: password reset, "log out everywhere"
  // (POST /api/auth/logout?scope=all), and any future role change /
  // account-security event. 0 (or missing, on pre-migration docs) is the
  // bootstrap value — tokens issued before this feature carry no epoch and
  // are treated as 0, so they stay valid until the FIRST invalidation.
  sessionEpoch?: number;
  /** Super admin authenticator app (TOTP) — secrets AES-GCM encrypted (lib/crypto.ts). */
  adminTotpSecretEnc?: string;
  adminTotpPendingSecretEnc?: string;
  adminTotpEnabledAt?: Date;
  /** Last accepted 30-second step, so a code can't be replayed. */
  adminTotpLastStep?: number;
  /** SHA-256 hashes of unused one-time recovery codes. */
  adminRecoveryCodeHashes?: string[];

  businessIds: mongoose.Types.ObjectId[];

  // Expo push tokens for the mobile app (one per device/install)
  pushTokens: string[];

  notificationPreferences?: INotificationPreferences;

  // Dashboard product tour (see components/tour/) — set the moment the user
  // finishes the last step OR explicitly skips it, whichever comes first.
  // Missing/undefined means "hasn't seen it yet, show it" — matches the
  // freemiumAuditGate pattern below of pre-existing accounts just not having
  // the field rather than needing a backfill.
  productTourCompletedAt?: Date;

  // Soft delete
  isDeleted?: boolean;
  deletedAt?: Date;
  /** Set by accountHardPurgeCron when the account's personal data was permanently
   *  erased (the document is then an anonymous tombstone). */
  purgedAt?: Date;

  // ADDITIVE — shadow accounts (see src/lib/shadowAccount.ts). Created
  // automatically, passwordless and unverified, the instant a phone-only
  // visitor gets a free report (e.g. /free-report) so the existing
  // audit/billing/dashboard stack (which all assume a real logged-in User)
  // works unmodified. Missing/false on every pre-existing account.
  isShadowAccount?: boolean;
  shadowSource?: string;
  claimedAt?: Date;
  // ADDITIVE — set when the shadow-account owner explicitly dismisses the
  // claim (set email/password) prompt. Phone+OTP login (added after the
  // claim gate existed) is already a durable way back into the account, so
  // this lets proxy.ts stop hard-blocking the dashboard behind claiming once
  // the user has said "not now" — see proxy.ts's needsClaim.
  claimSkipped?: boolean;

  // Freemium onboarding gate — ONLY ever set for brand-new signups (see
  // /api/onboarding). Existing accounts never get this field, and the
  // Subscription/module gating and page-level restriction treat a missing
  // freemiumAuditGate as "full access", so pre-existing users are
  // completely unaffected by this feature.
  freemiumAuditGate?: {
    active: boolean;       // true until the user upgrades to a paid plan
    auditUsed: boolean;    // true once their single free audit report has completed
    auditId?: mongoose.Types.ObjectId; // the one audit they were allowed to generate
  };

  createdAt: Date;
  updatedAt: Date;
}

const NotificationPreferencesSchema = new Schema(
  {
    newLeadWhatsApp: { type: Boolean, default: true },
    newLeadEmail: { type: Boolean, default: true },
    newReviewEmail: { type: Boolean, default: true },
    criticalReviewWhatsApp: { type: Boolean, default: true },
    weeklyDigestEmail: { type: Boolean, default: true },
    campaignCompletedEmail: { type: Boolean, default: true },
    schedulerLowBufferEmail: { type: Boolean, default: true },

    // WhatsApp channel for platform activity (see INotificationPreferences).
    whatsAppNotificationsEnabled: { type: Boolean, default: true },
    dailyDigestWhatsApp: { type: Boolean, default: true },
    demoBookingWhatsApp: { type: Boolean, default: true },
    billingWhatsApp: { type: Boolean, default: true },
    postPublishedWhatsApp: { type: Boolean, default: true },
    reviewReplyWhatsApp: { type: Boolean, default: true },
    reportReadyWhatsApp: { type: Boolean, default: true },
    weeklyUpdateWhatsApp: { type: Boolean, default: true },
    weeklyReportAlwaysWhatsApp: { type: Boolean, default: false },
    performanceDigestWhatsApp: { type: Boolean, default: true },
  },
  { _id: false }
);

const UserSchema: Schema = new Schema(
  {
    fullName: { type: String, required: true },
    // Unique per role, not globally — see the compound indexes below.
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
      trim: true,
    },
    passwordHash: { type: String },

    role: {
      type: String,
      enum: ['SUPER_ADMIN', 'CLIENT', 'GROWTH_PARTNER', 'TEAM_MEMBER', 'BUSINESS_STAFF'],
      default: 'CLIENT',
    },
    staffOwnerId: { type: Schema.Types.ObjectId, ref: 'User', index: true },
    referralCode: { type: String, index: { unique: true, sparse: true } },
    teamPermissions: { type: [String], enum: ['blog', 'cms'], default: undefined },
    companyName: { type: String },

    isEmailVerified: { type: Boolean, default: false },
    isPhoneVerified: { type: Boolean, default: false },
    onboardingCompleted: { type: Boolean, default: false },

    // Platform context
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization' },
    activeBusinessId: { type: Schema.Types.ObjectId, ref: 'Business' },
    subscriptionPlan: { type: String, default: 'Free' },

    // OTPs (Stored as hashed values)
    emailOtpHash: { type: String },
    emailOtpExpiry: { type: Date },
    passwordResetOtp: { type: String },
    passwordResetExpiry: { type: Date },
    passwordResetAttempts: { type: Number, default: 0 },
    passwordResetLastSentAt: { type: Date },
    passwordResetTokenHash: { type: String },
    passwordResetTokenExpiry: { type: Date },
    phoneOtpHash: { type: String },
    phoneOtpExpiry: { type: Date },

    // Verification timestamps and rate limiting
    failedOtpAttempts: { type: Number, default: 0 },
    emailVerifiedAt: { type: Date },
    phoneVerifiedAt: { type: Date },
    phoneVerifiedVia: { type: String, enum: ['whatsapp_otp', 'whatsapp_inbound'] },

    // Security
    failedLoginAttempts: { type: Number, default: 0 },
    accountLockedUntil: { type: Date },
    lastLoginAt: { type: Date },
    lastSeenAt: { type: Date },
    lastSeenClient: { type: String, enum: ['web', 'mobile'] },
    // Session-invalidation epoch — see INotificationPreferences-adjacent note
    // in IUser above and src/lib/sessionInvalidation.ts. Default 0 = "never
    // invalidated"; every issued token carries the value at sign-in.
    sessionEpoch: { type: Number, default: 0 },
    adminTotpSecretEnc: { type: String, select: false },
    adminTotpPendingSecretEnc: { type: String, select: false },
    adminTotpEnabledAt: { type: Date },
    adminTotpLastStep: { type: Number },
    adminRecoveryCodeHashes: { type: [String], select: false, default: undefined },

    businessIds: [{ type: Schema.Types.ObjectId, ref: 'Business' }],

    pushTokens: [{ type: String }],

    notificationPreferences: { type: NotificationPreferencesSchema, default: () => ({}) },

    productTourCompletedAt: { type: Date },

    // Soft delete
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
    purgedAt: { type: Date },

    // ADDITIVE — see isShadowAccount in IUser above.
    isShadowAccount: { type: Boolean, default: false },
    shadowSource: { type: String },
    claimedAt: { type: Date },
    claimSkipped: { type: Boolean, default: false },

    // Freemium onboarding gate — see IUser.freemiumAuditGate above.
    // No top-level default on purpose: only /api/onboarding sets this,
    // explicitly, for brand-new accounts. Existing documents in the
    // database simply won't have this key, and every read site treats
    // "no freemiumAuditGate" as full, unrestricted access.
    freemiumAuditGate: {
      active:    { type: Boolean, default: false },
      auditUsed: { type: Boolean, default: false },
      auditId:   { type: Schema.Types.ObjectId, ref: 'Audit' },
    },
  },
  { timestamps: true }
);

/**
 * Email and phone are unique PER ROLE, not across the whole platform: one
 * person can have a customer account, a Growth Partner account and a staff
 * account on the same email / mobile number (see src/lib/accountArea.ts).
 * These replace the old global `email_1` / `phone_1` unique indexes — after
 * deploying, run `npx tsx scripts/sync-indexes.ts --apply` so production
 * drops the old ones and builds these (autoIndex is off in production).
 * Both still start with email / phone, so lookups by those alone stay indexed.
 */
UserSchema.index({ email: 1, role: 1 }, { unique: true, name: 'email_role_unique' });
UserSchema.index({ phone: 1, role: 1 }, { unique: true, name: 'phone_role_unique' });

export default mongoose.models.User || mongoose.model<IUser>('User', UserSchema);
