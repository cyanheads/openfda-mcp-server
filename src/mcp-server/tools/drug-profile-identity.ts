/**
 * @fileoverview How `openfda_drug_profile` reads a typed drug name and settles what it
 * names: the words every sub-query searches (`readDrugName`), the label or NDC record that
 * matches them best (`bestMatch`), the identity read off that record, and the fan-out key
 * with the Drugs@FDA application picked beside it (`resolveFanOut`).
 * Pure functions over openFDA records, kept apart from the tool's requests and rendering.
 * @module mcp-server/tools/drug-profile-identity
 */

import { foldDiacritics } from '@/mcp-server/tools/diacritics.js';
import {
  agreeOnGeneric,
  applicationNames,
  containsWords,
  first,
  isWholeBrand,
  joinsIngredients,
  labelJoinsIngredients,
  matchesStrengthBrand,
  type NameMatch,
  nameMatch,
  openfdaOf,
  originalPackager,
  pickApplication,
  soleIngredient,
  strings,
} from '@/mcp-server/tools/drug-profile-sections.js';
import {
  foldSmartPunctuation,
  SEARCH_REFUSED_CHARACTER,
  SEARCH_WHITESPACE,
  type SmartPunctuationFold,
} from '@/mcp-server/tools/search-expression.js';

/** One run of whitespace or characters openFDA refuses, for reading as one space. */
const REFUSED_RUN = new RegExp(
  `(?:${SEARCH_WHITESPACE.source}|${SEARCH_REFUSED_CHARACTER.source})+`,
  'gu',
);

/** A drug name as typed and as the profile searches it. */
export interface DrugName {
  /** Smart punctuation folded to ASCII, for the notice. */
  folds: readonly SmartPunctuationFold[];
  /** The searched words. */
  term: string;
  /** {@link term} before refused characters became spaces, so a `;` between ingredients is still there. */
  text: string;
}

/**
 * A drug name as the profile searches it. First each letter with a canonical
 * diacritic becomes the letter alone (`Néoral` → `Neoral`, `café` → `cafe`):
 * openFDA stores these names unaccented, and a space in the accent's place would
 * split the word. Canonical decomposition only, so `™` and `®` stay as they are,
 * as does a letter with no decomposition (`ø`) or a CJK character. Then each run
 * of whitespace and characters openFDA refuses (`;`, `®`, a line break) becomes
 * one space, and the ends are trimmed. openFDA answers HTTP 400 to a phrase
 * holding one of them, escaped or not, and its analyzer already breaks words at
 * punctuation, so the space matches what the character would have. The typed
 * name and a fan-out key taken from a record both pass through here, so no
 * phrase the tool builds holds one.
 */
export function readDrugName(name: string): DrugName {
  const { folds, text } = foldSmartPunctuation(foldDiacritics(name));
  return { folds, term: text.replace(REFUSED_RUN, ' ').trim(), text };
}

/**
 * Escape a free-text name for the quoted Lucene phrase it is interpolated into.
 *
 * `\` and `"` are the only two characters that can end a phrase early, and both
 * are escaped rather than stripped so the term reaches openFDA as the caller
 * wrote it. `\` must be replaced first: escaping `"` introduces backslashes of
 * its own, and doing them in the other order would double those back.
 *
 * A backslash is what makes this load-bearing. Stripping only `"` left a term
 * ending in `\` escaping the phrase's own closing quote — in a two-clause query
 * that re-parsed the ` OR ` boundary into the phrase and answered HTTP 200 with
 * an unrelated result set; in a one-clause query it left the phrase open and
 * failed as a `token_mgr_error`.
 */
