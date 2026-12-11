import mongoose, { Schema, Document } from 'mongoose';

/**
 * WhatsApp Marketing product — a bulk send of one approved template to a
 * group of the workspace's contacts (services/wa/campaigns.ts).
 *
 * Recipients are fixed when sending starts (WaCampaignRecipient rows), so a
 * scheduled campaign includes contacts added before its send time. Delivery /
 * read / reply numbers are read from WaMessage + WaContact for the report.
 */
export type WaCampaignStatus = 'scheduled' | 'sending' | 'paused' | 'completed' | 'cancelled' | 'failed';

export interface WaCampaignVariable {
  index: number;
  label: string;
  source: 'contact_name' | 'text';
  /** Fixed text, or the fallback when a contact has no name. */
  text: string;
}

export interface IWaCampaign extends Document {
  businessId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  name: string;
  templateId: mongoose.Types.ObjectId;
  /** Snapshot so the report still reads right if the template is deleted. */
  templateName: string;
  templateTitle: string;
  templateLanguage: string;
  templateCategory: string;
  templateBody: string;
  variables: WaCampaignVariable[];
  audience: { type: 'all' | 'tags'; tags: string[] };
  status: WaCampaignStatus;
  statusReason?: string;
  scheduledAt?: Date;
  startedAt?: Date;
  finishedAt?: Date;
  counts: { total: number; sent: number; failed: number; skipped: number };
  estimatedCostInr?: number;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const WaCampaignSchema = new Schema<IWaCampaign>(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'WaAccount', required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    templateId: { type: Schema.Types.ObjectId, ref: 'WaTemplate', required: true },
    templateName: { type: String, required: true },
    templateTitle: { type: String, default: '' },
    templateLanguage: { type: String, required: true },
    templateCategory: { type: String, default: 'MARKETING' },
    templateBody: { type: String, default: '' },
    variables: [{ _id: false, index: Number, label: String, source: { type: String, enum: ['contact_name', 'text'] }, text: String }],
    audience: {
      type: { type: String, enum: ['all', 'tags'], default: 'all' },
      tags: [{ type: String }],
    },
    status: { type: String, enum: ['scheduled', 'sending', 'paused', 'completed', 'cancelled', 'failed'], default: 'scheduled' },
    statusReason: { type: String },
    scheduledAt: { type: Date },
    startedAt: { type: Date },
    finishedAt: { type: Date },
    counts: {
      total: { type: Number, default: 0 },
      sent: { type: Number, default: 0 },
      failed: { type: Number, default: 0 },
      skipped: { type: Number, default: 0 },
    },
    estimatedCostInr: { type: Number },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

WaCampaignSchema.index({ businessId: 1, createdAt: -1 });
WaCampaignSchema.index({ status: 1, scheduledAt: 1 });

export default mongoose.models.WaCampaign || mongoose.model<IWaCampaign>('WaCampaign', WaCampaignSchema);
