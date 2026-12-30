/**
 * @fileoverview The sections of an `openfda_drug_profile`, each built from the records its
 * sub-queries returned: label highlights, the adverse-event summary, recalls, the approval
 * of the drug's own Drugs@FDA application (`pickApplication`, `originalApproval`) with the
 * supplement a label may predate (`supplementAfterLabel`), and the shortage section, whose
 * record is the brand's own, else the ingredient's alone (`isIngredientAlone`), else the
 * newest. Also the whole-word name comparisons those choices rest on.
 * Pure functions over openFDA records, kept apart from the tool's requests and rendering.
 * @module mcp-server/tools/drug-profile-sections
 */

import { truncate } from '@/mcp-server/tools/format-utils.js';
import type { OpenFdaResponse } from '@/services/openfda/types.js';

/**
 * Most Drugs@FDA applications ranked for the approval, and most shortage records
 * tallied — openFDA's page ceiling, so one request each. A match total above it
 * is disclosed, never silent.
 */
export const CANDIDATE_LIMIT = 100;

/** One run of letters and digits. */
const WORD = /[\p{L}\p{N}]+/gu;

/**
 * Lowercased runs of letters and digits — the words openFDA's analyzer keeps from a
 * quoted phrase, so `ADALIMUMAB-AACF` is `adalimumab aacf` and `metformin` stays one.
 */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

/**
 * True when `needle`'s words occur, consecutively and in order, among `haystack`'s —
 * the whole-word, case-insensitive match the phrase query itself makes. Matched with
 * Knuth–Morris–Pratt over the word arrays, so it stays linear in both inputs whatever
 * the caller types: a naive rescan from every start goes quadratic on repeated words.
 */
export function containsWords(haystack: string, needle: string): boolean {
  const pattern = wordsOf(needle);
  const words = wordsOf(haystack);
  if (pattern.length === 0 || pattern.length > words.length) return false;
  // fallback[i]: length of the longest proper prefix of pattern[0..i] that is also its suffix.
  const fallback = new Array<number>(pattern.length).fill(0);
  for (let i = 1, k = 0; i < pattern.length; i++) {
    while (k > 0 && pattern[i] !== pattern[k]) k = fallback[k - 1] as number;
    if (pattern[i] === pattern[k]) k++;
    fallback[i] = k;
  }
  for (let i = 0, k = 0; i < words.length; i++) {
    while (k > 0 && words[i] !== pattern[k]) k = fallback[k - 1] as number;
    if (words[i] === pattern[k]) k++;
    if (k === pattern.length) return true;
  }
  return false;
}

/** First non-empty string in an openFDA array field (or a bare string), else null. */
export function first(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const v of value) if (typeof v === 'string' && v.length > 0) return v;
    return null;
  }
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Every string in an openFDA array field (or a bare string), duplicates dropped. */
export function strings(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))];
}

/** A record's openfda block — empty when openFDA harmonized nothing for it. */
export function openfdaOf(rec: Record<string, unknown>): Record<string, unknown> {
  return (rec.openfda ?? {}) as Record<string, unknown>;
}

/**
 * Whether openFDA flags a label or NDC record as its original packager's
 * (`openfda.is_original_packager`). openFDA sets the flag only to true, so a
 * harmonized record without it is a repackager's or relabeler's: false. Null
 * when the record's openfda block is empty and the flag cannot be known. The one
 * reading behind `openfda_drug_profile`'s `identity.is_original_packager` and
 * `openfda_get_drug_label`'s `page_labels`.
 */
export function originalPackager(rec: Record<string, unknown>): boolean | null {
  const openfda = openfdaOf(rec);
  if (Object.keys(openfda).length === 0) return null;
  const flag = openfda.is_original_packager;
  return Array.isArray(flag) ? flag.includes(true) : flag === true;
}

export interface LabelHighlights {
  dosage: string | null;
  /** `YYYYMMDD`, as stored. */
  effective_time: string | null;
  indications: string | null;
  warnings: string | null;
}

/** A label section (array or string) cut to a readable length, or null when absent. */
function labelText(value: unknown): string | null {
  const text = Array.isArray(value) ? value.filter((v) => typeof v === 'string').join('\n') : value;
  if (typeof text !== 'string' || text.length === 0) return null;
  return text.length > 600 ? `${text.slice(0, 600)}...` : text;
}

