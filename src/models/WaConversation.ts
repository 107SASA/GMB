import mongoose, { Schema, Document } from 'mongoose';

/**
 * WhatsApp Marketing product — one inbox row: a contact's chat on one
 * connected number. Kept current by services/wa/inbox.ts as messages arrive
 * and go out; the messages themselves are WaMessage rows.
 *
 * lastInboundAt drives the 24-hour customer-service window: free text can be
 * sent only within 24h of the contact's last message, otherwise a template.
 */
export interface IWaConversation extends Document {
  businessId: mongoose.Types.ObjectId;
  accountId: mongoose.Types.ObjectId;
  contactId: mongoose.Types.ObjectId;
  /** Copied from the contact so the inbox list needs no join. */
  phone: string;
  name: string;
  lastMessageAt: Date;
  lastMessageText: string;
  lastDirection: 'in' | 'out';
  lastInboundAt?: Date;
  /** Messages from the contact since a team member last opened the chat. */
  unreadCount: number;
  status: 'open' | 'resolved';
  resolvedAt?: Date;
  /** Team member (owner or staff user id) handling the chat. */
  assignedUserId?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const WaConversationSchema = new Schema<IWaConversation>(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'WaAccount', required: true },
    contactId: { type: Schema.Types.ObjectId, ref: 'WaContact', required: true },
    phone: { type: String, required: true },
    name: { type: String, default: '' },
    lastMessageAt: { type: Date, required: true },
    lastMessageText: { type: String, default: '' },
    lastDirection: { type: String, enum: ['in', 'out'], default: 'in' },
    lastInboundAt: { type: Date },
    unreadCount: { type: Number, default: 0 },
    status: { type: String, enum: ['open', 'resolved'], default: 'open' },
    resolvedAt: { type: Date },
    assignedUserId: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

WaConversationSchema.index({ accountId: 1, contactId: 1 }, { unique: true });
WaConversationSchema.index({ businessId: 1, lastMessageAt: -1 });

export default mongoose.models.WaConversation || mongoose.model<IWaConversation>('WaConversation', WaConversationSchema);
