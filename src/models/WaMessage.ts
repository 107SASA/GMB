import mongoose, { Schema, Document } from 'mongoose';

/**
 * WhatsApp Marketing product — one message in a customer workspace's chat.
 *
 * sender:
 *  - 'contact'   the person wrote to the business
 *  - 'team'      sent from our inbox by the owner or a staff member
 *  - 'phone_app' sent from the WhatsApp Business app on the owner's phone
 *                (Coexistence numbers — Meta echoes these to us)
 *  - 'campaign'  a bulk campaign send
 *  - 'bot'       an automated reply
 *
 * wamid is Meta's message id — unique, so a redelivered webhook never
 * stores the same message twice.
 */
export type WaMessageStatus = 'queued' | 'sent' | 'delivered' | 'read' | 'failed';

export interface IWaMessage extends Document {
  businessId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  conversationId: mongoose.Types.ObjectId;
  contactId: mongoose.Types.ObjectId;
  direction: 'in' | 'out';
  sender: 'contact' | 'team' | 'phone_app' | 'campaign' | 'bot';
  /** text | image | video | audio | document | sticker | location | template | interactive | ... */
  type: string;
  text: string;
  /** Meta media id for an inbound attachment (downloaded on demand later). */
  mediaId?: string;
  mediaMime?: string;
  templateName?: string;
  wamid?: string;
  status?: WaMessageStatus;
  errorCode?: number;
  errorMessage?: string;
  sentByUserId?: mongoose.Types.ObjectId;
  /** Client-generated key so a double-clicked Send is stored once. */
  clientKey?: string;
  campaignId?: mongoose.Types.ObjectId;
  at: Date;
  deliveredAt?: Date;
  readAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WaMessageSchema = new Schema<IWaMessage>(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'WaAccount', required: true },
    conversationId: { type: Schema.Types.ObjectId, ref: 'WaConversation', required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'WaContact', required: true },
    direction: { type: String, enum: ['in', 'out'], required: true },
    sender: { type: String, enum: ['contact', 'team', 'phone_app', 'campaign', 'bot'], required: true },
    type: { type: String, default: 'text' },
    text: { type: String, default: '' },
    mediaId: { type: String },
    mediaMime: { type: String },
    templateName: { type: String },
    wamid: { type: String },
    status: { type: String, enum: ['queued', 'sent', 'delivered', 'read', 'failed'] },
    errorCode: { type: Number },
    errorMessage: { type: String },
    sentByUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    clientKey: { type: String },
    campaignId: { type: Schema.Types.ObjectId },
    at: { type: Date, required: true, default: Date.now },
    deliveredAt: { type: Date },
    readAt: { type: Date },
  },
  { timestamps: true }
);

WaMessageSchema.index({ conversationId: 1, at: 1 });
WaMessageSchema.index({ wamid: 1 }, { unique: true, partialFilterExpression: { wamid: { $type: 'string' } } });
WaMessageSchema.index(
  { conversationId: 1, clientKey: 1 },
  { unique: true, partialFilterExpression: { clientKey: { $type: 'string' } } }
);

export default mongoose.models.WaMessage || mongoose.model<IWaMessage>('WaMessage', WaMessageSchema);
