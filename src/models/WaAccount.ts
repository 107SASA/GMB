import mongoose, { Schema, Document } from 'mongoose';

/**
 * WhatsApp Marketing product — one customer workspace's connected WhatsApp
 * number (Meta Cloud API, onboarded through Embedded Signup).
 *
 * Separate from the GrowwMatics platform line (WhatsAppThread / env-configured
 * Meta number) on purpose: every customer has their own WABA, number and
 * token, and nothing here touches the Super Admin inbox.
 *
 * One active account per workspace for now. The webhook finds the account by
 * phoneNumberId (unique), so a number can never belong to two workspaces.
 */
export type WaAccountStatus = 'connected' | 'pending' | 'disconnected' | 'error';

export interface IWaAccount extends Document {
  businessId: mongoose.Types.ObjectId;
  /** Owner of the workspace when it was connected. */
  userId: mongoose.Types.ObjectId;
  wabaId: string;
  phoneNumberId: string;
  displayPhone: string;
  verifiedName: string;
  /** Business integration token from Embedded Signup — encrypted (lib/crypto). */
  accessTokenEnc: string;
  /** Two-step verification PIN we set when registering the number — encrypted. */
  pinEnc?: string;
  /** True when the number also stays on the WhatsApp Business app (Coexistence). */
  coexistence: boolean;
  status: WaAccountStatus;
  statusReason?: string;
  qualityRating?: string;
  messagingLimitTier?: string;
  nameStatus?: string;
  /** Meta's business portfolio id, when Embedded Signup returned it. */
  metaBusinessId?: string;
  connectedAt: Date;
  connectedBy?: mongoose.Types.ObjectId;
  disconnectedAt?: Date;
  lastSyncedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const WaAccountSchema = new Schema<IWaAccount>(
  {
    businessId: { type: Schema.Types.ObjectId, ref: 'Business', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    wabaId: { type: String, required: true, index: true },
    phoneNumberId: { type: String, required: true, unique: true },
    displayPhone: { type: String, default: '' },
    verifiedName: { type: String, default: '' },
    accessTokenEnc: { type: String, required: true, select: false },
    pinEnc: { type: String, select: false },
    coexistence: { type: Boolean, default: false },
    status: { type: String, enum: ['connected', 'pending', 'disconnected', 'error'], default: 'pending' },
    statusReason: { type: String },
    qualityRating: { type: String },
    messagingLimitTier: { type: String },
    nameStatus: { type: String },
    metaBusinessId: { type: String },
    connectedAt: { type: Date, default: Date.now },
    connectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    disconnectedAt: { type: Date },
    lastSyncedAt: { type: Date },
  },
  { timestamps: true }
);

export default mongoose.models.WaAccount || mongoose.model<IWaAccount>('WaAccount', WaAccountSchema);
