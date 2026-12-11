import mongoose, { Schema, Document } from 'mongoose';

/**
 * WhatsApp Marketing product — a person a workspace talks to on WhatsApp.
 * One row per (workspace, phone). Created when they write in, when the owner
 * imports them, or when a campaign targets them.
 *
 * optIn / optedOutAt drive who campaigns may message: a STOP reply sets
 * optedOutAt and every bulk send skips them.
 */
export interface IWaContact extends Document {
  businessId: mongoose.Types.ObjectId;
  /** E.164 with '+'. */
  phone: string;
  /** Digits only, with country code — Meta's wa_id. The uniqueness key. */
  waId: string;
  name: string;
  /** Name from the person's WhatsApp profile, as Meta reports it. */
  profileName?: string;
  email?: string;
  tags: string[];
  optIn: boolean;
  optInSource?: string;
  optInAt?: Date;
  optedOutAt?: Date;
  source: 'inbound' | 'import' | 'manual' | 'customer';
  /** Link to the workspace's existing Customer record, when there is one. */
  customerId?: mongoose.Types.ObjectId;
  lastInboundAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WaContactSchema = new Schema<IWaContact>(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    phone: { type: String, required: true },
    waId: { type: String, required: true },
    name: { type: String, default: '', trim: true, maxlength: 120 },
    profileName: { type: String },
    email: { type: String },
    tags: [{ type: String, trim: true, maxlength: 40 }],
    optIn: { type: Boolean, default: false },
    optInSource: { type: String },
    optInAt: { type: Date },
    optedOutAt: { type: Date },
    source: { type: String, enum: ['inbound', 'import', 'manual', 'customer'], default: 'inbound' },
    customerId: { type: Schema.Types.ObjectId, ref: 'Customer' },
    lastInboundAt: { type: Date },
  },
  { timestamps: true }
);

WaContactSchema.index({ businessId: 1, waId: 1 }, { unique: true });
WaContactSchema.index({ businessId: 1, tags: 1 });

export default mongoose.models.WaContact || mongoose.model<IWaContact>('WaContact', WaContactSchema);