/**
 * The label section of a drug/label record. Rx SPL labels carry safety text in
 * `boxed_warning` / `warnings_and_cautions`; the bare `warnings` field is the
 * OTC-monograph section and is null for most prescription drugs, so it comes last.
 */
export function labelHighlights(rec: Record<string, unknown>): LabelHighlights {
  return {
    effective_time: first(rec.effective_time),
    indications: labelText(rec.indications_and_usage),
    warnings: labelText(rec.boxed_warning ?? rec.warnings_and_cautions ?? rec.warnings),
    dosage: labelText(rec.dosage_and_administration),
  };
}

export interface AdverseEvents {
  last_updated: string | null;
  seriousCount: number;
  topReactions: Array<{ term: string; count: number }>;
  total: number;
}

/**
 * The adverse-event section from its three sub-queries: the matched `reports` (read for
 * their total), the `reactions` tally, and the `serious` tally. All three or nothing: a
 * failed one leaves the section unknown rather than reported beside an invented figure.
 * Also null when no report matched.
 */
export function summarizeAdverseEvents(
  reports: OpenFdaResponse | null,
  reactions: OpenFdaResponse | null,
  serious: OpenFdaResponse | null,
): AdverseEvents | null {
  if (!reports || !reactions || !serious) return null;
  const topReactions = reactions.results.map((r) => ({
    term: String(r.term),
    count: Number(r.count ?? 0),
  }));
  const { total, lastUpdated } = reports.meta;
  if (topReactions.length === 0 && total === 0) return null;
  return {
    total,
    // A matched set with no serious=1 bucket has no serious reports.
    seriousCount: Number(serious.results.find((b) => String(b.term) === '1')?.count ?? 0),
    topReactions,
    // `unknown` is the service's word for a response that carried no date.
    last_updated: lastUpdated === 'unknown' ? null : lastUpdated,
  };
}

export interface Recall {
  classification: string | null;
  /** `YYYYMMDD`, as stored. */
  date: string | null;
  product: string | null;
  reason: string | null;
  recall_number: string | null;
  recalling_firm: string | null;
  status: string | null;
}

/** One row of the recall section, from a drug/enforcement record. */
export function recallOf(rec: Record<string, unknown>): Recall {
  return {
    // One drug enforcement report carries recall_number "": absent, not a number.
    recall_number: first(rec.recall_number),
    status: first(rec.status),
    classification: (rec.classification as string) ?? null,
    reason: rec.reason_for_recall ? truncate(rec.reason_for_recall as string, 300) : null,
    recalling_firm: (rec.recalling_firm as string) ?? null,
    product:
      typeof rec.product_description === 'string' && rec.product_description.length > 0
        ? truncate(rec.product_description, 300)
        : null,
    date: (rec.recall_initiation_date as string) ?? (rec.report_date as string) ?? null,
  };
}

/** Derive a human marketing/approval status from a Drugs@FDA application record. */
function deriveMarketingStatus(app: Record<string, unknown>): string | null {
  const statuses = [
    ...new Set(
      productsOf(app)
        .map((p) => p.marketing_status)
        .filter((s): s is string => typeof s === 'string'),
    ),
  ];
  if (statuses.length > 0) return statuses.join(', ');
  const submissions = app.submissions as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(submissions)) {
    if (submissions.some((s) => s.submission_status === 'AP')) return 'Approved';
    const status = submissions.find(
      (s) => typeof s.submission_status === 'string',
    )?.submission_status;
    if (typeof status === 'string') return status;
  }
  return null;
}

/**
 * How a brand sits against a typed name: its words exactly (`equal`), or opening with them
 * and then a space (`spaced`, `ISOVUE READI`) or anything else (`joined`, `ISOVUE-250`).
 */
type BrandOpening = 'equal' | 'spaced' | 'joined';

/**
 * The {@link BrandOpening} of a product's brand for the typed `words`, or undefined when it
 * has none. Punctuation ahead of a longer brand's first word rules it out.
 */
