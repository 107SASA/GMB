import { NextRequest, NextResponse } from 'next/server';
import { verifySessionToken, type SessionClaims } from '@/lib/session';
import dbConnect from '@/lib/mongodb';
import User from '@/models/User';
import Business from '@/models/Business';
import { isWorkspaceUnlocked } from '@/lib/workspaceAccess';
import { isGbpOnlyPage, showsGbp } from '@/lib/wa/products';
import { isSessionEpochValid } from '@/lib/sessionEpoch';
import { publicUrl } from '@/lib/publicUrl';
import { CHOOSE_WORKSPACE_COOKIE, CHOOSE_WORKSPACE_PATH } from '@/lib/loginWorkspace';
import { VIEW_AS_COOKIE, decodeViewAs } from '@/lib/adminViewAs';
import AdminActionLog from '@/models/AdminActionLog';
import {
  BUSINESS_STAFF_ROLE,
  isOwnerOnlyForStaff,
  isOwnerOnlyPageForStaff,
  isPushTokenPath,
} from '@/lib/businessStaff';

/**
 * Per-workspace subscription gate.
 *
 * Runs on the Node.js runtime (stable as of Next.js 16 — see next.config.ts
 * / package.json "next": "16.2.6") so it can safely query MongoDB via
 * Mongoose, which does not work in the Edge runtime.
 *
 * This is the single, central place that enforces "each workspace (Business)
 * needs its own active subscription before its dashboard is accessible" for
 * every navigation — full page loads, client-side transitions, refresh,
 * back/forward, and direct URL entry all pass through here before any
 * /dashboard/* page renders.
 *
 * Behaviour for the ACTIVE workspace (the one selected via the
 * `activeBusinessId` cookie):
 *  - SUPER_ADMIN                          -> full access (owner is never gated).
 *  - subscriptionStatus === 'active'      -> full access.
 *  - not active, free audit NOT used yet  -> only the audit / billing / upgrade
 *                                            / profile pages; the free GBP audit
 *                                            is the hook. Other pages redirect
 *                                            to /dashboard/audit.
 *  - not active, free audit already used  -> only billing / upgrade / profile;
 *                                            everything else redirects to
 *                                            /dashboard/upgrade to subscribe.
 *
 * Fails OPEN (lets the request through to the per-page auth) when there is no
 * session, no active workspace selected, the workspace can't be found, or on a
 * DB error — so a transient issue never locks the whole dashboard.
 */

const SESSION_COOKIE = 'session';
const ACTIVE_BUSINESS_COOKIE = 'activeBusinessId';

// Post-payment intake: a subscribed workspace must complete the intake once
// before the rest of the dashboard opens. These pages stay reachable meanwhile
// so the user isn't fully trapped.
const INTAKE_PATH = '/dashboard/onboarding/intake';
// The GBP intake never blocks the WhatsApp package, which is bought separately.
const INTAKE_ALLOWED_PREFIXES = [INTAKE_PATH, '/dashboard/profile', '/dashboard/billing', '/dashboard/wa'];

// Only NEW workspaces (created on/after this date) are HARD-gated into the
// intake. Workspaces that existed before are nudged with a notification instead
// (see scripts backfill), so we don't suddenly wall existing paying customers.
const INTAKE_ENFORCED_SINCE = new Date('2026-07-23T00:00:00.000Z');

function isAllowedBeforeIntake(pathname: string): boolean {
  return INTAKE_ALLOWED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

// DIAGNOSTIC ONLY — dev-only CORS so the Expo web preview (localhost:808x,
// a different origin than this server) can call /api/* during local mobile
// testing. Strictly gated on NODE_ENV !== 'production'; never runs deployed.
// Native (Expo Go / built apps) is never subject to browser CORS and does
// not need this — safe to delete once web-preview testing is no longer needed.
function applyDevCors(request: NextRequest, response: NextResponse): NextResponse {
  if (process.env.NODE_ENV === 'production') return response;
  const origin = request.headers.get('origin');
  const isLocalOrigin =
    !!origin && /^http:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+):\d+$/.test(origin);
  if (isLocalOrigin) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('Access-Control-Allow-Credentials', 'true');
    response.headers.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    response.headers.set(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, x-business-id, x-client'
    );
  }
  return response;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * "Login as customer" accountability: every change a SUPER_ADMIN makes inside
 * a customer's workspace (approve a post, send review requests, edit the
 * profile, …) is recorded in AdminActionLog under the admin's name, so it is
 * never mistaken for the customer's own activity. Runs only when the
 * adminViewAs cookie is present, so normal traffic pays nothing.
 * Best-effort — never blocks the request.
 */
