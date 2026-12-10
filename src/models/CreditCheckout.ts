import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * A checkout that uses free-month credit: the customer sets up autopay now and
 * the first charge is pushed back by the credit (Razorpay start_at). In
 * Razorpay terms it is a future-start ("trial") subscription, so it goes
 * through the same rules as the yearly free trial (lib/billing/subscriptionMachine.ts):
 * access starts only on a verified authorization, the first charge must match
 * the frozen amount, and cancelling keeps access until the free end date.
 *
 * Same lifecycle and field names as TrialClaim, so the claim helpers in
 * lib/billing/trialClaims.ts work on it unchanged:
 *   reserved ──authorized──▶ consumed (credit spent)
 *      └─ Razorpay confirms it can never be authorized ──▶ released (credit returned)
 * Unlike TrialClaim there is one document per checkout, not per phone.
 *
 * When the yearly free trial also applies, the TrialClaim drives access and
 * this document only books the credit (kept in step by billingEvents.ts).
 */
export type CreditCheckoutStatus = 'reserved' | 'consumed' | 'released';

export interface ICreditCheckoutOffer {
  /** Months of the yearly free trial included (0 = credit only). */
  trialMonths: number;
  creditMonths: number;
  /** = Razorpay start_at: the free period's end and the first charge. */
  trialEndsAt: Date;
  razorpayPlanId: string;
  amountPaise: number;
  currency: 'INR';
  billingCycle: string;
  policyVersion: number;
  decidedAt: Date;
  razorpayMode?: 'test' | 'live';
  priceSource?: 'standard' | 'custom';
}

export interface ICreditCheckout extends Document {
  status: CreditCheckoutStatus;
  userId: mongoose.Types.ObjectId;
  businessId: mongoose.Types.ObjectId;
  holderBusinessId?: mongoose.Types.ObjectId;
  /** The yearly free trial's claim drives this checkout (this doc only books the credit). */
  withTrialClaim?: boolean;
  /** The ReferralCredit 'used' row holding the months (none when only a running free month is carried over). */
  creditRowId?: mongoose.Types.ObjectId | null;
  creditMonths: number;
  razorpaySubscriptionId?: string;
  reservedAt?: Date;
  reservedUntil?: Date;
  consumedAt?: Date;
  releasedAt?: Date;
  releaseReason?: string;
  needsReview?: boolean;
  offer?: ICreditCheckoutOffer;
  subscriptionEndedAt?: Date;
  history: { at: Date; status: CreditCheckoutStatus; reason: string; businessId?: mongoose.Types.ObjectId; razorpaySubscriptionId?: string }[];
  createdAt: Date;
  updatedAt: Date;
}

const HistorySchema = new Schema(
  {
    at: { type: Date, required: true },
    status: { type: String, enum: ['reserved', 'consumed', 'released'], required: true },
    reason: { type: String, required: true },
    businessId: { type: Schema.Types.ObjectId },
    razorpaySubscriptionId: { type: String },
  },
  { _id: false }
);

const CreditCheckoutSchema = new Schema<ICreditCheckout>(
  {
    status: { type: String, enum: ['reserved', 'consumed', 'released'], required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    holderBusinessId: { type: Schema.Types.ObjectId },
    withTrialClaim: { type: Boolean, default: false },
    creditRowId: { type: Schema.Types.ObjectId, ref: 'ReferralCredit', default: null },
    creditMonths: { type: Number, required: true },
    razorpaySubscriptionId: { type: String },
    reservedAt: { type: Date },
    reservedUntil: { type: Date },
    consumedAt: { type: Date },
    releasedAt: { type: Date },
    releaseReason: { type: String },
    needsReview: { type: Boolean, default: false },
    offer: {
      type: new Schema<ICreditCheckoutOffer>(
        {
          trialMonths: { type: Number, required: true },
          creditMonths: { type: Number, required: true },
          trialEndsAt: { type: Date, required: true },
          razorpayPlanId: { type: String, required: true },
          amountPaise: { type: Number, required: true },
          currency: { type: String, enum: ['INR'], required: true },
          billingCycle: { type: String, required: true },
          policyVersion: { type: Number, required: true },
          decidedAt: { type: Date, required: true },
          razorpayMode: { type: String, enum: ['test', 'live'] },
          priceSource: { type: String, enum: ['standard', 'custom'] },
        },
        { _id: false }
      ),
    },
    subscriptionEndedAt: { type: Date },
    history: { type: [HistorySchema], default: [] },
  },
  { timestamps: true }
);

CreditCheckoutSchema.index({ razorpaySubscriptionId: 1 }, { unique: true, sparse: true });
CreditCheckoutSchema.index({ status: 1, reservedUntil: 1 });
CreditCheckoutSchema.index({ businessId: 1, createdAt: -1 });

const CreditCheckout: Model<ICreditCheckout> =
  (mongoose.models.CreditCheckout as Model<ICreditCheckout>) ||
  mongoose.model<ICreditCheckout>('CreditCheckout', CreditCheckoutSchema);

export default CreditCheckout;