export function phrase(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/**
 * True when the term keeps an ASCII letter or digit — a word a phrase can match.
 *
 * A phrase with no word matches nothing alone and drops out of an AND, so a name
 * of only punctuation (`*`, `-`, `"""`) would profile whatever records rank first;
 * it raises `blank_drug_name` instead. `*` is no wildcard inside a phrase.
 */
export function hasSearchableCharacter(term: string): boolean {
  return /[A-Za-z0-9]/.test(term);
}

/**
 * Choose one unescaped search key. `term` is the typed name as
 * {@link readDrugName} read it, and `genericName` the drug's: the resolved generic, or the
 * ingredient {@link resolveFanOut} takes from the picked application.
 *
 * The typed term when it is whole words of that name: the caller typed the ingredient, and
 * one label's generic can be a single product's string (`ADALIMUMAB-AACF`, `METFORMIN ER
 * 500 MG`) that misses the rest of the drug's records. Otherwise that name, then the first
 * brand, then the term. A resolved name is read through {@link readDrugName} too; one with
 * no searchable character falls back to the (already validated) term rather than keying
 * sub-queries off punctuation.
 */
export function fanOutKeyFor(
  term: string,
  genericName: string | null,
  brandName: string | undefined,
): string {
  if (genericName !== null && containsWords(genericName, term)) return term;
  const resolved = readDrugName(genericName ?? brandName ?? term).term;
  return hasSearchableCharacter(resolved) ? resolved : term;
}

/** The product a profile describes, read off one label or drug/ndc record. */
export interface Identity {
  application_number: string | null;
  brand_names: string[];
  generic_name: string | null;
  is_original_packager: boolean | null;
  manufacturer: string | null;
  product_ndc: string | null;
  rxcui: string | null;
  spl_set_id: string | null;
}

/** The identity of a name no label or drug/ndc record matched. */
export const EMPTY_IDENTITY: Identity = {
  application_number: null,
  brand_names: [],
  generic_name: null,
  is_original_packager: null,
  manufacturer: null,
  product_ndc: null,
  rxcui: null,
  spl_set_id: null,
};

/**
 * Build identity from a drug/label record (the richest openfda block + set_id).
 * A label listing several applications reports `preferredApplication` when it is
 * one of them, so identity and approval name the same one where they can.
 */
export function identityFromLabel(
  rec: Record<string, unknown>,
  preferredApplication?: string,
): Identity {
  const o = openfdaOf(rec);
  const applications = strings(o.application_number);
  return {
    application_number:
      preferredApplication !== undefined && applications.includes(preferredApplication)
        ? preferredApplication
        : (applications[0] ?? null),
    brand_names: strings(o.brand_name),
    generic_name: first(o.generic_name),
    is_original_packager: originalPackager(rec),
    manufacturer: first(o.manufacturer_name),
    product_ndc: first(o.product_ndc),
    rxcui: first(o.rxcui),
    spl_set_id: first(o.spl_set_id) ?? (typeof rec.set_id === 'string' ? rec.set_id : null),
  };
}

/** Build identity from a drug/ndc record (top-level fields + openfda cross-refs). */
export function identityFromNdc(rec: Record<string, unknown>): Identity {
  const o = openfdaOf(rec);
  return {
    application_number: first(rec.application_number) ?? first(o.application_number),
    brand_names: first(rec.brand_name) ? strings(rec.brand_name) : strings(o.brand_name),
    generic_name: first(rec.generic_name) ?? first(o.generic_name),
    is_original_packager: originalPackager(rec),
    manufacturer: first(rec.labeler_name) ?? first(o.manufacturer_name),
    product_ndc: first(rec.product_ndc) ?? first(o.product_ndc),
    rxcui: first(o.rxcui),
    spl_set_id: first(o.spl_set_id),
  };
}

/** Every generic and brand name the resolved label or drug/ndc record carries, for {@link nameMatch}. */
export function resolvedNames(
  label: Record<string, unknown> | undefined,
  { brand_names, generic_name }: Identity,
): { brands: string[]; generics: string[] } {
  const generics = label ? openfdaOf(label).generic_name : generic_name;
  return { brands: brand_names, generics: strings(generics) };
}

/** True when `rec` is an original packager's label filed under `applicationNumber`. */
export function isOwnLabelOf(rec: Record<string, unknown>, applicationNumber: string): boolean {
  return (
    originalPackager(rec) === true &&
    strings(openfdaOf(rec).application_number).includes(applicationNumber)
  );
}

/** Generic and brand names from a label's openfda block, for match scoring. */
export function labelNames(rec: Record<string, unknown>): { generic: string; brand: string } {
  const o = openfdaOf(rec);
  return { generic: first(o.generic_name) ?? '', brand: first(o.brand_name) ?? '' };
}

/** Generic and brand names of a drug/ndc record — its own fields, else its openfda block. */
export function ndcNames(rec: Record<string, unknown>): { generic: string; brand: string } {
  const o = openfdaOf(rec);
  return {
    generic: first(rec.generic_name) ?? first(o.generic_name) ?? '',
    brand: first(rec.brand_name) ?? first(o.brand_name) ?? '',
  };
}

/**
 * Score a candidate by how well its generic/brand names match the requested term:
 * exact and prefix matches win, multi-ingredient combination products are penalized
 * (openFDA's index order often puts a combo first for a single-drug query), and shorter
 * generic names (fewer ingredients) break ties toward the bare drug.
 */
function matchScore(generic: string, brand: string, termLower: string): number {
  const g = generic.toLowerCase();
  const b = brand.toLowerCase();
  let s = 0;
  if (g === termLower || b === termLower) s += 100;
  if (g.startsWith(termLower) || b.startsWith(termLower)) s += 20;
  if (g.includes(termLower) || b.includes(termLower)) s += 10;
  if (/ and |;|,/.test(g)) s -= 30; // combination product
  s -= Math.min(g.length, 80) / 10; // prefer the shortest matching generic
  return s;
}

/**
 * Pick the candidate whose generic/brand names best match the requested term (see
 * matchScore), the latest `effective_time` (`YYYYMMDD`) among equal scores, then the first
 * in response order. An undated record ranks behind a dated one, so drug/ndc records, which
 * carry no date, keep response order.
 */
export function bestMatch(
  results: Record<string, unknown>[],
  term: string,
  namesOf: (rec: Record<string, unknown>) => { generic: string; brand: string },
): Record<string, unknown> | undefined {
  const termLower = term.toLowerCase();
  let best: Record<string, unknown> | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestDate = '';
  for (const rec of results) {
    const { generic, brand } = namesOf(rec);
    const score = matchScore(generic, brand, termLower);
    const date = first(rec.effective_time) ?? '';
    if (score > bestScore || (score === bestScore && date > bestDate)) {
      best = rec;
      bestScore = score;
      bestDate = date;
    }
  }
  return best;
}

/** The Drugs@FDA application picked for the approval, and how the typed name sits in it. */
export interface PickedApplication {
  /** Brand names of its products. */
  brands: string[];
  match: NameMatch | undefined;
  number: string | null;
  record: Record<string, unknown>;
}

/** What the recall and shortage sub-queries search, and the application picked beside it. */
export interface FanOut {
  /** True when the name sits only inside a longer brand of the resolved record. */
  insideOnly: boolean;
  /** True when {@link shortageKey} names several ingredients, or a drug and its diluent. */
  isCombination: boolean;
  /** Recall search name, which can span forms of the same ingredient. */
  key: string;
  /** Undefined when the approval search failed or matched nothing. */
  picked: PickedApplication | undefined;
  /**
   * True when recalls search the typed name beside {@link key}, since some name only the
   * brand: it is a whole brand name or the base of a confirmed strength series, and
   * does not hold the key, whose own search would already match it.
   */
  searchesBrand: boolean;
  /** Shortage search name, also used for the fallback application search. */
  shortageKey: string;
}

/**
 * An ingredient outside the resolved generic can belong to another drug. A single
 * substance on the label can stand in for the application's ingredient only when
 * Drugs@FDA matched nothing, never when the search failed.
 */
function labelSubstance(label: Record<string, unknown> | undefined): string | null {
  if (!label) return null;
  const [substance, ...others] = strings(openfdaOf(label).substance_name);
  return substance && !others.length && !joinsIngredients(substance) ? substance : null;
}

/**
 * Settle the fan-out key and the picked application from the first matches: `labelRecord`
 * and `identity` as the name resolved them, and the `applications` its Drugs@FDA search
 * matched (undefined when it failed). Rank on the resolved names before broadening recalls.
 *
 * A name only inside a longer brand can belong to another drug, so that record's
 * generic neither ranks the applications nor keys the sub-queries. The ingredient of
 * an application whose own brand opens with the name does, else the label's generic when
 * every application matched carries it (`Contin` of `MS Contin`, not `Diskus`, which
 * several drugs' brands hold), else the name itself.
 */
export function resolveFanOut(
  { term, text }: DrugName,
  labelRecord: Record<string, unknown> | undefined,
  identity: Identity,
  applications: Record<string, unknown>[] | undefined,
): FanOut {
  const { brands, generics } = resolvedNames(labelRecord, identity);
  const resolvedMatch = nameMatch(term, generics, brands);
  const insideOnly = resolvedMatch === 'inside';
  const nameKey = insideOnly
    ? term
    : fanOutKeyFor(term, identity.generic_name, identity.brand_names[0]);
  const record = applications?.length ? pickApplication(applications, term, nameKey) : undefined;
  const pickedNames = record && applicationNames(record);
  const match = pickedNames && nameMatch(term, pickedNames.generics, pickedNames.brands);

  const generic = identity.generic_name;
  let keySource = generic ?? identity.brand_names[0] ?? null;
  let ingredient: string | null = null;
  let strengthBrand = false;
  if (insideOnly && match === 'brand') {
    keySource = pickedNames?.generics[0] ?? null;
  } else if (insideOnly) {
    const isOneDrugs =
      applications &&
      applications.length > 0 &&
      applications.every((app) => agreeOnGeneric(applicationNames(app).generics, generics));
    if (!isOneDrugs) keySource = null;
  } else if (generic === null && record && pickedNames) {
    const active = soleIngredient(record);
    if (active !== null) {
      strengthBrand = match === 'brand' && matchesStrengthBrand(term, record);
      if (strengthBrand) ingredient = active;
      else if (isWholeBrand(term, pickedNames.brands)) keySource = active;
    }
  } else if (generic !== null && nameKey !== term) {
    if (record) ingredient = soleIngredient(record);
    else if (applications?.length === 0 && resolvedMatch === 'brand')
      ingredient = labelSubstance(labelRecord);
    if (
      ingredient &&
      (!containsWords(generic, ingredient) || labelJoinsIngredients(generic, labelRecord))
    ) {
      ingredient = null;
    }
  }

  // Shortages and fallback approvals keep the name before any recall expansion.
  let shortageKey = nameKey;
  if (strengthBrand) shortageKey = term;
  else if (insideOnly || keySource !== generic)
    shortageKey = fanOutKeyFor(term, keySource, undefined);
  const key = ingredient ? fanOutKeyFor(term, ingredient, undefined) : shortageKey;

  return {
    insideOnly,
    /**
     * The label check above has already ruled out a combination when an ingredient
     * was extracted. Otherwise read separators before a `;` becomes a space.
     */
    isCombination:
      (ingredient === null || strengthBrand) &&
      joinsIngredients(shortageKey === term ? text : (keySource ?? shortageKey)),
    key,
    shortageKey,
    picked: record &&
      pickedNames && {
        brands: pickedNames.brands,
        match,
        number: first(record.application_number),
        record,
      },
    searchesBrand:
      (strengthBrand || isWholeBrand(term, [...brands, ...(pickedNames?.brands ?? [])])) &&
      !containsWords(term, key),
  };
}