async function logAdminViewAsAction(request: NextRequest): Promise<void> {
  const { pathname } = request.nextUrl;
  if (READ_METHODS.has(request.method)) return;
  if (pathname.startsWith('/api/admin/') || pathname.startsWith('/api/auth/')) return;
  const viewAs = decodeViewAs(request.cookies.get(VIEW_AS_COOKIE)?.value);
  if (!viewAs) return;
  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return;
  try {
    const session = await verifySessionToken(token);
    if (!session) return;
    await dbConnect();
    const admin = await User.findById(session.userId).select('role email').lean<{ role?: string; email?: string }>();
    if (admin?.role !== 'SUPER_ADMIN') return;
    await AdminActionLog.create({
      adminUserId: session.userId,
      adminEmail: admin.email,
      action: 'impersonate.action',
      targetBusinessId: viewAs.businessId,
      targetUserId: viewAs.ownerUserId,
      metadata: { method: request.method, path: pathname, businessName: viewAs.businessName },
    });
  } catch (err: any) {
    console.error('[proxy] admin view-as action log failed:', err?.message);
  }
}

/**
 * Business staff (src/lib/businessStaff.ts) may not use owner-only APIs.
 * Only owner-only paths pay for the token check, so normal traffic is
 * untouched. The role is signed into the session token and a staff login's
 * role never changes, so no DB read is needed. Web uses the cookie, the apps
 * the bearer token.
 */
async function staffApiBlock(request: NextRequest): Promise<NextResponse | null> {
  const { pathname } = request.nextUrl;
  const pushToken = isPushTokenPath(pathname);
  if (!pushToken && !isOwnerOnlyForStaff(pathname, request.method)) return null;
  const auth = request.headers.get('authorization');
  const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : request.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const session = await verifySessionToken(token).catch(() => null);
  if (session?.role !== BUSINESS_STAFF_ROLE) return null;
  // A staff phone must never get the owner's push notifications — accept and
  // drop, so the app does not show an error.
  if (pushToken) return NextResponse.json({ success: true, skipped: 'staff' });
  return NextResponse.json(
    { success: false, error: 'Only the business owner can do this.', code: 'OWNER_ONLY' },
    { status: 403 }
  );
}

