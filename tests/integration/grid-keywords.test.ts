/**
 * The main ranking map measures searches people actually make: picked on
 * Google search volume, last month's kept, junk phrases cleaned — for every
 * kind of business.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanSearchPhrase, namesTheTrade, pickGridKeywords } from '../../src/services/seo/gridKeywords.ts';

const vols = (o: Record<string, number | null>) => new Map(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
const kws = (p: Array<{ keyword: string }>) => p.map((x) => x.keyword);

test('cleaning: one "near me", spaces collapsed', () => {
  assert.equal(cleanSearchPhrase('Technology company near me near me'), 'Technology company near me');
  assert.equal(cleanSearchPhrase('  bakery   near me '), 'bakery near me');
  assert.equal(cleanSearchPhrase('salon near me in kolkata'), 'salon near me in kolkata');
});

test('a bare place is not a search for the trade', () => {
  const trade = ['Software company', 'Mobile app development', 'IT consulting'];
  assert.equal(namesTheTrade('BP Block', trade), false);
  assert.equal(namesTheTrade('CJ177', trade), false);
  assert.equal(namesTheTrade('Kolkata company', trade), false, 'generic words prove nothing');
  assert.equal(namesTheTrade('software company bidhannagar', trade), true);
  assert.equal(namesTheTrade('mobile app developer near me', trade), true);
});

test('bakery: most-searched first, junk and area names dropped, owner wording kept when searched', () => {
  const p = pickGridKeywords({
    previous: [], core: ['custom cakes kolkata'],
    owner: ['bakery kolkata', 'Best Bakery Kolkata', 'Bakery near me', 'Block U', 'South End Kolkata', 'homemade muffins Kolkata'],
    category: 'Bakery', city: 'Kolkata', tradeWords: ['Bakery', 'Cake shop', 'Custom cakes', 'Cupcakes'],
    volumes: vols({ 'bakery kolkata': 1900, 'best bakery kolkata': 2400, 'bakery near me': 550000, 'south end kolkata': 5000, 'block u': null, 'homemade muffins kolkata': null, 'custom cakes kolkata': 480 }),
  });
  assert.deepEqual(kws(p), ['Bakery near me', 'Best Bakery Kolkata', 'bakery kolkata', 'custom cakes kolkata']);
  assert.ok(!kws(p).some((k) => /south end|block u|muffins/i.test(k)));
});

test('IT company: nothing typed by the owner is searched → searched core and category phrases; never empty', () => {
  const p = pickGridKeywords({
    previous: ['Technology company near me bidhannagar', 'best Technology company near me bidhannagar', 'Technology company near me near me'],
    core: ['Application development near me'],
    owner: ['Technology company near me', 'BP Block', 'Sector IV', 'CJ177', 'software consulting Bidhannagar'],
    category: 'Software company', city: 'Bidhannagar', tradeWords: ['Software company', 'Application development', 'IT consulting'],
    volumes: vols({ 'application development near me': 320, 'software company near me': 2900, 'software company bidhannagar': null, 'technology company near me': null }),
  });
  assert.deepEqual(kws(p), ['Software company near me', 'Application development near me']);
  const none = pickGridKeywords({ previous: [], core: [], owner: ['BP Block'], category: 'Software company', city: 'Bidhannagar', tradeWords: [], volumes: new Map() });
  assert.deepEqual(kws(none), ['Software company Bidhannagar', 'Software company near me'], 'unmeasured → still measure the trade');
});

test("dentist: last month's searched keywords stay first and in order (like-for-like reach)", () => {
  const p = pickGridKeywords({
    previous: ['dentist nashik', 'dental implants nashik', 'top dentist nashik'],
    core: ['root canal treatment nashik'], owner: ['dentist near me'],
    category: 'Dentist', city: 'Nashik', tradeWords: ['Dentist', 'Dental implants', 'Root canal treatment'],
    volumes: vols({ 'dentist nashik': 1300, 'dental implants nashik': 90, 'top dentist nashik': null, 'dentist near me': 165000, 'root canal treatment nashik': 70 }),
  });
  assert.deepEqual(kws(p), ['dentist nashik', 'dental implants nashik', 'dentist near me', 'root canal treatment nashik']);
  assert.deepEqual(p.map((x) => x.source), ['previous', 'previous', 'owner', 'core']);
});

test('salon: at most 5, duplicates by wording removed', () => {
  const p = pickGridKeywords({
    previous: [], core: ['hair spa pune', 'Hair Spa Pune'],
    owner: ['salon near me', 'salon near me near me', 'bridal makeup pune', 'hair cut pune', 'keratin treatment pune', 'nail art pune'],
    category: 'Beauty salon', city: 'Pune', tradeWords: ['Beauty salon', 'Hair spa', 'Bridal makeup', 'Hair cut', 'Keratin treatment', 'Nail art'],
    volumes: vols({ 'hair spa pune': 720, 'salon near me': 1000000, 'bridal makeup pune': 1600, 'hair cut pune': 880, 'keratin treatment pune': 590, 'nail art pune': 1900, 'beauty salon pune': 2400, 'beauty salon near me': 90000 }),
  });
  assert.equal(p.length, 5);
  assert.deepEqual(kws(p), ['salon near me', 'Beauty salon near me', 'Beauty salon Pune', 'nail art pune', 'bridal makeup pune']);
});

test('BNI chapter: what people search on Google ("bni", "bni kolkata") is tracked; navigational brand terms are not', () => {
  const p = pickGridKeywords({
    previous: ['south company kolkata', 'best south company kolkata', 'business networking kolkata'],
    defended: ['business networking kolkata', 'best south company kolkata'],
    core: ['business growth meetup kolkata', 'business networking events kolkata south'],
    owner: ['south company kolkata', 'business networking kolkata', 'BNI meetings Gariahat'],
    category: 'Business networking company', city: 'Kolkata', areas: ['Gariahat'],
    tradeWords: ['Business networking company', 'Business Networking', 'Collaborations'],
    searchTerms: [
      { keyword: 'bni', impressions: 372 }, { keyword: 'bni kolkata', impressions: 176 }, { keyword: 'bni global', impressions: 37 },
      { keyword: 'bni india', impressions: 23 }, { keyword: 'bni calcutta', impressions: 15 },
    ],
    brandWords: ['bni'],
    volumes: vols({ 'business networking kolkata': null, 'networking events near me': 110, 'business networking company near me': null }),
  });
  // Held #1 everywhere → kept for the streak; junk "south company" phrases fail the trade check even when held.
  assert.deepEqual(kws(p), ['business networking kolkata', 'bni', 'bni kolkata']);
  assert.deepEqual(p.map((x) => x.impressions), [undefined, 372, 176]);
  // Without a shared brand, the business's own name is a look-up, never a tracked search.
  const own = pickGridKeywords({ previous: [], core: [], owner: [], category: 'Bakery', city: 'Kolkata', tradeWords: ['Bakery'],
    searchTerms: [{ keyword: "michelle's foods", impressions: 300 }, { keyword: 'bakery near me', impressions: 40 }], volumes: new Map() });
  assert.deepEqual(kws(own).map((k) => k.toLowerCase()), ['bakery near me']);
});

test('financial consultant: bare "consultant" searches (education / HR / visa consultants) are not its trade', () => {
  const trade = ['Financial Consultant', 'Financial planner', 'Mutual fund and SIF Investment solutions & financial planning'];
  assert.equal(namesTheTrade('consultant kolkata', trade), false);
  assert.equal(namesTheTrade('abroad education consultants', trade), false);
  assert.equal(namesTheTrade('financial consultant kolkata', trade), true);
  assert.equal(namesTheTrade('mutual fund advisor near me', trade), true);
  const p = pickGridKeywords({
    previous: ['consultant kolkata', 'consultant near me'], core: ['financial planning near me', 'mutual funds kolkata'],
    owner: ['consultant kolkata', 'Consultant near me', 'Chetla', 'financial planning kalighat'],
    category: 'Financial planner', city: 'Kolkata', tradeWords: trade,
    volumes: vols({ 'consultant kolkata': 720, 'consultant near me': 140, 'chetla': 12100, 'financial planning near me': 30, 'financial planner kolkata': 70, 'financial planner near me': 90 }),
  });
  assert.deepEqual(kws(p), ['Financial planner near me', 'Financial planner Kolkata', 'financial planning near me']);
});
