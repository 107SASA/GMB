/**
 * Which keywords the main ranking map (the 9-spot grid around the business)
 * measures each month. Pure (no I/O).
 *
 * Rule: only searches people actually make are worth measuring — a #1 for a
 * phrase nobody types brings no customer. So every candidate needs Google's
 * monthly search volume (≥ MIN_GRID_SEARCHES), and the grid keeps its
 * keywords from month to month so reach can be compared like-for-like:
 *
 *   1. last month's grid keywords that people search — kept, same order —
 *      and up to 2 held in the top 3 at every spot (a held #1 is shown);
 *   2. the keyword plan's core keywords (scored on volume, locked 90 days);
 *   3. the owner's keywords, the Google category "<category> <city>" and
 *      "<category> near me", and what people searched to find the profile
 *      (Google search terms) — most searched first.
 *
 * Phrases are cleaned first: "near me near me" → "near me", no generated
 * "best"/"top" variants, no bare area names (they are places, not searches).
 * When nothing has volume (a brand-new or unusual trade), the category
 * phrases are measured so the map is never empty.
 */
import { keywordId, words } from './ids.ts';

export const GRID_KEYWORDS_MAX = 5;
/** Monthly Google searches below this are "too few" — same bar as the monthly report. */
export const MIN_GRID_SEARCHES = 10;

export type GridKeywordSource = 'previous' | 'core' | 'owner' | 'category' | 'search_term';

/** Google-reported profile impressions a month that make a search term worth measuring. */
export const MIN_SEARCH_TERM_IMPRESSIONS = 30;

export interface GridKeywordPick {
  keyword: string;
  source: GridKeywordSource;
  /** Monthly searches (country) — null = Google has no figure, undefined = not looked up. */
  searches: number | null | undefined;
  /** Google Business Profile impressions for this exact search term (latest month). */
  impressions?: number;
}

/** Collapse spaces and repeated "near me" ("x near me near me" → "x near me"). */
export function cleanSearchPhrase(raw: string): string {
  let k = String(raw || '').replace(/\s+/g, ' ').trim();
  while (/\bnear me\b.*\bnear me\b/i.test(k)) k = k.replace(/\s*\bnear me\b\s*$/i, '').trim();
  return k;
}

/**
 * A phrase that is only a place (an area, block, sector, pin) and names no
 * service — "BP Block", "Sector IV", "Mahamaya Tala". Decided against the
 * words of the business's category and services: a phrase that shares none
 * of them and is not a "near me" search is not a customer search for it.
 */
export function namesTheTrade(keyword: string, tradeWords: string[]): boolean {
  const kw = words(keyword);
  if (!kw.length) return false;
  const trade = new Set(tradeWords.flatMap((t) => words(t)).map(stemLite).filter((w) => !GENERIC.has(w)));
  return kw.some((w) => trade.has(stemLite(w)));
}

const stemLite = (w: string) => w.replace(/(ies)$/, 'y').replace(/(es|s)$/, '');
/**
 * Words every trade shares — they never prove a phrase is about this
 * business's trade. "Consultant" is one: a "Financial consultant" shares it
 * with education, HR, visa and tax consultants, so "consultant kolkata" /
 * "abroad education consultants" were tracked and posted for a financial
 * planner (Hey wealthy, Dec 2026). The qualifier ("financial") must match.
 */
const GENERIC = new Set(['company', 'service', 'shop', 'store', 'centre', 'center', 'near', 'best', 'top', 'private', 'limited', 'pvt', 'ltd', 'and', 'the', 'for', 'agency', 'business', 'provider', 'solution',
  'consultant', 'consultancy', 'consulting', 'specialist', 'expert', 'professional', 'firm', 'office'].map(stemLite));

