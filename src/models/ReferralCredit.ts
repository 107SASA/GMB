import mongoose, { Schema, Document } from 'mongoose';

/**
 * One line of a business owner's free-month credit history
 * (see src/lib/referralCredits.ts).
 *
 *  - kind 'referral': a business they referred. status 'pending' while it has
 *    only joined; 'earned' (+months) once it makes its first real payment.
 *  - kind 'admin': a super admin added (+) or removed (−) months by hand.
 *  - kind 'used': months spent (−) on a free month for a workspace that is
 *    not paying — Business.creditAccessUntil moved to `accessUntil`.
 *
 * The balance is the sum of `months` over 'earned' rows — never a stored
 * number that can drift. When credits are later used, that is another row.
 */
export interface IReferralCredit extends Document {
  userId: mongoose.Types.ObjectId; // the owner who holds the credit
  kind: 'referral' | 'admin' | 'used';
  status: 'pending' | 'earned' | 'void';
  months: number;
  referredBusinessId?: mongoose.Types.ObjectId | null;
  referredLeadId?: mongoose.Types.ObjectId | null;
  referredName?: string;
  joinedAt?: Date;
  earnedAt?: Date;
  paymentKey?: string | null; // Razorpay payment id that earned it
  invoiceId?: mongoose.Types.ObjectId | null;
  reason?: string; // admin rows
  adminUserId?: mongoose.Types.ObjectId | null;
  adminEmail?: string;
  /** kind 'used': the workspace it opened, until when, and who started it. */
  businessId?: mongoose.Types.ObjectId | null;
  businessName?: string;
  accessUntil?: Date;
  /** owner/admin: opened at once (no autopay). checkout: added to a subscription's free period. auto: a paid plan ended, held credit opened it. */
  startedBy?: 'owner' | 'admin' | 'checkout' | 'auto';
  /** startedBy 'checkout': the subscription whose free period it is (status 'pending' until autopay is confirmed). */
  razorpaySubscriptionId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ReferralCreditSchema = new Schema<IReferralCredit>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    kind: { type: String, enum: ['referral', 'admin', 'used'], required: true },
    status: { type: String, enum: ['pending', 'earned', 'void'], required: true },
    months: { type: Number, required: true },
    referredBusinessId: { type: Schema.Types.ObjectId, ref: 'Business', default: null },
    referredLeadId: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    referredName: { type: String },
    joinedAt: { type: Date },
    earnedAt: { type: Date },
    paymentKey: { type: String, default: null },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'CompanyInvoice', default: null },
    reason: { type: String },
    adminUserId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    adminEmail: { type: String },
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', default: null },
    businessName: { type: String },
    accessUntil: { type: Date },
    startedBy: { type: String, enum: ['owner', 'admin', 'checkout', 'auto'] },
    razorpaySubscriptionId: { type: String },
  },
  { timestamps: true }
);

// A referred business / lead is credited to one referrer only.
ReferralCreditSchema.index(
  { referredBusinessId: 1 },
  { unique: true, partialFilterExpression: { referredBusinessId: { $type: 'objectId' } } }
);
ReferralCreditSchema.index(
  { referredLeadId: 1 },
  { unique: true, partialFilterExpression: { referredLeadId: { $type: 'objectId' } } }
);

export default (mongoose.models.ReferralCredit as mongoose.Model<IReferralCredit>) ||
  mongoose.model<IReferralCredit>('ReferralCredit', ReferralCreditSchema);