function brandOpening(
  product: Record<string, unknown>,
  words: readonly string[],
): BrandOpening | undefined {
  const brand = typeof product.brand_name === 'string' ? product.brand_name : '';
  const found = [...brand.matchAll(WORD)];
  const last = found[words.length - 1];
  if (!last || !words.every((word, i) => found[i]?.[0].toLowerCase() === word)) return;
  if (found.length === words.length) return 'equal';
  if (/\S/.test(brand.slice(0, found[0]?.index))) return;
  return /^\s/.test(brand.slice(last.index + last[0].length)) ? 'spaced' : 'joined';
}

/** True when `lead`'s words open `text`'s, in order. */
function startsWithWords(text: string, lead: string): boolean {
  const words = wordsOf(text);
  const prefix = wordsOf(lead);
  return prefix.length > 0 && prefix.every((word, i) => words[i] === word);
}

/**
 * How a name sits in a record's names, by whole words: in a `generic` name, opening a
 * `brand` name (`Humalog` of `Humalog KwikPen`), or only `inside` a longer brand
 * (`adrenaline` of `Anti Bacterial Hand Gel Adrenaline`), which can be another drug's.
 */
export type NameMatch = 'generic' | 'brand' | 'inside';

/** The {@link NameMatch} of `term`, or undefined when no name holds it. */
export function nameMatch(
  term: string,
  generics: readonly string[],
  brands: readonly string[],
): NameMatch | undefined {
  if (generics.some((name) => containsWords(name, term))) return 'generic';
  if (brands.some((name) => startsWithWords(name, term))) return 'brand';
  return brands.some((name) => containsWords(name, term)) ? 'inside' : undefined;
}

/** True when either name's words hold the other's: `MINOXIDIL` and `MINOXIDIL TOPICAL 2%`. */
export const sharesName = (a: string, b: string) => containsWords(a, b) || containsWords(b, a);

/** True when one of `brands` is `term` word for word, not merely opening with it (`MS` of `MS Contin`). */
export const isWholeBrand = (term: string, brands: readonly string[]) =>
  brands.some((brand) => containsWords(brand, term) && containsWords(term, brand));

/** True when a name in each list is one drug's: they share words, and both join ingredients or neither does. */
export const agreeOnGeneric = (a: readonly string[], b: readonly string[]) =>
  a.some((x) => b.some((y) => sharesName(x, y) && joinsIngredients(x) === joinsIngredients(y)));

/** A name that joins several ingredients (`sitagliptin and metformin`, `a/b`). */
const COMBINATION = /\s(?:and|with)\s|[,;/+]/i;

/** The four-letter suffix a biologic's proper name carries (`ADALIMUMAB-AACF`). */
const BIOLOGIC_SUFFIX = /-[a-z]{4}$/i;

/** Words a generic product name joins its ingredient names with. */
const CONNECTIVES = new Set(['and', 'with', 'in']);

/** Marketed, then discontinued, then anything else (a tentative approval, `None`). */
function marketingRank(status: unknown): number {
  if (status === 'Prescription' || status === 'Over-the-counter') return 2;
  return status === 'Discontinued' ? 1 : 0;
}

