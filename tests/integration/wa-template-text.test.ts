/**
 * WhatsApp template text rules: friendly {{labels}} → Meta's {{1}}, the checks
 * that catch Meta rejections before submitting, and the cost estimate.
 * Run: node --experimental-strip-types --test tests/integration/wa-template-text.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toMetaBody,
  fillTemplate,
  templateProblems,
  metaTemplateComponents,
  templateNameFrom,
  estimateCostInr,
  TEMPLATE_STARTERS,
  type TemplateInput,
} from '../../src/lib/wa/templateText.ts';

const base: TemplateInput = {
  title: 'Diwali offer',
  category: 'MARKETING',
  language: 'en',
  bodyDisplay: 'Hi {{Customer name}}, enjoy {{Offer}} this Diwali at our store. See you soon!',
  buttons: [],
  examples: { 'Customer name': 'Rahul', Offer: '20% off' },
};

test('friendly labels become numbered variables; the same label keeps its number', () => {
  const r = toMetaBody('Hi {{Customer name}}, {{Offer}} for you, {{ customer name }}!');
  assert.equal(r.body, 'Hi {{1}}, {{2}} for you, {{1}}!');
  assert.deepEqual(r.variables, [{ index: 1, label: 'Customer name' }, { index: 2, label: 'Offer' }]);
  assert.equal(fillTemplate('Hi {{Customer name}}', { 'Customer name': 'Asha' }), 'Hi Asha');
});

test('a well-formed template has no problems and builds Meta components with examples', () => {
  assert.deepEqual(templateProblems(base), []);
  const comps = metaTemplateComponents({ ...base, footerText: 'Reply STOP to stop offers', buttons: [{ type: 'QUICK_REPLY', text: 'Stop promotions' }] });
  const body: any = comps.find((c: any) => c.type === 'BODY');
  assert.equal(body.text, 'Hi {{1}}, enjoy {{2}} this Diwali at our store. See you soon!');
  assert.deepEqual(body.example, { body_text: [['Rahul', '20% off']] });
  assert.ok(comps.some((c: any) => c.type === 'FOOTER'));
  assert.ok(comps.some((c: any) => c.type === 'BUTTONS'));
});

test('catches what Meta rejects', () => {
  const p = (patch: Partial<TemplateInput>) => templateProblems({ ...base, ...patch });
  assert.ok(p({ bodyDisplay: '{{Customer name}}, enjoy our offer this week at the store' }).some((x) => /start or end/.test(x)));
  assert.ok(p({ bodyDisplay: 'Hello there, your offer is {{Offer}}' }).some((x) => /start or end/.test(x)));
  assert.ok(p({ bodyDisplay: 'Hi {{Customer name}} {{Offer}} is waiting for you at our store today' }).some((x) => /next to each other/.test(x)));
  assert.ok(p({ examples: { 'Customer name': 'Rahul' } }).some((x) => /example for \{\{Offer\}\}/.test(x)));
  assert.ok(p({ headerText: 'Hi {{Customer name}}' }).some((x) => /heading cannot/.test(x)));
  assert.ok(p({ buttons: [{ type: 'URL', text: 'Visit', url: 'not a link' }] }).some((x) => /full link/.test(x)));
  assert.ok(p({ buttons: [{ type: 'QUICK_REPLY', text: 'a'.repeat(30) }] }).some((x) => /too long/.test(x)));
  assert.ok(p({ title: '' }).some((x) => /name/.test(x)));
});

test('every starter template passes the checks', () => {
  for (const s of TEMPLATE_STARTERS) {
    assert.deepEqual(templateProblems({ ...s, language: 'en', headerText: s.headerText || '', footerText: s.footerText || '' }), [], s.id);
  }
});

test('names are Meta-safe; cost estimate includes GST', () => {
  assert.match(templateNameFrom('Diwali Offer 2026!!', 'a1b2c3'), /^[a-z0-9_]+$/);
  assert.equal(templateNameFrom('Diwali Offer 2026!!', 'a1b2c3'), 'diwali_offer_2026_a1b2c3');
  assert.equal(estimateCostInr('MARKETING', 100), 102);
  assert.ok(estimateCostInr('UTILITY', 100) < 20);
});
