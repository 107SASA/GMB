import { NextResponse } from 'next/server';
import { getWaPlan, publicWaPlan } from '@/services/wa/billing';

export const dynamic = 'force-dynamic';

/**
 * Public: the WhatsApp Marketing plan for the website's pricing page — name,
 * price, features and whether it is on sale (Superadmin → Billing →
 * WhatsApp plan). Never the Razorpay plan ids.
 */
export async function GET() {
  try {
    const plan = publicWaPlan(await getWaPlan());
    return NextResponse.json({ success: true, plan });
  } catch {
    return NextResponse.json({ success: false, plan: null }, { status: 503 });
  }
}
