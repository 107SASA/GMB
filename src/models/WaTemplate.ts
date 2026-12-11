import mongoose, { Schema, Document } from 'mongoose';

/**
 * WhatsApp Marketing product — a message template the workspace created from
 * our dashboard and submitted to Meta for approval (services/wa/templates.ts).
 *
 * The owner writes variables as friendly labels — "Hi {{Customer name}}" —
 * kept in bodyDisplay; Meta gets the positional form ("Hi {{1}}") in body,
 * and variables[] maps each position back to its label and example.
 *
 * status follows Meta: PENDING → APPROVED / REJECTED, later PAUSED or
 * DISABLED if quality drops. Updated by the template webhook and by sync.
 */
export type WaTemplateStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'PAUSED' | 'DISABLED' | 'IN_APPEAL' | 'DELETED' | 'ERROR';
export type WaTemplateCategory = 'MARKETING' | 'UTILITY';

export interface WaTemplateVariable {
  index: number;
  label: string;
  example: string;
}

export interface WaTemplateButton {
  type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER';
  text: string;
  url?: string;
  phone?: string;
}

export interface IWaTemplate extends Document {
  businessId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  wabaId: string;
  /** Friendly title the owner sees. */
  title: string;
  /** Meta's template name: lowercase, digits and underscores. Unique per WABA + language. */
  name: string;
  language: string;
  category: WaTemplateCategory;
  headerText?: string;
  bodyDisplay: string;
  body: string;
  variables: WaTemplateVariable[];
  footerText?: string;
  buttons: WaTemplateButton[];
  metaTemplateId?: string;
  status: WaTemplateStatus;
  rejectedReason?: string;
  submittedAt?: Date;
  statusUpdatedAt?: Date;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const WaTemplateSchema = new Schema<IWaTemplate>(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'WaAccount', required: true },
    wabaId: { type: String, required: true },
    title: { type: String, required: true, trim: true, maxlength: 80 },
    name: { type: String, required: true },
    language: { type: String, required: true, default: 'en' },
    category: { type: String, enum: ['MARKETING', 'UTILITY'], required: true },
    headerText: { type: String, maxlength: 60 },
    bodyDisplay: { type: String, required: true, maxlength: 2000 },
    body: { type: String, required: true, maxlength: 1024 },
    variables: [{ _id: false, index: Number, label: String, example: String }],
    footerText: { type: String, maxlength: 60 },
    buttons: [{ _id: false, type: { type: String, enum: ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'] }, text: String, url: String, phone: String }],
    metaTemplateId: { type: String },
    status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'DELETED', 'ERROR'], default: 'PENDING' },
    rejectedReason: { type: String },
    submittedAt: { type: Date },
    statusUpdatedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

WaTemplateSchema.index({ businessId: 1, createdAt: -1 });
WaTemplateSchema.index({ metaTemplateId: 1 }, { sparse: true });
WaTemplateSchema.index({ wabaId: 1, name: 1, language: 1 }, { unique: true });

export default mongoose.models.WaTemplate || mongoose.model<IWaTemplate>('WaTemplate', WaTemplateSchema);
