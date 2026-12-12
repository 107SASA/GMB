/**
 * Super admin → Generate Free Report: no OTP, but only for super admins, and
 * the "send on WhatsApp?" choice is honoured by every WhatsApp sender.
 * Run: node --experimental-strip-types --test tests/integration/admin-free-report.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

test('the API is super-admin only and requires an explicit WhatsApp choice', () => {
  const src = read('src/app/api/admin/free-report/route.ts');
  for (const method of ['GET', 'POST']) {
    const start = src.indexOf(`export async function ${method}`);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    assert.match(body, /await requireSuperAdmin\(\)[\s\S]*if \(!auth\.ok\) return auth\.response/, `${method} must check super admin first`);
  }
  assert.match(src, /typeof body\.sendWhatsApp !== 'boolean'/);
});

test('the send-later API is super-admin only and always sends', () => {
  const src = read('src/app/api/admin/free-report/send/route.ts');
  assert.match(src, /await requireSuperAdmin\(\)[\s\S]*if \(!auth\.ok\) return auth\.response[\s\S]*addOwnerAndMaybeSend\(/);
  assert.match(src, /send: true/);
});

test('generating never logs the admin in as the owner', () => {
  const src = read('src/services/admin/adminFreeReport.ts').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  // provisionShadowAccount creates a session + cookie for the caller.
  assert.doesNotMatch(src, /provisionShadowAccount|createSession|cookies\(\)/);
});

test('no number is needed to generate; sending needs one', () => {
  const src = read('src/services/admin/adminFreeReport.ts');
  assert.match(src, /if \(input\.sendWhatsApp && !phone\) return \{ ok: false/);
  assert.match(src, /if \(phone\) \{/);
});

test('the choice is stamped before the report starts; the phone is never marked verified', () => {
  const src = read('src/services/admin/adminFreeReport.ts');
  const stamp = src.indexOf("adminFreeReport: { createdBy");
  assert.ok(stamp > 0 && stamp < src.indexOf('startOrReuseFreeReport('), 'stamp sendWhatsApp before the audit can finish');
  // No OTP proved the number, so it must not be recorded as verified.
  assert.doesNotMatch(src, /markPhoneVerified/);
  // Real / paid accounts are left alone.
  assert.match(src, /account\.user && account\.established/);
});

test('both WhatsApp senders skip a report the admin chose not to send', () => {
  const src = read('src/services/inngest/functions.ts');
  const guards = src.match(/adminFreeReport\?\.sendWhatsApp === false && \(!business\.adminFreeReport\.auditId \|\| business\.adminFreeReport\.auditId === String\(audit\._id\)\)/g) || [];
  assert.equal(guards.length, 2, 'report-ready and the sales nurture must both check the admin choice');
});

test('the admin page asks for the number only when sending', () => {
  const src = read('src/components/admin/AdminFreeReport.tsx');
  assert.match(src, /Send it to the owner on WhatsApp\?/);
  assert.match(src, /if \(sendWhatsApp && !phone\.trim\(\)\) return setError/);
  assert.match(src, /\/api\/admin\/free-report\/send/);
});
