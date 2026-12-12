/**
 * Dec 2026 free-report keyword fixes, from real reports:
 *  - Pinewood Resort (Google locality "Varai T. Need"): the dot in the town
 *    made every city phrase "not local" → one "restaurants near me" left.
 *  - The town customers search is the one in the address ("Karjat").
 *  - TrustNet: "service management" (a website heading) is no keyword.
 *
 * Run: npx tsx --test tests/workflow/keyword-place-and-vague.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freeReportServices, freeReportCandidates, pickShortlist, isVagueOffer } from '../../src/services/audit/freeReportShortlist';
import { addEvidenceText } from '../../src/services/audit/businessUnderstanding';
import { volumeOf } from '../../src/services/seo/keywordMeasure';
import { scoreCandidates } from '../../src/services/seo/keywordSet';

// areaDemand's pure helpers never connect; the module only needs the variable set.
process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:1/unused';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { looksAbbreviatedPlace, plainPlaceName, townFromAddress } = require('../../src/services/audit/areaDemand') as typeof import('../../src/services/audit/areaDemand');

function shortlistFor(opts: { terms: string[]; categories: string[]; site?: string[]; city: string; evidenceText: string; country?: Record<string, number> }) {
  const services = freeReportServices({ aiTerms: opts.terms, categories: opts.categories, websiteServices: opts.site || [] });
  const candidates = freeReportCandidates({
    businessName: 'Test Business', city: opts.city, areas: [], services,
    ideas: [], evidence: addEvidenceText(new Set<string>(), opts.evidenceText), servedHow: 'storefront',
  });
  const country = new Map(candidates.map((c) => [c.keyword, opts.country?.[c.keyword] ?? null]));
  const volumes = new Map(candidates.map((c) => [c.id, volumeOf(c.keyword, { country, city: new Map() }, '2026-12-12')]));
  const scored = scoreCandidates({ candidates, volumes, ranks: new Map(), competitors: new Map(), ourReviews: null });
  // The audit passes Google's town as it is (capitals, punctuation).
  return { services, list: pickShortlist(scored, { city: opts.city, areas: [], servedHow: 'storefront', categories: opts.categories, primaryCategory: opts.categories[0] }).map((k) => k.keyword) };
}

const resort = {
  terms: ['resort hotel', 'resort', 'holiday resort', 'wedding venue', 'conference center', 'family resort'],
  categories: ['Resort hotel', 'Conference center', 'Restaurant', 'Wedding venue'],
  evidenceText: 'Pinewood resort hotel with outdoor pools, accommodations, wedding venue, conference center, restaurant, family resort, holiday resort',
  country: { 'restaurants near me': 30400000, 'resort near me': 1000000 },
};

test('a town with punctuation ("Varai T. Need") still gets its city phrases', () => {
  const { list } = shortlistFor({ ...resort, city: 'Varai T. Need' });
  assert.ok(list.length >= 5, list.join(' | '));
  assert.ok(list[0].startsWith('resort hotel'), `primary category first: ${list.join(' | ')}`);
  assert.ok(list.some((k) => k.startsWith('wedding venue')), list.join(' | '));
  assert.ok(list.filter((k) => /near me/.test(k)).length <= 1, list.join(' | '));
});

test('the same business with a plain town gives the same shape of list', () => {
  const { list } = shortlistFor({ ...resort, city: 'Karjat' });
  assert.ok(list.includes('resort hotel karjat'), list.join(' | '));
  assert.ok(list.some((k) => k === 'wedding venue karjat'), list.join(' | '));
});

test('records names are recognised; the address gives the search town', () => {
  assert.equal(looksAbbreviatedPlace('Varai T. Need'), true);
  assert.equal(looksAbbreviatedPlace('Ner Tal. Haveli'), true);
  assert.equal(looksAbbreviatedPlace('Kolkata'), false);
  assert.equal(looksAbbreviatedPlace('Navi Mumbai'), false);
  assert.equal(looksAbbreviatedPlace('Thane'), false);
  assert.equal(plainPlaceName('Varai T. Need'), 'Varai');
  assert.equal(plainPlaceName('Ner Tal. Haveli'), 'Ner');

  const rows = [
    { code: 1, name: 'Karjat,Karjat,Maharashtra,India', type: 'City' },
    { code: 2, name: 'Neral,Maharashtra,India', type: 'City' },
    { code: 3, name: 'Raigad,Maharashtra,India', type: 'District' },
    { code: 4, name: 'Maharashtra,India', type: 'State' },
    { code: 5, name: 'Karjat,Gujarat,India', type: 'City' },
    { code: 6, name: 'Navi Mumbai,Maharashtra,India', type: 'City' },
    { code: 7, name: 'Mumbai,Maharashtra,India', type: 'City' },
  ];
  assert.equal(townFromAddress(rows, { address: 'Village Varai Karjat, Varai T. Need, Maharashtra 410201, India', state: 'Maharashtra' }), 'Karjat');
  assert.equal(townFromAddress(rows, { address: 'Sector 17, Vashi, Navi Mumbai, Maharashtra 400703, India', state: 'Maharashtra' }), 'Navi Mumbai', 'longest name wins');
  assert.equal(townFromAddress(rows, { address: 'Some Village, Maharashtra 410201, India', state: 'Maharashtra' }), null, 'the state itself is never the town');
  assert.equal(townFromAddress(rows, { address: 'Village Karjat, Gujarat', state: 'Kerala' }), null, 'a town in another state is not used');
});

test('vague website headings are no keywords; real offers with such words stay', () => {
  for (const v of ['service management', 'Solutions', 'support services', 'Our Products', 'project management']) assert.equal(isVagueOffer(v), true, v);
  for (const k of ['computer support', 'wedding planning', 'ac service', 'network security', 'fire alarm supplier', 'facility management software', 'resort hotel'])
    assert.equal(isVagueOffer(k), false, k);

  const services = freeReportServices({
    aiTerms: ['computer support services', 'it support company'],
    categories: ['Computer support and services', 'Computer networking service'],
    websiteServices: ['Service Management', 'Structured Cabling', 'Network Security Service'],
  });
  const names = services.map((s) => s.name);
  assert.ok(!names.includes('service management'), names.join(' | '));
  assert.ok(names.includes('structured cabling') && names.includes('network security service'), names.join(' | '));
});
