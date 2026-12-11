import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * The WhatsApp Marketing package's plan — one document (key 'whatsapp'),
 * edited by the super admin: a monthly price and an optional yearly price. Separate from BillingPlan (the GBP
 * plan): the two products are sold and billed independently.
 *
 * Razorpay plan amounts can't change, so razorpayPlanPriceInr / Mode (and the
 * yearly equivalents) record which price and key mode each stored Razorpay
 * plan was created for; any mismatch creates a fresh Razorpay plan at checkout.
 *
 * Meta's per-message charges are NOT part of this price: customers pay Meta
 * directly with their own card until the wallet exists.
 */
export interface IWaPlan extends Document {
  key: 'whatsapp';
  displayName: string;
  description: string;
  /** Monthly price in rupees, the amount Razorpay charges. */
  priceInr: number;
  /** Yearly price in rupees. Unset / null = no yearly option. */
  yearlyPriceInr?: number | null;
  features: string[];
  /** Customers can buy it only when true. */
  enabled: boolean;
  razorpayPlanId?: string;
  razorpayPlanPriceInr?: number;
  razorpayPlanMode?: 'test' | 'live';
  razorpayYearlyPlanId?: string;
  razorpayYearlyPlanPriceInr?: number;
  razorpayYearlyPlanMode?: 'test' | 'live';
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

const WaPlanSchema = new Schema<IWaPlan>(
  {
    key: { type: String, required: true, unique: true, default: 'whatsapp' },
    displayName: { type: String, required: true, maxlength: 80 },
    description: { type: String, default: '', maxlength: 300 },
    priceInr: { type: Number, required: true, min: 1 },
    yearlyPriceInr: { type: Number, min: 1, default: null },
    features: { type: [String], default: [] },
    enabled: { type: Boolean, default: false },
    razorpayPlanId: { type: String },
    razorpayPlanPriceInr: { type: Number },
    razorpayPlanMode: { type: String, enum: ['test', 'live'] },
    razorpayYearlyPlanId: { type: String },
    razorpayYearlyPlanPriceInr: { type: Number },
    razorpayYearlyPlanMode: { type: String, enum: ['test', 'live'] },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

const WaPlan: Model<IWaPlan> = mongoose.models.WaPlan || mongoose.model<IWaPlan>('WaPlan', WaPlanSchema);

export default WaPlan;