export function pickGridKeywords(input: {
  /** Last month's grid keywords, primary first. */
  previous: string[];
  /**
   * Last month's grid keywords held in the top 3 at every spot — kept even
   * with little Google volume, so the report can show the position was held.
   */
  defended?: string[];
  /** The keyword plan's core (and pinned) keywords. */
  core: string[];
  /** Keywords the owner confirmed. */
  owner: string[];
  category: string | null;
  city: string | null;
  /** Words naming what the business sells: category, additional categories, services. */
  tradeWords: string[];
  /** Lower-cased phrase → monthly searches (null = Google has no figure). */
  volumes: Map<string, number | null>;
  /**
   * What people actually searched to find the profile (Google Business
   * Profile search terms, latest month) — real demand even when Google Ads
   * has no volume for the phrase.
   */
  searchTerms?: Array<{ keyword: string; impressions: number }>;
  /**
   * Words of the business name that other businesses nearby share (a
   * franchise / chapter brand: "BNI" for "BNI Kolkata South" when "BNI
   * Kolkata CBD" ranks too). "<brand> <city>" is then a search among
   * competitors, not a look-up of this one business.
   */
  brandWords?: string[];
  /** Areas served — a brand search naming one counts as local. */
  areas?: string[];
  max?: number;
}): GridKeywordPick[] {
  const max = input.max ?? GRID_KEYWORDS_MAX;
  const category = cleanSearchPhrase(input.category || '');
  const city = String(input.city || '').trim();
  const tradeWords = [category, ...input.tradeWords].filter(Boolean);
  const impressions = new Map((input.searchTerms || []).map((t) => [cleanSearchPhrase(t.keyword).toLowerCase(), t.impressions]));
  const vol = (k: string) => input.volumes.get(k.toLowerCase());
  const imp = (k: string) => impressions.get(k.toLowerCase()) ?? 0;
  const worth = (k: string) => {
    const v = vol(k);
    return (typeof v === 'number' && v >= MIN_GRID_SEARCHES) || imp(k) >= MIN_SEARCH_TERM_IMPRESSIONS;
  };
  /** Demand used to order picks: Google's volume, else the profile's own impressions. */
  const demand = (k: string) => Math.max(vol(k) ?? 0, imp(k));
  const brand = new Set((input.brandWords || []).map((w) => w.toLowerCase()));
  const places = [city, ...(input.areas || [])].map((p) => p.toLowerCase().split(',')[0].trim()).filter((p) => p.length >= 3);
  /** "bni" / "bni kolkata" / "bni near me" — a shared brand searched locally. */
  const brandSearch = (k: string) => {
    const w = k.toLowerCase().split(/\s+/).filter(Boolean);
    if (!w.some((x) => brand.has(x))) return false;
    const rest = w.filter((x) => !brand.has(x)).join(' ');
    return !rest || rest === 'near me' || places.some((p) => rest === p || rest === `in ${p}`);
  };

  const seen = new Set<string>();
  const out: GridKeywordPick[] = [];
  const take = (raw: string, source: GridKeywordSource) => {
    const keyword = cleanSearchPhrase(raw);
    const id = keywordId(keyword);
    if (!keyword || seen.has(id) || out.length >= max) return;
    // Core keywords were already checked for fit by the keyword plan.
    if (source !== 'core' && !namesTheTrade(keyword, tradeWords) && !(source === 'search_term' && brandSearch(keyword))) return;
    seen.add(id);
    out.push({ keyword, source, searches: vol(keyword), ...(imp(keyword) ? { impressions: imp(keyword) } : {}) });
  };

  // 1. Continuity: last month's searched keywords stay, in order.
  for (const k of input.previous) if (worth(cleanSearchPhrase(k))) take(k, 'previous');
  // A position held at the top everywhere stays measured (at most 2).
  for (const k of (input.defended || []).slice(0, 2)) take(k, 'previous');

  // 2 + 3. Everything else that people search, most searched first; core
  // keywords win a tie (they were chosen on volume, rank and fit).
  const categoryPhrases = category
    ? [city && !category.toLowerCase().includes(city.toLowerCase()) ? `${category} ${city}` : category, `${category} near me`]
    : [];
  const pool: Array<{ k: string; source: GridKeywordSource; order: number }> = [
    ...input.core.map((k) => ({ k, source: 'core' as const, order: 0 })),
    ...input.owner.map((k) => ({ k, source: 'owner' as const, order: 1 })),
    ...categoryPhrases.map((k) => ({ k, source: 'category' as const, order: 2 })),
    ...(input.searchTerms || []).map((t) => ({ k: t.keyword, source: 'search_term' as const, order: 3 })),
  ];
  const searched = pool
    .filter((p) => worth(cleanSearchPhrase(p.k)))
    .sort((a, b) => demand(cleanSearchPhrase(b.k)) - demand(cleanSearchPhrase(a.k)) || a.order - b.order);
  for (const p of searched) take(p.k, p.source);

  // Nothing searched enough: still measure the trade itself.
  if (!out.length) for (const k of categoryPhrases) take(k, 'category');
  return out;
}