export default async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname.startsWith('/api/')) {
    if (request.method === 'OPTIONS') {
      return applyDevCors(request, new NextResponse(null, { status: 204 }));
    }
    const blocked = await staffApiBlock(request);
    if (blocked) return applyDevCors(request, blocked);
    if (request.cookies.has(VIEW_AS_COOKIE)) await logAdminViewAsAction(request);
    return applyDevCors(request, NextResponse.next());
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  if (!token) {
    // No session — let the existing per-page auth (DashboardLayout's
    // requireClient() redirect to /login) handle it.
    return NextResponse.next();
  }

  let session: SessionClaims | null = null;
  try {
    session = await verifySessionToken(token);
  } catch {
    return NextResponse.next();
  }
  if (!session) return NextResponse.next();

  try {
    await dbConnect();

    // Which workspace is the user acting on? Read up front (sync, no DB) so
    // the User and Business lookups below can run concurrently instead of
    // sequentially — this gate runs on every /dashboard navigation, so the
    // extra round trip was directly on the critical path of every page
    // transition (e.g. the redirect straight after saving the intake form).
    const businessId = request.cookies.get(ACTIVE_BUSINESS_COOKIE)?.value;

    const [user, business] = await Promise.all([
      User.findById(session.userId)
        .select('role subscriptionPlan sessionEpoch staffOwnerId')
        .lean<{ role?: string; subscriptionPlan?: string; sessionEpoch?: number; staffOwnerId?: unknown }>(),
      businessId
        ? Business.findById(businessId)
            .select('subscriptionStatus freeAuditUsed intakeCompleted createdAt trialEndsAt trialCancelledAt paymentGraceEndsAt paymentAccessHold creditAccessUntil productLines')
            .lean<{ productLines?: string[]; subscriptionStatus?: string; freeAuditUsed?: boolean; intakeCompleted?: boolean; createdAt?: Date; trialEndsAt?: Date; trialCancelledAt?: Date; paymentGraceEndsAt?: Date; paymentAccessHold?: boolean; creditAccessUntil?: Date }>()
        : Promise.resolve(null),
    ]);
    if (!user) return NextResponse.next();

    // Server-side session invalidation — a token whose embedded epoch no
    // longer matches the user's current one has been revoked (password reset,
    // logout-all, …). Bounce to /login and clear the dead cookies. The API
    // guards (requireClient/requireSuperAdmin) enforce the same check for
    // /api/* independently — this is the /dashboard/* half.
    if (!isSessionEpochValid(session.sessionEpoch, user.sessionEpoch)) {
      const res = NextResponse.redirect(publicUrl('/login?error=session_expired', request));
      res.cookies.delete(SESSION_COOKIE);
      res.cookies.delete(ACTIVE_BUSINESS_COOKIE);
      return res;
    }

    // Owner keeps full access to every workspace (incl. their WhatsApp AI).
    // The Business lookup above was still fired in parallel for this case —
    // wasted for a SUPER_ADMIN navigation, but that's rare next to the
    // regular-customer path this optimizes, and it's a single indexed
    // findById, so the cost is negligible.
    if (user.role === 'SUPER_ADMIN') return NextResponse.next();

    // A Content Studio team member has no customer workspace either.
    if (user.role === 'TEAM_MEMBER') {
      return NextResponse.redirect(publicUrl('/studio', request));
    }

    // A Growth Partner has no customer workspace — send them to their own area.
    if (user.role === 'GROWTH_PARTNER') {
      return NextResponse.redirect(publicUrl('/partner', request));
    }

    // Business staff work in the owner's workspaces: owner-only pages are
    // closed, and the legacy unlock below reads the OWNER's plan.
    if (user.role === BUSINESS_STAFF_ROLE) {
      if (isOwnerOnlyPageForStaff(pathname)) {
        return NextResponse.redirect(publicUrl('/dashboard', request));
      }
      const owner = user.staffOwnerId
        ? await User.findById(user.staffOwnerId).select('subscriptionPlan').lean<{ subscriptionPlan?: string }>()
        : null;
      user.subscriptionPlan = owner?.subscriptionPlan;
    }

    // Signed in with 2+ workspaces and hasn't picked one yet — ask first
    // (cookie set at login, cleared by the pick; see lib/loginWorkspace.ts).
    if (request.cookies.has(CHOOSE_WORKSPACE_COOKIE)) {
      return NextResponse.redirect(publicUrl(CHOOSE_WORKSPACE_PATH, request));
    }

    if (!businessId) return NextResponse.next();
    if (!business) return NextResponse.next();

    // WhatsApp-only workspace (WhatsApp Marketing package, no GBP product):
    // GBP pages are not part of what it bought — send it to its inbox.
    if (!showsGbp(business) && isGbpOnlyPage(pathname)) {
      return NextResponse.redirect(publicUrl('/dashboard/wa/inbox', request));
    }

    // Subscribed workspace (or an existing paid user) -> dashboard is open,
    // once the one-time post-payment intake is done. Only NEW workspaces are
    // hard-gated; older ones are nudged via notification instead.
    if (
      isWorkspaceUnlocked({
        subscriptionStatus: business.subscriptionStatus,
        userSubscriptionPlan: user.subscriptionPlan,
        businessCreatedAt: business.createdAt,
        trialEndsAt: business.trialEndsAt,
        trialCancelledAt: business.trialCancelledAt,
        paymentGraceEndsAt: business.paymentGraceEndsAt,
        paymentAccessHold: business.paymentAccessHold, creditAccessUntil: business.creditAccessUntil,
      })
    ) {
      // Shadow accounts (see src/lib/shadowAccount.ts) log back in via
      // phone+WhatsApp OTP (/api/auth/phone-login) — that's their durable
      // credential, so there is no separate email/password "claim" step to
      // gate on here. (Previously this nudged a paid-but-unclaimed shadow
      // account to /dashboard/onboarding/claim; removed now that WhatsApp
      // OTP is the only supported login path.)
      const isNewWorkspace = !!business.createdAt && new Date(business.createdAt) >= INTAKE_ENFORCED_SINCE;
      if (isNewWorkspace && !business.intakeCompleted && !isAllowedBeforeIntake(pathname)) {
        return NextResponse.redirect(publicUrl(INTAKE_PATH, request));
      }
      return NextResponse.next();
    }

    // Unsubscribed workspace: let every dashboard page RENDER (no redirect) so
    // the client-side WorkspaceLockGate can show it blurred with an upgrade
    // overlay — a locked user can see what each tab looks like before paying.
    // Data stays protected server-side: per-module API routes (CRM, Inbox,
    // Reviews, GBP insights, …) still enforce requireModule(), so the blurred
    // view never exposes real gated data.
    return NextResponse.next();
  } catch (err) {
    // DB/auth error — fail open to the existing per-page auth rather than
    // taking the whole dashboard down for every user.
    console.error('[proxy] workspace subscription gate check failed:', err);
    return NextResponse.next();
  }
}

export const config = {
  matcher: ['/dashboard/:path*', '/api/:path*'],
};
