import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * The WhatsApp Marketing package's monthly plan — one document (key
 * 'whatsapp'), edited by the super admin. Separate from BillingPlan (the GBP
 * plan): the two products are sold and billed independently.
 *
 * Razorpay plan amounts can't change, so razorpayPlanPriceInr / Mode record
 * which price and key mode the stored razorpayPlanId was created for; any
 * mismatch creates a fresh Razorpay plan at checkout.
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
  features: string[];
  /** Customers can buy it only when true. */
  enabled: boolean;
  razorpayPlanId?: string;
  razorpayPlanPriceInr?: number;
  razorpayPlanMode?: 'test' | 'live';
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
    features: { type: [String], default: [] },
    enabled: { type: Boolean, default: false },
    razorpayPlanId: { type: String },
    razorpayPlanPriceInr: { type: Number },
    razorpayPlanMode: { type: String, enum: ['test', 'live'] },
    updatedBy: { type: String, default: '' },
  },
  { timestamps: true }
);

const WaPlan: Model<IWaPlan> = mongoose.models.WaPlan || mongoose.model<IWaPlan>('WaPlan', WaPlanSchema);

export default WaPlan;
