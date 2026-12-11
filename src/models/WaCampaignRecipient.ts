import mongoose, { Schema, Document } from 'mongoose';

/**
 * One contact in one WhatsApp Marketing campaign. queued → sending → sent /
 * failed / skipped. A row is claimed (queued → sending) before its send, so a
 * retried batch never messages the same person twice.
 */
export interface IWaCampaignRecipient extends Document {
  campaignId: mongoose.Types.ObjectId;
  businessId: mongoose.Types.ObjectId;
  contactId: mongoose.Types.ObjectId;
  phone: string;
  name: string;
  status: 'queued' | 'sending' | 'sent' | 'failed' | 'skipped';
  reason?: string;
  wamid?: string;
  messageId?: mongoose.Types.ObjectId;
  sentAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WaCampaignRecipientSchema = new Schema<IWaCampaignRecipient>(
  {
    campaignId: { type: Schema.Types.ObjectId, ref: 'WaCampaign', required: true },
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'WaContact', required: true },
    phone: { type: String, required: true },
    name: { type: String, default: '' },
    status: { type: String, enum: ['queued', 'sending', 'sent', 'failed', 'skipped'], default: 'queued' },
    reason: { type: String },
    wamid: { type: String },
    messageId: { type: Schema.Types.ObjectId, ref: 'WaMessage' },
    sentAt: { type: Date },
  },
  { timestamps: true }
);

WaCampaignRecipientSchema.index({ campaignId: 1, contactId: 1 }, { unique: true });
WaCampaignRecipientSchema.index({ campaignId: 1, status: 1 });
WaCampaignRecipientSchema.index({ businessId: 1 });

export default mongoose.models.WaCampaignRecipient || mongoose.model<IWaCampaignRecipient>('WaCampaignRecipient', WaCampaignRecipientSchema);
