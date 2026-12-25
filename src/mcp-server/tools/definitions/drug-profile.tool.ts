/**
 * @fileoverview Composite tool that resolves one drug name to its FDA identity, then
 * fans out in parallel to the bounded per-drug openFDA endpoints and merges the results
 * into a single profile (identity, label highlights, adverse-event summary, recalls,
 * approval, shortage). Resolving identity once and keying the recall and shortage sub-queries
 * off one fan-out key derived from it is what prevents the identifier drift that breaks naive
 * tool chaining. Identity, label, approval, and shortage are each chosen by a rule — an
 * original packager's label (the newest of equal matches), the drug's own Drugs@FDA
 * application (`pickApplication`), its own shortage record (`summarizeShortage`) — and name
 * the product they describe, all inside one profile deadline.
 * @module mcp-server/tools/definitions/drug-profile
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import {
  agreeOnGeneric,
  applicationNames,
  approvalOf,
  containsWords,
  first,
  joinsIngredients,
  nameMatch,
  openfdaOf,
  originalPackager,
  pickApplication,
  sharesName,
  strings,
  summarizeShortage,
  supplementAfterLabel,
} from '@/mcp-server/tools/drug-profile-sections.js';
import { codeLiteral, recordItem, recordLine, truncate } from '@/mcp-server/tools/format-utils.js';
import { nonBlankString } from '@/mcp-server/tools/schema-utils.js';
import { listed } from '@/mcp-server/tools/search-clauses.js';
import {
  foldDiacritics,
  foldSmartPunctuation,
  SEARCH_REFUSED_CHARACTER,
  SEARCH_WHITESPACE,
  smartPunctuationNotice,
} from '@/mcp-server/tools/search-expression.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import type { OpenFdaQueryParams } from '@/services/openfda/types.js';

/** One run of whitespace or characters openFDA refuses, for reading as one space. */
const REFUSED_RUN = new RegExp(
  `(?:${SEARCH_WHITESPACE.source}|${SEARCH_REFUSED_CHARACTER.source})+`,
  'gu',
);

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
export function searchableName(name: string): string {
  return foldSmartPunctuation(foldDiacritics(name)).text.replace(REFUSED_RUN, ' ').trim();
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
function phrase(term: string): string {
  return term.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/**
 * True when the term keeps an ASCII letter or digit — a word a phrase can match.
 *
 * A phrase with no word matches nothing alone and drops out of an AND, so a name
 * of only punctuation (`*`, `-`, `"""`) would profile whatever records rank first;
 * it raises `blank_drug_name` instead. `*` is no wildcard inside a phrase.
 */
function hasSearchableCharacter(term: string): boolean {
  return /[A-Za-z0-9]/.test(term);
}

/**
 * The name the recall and shortage sub-queries key on, and the Drugs@FDA fallback when the
 * typed name matches no application, unescaped. `term` is the typed name as
 * {@link searchableName} read it.
 *
 * The typed term when it is whole words of the resolved generic name: the caller typed
 * the ingredient, and one label's generic can be a single product's string
 * (`ADALIMUMAB-AACF`, `METFORMIN ER 500 MG`) that misses the rest of the drug's records.
 * Otherwise the resolved generic, then the first brand, then the term — so brand input
 * keys on the generic, never the brand. A resolved name is read through
 * {@link searchableName} too; one with no searchable character falls back to the
 * (already validated) term rather than keying sub-queries off punctuation.
 */
export function fanOutKeyFor(
  term: string,
  genericName: string | null,
  brandName: string | undefined,
): string {
  if (genericName !== null && containsWords(genericName, term)) return term;
  const resolved = searchableName(genericName ?? brandName ?? term);
  return hasSearchableCharacter(resolved) ? resolved : term;
}

/** Profile sections a sub-query populates — the key degradation is reported under. */
const SECTIONS = [
  'identity',
  'label',
  'adverse_events',
  'recalls',
  'approval',
  'shortage',
] as const;
type Section = (typeof SECTIONS)[number];

/**
 * Wall-clock budget for one profile: every request of every round, each retry
 * and backoff included, settles by one instant this far from the start. It sits
 * below the 60 s request timeout MCP SDK clients default to, so a request it
 * cuts lands in `degraded` as a timeout and the call still answers. The
 * service's per-call default (`OPENFDA_CALL_DEADLINE_MS`) bounds one request;
 * this bounds the whole profile.
 */
const PROFILE_DEADLINE_MS = 50_000;

/**
 * Most Drugs@FDA applications ranked for the approval, and most shortage records
 * tallied — openFDA's page ceiling, so one request each. A match total above it
 * is disclosed, never silent.
 */
const CANDIDATE_LIMIT = 100;

const SHORTER_NAME = 'Use a shorter brand or generic name.';
const US_GENERIC_NAME = 'profile its US generic name.';

/** A sub-query that failed, kept so the caller learns the section is unknown rather than absent. */
interface SectionFailure {
  /** Which label lookup failed, for the notice raised when another label is still shown. */
  lookup?: string;
  message: string;
  reason: string;
  section: Section;
  transient: boolean;
}

/**
 * Collects every sub-query failure of one profile run, plus the first global one
 * to rethrow, and holds the caller's signal that decides whether a failure is the
 * caller cancelling.
 */
interface FailureSink {
  failures: SectionFailure[];
  fatal?: unknown;
  signal: AbortSignal;
}

/**
 * Failures that must never be absorbed into a best-effort null section.
 *
 * Auth, permission, and configuration failures are global — every sub-query fails
 * identically, and reporting them as "no data" describes a server misconfiguration
 * as a misspelled drug. Cancellation means the caller is already gone. Returns the
 * reason to report, or null when the failure is genuinely per-section (a rate limit,
 * a 5xx on one endpoint, a rejected query) and best-effort degradation is correct.
 */
function fatalReason(error: unknown): string | null {
  if (!(error instanceof McpError)) return null;
  if (error.code === JsonRpcErrorCode.Unauthorized) return 'unauthorized';
  if (error.code === JsonRpcErrorCode.Forbidden) return 'forbidden';
  if (error.code === JsonRpcErrorCode.ConfigurationError) return 'configuration_error';
  /**
   * fetchWithTimeout raises an abort of the caller's signal as RequestCancelled
   * tagged with this source.
   */
  if ((error.data as { errorSource?: string } | undefined)?.errorSource === 'FetchAborted') {
    return 'cancelled';
  }
  return null;
}

/**
 * Each endpoint encodes the name differently. Only its HTTP response can
 * establish whether the resulting request URI was too long.
 */
function failureReason(error: unknown): string {
  if (!(error instanceof McpError)) return 'unexpected_error';
  if (error.data?.status === 414) return 'query_too_long';
  if (error.code === JsonRpcErrorCode.Timeout) return 'timeout';
  const reason = error.data?.reason;
  return typeof reason === 'string' ? reason : 'upstream_error';
}

/** Generic and brand names from a record's openfda block, for match scoring. */
function openfdaNames(rec: Record<string, unknown>): { generic: string; brand: string } {
  const o = openfdaOf(rec);
  return { generic: first(o.generic_name) ?? '', brand: first(o.brand_name) ?? '' };
}

/** Generic and brand names of a drug/ndc record — its own fields, else its openfda block. */
function ndcNames(rec: Record<string, unknown>): { generic: string; brand: string } {
  const o = openfdaOf(rec);
  return {
    generic: first(rec.generic_name) ?? first(o.generic_name) ?? '',
    brand: first(rec.brand_name) ?? first(o.brand_name) ?? '',
  };
}

/** True when `rec` is an original packager's label filed under `applicationNumber`. */
function isOwnLabelOf(rec: Record<string, unknown>, applicationNumber: string): boolean {
  return (
    originalPackager(rec) === true &&
    strings(openfdaOf(rec).application_number).includes(applicationNumber)
  );
}

/** Truncate a label section (array or string) to a readable length, or null when absent. */
function section(value: unknown, max = 600): string | null {
  const text = Array.isArray(value) ? value.filter((v) => typeof v === 'string').join('\n') : value;
  if (typeof text !== 'string' || text.length === 0) return null;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

interface Identity {
  application_number: string | null;
  brand_names: string[];
  generic_name: string | null;
  is_original_packager: boolean | null;
  manufacturer: string | null;
  product_ndc: string | null;
  rxcui: string | null;
  spl_set_id: string | null;
}

const EMPTY_IDENTITY: Identity = {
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
function identityFromLabel(rec: Record<string, unknown>, preferredApplication?: string): Identity {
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

/** Every generic and brand name the resolved label or drug/ndc record carries, for {@link nameMatch}. */
function resolvedNames(
  label: Record<string, unknown> | undefined,
  { brand_names, generic_name }: Identity,
): { brands: string[]; generics: string[] } {
  const generics = label ? openfdaOf(label).generic_name : generic_name;
  return { brands: brand_names, generics: strings(generics) };
}

/** Build identity from a drug/ndc record (top-level fields + openfda cross-refs). */
function identityFromNdc(rec: Record<string, unknown>): Identity {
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

/**
 * Run a best-effort sub-query: resolve to its result, or null on error.
 *
 * Every failure is recorded in `failures` so the response can name the sections it
 * could not fill. A failure `fatalReason` classifies as global is additionally
 * captured in `fatal` — the handler rethrows it after the round rather than
 * rejecting mid-flight, so a second concurrent fatal never becomes an unhandled
 * rejection.
 *
 * Any failure once the caller's signal has fired is the cancellation, whatever
 * shape it arrives in: a cancel landing while `withRetry` sleeps between attempts
 * rejects with the signal's own reason, which carries no `McpError` code for
 * `fatalReason` to recognize.
 *
 * `lookup` names a label lookup, so a failure can be reported by name when
 * another label still fills the section.
 */
async function settle<T>(
  section: Section,
  fn: () => Promise<T>,
  sink: FailureSink,
  lookup?: string,
): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    const fatal = sink.signal.aborted ? 'cancelled' : fatalReason(error);
    if (fatal !== null) sink.fatal ??= error;
    sink.failures.push({
      section,
      reason: fatal ?? failureReason(error),
      transient: error instanceof McpError && defaultIsTransient(error),
      message: truncate(error instanceof Error ? error.message : String(error), 300),
      ...(lookup !== undefined && { lookup }),
    });
    return null;
  }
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
function bestMatch(
  results: Record<string, unknown>[],
  termLower: string,
  namesOf: (rec: Record<string, unknown>) => { generic: string; brand: string },
): Record<string, unknown> | undefined {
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

export const drugProfileTool = tool('openfda_drug_profile', {
  description:
    "Resolve one drug name to its FDA identity, then fan out in parallel across the bounded per-drug openFDA endpoints and merge into one profile: identity, label highlights, adverse-event summary, recall history, Drugs@FDA approval, and shortage status. Identity and label come from an original packager's label when one matches (identity.is_original_packager says when they do not), approval is the drug's own application ranked over its Drugs@FDA matches, and each section names the product it describes. Replaces chaining openfda_get_drug_label, openfda_search_adverse_events, openfda_search_recalls, openfda_search_drug_approvals, and openfda_search_drug_shortages — and reconciles the identifier drift between endpoints that makes that chaining error-prone. Each section is best-effort: a miss returns null rather than failing the call, and a sub-query the 50 s profile deadline cuts is listed in degraded. For deep dives into any one area, use the dedicated tool.",
  annotations: { readOnlyHint: true },

  input: z.object({
    drug: nonBlankString().describe(
      'Drug name to profile — brand or generic (e.g. "metformin", "Humira", "Glucophage"). Resolved once to an FDA identity; accents and smart punctuation fold to ASCII, and other characters openFDA cannot search (such as ; or ®) read as one space. The Drugs@FDA approval is ranked over this name\'s matches; meta.fanOutKey reports the name the recall and shortage sub-queries searched.',
    ),
  }),
  inputAliases: { drug_name: 'drug', name: 'drug' },

  output: z.object({
    meta: z
      .object({
        drug: z.string().describe('The drug name supplied in the request, echoed back.'),
        resolvedVia: z
          .enum(['label', 'ndc', 'none'])
          .describe(
            'Which endpoint resolved the canonical identity: drug/label, drug/ndc, or none.',
          ),
        fanOutKey: z
          .string()
          .describe(
            'Name the recall/enforcement and shortage sub-queries ran against, and the Drugs@FDA approval search when the input name matches no application — the input term when it is whole words of the resolved generic name (an ingredient such as "metformin" or "adalimumab", so one label\'s product-specific generic does not narrow them), otherwise the resolved generic name, falling back to a brand name, then the input term. When the name is only inside a longer brand, that label can be another drug\'s, so the key is the ingredient of the picked application when its own brand opens with the name, else the label\'s generic when every matched application carries it, else the input term. Derived from the label the name itself matched, before any swap to the approval\'s own label. The adverse-event sub-queries instead key off the input term to match heterogeneous reporter-entered values.',
          ),
      })
      .describe('Request metadata.'),
    identity: z
      .object({
        brand_names: z
          .array(z.string())
          .describe(
            "Brand names on the resolved record: a label's openfda.brand_name, or the drug/ndc record's brand_name.",
          ),
        generic_name: z
          .string()
          .nullable()
          .describe(
            'Generic name (openfda.generic_name) of the resolved label or NDC record — it can name one product (e.g. "ADALIMUMAB-AACF" on a biosimilar\'s label). meta.fanOutKey uses it unless the input term is whole words of it or only inside a longer brand.',
          ),
        product_ndc: z.string().nullable().describe('Representative product NDC, when available.'),
        manufacturer: z
          .string()
          .nullable()
          .describe(
            "Manufacturer on the resolved label (openfda.manufacturer_name), or the drug/ndc record's labeler.",
          ),
        application_number: z
          .string()
          .nullable()
          .describe(
            'Application (NDA, ANDA, BLA) the resolved label or NDC record is filed under. When it differs from approval.applicationNumber, identity and label describe another product than approval does.',
          ),
        is_original_packager: z
          .boolean()
          .nullable()
          .describe(
            "True when openFDA flags the resolved record as the original packager's (openfda.is_original_packager). False for a harmonized record openFDA leaves unflagged, as a repackager's or relabeler's is. Null when openFDA harmonized nothing for the record.",
          ),
        rxcui: z.string().nullable().describe('RxNorm concept unique identifier, when available.'),
        spl_set_id: z
          .string()
          .nullable()
          .describe('SPL set ID for the drug label, when available.'),
      })
      .describe(
        "Identity of one product: an original packager's drug/label record matching the name, else any label matching the name, else a drug/ndc record — replaced by the approval application's own original-packager label whenever the record found is not it. Of labels that match the name equally well, the newest by effective_time.",
      ),
    label: z
      .object({
        effective_time: z
          .string()
          .nullable()
          .describe(
            "Effective date of the label shown (YYYYMMDD); a repackager's label carries its own.",
          ),
        indications: z.string().nullable().describe('Indications and usage (truncated).'),
        warnings: z
          .string()
          .nullable()
          .describe(
            'Warnings (truncated) — boxed warning or warnings_and_cautions for Rx labels, falling back to the OTC-monograph warnings section.',
          ),
        dosage: z.string().nullable().describe('Dosage and administration (truncated).'),
      })
      .nullable()
      .describe(
        'Label highlights from the drug/label record identity was resolved from, or null when no label matched.',
      ),
    adverse_events: z
      .object({
        total: z
          .number()
          .describe(
            'Adverse-event reports naming this drug — every matching report, including those with no seriousness recorded; equals openfda_search_adverse_events meta.total for the same medicinalproduct search.',
          ),
        seriousCount: z
          .number()
          .describe(
            'Reports flagged serious (serious=1). total − seriousCount covers both non-serious reports and those with no seriousness recorded.',
          ),
        topReactions: z
          .array(
            z
              .object({
                term: z.string().describe('MedDRA reaction term.'),
                count: z.number().describe('Reports citing this reaction.'),
              })
              .describe('A reaction term paired with its report count.'),
          )
          .describe('Most-frequent reported reactions, descending.'),
        last_updated: z
          .string()
          .nullable()
          .describe(
            'Date openFDA last updated its adverse-event data (YYYY-MM-DD), which can run weeks behind the rest.',
          ),
      })
      .nullable()
      .describe('Adverse-event summary aggregated over drug/event, or null when unavailable.'),
    recalls: z
      .array(
        z
          .object({
            recall_number: z.string().nullable().describe('FDA recall number (e.g. D-0959-2017).'),
            status: z
              .string()
              .nullable()
              .describe('Recall status (Ongoing, Completed, Terminated).'),
            classification: z.string().nullable().describe('Recall hazard class (Class I/II/III).'),
            reason: z.string().nullable().describe('Reason for recall (truncated).'),
            recalling_firm: z.string().nullable().describe('Firm conducting the recall.'),
            product: z.string().nullable().describe('Product description (truncated).'),
            date: z.string().nullable().describe('Recall initiation or report date (YYYYMMDD).'),
          })
          .describe('A single recall or enforcement action.'),
      )
      .describe(
        'The newest 5 drug/enforcement recall actions whose openfda.generic_name or product_description matches meta.fanOutKey (may be empty); rows can be any firm\'s product of the ingredient, compounded ones included, and recalls_total counts every match. A recall\'s lots (code_info) and distribution_pattern: openfda_search_recalls with category: drug and search recall_number:"<recall_number>".',
      ),
    recalls_total: z
      .number()
      .nullable()
      .describe(
        'Total drug/enforcement reports the recall search matched — recalls lists the newest 5 of them. Null when the recall sub-query failed (listed in degraded): unknown, not zero.',
      ),
    approval: z
      .object({
        applicationNumber: z.string().nullable().describe('NDA, ANDA, or BLA application number.'),
        sponsor: z.string().nullable().describe('Sponsor/applicant name.'),
        marketingStatus: z.string().nullable().describe('Derived marketing/approval status.'),
        approvalDate: z
          .string()
          .nullable()
          .describe(
            "Original approval date (submission_status_date, YYYYMMDD) of the earliest submission typed ORIG with status AP, ties to the lowest submission_number. Null when there is none, as for a tentative approval only or a record starting at a supplement; never a supplement's date.",
          ),
        reviewPriority: z
          .string()
          .nullable()
          .describe('review_priority of that submission, verbatim (STANDARD, PRIORITY, …).'),
        submissionClass: z
          .string()
          .nullable()
          .describe(
            'Class of that submission: submission_class_code_description (e.g. "Type 1 - New Molecular Entity"), else submission_class_code (UNKNOWN on most ANDA originals).',
          ),
        brandNames: z
          .array(z.string())
          .describe("Brand names of the application's products (products.brand_name)."),
        candidates: z
          .number()
          .describe(
            'Drugs@FDA applications the ranked search matched. Above 100, only the first 100 were ranked, and a notice says so.',
          ),
      })
      .nullable()
      .describe(
        "The drug's own Drugs@FDA application, ranked over up to 100 matches of the input name: NDA and BLA applications by openfda.generic_name or products.active_ingredients.name, and any application whose products.brand_name is the name. Ranked on each application's own products: a brand name equal to the input that is not an ingredient name, then one ingredient (several when the name is a combination), then an ingredient without a biologic suffix, then reference_drug Yes, then NDA or BLA, then marketed over discontinued over tentative, then the lowest application number. When the name matches none, the same rank runs over meta.fanOutKey's openfda.generic_name and products.active_ingredients.name matches. Null when nothing matched or the search failed (listed in degraded).",
      ),
    shortage: z
      .object({
        status: z
          .string()
          .nullable()
          .describe(
            'Status of the shown record (Current, To Be Discontinued, or Resolved) — one presentation, not the whole drug; statusCounts tallies every record.',
          ),
        availability: z.string().nullable().describe('Availability note (truncated).'),
        product: z
          .string()
          .nullable()
          .describe(
            "Product the shown record covers: its openfda.brand_name, else its presentation's lead.",
          ),
        generic_name: z
          .string()
          .nullable()
          .describe(
            'How the shortage feed lists the shown record (its own generic_name): ingredients, then dosage form.',
          ),
        company: z.string().nullable().describe('Company the shown record names (company_name).'),
        presentation: z
          .string()
          .nullable()
          .describe('Presentation the shown record covers: product, dosage form, strength, NDC.'),
        initial_posting_date: z
          .string()
          .nullable()
          .describe('When the shown record was first posted (MM/DD/YYYY).'),
        update_date: z
          .string()
          .nullable()
          .describe('When the shown record was last updated (MM/DD/YYYY).'),
        namesInput: z
          .boolean()
          .describe(
            'True when the input keyed the search or its words equal or open a brand name or presentation lead. A longer name triggers a notice. False when none of the examined records names the brand.',
          ),
        total: z
          .number()
          .describe(
            'Shortage records whose generic_name or openfda.generic_name matches meta.fanOutKey.',
          ),
        statusCounts: z
          .array(
            z
              .object({
                status: z.string().nullable().describe('Shortage status.'),
                count: z.number().describe('Records with this status.'),
              })
              .describe('A status paired with its record count.'),
          )
          .describe('Records per status over the newest 100 matches, most frequent first.'),
      })
      .nullable()
      .describe(
        'One drug/shortages record whose generic_name or openfda.generic_name matches meta.fanOutKey. Among the newest 100, prefer an exact brand name, then a whole-word prefix, newest first within each group. Use the presentation before the first comma when no linked brand name matches. With no brand match, show the newest record listed for the ingredient alone (its generic_name names no other ingredient or diluent); when none is, or the key names a combination, show the newest record. Null when no record matches the key or the search failed (listed in degraded).',
      ),
    degraded: z
      .array(
        z
          .object({
            section: z.enum(SECTIONS).describe('Profile section whose sub-query failed.'),
            reason: z
              .string()
              .describe(
                'Machine-readable failure reason (e.g. query_too_long for HTTP 414, rate_limited, upstream_error, query_error, or timeout when the profile deadline cut the request).',
              ),
            message: z.string().describe('Upstream failure message for this section, truncated.'),
          })
          .describe('One failed sub-query and why it failed.'),
      )
      .describe(
        'Sub-queries that failed upstream, empty when every section resolved. A section listed here is unknown, not absent — a null section with no entry here matched nothing for its search.',
      ),
  }),

  errors: [
    {
      reason: 'query_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'All profile sections failed and every failed request returned HTTP 414 (URL too long).',
      recovery: SHORTER_NAME,
      retryable: false,
    },
    {
      reason: 'blank_drug_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The drug name carries no searchable character — no ASCII letter or digit.',
      recovery:
        'Supply a brand or generic drug name with at least one searchable character, for example "metformin".',
    },
  ],

  enrichment: {
    sectionsFound: z
      .number()
      .describe(
        'How many profile sections (label, adverse_events, recalls, approval, shortage) returned data.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        "Guidance when smart punctuation was folded, the drug could not be resolved, upstream errors degraded the profile, no label or Drugs@FDA application matched the name, the name is only part of a longer brand that may be another drug, a failed label lookup left another label shown, the label predates its application's latest efficacy or labeling supplement by over 30 days, the shortage matched a longer name, no shortage record is listed for the ingredient alone, the approval ranking or shortage counts covered only the first 100 matches, or none of the recalls shown names the input. Absent otherwise.",
      ),
  },

  async handler(input, ctx) {
    const svc = getOpenFdaService();
    // Read once: the phrases, the label ranking, and the fan-out key all use these words.
    const folded = foldSmartPunctuation(foldDiacritics(input.drug));
    const term = folded.text.replace(REFUSED_RUN, ' ').trim();
    const foldNotice = smartPunctuationNotice(folded.folds);
    /**
     * Guard on searchable content, not on the raw input: a name made only of
     * punctuation survives the schema, and its wordless phrases would return an
     * unrelated record set as a "profile".
     */
    if (!hasSearchableCharacter(term)) {
      throw ctx.fail(
        'blank_drug_name',
        `"${input.drug}" has no ASCII letter or digit to search for, so it cannot be resolved to an FDA drug.`,
      );
    }
    /**
     * Escaped once here; every interpolation below uses the escaped form, so a
     * new sub-query cannot reintroduce the defect by interpolating `term` raw.
     */
    const termPhrase = phrase(term);

    const sink: FailureSink = { failures: [], signal: ctx.signal };
    /**
     * One instant for every request of every round, so retries and backoffs in
     * successive rounds cannot add up past the client's request timeout.
     */
    const deadline = { deadlineAtMs: Date.now() + PROFILE_DEADLINE_MS };
    const query = (endpoint: string, params: OpenFdaQueryParams) =>
      svc.query(endpoint, params, ctx, deadline);
    const termLower = term.toLowerCase();

    /**
     * 1. Resolve identity and select the approval in one round. The label search
     * asks for an original packager's label, so a repackager's never stands in for
     * the drug. The Drugs@FDA selection searches the typed name — NDAs and BLAs by
     * ingredient, any application by brand — so the drug's own application is
     * among the candidates `pickApplication` ranks.
     */
    const nameClauses = `openfda.generic_name:"${termPhrase}" OR openfda.brand_name:"${termPhrase}"`;
    const [flaggedRes, selectionRes] = await Promise.all([
      settle(
        'label',
        () =>
          query('drug/label', {
            search: `(${nameClauses}) AND openfda.is_original_packager:true`,
            limit: 5,
          }),
        sink,
        'the original-packager label search',
      ),
      settle(
        'approval',
        () =>
          query('drug/drugsfda', {
            search: `((openfda.generic_name:"${termPhrase}" OR products.active_ingredients.name:"${termPhrase}") AND (application_number:NDA* OR application_number:BLA*)) OR (products.brand_name:"${termPhrase}" AND NOT products.active_ingredients.name:"${termPhrase}")`,
            limit: CANDIDATE_LIMIT,
          }),
        sink,
      ),
    ]);
    /**
     * A global failure (bad key, forbidden endpoint, caller gone): more requests
     * would only widen the blast radius.
     */
    if (sink.fatal) throw sink.fatal;

    let labelRecord = flaggedRes
      ? bestMatch(flaggedRes.results, termLower, openfdaNames)
      : undefined;
    let ndcRecord: Record<string, unknown> | undefined;
    // 2. No original packager's label matched: any label, with drug/ndc beside it.
    if (!labelRecord) {
      const [labelRes, ndcRes] = await Promise.all([
        settle(
          'label',
          () => query('drug/label', { search: nameClauses, limit: 5 }),
          sink,
          'the label search',
        ),
        settle(
          'identity',
          () =>
            query('drug/ndc', {
              search: `generic_name:"${termPhrase}" OR brand_name:"${termPhrase}"`,
              limit: 5,
            }),
          sink,
        ),
      ]);
      if (sink.fatal) throw sink.fatal;
      labelRecord = labelRes ? bestMatch(labelRes.results, termLower, openfdaNames) : undefined;
      if (!labelRecord && ndcRes) ndcRecord = bestMatch(ndcRes.results, termLower, ndcNames);
    }

    let resolvedVia: 'label' | 'ndc' | 'none' = labelRecord ? 'label' : ndcRecord ? 'ndc' : 'none';
    let identity: Identity = labelRecord
      ? identityFromLabel(labelRecord)
      : ndcRecord
        ? identityFromNdc(ndcRecord)
        : EMPTY_IDENTITY;

    /**
     * A name only inside a longer brand can belong to another drug, so that record's
     * generic neither ranks the applications nor keys the sub-queries. The ingredient of
     * an application whose own brand opens with the name does, else the label's generic when
     * every application matched carries it (`Contin` of `MS Contin`, not `Diskus`, which
     * several drugs' brands hold), else the name itself.
     */
    const matched = resolvedNames(labelRecord, identity);
    const insideOnly = nameMatch(term, matched.generics, matched.brands) === 'inside';
    const nameKey = insideOnly
      ? term
      : fanOutKeyFor(term, identity.generic_name, identity.brand_names[0]);
    const picked = selectionRes ? pickApplication(selectionRes.results, term, nameKey) : undefined;
    const pickedNames = picked && applicationNames(picked);
    const pickMatch = pickedNames && nameMatch(term, pickedNames.generics, pickedNames.brands);
    const isOneDrugs =
      picked !== undefined &&
      selectionRes?.results.every((app) =>
        agreeOnGeneric(applicationNames(app).generics, matched.generics),
      );
    let keySource = identity.generic_name ?? identity.brand_names[0] ?? null;
    if (insideOnly && pickMatch === 'brand') keySource = pickedNames?.generics[0] ?? null;
    else if (insideOnly && !isOneDrugs) keySource = null;
    const key = insideOnly ? fanOutKeyFor(term, keySource, undefined) : nameKey;

    /**
     * 3. Fan out in parallel off the resolved identity. Structured endpoints key off
     * that key — a typed ingredient, else the resolved generic name; the free-text
     * adverse-event field keys off the user's term, which matches the heterogeneous
     * reporter-entered medicinalproduct values with better recall. Recalls and the
     * approval fallback also search each record's own field for the key: openFDA fills
     * `openfda.*` only on the records it could harmonize. The shortage search also reads
     * `openfda.generic_name`: the feed's own `generic_name` words combinations, salts, and
     * formulations its own way (`Semaglutide Tablet` where the label says `ORAL
     * SEMAGLUTIDE`). Each OR is a whole search, which the service wraps in one pair of
     * parentheses; a clause AND-ed beside one must group the OR first, since openFDA
     * reads `a OR b AND c` as `a +b +c`.
     */
    const keyPhrase = phrase(key);
    // Read off the name the key came from: a `;` between its ingredients is a space in the key.
    const keyIsCombination = joinsIngredients(key === term ? folded.text : (keySource ?? key));
    const pickNumber = picked ? first(picked.application_number) : null;
    if (labelRecord && pickNumber !== null) identity = identityFromLabel(labelRecord, pickNumber);
    // The label in hand is not the picked application's own: look that one up.
    const ownLabelFor =
      pickNumber !== null && !(labelRecord && isOwnLabelOf(labelRecord, pickNumber))
        ? pickNumber
        : null;
    const eventSearch = `patient.drug.medicinalproduct:"${termPhrase}"`;
    const [
      eventTotalRes,
      reactionsRes,
      seriousRes,
      recallsRes,
      shortageRes,
      ownLabelRes,
      fallbackRes,
    ] = await Promise.all([
      /**
       * The match total. A count response carries no total, and summing the
       * `serious` buckets would drop every report with no seriousness recorded.
       */
      settle('adverse_events', () => query('drug/event', { search: eventSearch, limit: 0 }), sink),
      settle(
        'adverse_events',
        () =>
          query('drug/event', {
            search: eventSearch,
            count: 'patient.reaction.reactionmeddrapt.exact',
            limit: 5,
          }),
        sink,
      ),
      settle(
        'adverse_events',
        () => query('drug/event', { search: eventSearch, count: 'serious' }),
        sink,
      ),
      settle(
        'recalls',
        () =>
          query('drug/enforcement', {
            search: `openfda.generic_name:"${keyPhrase}" OR product_description:"${keyPhrase}"`,
            sort: 'report_date:desc',
            limit: 5,
          }),
        sink,
      ),
      settle(
        'shortage',
        () =>
          query('drug/shortages', {
            search: `generic_name:"${keyPhrase}" OR openfda.generic_name:"${keyPhrase}"`,
            sort: 'update_date:desc',
            limit: CANDIDATE_LIMIT,
          }),
        sink,
      ),
      /**
       * Newest first, so the application's newest label is on the page whatever number it
       * has. The name searches stay unsorted: by date, newer combinations would take the
       * places plain labels hold.
       */
      ownLabelFor === null
        ? null
        : settle(
            'label',
            () =>
              query('drug/label', {
                search: `openfda.application_number:"${phrase(ownLabelFor)}" AND openfda.is_original_packager:true`,
                sort: 'effective_time:desc',
                limit: 5,
              }),
            sink,
            `the original-packager label search for ${ownLabelFor}`,
          ),
      // The name matched no NDA, BLA, or brand: rank the fan-out key's matches instead.
      selectionRes?.results.length === 0
        ? settle(
            'approval',
            () =>
              query('drug/drugsfda', {
                search: `openfda.generic_name:"${keyPhrase}" OR products.active_ingredients.name:"${keyPhrase}"`,
                limit: CANDIDATE_LIMIT,
              }),
            sink,
          )
        : null,
    ]);

    /**
     * Auth/config failures and cancellation stay accessible to the caller rather
     * than collapsing into an empty best-effort profile.
     */
    if (sink.fatal) throw sink.fatal;

    // 4. Merge sections (best-effort: absent/failed → null).
    const ownLabel = ownLabelRes
      ? bestMatch(ownLabelRes.results, termLower, openfdaNames)
      : undefined;
    if (ownLabel && ownLabelFor !== null) {
      labelRecord = ownLabel;
      identity = identityFromLabel(ownLabel, ownLabelFor);
      resolvedVia = 'label';
    }

    const label = labelRecord
      ? {
          effective_time: first(labelRecord.effective_time),
          indications: section(labelRecord.indications_and_usage),
          /**
           * Rx SPL labels carry safety text in boxed_warning / warnings_and_cautions;
           * the bare `warnings` field is the OTC-monograph section and is null for
           * most prescription drugs. Fall back through the Rx sections first.
           */
          warnings: section(
            labelRecord.boxed_warning ?? labelRecord.warnings_and_cautions ?? labelRecord.warnings,
          ),
          dosage: section(labelRecord.dosage_and_administration),
        }
      : null;

    let adverse_events: {
      total: number;
      seriousCount: number;
      topReactions: Array<{ term: string; count: number }>;
      last_updated: string | null;
    } | null = null;
    /**
     * All three sub-queries or nothing: a failed one leaves the section unknown
     * (listed in `degraded`) rather than reported beside an invented figure.
     */
    if (eventTotalRes && reactionsRes && seriousRes) {
      const topReactions = reactionsRes.results.map((r) => ({
        term: String(r.term),
        count: Number(r.count ?? 0),
      }));
      const { total, lastUpdated } = eventTotalRes.meta;
      const seriousBucket = seriousRes.results.find((b) => String(b.term) === '1');
      // A matched set with no serious=1 bucket has no serious reports.
      const seriousCount = Number(seriousBucket?.count ?? 0);
      if (topReactions.length > 0 || total > 0) {
        adverse_events = {
          total,
          seriousCount,
          topReactions,
          // `unknown` is the service's word for a response that carried no date.
          last_updated: lastUpdated === 'unknown' ? null : lastUpdated,
        };
      }
    }

    const recalls = (recallsRes?.results ?? []).map((rec) => ({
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
    }));
    // Unknown, not zero, when the recall sub-query failed.
    const recalls_total = recallsRes ? recallsRes.meta.total : null;

    const fallbackPick = fallbackRes ? pickApplication(fallbackRes.results, term, key) : undefined;
    const approval =
      picked && selectionRes
        ? approvalOf(picked, selectionRes.meta.total)
        : fallbackPick && fallbackRes
          ? approvalOf(fallbackPick, fallbackRes.meta.total)
          : null;

    const { shortage, longerName, listedAs } = shortageRes
      ? summarizeShortage(shortageRes.results, shortageRes.meta.total, term, key, keyIsCombination)
      : { shortage: null, longerName: null, listedAs: [] };

    const sectionsFound = [
      label,
      adverse_events,
      recalls.length > 0 ? recalls : null,
      approval,
      shortage,
    ].filter((s) => s != null).length;

    /**
     * One entry per section, not per sub-query — the three adverse-event calls share
     * a section — in section order. A label in hand still fills the section, so a
     * label lookup that failed beside it is named in a notice instead; a failed
     * drug/ndc lookup matters only while identity stays unresolved.
     */
    const failed = new Map<Section, SectionFailure>();
    for (const failure of sink.failures) {
      if (failure.section === 'label' && labelRecord) continue;
      if (failure.section === 'identity' && resolvedVia !== 'none') continue;
      // A retry can fill a section only if every failed lookup is transient. Keep 414 guidance first.
      const prior = failed.get(failure.section);
      if (prior?.reason === 'query_too_long' || (prior && !prior.transient && failure.transient)) {
        continue;
      }
      failed.set(failure.section, failure);
    }
    const degraded = SECTIONS.flatMap((section) => {
      const failure = failed.get(section);
      return failure ? [{ section, reason: failure.reason, message: failure.message }] : [];
    });
    if (
      failed.size === SECTIONS.length &&
      sink.failures.every((f) => f.reason === 'query_too_long')
    ) {
      throw ctx.fail('query_too_long');
    }

    ctx.log.info('Drug profile completed', {
      drug: term,
      resolvedVia,
      sectionsFound,
      approval: approval?.applicationNumber ?? null,
      degradedSections: degraded.map((d) => d.section),
    });

    /**
     * The brand the name is only part of, on the record finally shown. The key confirms
     * that record when it came from a sound match and names the same generic, and so does
     * the application the name opens a brand of, when the label is filed under it.
     */
    const shownNames = resolvedNames(labelRecord, identity);
    const confirmed =
      (!insideOnly || pickMatch === 'brand') &&
      (shownNames.generics.some((generic) => sharesName(generic, key)) ||
        (pickMatch === 'brand' && identity.application_number === pickNumber));
    const shownMatch = nameMatch(term, shownNames.generics, shownNames.brands);
    let longerBrands: readonly string[] = [];
    if (shownMatch === 'inside') longerBrands = shownNames.brands;
    // The approval's own label can lack the name: `Verapamil Hydrochloride` for `VERELAN PM`.
    else if (shownMatch === undefined && pickMatch === 'inside') {
      longerBrands = pickedNames?.brands ?? [];
    }
    const longerBrand = confirmed
      ? undefined
      : longerBrands.find((brand) => containsWords(brand, term));

    // `notice` is last-wins, so every condition this call raises is joined into one.
    const notices: string[] = [];
    if (foldNotice) notices.push(foldNotice);
    if (degraded.length > 0) {
      /**
       * Never attribute an upstream failure to a misspelled drug — say which
       * sections failed and why, and only then note an unresolved identity.
       */
      const detail = degraded.map((d) => `${d.section} (${d.reason})`).join(', ');
      const retry = degraded.filter((d) => failed.get(d.section)?.transient);
      const advice = sink.failures.every((f) => f.transient)
        ? ' Retry for a complete profile.'
        : retry.length > 0
          ? ` Retry for ${retry.map((d) => d.section).join(', ')}.`
          : '';
      notices.push(
        `Partial profile — these sections failed upstream and are unknown, not empty: ${detail}.${advice}${
          resolvedVia === 'none'
            ? ' Identity was not resolved either, which may be a consequence of the same failures.'
            : ''
        }`,
      );
    } else if (resolvedVia === 'none' && sectionsFound === 0) {
      notices.push(
        `Could not resolve ${codeLiteral(input.drug)} to an FDA drug. Check the spelling, try the generic name, or query openfda_get_drug_label / openfda_lookup_ndc directly.`,
      );
    } else if (resolvedVia !== 'label' && approval === null && key.toLowerCase() === termLower) {
      /**
       * Nothing failed, so every search named here ran and missed. An approval makes the
       * name a US one, and under any other key the sections describe that key's drug.
       */
      const missed =
        resolvedVia === 'none'
          ? `No drug label, NDC Directory listing, or Drugs@FDA application matched ${codeLiteral(term)}`
          : `No drug label or Drugs@FDA application matched ${codeLiteral(term)}, only an NDC Directory listing`;
      const events = adverse_events
        ? ' Adverse events are reports that used the name as typed.'
        : '';
      notices.push(
        `${missed}, so an empty section describes that name, not the drug.${events} If US labels use another name for this drug, ${US_GENERIC_NAME}`,
      );
    }
    if (longerBrand !== undefined) {
      const sections: string[] = resolvedVia === 'none' ? [] : ['identity'];
      if (label) sections.push('label');
      if (approval && pickMatch === 'inside') sections.push('approval');
      const generic = identity.generic_name
        ? ` (generic ${codeLiteral(identity.generic_name)})`
        : '';
      const advice =
        key === term && !notices.some((notice) => notice.endsWith(US_GENERIC_NAME))
          ? ` If US labels use another name for the drug you mean, ${US_GENERIC_NAME}`
          : '';
      notices.push(
        `${codeLiteral(term)} is only part of the brand name ${codeLiteral(longerBrand)}${generic}, so ${listed(sections)} may describe another drug; recalls and shortage were searched under ${codeLiteral(key)}.${advice}`,
      );
    }
    /**
     * A failed lookup could only have found a label the rule ranks above the one
     * shown — unless the one shown is already the picked application's own, where it
     * could at most have found a newer label of that application.
     */
    const failedLookups = sink.failures.filter((f) => f.section === 'label');
    let shorten = degraded.some((d) => d.reason === 'query_too_long');
    if (
      labelRecord &&
      failedLookups.length > 0 &&
      !(pickNumber !== null && isOwnLabelOf(labelRecord, pickNumber))
    ) {
      const lookups = failedLookups.map((f) => `${f.lookup} (${f.reason})`).join(', ');
      const owner = identity.manufacturer ? `${identity.manufacturer}'s` : "an unnamed labeler's";
      const filing = identity.application_number
        ? `, filed under ${identity.application_number}`
        : '';
      shorten ||= failedLookups.some((f) => f.reason === 'query_too_long');
      const advice = failedLookups.every((f) => f.transient)
        ? " Retry for the drug's own label."
        : '';
      notices.push(
        `Label lookup partly failed — ${lookups}; the label shown is ${owner}${filing}.${advice}`,
      );
    }
    /**
     * Read on the shown label's own application, which can differ from the approval's, and
     * only among the records already fetched: one that is not there leaves the age unsaid.
     */
    const { application_number: labelApplication } = identity;
    if (label && labelApplication !== null) {
      const application = [...(selectionRes?.results ?? []), ...(fallbackRes?.results ?? [])].find(
        (app) => first(app.application_number) === labelApplication,
      );
      const approved = application && supplementAfterLabel(application, label.effective_time);
      if (approved) {
        notices.push(
          `The label shown is dated ${label.effective_time}, and the latest efficacy or labeling supplement Drugs@FDA lists on ${labelApplication} was approved ${approved}, so the label may not carry recent changes.`,
        );
      }
    }
    if (shorten) notices.push(SHORTER_NAME);
    if (longerName) {
      notices.push(
        `The shortage record matched the longer name ${codeLiteral(longerName)}. The name alone cannot confirm the same formulation or strength.`,
      );
    }
    if (shortage && listedAs.length > 0) {
      const window = shortage.total > CANDIDATE_LIMIT ? `newest ${CANDIDATE_LIMIT} ` : '';
      notices.push(
        `None of the ${window}matching shortage records is listed under ${codeLiteral(key)} alone; they are listed as ${listedAs.map(codeLiteral).join(', ')}.`,
      );
    }
    if (approval && approval.candidates > CANDIDATE_LIMIT) {
      notices.push(
        `Approval was ranked over the first ${CANDIDATE_LIMIT} of ${approval.candidates} matching Drugs@FDA applications, so the drug's own application may lie beyond them.`,
      );
    }
    if (shortage && shortage.total > CANDIDATE_LIMIT) {
      notices.push(
        `Shortage status counts cover the newest ${CANDIDATE_LIMIT} of ${shortage.total} matching records.`,
      );
    }
    if (
      recalls.length > 0 &&
      key.toLowerCase() !== termLower &&
      !recalls.some((r) => r.product?.toLowerCase().includes(termLower))
    ) {
      notices.push(
        `Recalls were searched under fan-out key ${codeLiteral(key)} and none of the listed products names ${codeLiteral(term)}; for recalls naming it specifically, call openfda_search_recalls with category: "drug" and search ${codeLiteral(`product_description:"${termPhrase}"`)}.`,
      );
    }

    ctx.enrich({ sectionsFound });
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      meta: { drug: input.drug, resolvedVia, fanOutKey: key },
      identity,
      label,
      adverse_events,
      recalls,
      recalls_total,
      approval,
      shortage,
      degraded,
    };
  },

  format: (result) => {
    const {
      identity,
      label,
      adverse_events,
      recalls,
      recalls_total,
      approval,
      shortage,
      degraded,
      meta,
    } = result;
    /**
     * The drug name and the fan-out key (the typed term, when it keys the
     * sub-queries) are caller text, so each rides as a code literal: a span in
     * the line, or a fence on the lines after it when the value holds a break —
     * the name as typed can, the key never does (`searchableName`). The emphasis
     * closes before the key all the same.
     */
    const lines: string[] = [
      `# Drug profile: ${codeLiteral(meta.drug)}`,
      `_Resolved via: ${meta.resolvedVia}_ · fan-out key: ${codeLiteral(meta.fanOutKey)}`,
      '',
    ];

    /**
     * Ahead of the sections themselves, so an empty section is never read as
     * "no FDA record" when the sub-query behind it actually failed.
     */
    if (degraded.length > 0) {
      lines.push(`## Degraded (${degraded.length} section${degraded.length === 1 ? '' : 's'})`);
      lines.push('These sub-queries failed upstream — the data below is unknown, not absent:');
      for (const d of degraded) {
        lines.push(recordLine`- **${d.section}** — ${d.reason}: ${d.message}`);
      }
      lines.push('');
    }

    lines.push('## Identity');
    lines.push(
      recordLine`**Brand names:** ${identity.brand_names.length ? identity.brand_names.join(', ') : 'n/a'}`,
      recordLine`**Generic name:** ${identity.generic_name ?? 'n/a'}`,
      recordLine`**Product NDC:** ${identity.product_ndc ?? 'n/a'}`,
      recordLine`**Manufacturer:** ${identity.manufacturer ?? 'n/a'} | **Application number:** ${identity.application_number ?? 'n/a'} | **Original packager:** ${
        identity.is_original_packager === null
          ? 'n/a'
          : identity.is_original_packager
            ? 'yes'
            : "no — openFDA does not flag this record as the original packager's"
      }`,
      recordLine`**RxCUI:** ${identity.rxcui ?? 'n/a'}`,
      recordLine`**SPL set ID:** ${identity.spl_set_id ?? 'n/a'}`,
    );
    lines.push('');

    lines.push('## Label');
    if (label) {
      lines.push(
        recordLine`**Effective date:** ${label.effective_time ?? 'n/a'}`,
        recordLine`**Indications:** ${label.indications ?? 'n/a'}`,
        recordLine`**Warnings:** ${label.warnings ?? 'n/a'}`,
        recordLine`**Dosage:** ${label.dosage ?? 'n/a'}`,
      );
    } else if (degraded.some((d) => d.section === 'label')) {
      lines.push('Unknown — the label search failed upstream (see Degraded).');
    } else {
      lines.push('No label on file.');
    }
    lines.push('');

    lines.push('## Adverse events');
    if (adverse_events) {
      lines.push(
        recordLine`**Total reports:** ${adverse_events.total} | **Serious count:** ${adverse_events.seriousCount} | **Data updated:** ${adverse_events.last_updated ?? 'n/a'}`,
      );
      lines.push('**Top reactions** (term — count):');
      if (adverse_events.topReactions.length) {
        for (const r of adverse_events.topReactions) {
          lines.push(`- ${recordItem(r.term)}: ${r.count}`);
        }
      } else {
        lines.push('- none');
      }
    } else if (degraded.some((d) => d.section === 'adverse_events')) {
      lines.push('Unknown — the adverse-event search failed upstream (see Degraded).');
    } else {
      lines.push('No adverse-event data.');
    }
    lines.push('');

    lines.push(
      `## Recalls (${recalls_total === null ? 'unknown' : `${recalls.length} of ${recalls_total}`})`,
    );
    if (recalls_total === null) {
      lines.push('Unknown — the recall search failed upstream (see Degraded).');
    } else if (recalls.length) {
      for (const r of recalls) {
        lines.push(
          recordLine`- **Recall number:** ${r.recall_number ?? 'n/a'} · **Status:** ${r.status ?? 'n/a'} · **Classification:** ${r.classification ?? 'n/a'} · **Recalling firm:** ${r.recalling_firm ?? 'n/a'} · **Date:** ${r.date ?? 'n/a'}`,
        );
        lines.push(recordLine`  **Product:** ${r.product ?? 'n/a'}`);
        lines.push(recordLine`  **Reason:** ${r.reason ?? 'n/a'}`);
      }
    } else {
      lines.push(
        'No drug/enforcement report matches the fan-out key in openfda.generic_name or product_description. Reports naming the drug another way are not covered; openfda_search_recalls searches any field.',
      );
    }
    lines.push('');

    lines.push('## Approval');
    if (approval) {
      const { candidates } = approval;
      lines.push(
        recordLine`**Application number:** ${approval.applicationNumber ?? 'n/a'} | **Sponsor:** ${approval.sponsor ?? 'n/a'} | **Marketing status:** ${approval.marketingStatus ?? 'n/a'}`,
        recordLine`**Approval date:** ${approval.approvalDate ?? 'n/a'} | **Review priority:** ${approval.reviewPriority ?? 'n/a'} | **Submission class:** ${approval.submissionClass ?? 'n/a'}`,
        recordLine`**Brand names:** ${approval.brandNames.length ? approval.brandNames.join(', ') : 'n/a'}`,
        candidates > CANDIDATE_LIMIT
          ? `**Candidates ranked:** the first ${CANDIDATE_LIMIT} of ${candidates} matching applications — the drug's own may lie past them`
          : `**Candidates ranked:** ${candidates} matching application${candidates === 1 ? '' : 's'}`,
      );
      // Each section names its own product: identity and approval can be two applications.
      if (
        identity.application_number !== null &&
        approval.applicationNumber !== null &&
        identity.application_number !== approval.applicationNumber
      ) {
        lines.push(
          recordLine`The ${label ? 'identity and label above come' : 'identity above comes'} from ${identity.application_number}, a different application.`,
        );
      }
    } else if (degraded.some((d) => d.section === 'approval')) {
      lines.push('Unknown — the Drugs@FDA search failed upstream (see Degraded).');
    } else {
      lines.push(
        'No Drugs@FDA application matches the drug name as an NDA or BLA ingredient or as a brand name, nor the fan-out key in openfda.generic_name or products.active_ingredients.name. openfda_search_drug_approvals searches any field.',
      );
    }
    lines.push('');

    lines.push('## Shortage');
    if (shortage) {
      const counts = shortage.statusCounts.map((c) => `${c.status ?? 'n/a'} ${c.count}`).join(', ');
      lines.push(
        recordLine`**Status:** ${shortage.status ?? 'n/a'}`,
        recordLine`**Availability:** ${shortage.availability ?? 'n/a'}`,
        recordLine`**Product:** ${shortage.product ?? 'n/a'} | **Company:** ${shortage.company ?? 'n/a'}`,
        recordLine`**Generic name:** ${shortage.generic_name ?? 'n/a'}`,
        recordLine`**Presentation:** ${shortage.presentation ?? 'n/a'}`,
        recordLine`**Initial posting date:** ${shortage.initial_posting_date ?? 'n/a'} | **Update date:** ${shortage.update_date ?? 'n/a'}`,
        shortage.total > CANDIDATE_LIMIT
          ? recordLine`**Records:** ${shortage.total} — by status over the newest ${CANDIDATE_LIMIT}: ${counts}`
          : recordLine`**Records:** ${shortage.total} — by status: ${counts}`,
      );
      if (!shortage.namesInput) {
        const window =
          shortage.total > CANDIDATE_LIMIT ? ` among the newest ${CANDIDATE_LIMIT}` : '';
        lines.push(
          `No shortage record${window} names ${codeLiteral(meta.drug)} itself; the record above matched the fan-out key.`,
        );
      }
    } else if (degraded.some((d) => d.section === 'shortage')) {
      lines.push('Unknown — the shortage search failed upstream (see Degraded).');
    } else {
      lines.push(
        'No drug/shortages record matches the fan-out key in generic_name or openfda.generic_name. Records naming the drug another way are not covered; openfda_search_drug_shortages searches any field.',
      );
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