/** First tier where two ranks differ decides; positive when `a` ranks higher. */
function compareRanks(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

/** True when each of `words` is a word of the product's ingredient names, or a connective. */
function listsAsIngredient(product: Record<string, unknown>, words: readonly string[]): boolean {
  const own = new Set(ingredientsOf(product).flatMap(wordsOf));
  return words.every((word) => own.has(word) || CONNECTIVES.has(word));
}

/**
 * Rates a product's brand against the typed name: 2 when equal to it, 1 when opening with
 * it, else 0. Two facts about all of `applications` decide what counts:
 *
 * - Once any product lists the name as an ingredient, every brand rates 0. A product can be
 *   named for an ingredient it does not list: `NDA020079` is `METHOTREXATE SODIUM`, and its
 *   ingredients are salts and dextrose.
 * - A brand that opens with the name rates 1 only when some brand is the name and then a
 *   space. `ISOVUE-250` then ranks level with `ISOVUE READI`, while `CORTROPHIN-ZINC`, with
 *   no such brand beside it, stays below `PURIFIED CORTROPHIN GEL`.
 */
function brandTierOf(
  applications: readonly Record<string, unknown>[],
  input: string,
): (product: Record<string, unknown>) => 0 | 1 | 2 {
  const words = wordsOf(input);
  const products = applications.flatMap(productsOf);
  if (products.some((product) => listsAsIngredient(product, words))) return () => 0;
  const hasSpaced = products.some((product) => brandOpening(product, words) === 'spaced');
  return (product) => {
    const opening = brandOpening(product, words);
    if (opening === 'equal') return 2;
    return opening && hasSpaced ? 1 : 0;
  };
}

/**
 * Rank of one Drugs@FDA product as the input drug's own, one number per tier,
 * highest first: `brandTier` (see {@link brandTierOf}) → one ingredient, or several
 * when `key` names a combination → ingredients without a biologic suffix, led
 * by the key's words for a single key → `reference_drug: "Yes"` → an NDA or
 * BLA → marketed over discontinued over tentative.
 */
function productRank(
  product: Record<string, unknown>,
  applicationNumber: string,
  brandTier: number,
  key: string,
): number[] {
  const ingredients = ingredientsOf(product);
  const combination = COMBINATION.test(key);
  const shape = combination ? ingredients.length > 1 : ingredients.length === 1;
  const plain =
    ingredients.length > 0 &&
    ingredients.every((name) => !BIOLOGIC_SUFFIX.test(name)) &&
    (combination || ingredients.some((name) => startsWithWords(name, key)));
  return [
    brandTier,
    Number(shape),
    Number(plain),
    Number(product.reference_drug === 'Yes'),
    Number(/^(?:NDA|BLA)/i.test(applicationNumber)),
    marketingRank(product.marketing_status),
  ];
}

/** A Drugs@FDA application's `products[]`, empty when the record carries none. */
function productsOf(app: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(app.products) ? (app.products as Record<string, unknown>[]) : [];
}

/** The names of a Drugs@FDA product's active ingredients. */
function ingredientsOf(product: Record<string, unknown>): string[] {
  return (Array.isArray(product.active_ingredients) ? product.active_ingredients : [])
    .map((ingredient) => (ingredient as Record<string, unknown>).name)
    .filter((name): name is string => typeof name === 'string');
}

/**
 * A Drugs@FDA application's names, for {@link nameMatch}: its products' brands, and its
 * generic names, openFDA's harmonized ones ahead of each product's own ingredients.
 */
export function applicationNames(app: Record<string, unknown>): {
  brands: string[];
  generics: string[];
} {
  const products = productsOf(app);
  return {
    brands: strings(products.map((product) => product.brand_name)),
    generics: [
      ...strings(openfdaOf(app).generic_name),
      ...strings(products.map((product) => ingredientsOf(product).join(' AND '))),
    ],
  };
}

/**
 * The one active ingredient an application's products list, else null. Also null when that
 * one entry joins several (`CARBIDOPA, LEVODOPA`) or inverts a name (`GONADOTROPIN,
 * CHORIONIC`), which recalls and shortages word another way.
 */
export function soleIngredient(app: Record<string, unknown>): string | null {
  const [ingredient, ...others] = strings(productsOf(app).flatMap(ingredientsOf));
  if (ingredient === undefined || others.length > 0 || joinsIngredients(ingredient)) return null;
  return ingredient;
}

/**
 * A brand or its numbered presentation on a single-ingredient application.
 * Compare the stored suffix with the integer part of the same product's strength
 * (DURAGESIC-37 lists 37.5MCG/HR). Isotopes and pack sizes also end in digits.
 */
export function matchesStrengthBrand(term: string, app: Record<string, unknown>): boolean {
  return productsOf(app).some(({ brand_name, active_ingredients }) => {
    if (typeof brand_name !== 'string' || !Array.isArray(active_ingredients)) return false;
    const suffix = /-([1-9]\d*)$/.exec(brand_name);
    if (!suffix || suffix.index === 0) return false;
    const strength = first(active_ingredients[0]?.strength);
    if (!strength || /^\d+/.exec(strength)?.[0] !== suffix[1]) return false;
    return isWholeBrand(term, [brand_name.slice(0, suffix.index), brand_name]);
  });
}

/** Digits of an application or submission number, for tie-breaks; unnumbered sorts last. */
function ordinal(number: string): number {
  const digits = number.replace(/\D/g, '');
  return digits ? Number(digits) : Number.POSITIVE_INFINITY;
}

/**
 * The input drug's own application among Drugs@FDA `applications`, or undefined
 * when there are none.
 *
 * Ranked on each application's own `products[]`, never its `openfda` block,
 * which openFDA harmonizes for some applications only and which drops a
 * biologic's suffix (`TRASTUZUMAB` for `TRASTUZUMAB-PKRB`). An application
 * ranks as its best product (see {@link productRank}); a tie goes to the lowest
 * application number, the original filing.
 */
export function pickApplication(
  applications: Record<string, unknown>[],
  input: string,
  key: string,
): Record<string, unknown> | undefined {
  let best: Record<string, unknown> | undefined;
  let bestRank: number[] = [];
  let bestOrdinal = Number.POSITIVE_INFINITY;
  const brandTier = brandTierOf(applications, input);
  for (const app of applications) {
    const number = typeof app.application_number === 'string' ? app.application_number : '';
    const products = productsOf(app);
    const rank = (products.length > 0 ? products : [{}])
      .map((product) => productRank(product, number, brandTier(product), key))
      .reduce((a, b) => (compareRanks(a, b) >= 0 ? a : b));
    const appOrdinal = ordinal(number);
    const order = best === undefined ? 1 : compareRanks(rank, bestRank);
    if (order > 0 || (order === 0 && appOrdinal < bestOrdinal)) {
      best = app;
      bestRank = rank;
      bestOrdinal = appOrdinal;
    }
  }
  return best;
}

export interface Approval {
  applicationNumber: string | null;
  /** `submission_status_date` of the original approval, `YYYYMMDD` as stored. */
  approvalDate: string | null;
  brandNames: string[];
  candidates: number;
  marketingStatus: string | null;
  /** `review_priority` of the original approval, verbatim. */
  reviewPriority: string | null;
  sponsor: string | null;
  /** The original approval's class description, else its class code. */
  submissionClass: string | null;
}

/** What an application's original approval contributes to its approval section. */
type OriginalApproval = Pick<Approval, 'approvalDate' | 'reviewPriority' | 'submissionClass'>;

/** An application's `submissions[]`, empty when the record carries none. */
function submissionsOf(app: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(app.submissions) ? (app.submissions as Record<string, unknown>[]) : [];
}

/** Negative when `a` is the earlier original: by date (undated last), then by number. */
function compareOriginals(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const dateA = first(a.submission_status_date);
  const dateB = first(b.submission_status_date);
  if (dateA !== dateB) {
    if (dateA === null) return 1;
    if (dateB === null) return -1;
    return dateA < dateB ? -1 : 1;
  }
  return ordinal(first(a.submission_number) ?? '') - ordinal(first(b.submission_number) ?? '');
}

/**
 * An application's original approval: among its `submissions[]` typed `ORIG` with
 * status `AP`, the earliest `submission_status_date`, ties to the lowest
 * `submission_number` — array order is not chronology. All three facts come from
 * that one submission, and all are null when there is none: a tentative approval
 * only, a record that starts at a supplement, or no `submissions`. No supplement
 * stands in for it.
 */
export function originalApproval(app: Record<string, unknown>): OriginalApproval {
  let original: Record<string, unknown> | undefined;
  for (const submission of submissionsOf(app)) {
    if (submission.submission_type !== 'ORIG' || submission.submission_status !== 'AP') continue;
    if (original === undefined || compareOriginals(submission, original) < 0) original = submission;
  }
  if (original === undefined) {
    return { approvalDate: null, reviewPriority: null, submissionClass: null };
  }
  return {
    approvalDate: first(original.submission_status_date),
    reviewPriority: first(original.review_priority),
    submissionClass:
      first(original.submission_class_code_description) ?? first(original.submission_class_code),
  };
}

/** Supplement classes that change what a label says: a new use, or its text. */
const LABEL_CLASSES = new Set(['EFFICACY', 'LABELING']);

/**
 * How many days a label may predate a supplement and still be taken to carry it: a label
 * is often dated days before the approval of the text it already holds.
 */
const LABEL_LEAD_DAYS = 30;

/**
 * Days since the epoch of a `YYYYMMDD` date, or null when it is not eight digits. Counted
 * in UTC, where every day is 24 hours, so a difference is a whole number of days anywhere.
 */
function dayNumber(date: string | null): number | null {
  const [, year, month, day] = /^(\d{4})(\d{2})(\d{2})$/.exec(date ?? '') ?? [];
  return year === undefined
    ? null
    : Date.UTC(Number(year), Number(month) - 1, Number(day)) / 86_400_000;
}

/**
 * The `submission_status_date` (`YYYYMMDD`) of an application's latest approved efficacy or
 * labeling supplement when it is more than {@link LABEL_LEAD_DAYS} days after a label's
 * `effectiveTime`, else null. Array order is not chronology. A manufacturing, REMS, or
 * tentatively approved supplement never counts, nor does one without a readable date.
 */
export function supplementAfterLabel(
  app: Record<string, unknown>,
  effectiveTime: string | null,
): string | null {
  const labelDay = dayNumber(effectiveTime);
  if (labelDay === null) return null;
  let latest: string | null = null;
  let latestDay = labelDay + LABEL_LEAD_DAYS;
  for (const submission of submissionsOf(app)) {
    if (submission.submission_type !== 'SUPPL' || submission.submission_status !== 'AP') continue;
    if (!LABEL_CLASSES.has(first(submission.submission_class_code) ?? '')) continue;
    const date = first(submission.submission_status_date);
    const day = dayNumber(date);
    if (day !== null && day > latestDay) {
      latest = date;
      latestDay = day;
    }
  }
  return latest;
}

/** The approval section for a picked application, ranked among `candidates` matches. */
export function approvalOf(app: Record<string, unknown>, candidates: number): Approval {
  return {
    applicationNumber: first(app.application_number),
    sponsor: first(app.sponsor_name),
    marketingStatus: deriveMarketingStatus(app),
    ...originalApproval(app),
    brandNames: applicationNames(app).brands,
    candidates,
  };
}

export interface Shortage {
  availability: string | null;
  company: string | null;
  generic_name: string | null;
  /** `MM/DD/YYYY`, as stored. */
  initial_posting_date: string | null;
  namesInput: boolean;
  presentation: string | null;
  product: string | null;
  status: string | null;
  statusCounts: Array<{ status: string | null; count: number }>;
  total: number;
  /** `MM/DD/YYYY`, as stored. */
  update_date: string | null;
}

/** The lead of a shortage presentation (`Hyrimoz` of `Hyrimoz, Injection, …`), or null. */
function presentationLead(rec: Record<string, unknown>): string | null {
  return first(rec.presentation)?.split(',')[0]?.trim() || null;
}

/** Rank brand names over newest-first records. Preserve response order within each tier. */
function shortageMatch(records: Record<string, unknown>[], term: string) {
  const prefix = wordsOf(term);
  const match = (names: string[]) => {
    let longer: string | undefined;
    for (const name of names) {
      const words = wordsOf(name);
      if (!prefix.every((word, i) => words[i] === word)) continue;
      if (words.length === prefix.length) return { name, exact: true };
      longer ??= name;
    }
    return longer ? { name: longer, exact: false } : undefined;
  };
  let longer: { record: Record<string, unknown>; product: string; longerName: string } | undefined;
  for (const record of records) {
    // A matching linked brand keeps its qualifiers even if the presentation drops them.
    const brands = strings(openfdaOf(record).brand_name);
    const linked = match(brands);
    const hit = linked ?? match(strings(presentationLead(record)));
    if (!hit) continue;
    const product = linked?.name ?? brands[0] ?? hit.name;
    if (hit.exact) return { record, product, longerName: null };
    longer ??= { record, product, longerName: hit.name };
  }
  return longer;
}

/**
 * What joins two ingredients, or a drug and its diluent, in a name (`Cefazolin in Dextrose`).
 * Wider than {@link COMBINATION}: `in` joins no active ingredients, so it has no say in
 * ranking applications. `|` joins them in Drugs@FDA (`DAPAGLIFLOZIN || METFORMIN`).
 */
const INGREDIENT_SEPARATOR = /[,;/+|]|\s(?:and|with|in)\s/i;

/**
 * True when `name` joins several ingredients, or a drug and its diluent: a separator with
 * words on both sides, so the stray one that ends `epinephrine;` joins nothing.
 */
export function joinsIngredients(name: string): boolean {
  return name.split(INGREDIENT_SEPARATOR).filter((part) => wordsOf(part).length > 0).length > 1;
}

/**
 * {@link joinsIngredients} for the generic name of a label. When the label lists one substance
 * (`openfda.substance_name`), punctuation sets off a form or a strength (`GLUCAGON INJECTION,
 * SOLUTION`) and only a word joins (`BUPIVACAINE HYDROCHLORIDE IN DEXTROSE`).
 */
export function labelJoinsIngredients(
  generic: string,
  label: Record<string, unknown> | undefined,
): boolean {
  const isOneSubstance = label && strings(openfdaOf(label).substance_name).length === 1;
  return joinsIngredients(isOneSubstance ? generic.replace(/[,;/+|]/g, ' ') : generic);
}

/**
 * The ingredients of a shortage record's `generic_name`: the text before the first word of
 * its `dosage_form`, since a comma from there on is the form's own (`Metformin Hydrochloride
 * Tablet, Extended Release`). The whole name when the record gives no form, or the name
 * does not hold it past its first word.
 */
function ingredientText(genericName: string, dosageForm: string | null): string {
  const form = wordsOf(dosageForm ?? '')[0];
  const words = [...genericName.matchAll(WORD)];
  const at = words.findIndex(([word]) => word.toLowerCase() === form);
  return at > 0 ? genericName.slice(0, words[at]?.index) : genericName;
}

/**
 * True when the shortage feed lists `rec` for the ingredient `key` names and nothing beside
 * it. The name can be the longer (`Sterile Water Injection` for `water`) or the key can
 * (`AZITHROMYCIN DIHYDRATE` for `Azithromycin Tablet`), so either may hold the other.
 */
export function isIngredientAlone(rec: Record<string, unknown>, key: string): boolean {
  const name = first(rec.generic_name) ?? '';
  const ingredients = ingredientText(name, first(rec.dosage_form));
  return (
    !joinsIngredients(ingredients) && (containsWords(name, key) || containsWords(key, ingredients))
  );
}

/**
 * The shortage section over `records`, newest first, of `total` matches. The record shown is
 * the brand's own ({@link shortageMatch}), else the newest for the ingredient alone, else the
 * newest. `keyIsCombination` skips the middle step: a key that names several ingredients
 * has no one ingredient to look for.
 *
 * `longerName` is the brand name matched when it is longer than the input. `listedAs` is
 * every distinct `generic_name` read when the middle step found no record, else empty.
 */
export function summarizeShortage(
  records: Record<string, unknown>[],
  total: number,
  term: string,
  key: string,
  keyIsCombination: boolean,
): { shortage: Shortage | null; longerName: string | null; listedAs: string[] } {
  const own = key === term ? undefined : shortageMatch(records, term);
  const single = own === undefined && !keyIsCombination;
  const alone = single ? records.find((rec) => isIngredientAlone(rec, key)) : undefined;
  const shown = own?.record ?? alone ?? records[0];
  if (shown === undefined) return { shortage: null, longerName: null, listedAs: [] };
  const counts = new Map<string | null, number>();
  for (const rec of records) {
    const status = first(rec.status);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const shortage = {
    status: first(shown.status),
    availability: shown.availability ? truncate(shown.availability as string, 300) : null,
    product: own?.product ?? first(openfdaOf(shown).brand_name) ?? presentationLead(shown),
    generic_name: first(shown.generic_name),
    company: first(shown.company_name),
    presentation: first(shown.presentation),
    initial_posting_date: first(shown.initial_posting_date),
    update_date: first(shown.update_date),
    namesInput: key === term || own !== undefined,
    total,
    statusCounts: [...counts]
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count),
  };
  return {
    shortage,
    longerName: own?.longerName ?? null,
    listedAs:
      single && alone === undefined ? strings(records.map((rec) => first(rec.generic_name))) : [],
  };
}
