/**
 * WhatsApp Marketing product lines: which tabs a workspace shows and when the
 * WhatsApp package is usable. Pure rules — no database.
 * Run: node --experimental-strip-types --test tests/integration/wa-products.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  workspaceProducts,
  showsGbp,
  showsWhatsApp,
  whatsappAccessActive,
  isGbpOnlyPage,
  isWhatsAppPage,
} from '../../src/lib/wa/products.ts';

const now = new Date('2026-12-15T10:00:00Z');

test('a workspace from before the launch (no productLines) is GBP only', () => {
  assert.deepEqual(workspaceProducts({}), ['gbp']);
  assert.deepEqual(workspaceProducts({ productLines: [] }), ['gbp']);
  assert.equal(showsWhatsApp({}), false);
});

test('WhatsApp-only and both', () => {
  assert.equal(showsGbp({ productLines: ['whatsapp'] }), false);
  assert.equal(showsWhatsApp({ productLines: ['whatsapp'] }), true);
  assert.deepEqual(workspaceProducts({ productLines: ['gbp', 'whatsapp', 'gbp'] }), ['gbp', 'whatsapp']);
  assert.deepEqual(workspaceProducts({ productLines: ['junk'] }), ['gbp']);
});

test('WhatsApp access needs trial/active and an unexpired end date — never the GBP plan', () => {
  assert.equal(whatsappAccessActive({}, now), false);
  assert.equal(whatsappAccessActive({ whatsappProduct: { status: 'none' } }, now), false);
  assert.equal(whatsappAccessActive({ whatsappProduct: { status: 'active' } }, now), true);
  assert.equal(whatsappAccessActive({ whatsappProduct: { status: 'trial', accessUntil: '2026-12-20T00:00:00Z' } }, now), true);
  assert.equal(whatsappAccessActive({ whatsappProduct: { status: 'trial', accessUntil: '2026-12-01T00:00:00Z' } }, now), false);
  assert.equal(whatsappAccessActive({ whatsappProduct: { status: 'past_due' } }, now), false);
  assert.equal(whatsappAccessActive({ whatsappProduct: { status: 'cancelled' } }, now), false);
});

test('pages a WhatsApp-only workspace is sent away from', () => {
  assert.equal(isWhatsAppPage('/dashboard/wa/inbox'), true);
  assert.equal(isWhatsAppPage('/dashboard/whatsapp'), false); // the super admin agent page, not the product
  assert.equal(isGbpOnlyPage('/dashboard'), true);
  assert.equal(isGbpOnlyPage('/dashboard/reviews'), true);
  assert.equal(isGbpOnlyPage('/dashboard/billing'), true);
  assert.equal(isGbpOnlyPage('/dashboard/wa'), false);
  assert.equal(isGbpOnlyPage('/dashboard/wa/number'), false);
  assert.equal(isGbpOnlyPage('/dashboard/settings'), false);
  assert.equal(isGbpOnlyPage('/dashboard/profile'), false);
  assert.equal(isGbpOnlyPage('/admin'), false);
});

test('a WhatsApp-only workspace shows the GBP tabs as soon as GBP is paid by any route', () => {
  assert.deepEqual(workspaceProducts({ productLines: ['whatsapp'] }), ['whatsapp']);
  assert.deepEqual(workspaceProducts({ productLines: ['whatsapp'], subscriptionStatus: 'trialing' }), ['whatsapp']);
  assert.deepEqual(workspaceProducts({ productLines: ['whatsapp'], subscriptionStatus: 'active' }).sort(), ['gbp', 'whatsapp']);
  assert.deepEqual(workspaceProducts({ productLines: ['whatsapp'], subscriptionStatus: 'canceled' }), ['whatsapp']);
  const credit = new Date(Date.now() + 86400_000);
  assert.ok(showsGbp({ productLines: ['whatsapp'], creditAccessUntil: credit }));
});

test('the add-Google page stays open to a WhatsApp-only workspace', () => {
  assert.equal(isGbpOnlyPage('/dashboard/add-google'), false);
  assert.equal(isGbpOnlyPage('/dashboard/crm'), false);
  assert.equal(isGbpOnlyPage('/dashboard/crm/growth-report'), false);
  assert.equal(isGbpOnlyPage('/dashboard/audit'), true);
});
