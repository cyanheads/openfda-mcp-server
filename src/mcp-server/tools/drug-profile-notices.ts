/**
 * @fileoverview The notice an `openfda_drug_profile` carries: what a reader has to know
 * before trusting a section, such as one that failed upstream, a product that may be
 * another drug, a label older than its approval history, or a tally over the first page
 * only. Each condition is one function returning its sentence or undefined, and
 * `profileNotice` joins them, since a call raises one notice.
 * @module mcp-server/tools/drug-profile-notices
 */

import type { SectionFailure } from '@/mcp-server/tools/drug-profile-failures.js';
import {
  type DrugName,
  type FanOut,
  type Identity,
  isOwnLabelOf,
  phrase,
  resolvedNames,
} from '@/mcp-server/tools/drug-profile-identity.js';
import {
  type AdverseEvents,
  type Approval,
  CANDIDATE_LIMIT,
  containsWords,
  first,
  type LabelHighlights,
  nameMatch,
  type Recall,
  type Shortage,
  sharesName,
  supplementAfterLabel,
} from '@/mcp-server/tools/drug-profile-sections.js';
import { codeLiteral, listed } from '@/mcp-server/tools/format-utils.js';
import { smartPunctuationNotice } from '@/mcp-server/tools/search-expression.js';

/** What to do about a name too long for a request URL. */
export const SHORTER_NAME = 'Use a shorter brand or generic name.';

const US_GENERIC_NAME = 'profile its US generic name.';

/** The finished profile, as far as a notice reads it. */
interface Profile {
  adverse_events: AdverseEvents | null;
  approval: Approval | null;
  identity: Identity;
  label: LabelHighlights | null;
  meta: { drug: string; resolvedVia: 'label' | 'ndc' | 'none' };
  recalls: readonly Recall[];
  recalls_total: number | null;
  shortage: Shortage | null;
}

/** How the profile came about, which its sections alone do not show. */
export interface ProfileTrace {
  /** Every Drugs@FDA application the approval searches returned. */
  applications: readonly Record<string, unknown>[];
  /** Every failed sub-query, those another lookup made up for included. */
  failures: readonly SectionFailure[];
  fanOut: FanOut;
  /** The label shown. */
  labelRecord: Record<string, unknown> | undefined;
  name: DrugName;
  /** The records behind the recalls listed, whose descriptions those rows cut short. */
  recallRecords: readonly Record<string, unknown>[];
  sectionsFound: number;
  /** What the shown shortage record was matched and listed as (`summarizeShortage`). */
  shortageNames: { listedAs: readonly string[]; longerName: string | null };
  /** The failure reported for each section left unfilled. */
  unfilled: readonly SectionFailure[];
}

/**
 * Never attribute an upstream failure to a misspelled drug — say which sections failed
 * and why, and only then note an unresolved identity.
 */
function failedSections({ meta }: Profile, { failures, unfilled }: ProfileTrace): string {
  const detail = unfilled.map((f) => `${f.section} (${f.reason})`).join(', ');
  const retry = unfilled.filter((f) => f.transient);
  let advice = '';
  if (failures.every((f) => f.transient)) advice = ' Retry for a complete profile.';
  else if (retry.length > 0) advice = ` Retry for ${retry.map((f) => f.section).join(', ')}.`;
  const unresolved =
    meta.resolvedVia === 'none'
      ? ' Identity was not resolved either, which may be a consequence of the same failures.'
      : '';
  return `Partial profile — these sections failed upstream and are unknown, not empty: ${detail}.${advice}${unresolved}`;
}

/**
 * Nothing failed, yet the name is on no US label or application. An approval makes the
 * name a US one, and under any other key the sections describe that key's drug.
 */
function unknownName(profile: Profile, { fanOut, name }: ProfileTrace): string | undefined {
  const { adverse_events, approval, meta } = profile;
  const { term } = name;
  if (meta.resolvedVia === 'label' || approval !== null) return;
  if (fanOut.key.toLowerCase() !== term.toLowerCase()) return;
  const missed =
    meta.resolvedVia === 'none'
      ? `No drug label, NDC Directory listing, or Drugs@FDA application matched ${codeLiteral(term)}`
      : `No drug label or Drugs@FDA application matched ${codeLiteral(term)}, only an NDC Directory listing`;
  const events = adverse_events ? ' Adverse events are reports that used the name as typed.' : '';
  return `${missed}, so an empty section describes that name, not the drug.${events} If US labels use another name for this drug, ${US_GENERIC_NAME}`;
}

/** What the profile as a whole failed to find: sections, any record at all, or a US name. */
function coverage(profile: Profile, trace: ProfileTrace): string | undefined {
  if (trace.unfilled.length > 0) return failedSections(profile, trace);
  if (profile.meta.resolvedVia === 'none' && trace.sectionsFound === 0) {
    return `Could not resolve ${codeLiteral(profile.meta.drug)} to an FDA drug. Check the spelling, try the generic name, or query openfda_get_drug_label / openfda_lookup_ndc directly.`;
  }
  return unknownName(profile, trace);
}

/**
 * The brand the name is only part of, on the record finally shown, or undefined when
 * that record is confirmed as the drug's. The key confirms it when it came from a sound
 * match and names the same generic, and so does the application the name opens a brand
 * of, when the label is filed under it.
 */
function longerBrand(identity: Identity, trace: ProfileTrace): string | undefined {
  const { insideOnly, key, picked } = trace.fanOut;
  const { term } = trace.name;
  const shown = resolvedNames(trace.labelRecord, identity);
  const confirmed =
    (!insideOnly || picked?.match === 'brand') &&
    (shown.generics.some((generic) => sharesName(generic, key)) ||
      (picked?.match === 'brand' && identity.application_number === picked.number));
  if (confirmed) return;
  const match = nameMatch(term, shown.generics, shown.brands);
  let brands: readonly string[] = [];
  if (match === 'inside') brands = shown.brands;
  // The approval's own label can lack the name: `Verapamil Hydrochloride` for `VERELAN PM`.
  else if (match === undefined && picked?.match === 'inside') brands = picked.brands;
  return brands.find((brand) => containsWords(brand, term));
}

/** The name is only part of a longer brand, so the sections read off it may be another drug's. */
function partOfBrand(
  { approval, identity, label, meta }: Profile,
  trace: ProfileTrace,
  adviceGiven: boolean,
): string | undefined {
  const { fanOut, name } = trace;
  const brand = longerBrand(identity, trace);
  if (brand === undefined) return;
  const sections: string[] = meta.resolvedVia === 'none' ? [] : ['identity'];
  if (label) sections.push('label');
  if (approval && fanOut.picked?.match === 'inside') sections.push('approval');
  const generic = identity.generic_name ? ` (generic ${codeLiteral(identity.generic_name)})` : '';
  const advice =
    fanOut.key === name.term && !adviceGiven
      ? ` If US labels use another name for the drug you mean, ${US_GENERIC_NAME}`
      : '';
  const brandToo = fanOut.searchesBrand ? `, recalls under ${codeLiteral(name.term)} too` : '';
  return `${codeLiteral(name.term)} is only part of the brand name ${codeLiteral(brand)}${generic}, so ${listed(sections)} may describe another drug; recalls and shortage were searched under ${codeLiteral(fanOut.key)}${brandToo}.${advice}`;
}

/**
 * Label lookups that failed beside the label shown. A failed one could only have found a
 * label the rule ranks above it — unless it is already the picked application's own,
 * where the lookup could at most have found a newer label of that application.
 */
function missedLabels({ failures, fanOut, labelRecord }: ProfileTrace): readonly SectionFailure[] {
  const own = fanOut.picked?.number ?? null;
  if (!labelRecord || (own !== null && isOwnLabelOf(labelRecord, own))) return [];
  return failures.filter((f) => f.section === 'label');
}

function labelLookup(
  { application_number, manufacturer }: Identity,
  missed: readonly SectionFailure[],
): string | undefined {
  if (missed.length === 0) return;
  const lookups = missed.map((f) => `${f.lookup} (${f.reason})`).join(', ');
  const owner = manufacturer ? `${manufacturer}'s` : "an unnamed labeler's";
  const filing = application_number ? `, filed under ${application_number}` : '';
  const advice = missed.every((f) => f.transient) ? " Retry for the drug's own label." : '';
  return `Label lookup partly failed — ${lookups}; the label shown is ${owner}${filing}.${advice}`;
}

/**
 * Read on the shown label's own application, which can differ from the approval's, and
 * only among the records already fetched: one that is not there leaves the age unsaid.
 */
function labelAge(
  { identity: { application_number }, label }: Profile,
  { applications }: ProfileTrace,
): string | undefined {
  if (!label || application_number === null) return;
  const application = applications.find(
    (app) => first(app.application_number) === application_number,
  );
  const approved = application && supplementAfterLabel(application, label.effective_time);
  if (!approved) return;
  return `The label shown is dated ${label.effective_time}, and the latest efficacy or labeling supplement Drugs@FDA lists on ${application_number} was approved ${approved}, so the label may not carry recent changes.`;
}

function shortageName(
  { shortage }: Profile,
  { fanOut, shortageNames: { listedAs, longerName } }: ProfileTrace,
): string | undefined {
  if (longerName) {
    return `The shortage record matched the longer name ${codeLiteral(longerName)}. The name alone cannot confirm the same formulation or strength.`;
  }
  if (!shortage || listedAs.length === 0) return;
  const window = shortage.total > CANDIDATE_LIMIT ? `newest ${CANDIDATE_LIMIT} ` : '';
  return `None of the ${window}matching shortage records is listed under ${codeLiteral(fanOut.shortageKey)} alone; they are listed as ${listedAs.map(codeLiteral).join(', ')}.`;
}

function rankedPart({ approval }: Profile): string | undefined {
  if (!approval || approval.candidates <= CANDIDATE_LIMIT) return;
  return `Approval was ranked over the first ${CANDIDATE_LIMIT} of ${approval.candidates} matching Drugs@FDA applications, so the drug's own application may lie beyond them.`;
}

function talliedPart({ shortage }: Profile): string | undefined {
  if (!shortage || shortage.total <= CANDIDATE_LIMIT) return;
  return `Shortage status counts cover the newest ${CANDIDATE_LIMIT} of ${shortage.total} matching records.`;
}

/**
 * The recalls came back under another name than the one typed, and none of those listed
 * holds it. Once the search took the brand too and every match is listed, a search for it
 * alone would find nothing more.
 */
function recallNames(
  { recalls, recalls_total }: Profile,
  { fanOut, name, recallRecords }: ProfileTrace,
): string | undefined {
  const { term } = name;
  if (recalls.length === 0 || fanOut.key.toLowerCase() === term.toLowerCase()) return;
  if (recallRecords.some((r) => containsWords(first(r.product_description) ?? '', term))) return;
  const typed = codeLiteral(term);
  const brand = fanOut.searchesBrand ? ` and brand ${typed},` : '';
  const isComplete = fanOut.searchesBrand && recalls_total === recalls.length;
  const pointer = isComplete
    ? ''
    : `; for recalls naming it specifically, call openfda_search_recalls with category: "drug" and search ${codeLiteral(`product_description:"${phrase(term)}"`)}`;
  return `Recalls were searched under fan-out key ${codeLiteral(fanOut.key)}${brand} and none of the listed products names ${typed}${pointer}.`;
}

/** Every condition the profile raises, joined into its one notice, or undefined when none. */
export function profileNotice(profile: Profile, trace: ProfileTrace): string | undefined {
  const covered = coverage(profile, trace);
  const missed = missedLabels(trace);
  const tooLong = [...trace.unfilled, ...missed].some((f) => f.reason === 'query_too_long');
  const notices = [
    smartPunctuationNotice(trace.name.folds),
    covered,
    partOfBrand(profile, trace, covered?.endsWith(US_GENERIC_NAME) ?? false),
    labelLookup(profile.identity, missed),
    labelAge(profile, trace),
    tooLong ? SHORTER_NAME : undefined,
    shortageName(profile, trace),
    rankedPart(profile),
    talliedPart(profile),
    trace.fanOut.key !== trace.fanOut.shortageKey
      ? `Recalls under ${codeLiteral(trace.fanOut.key)} can include other forms. The shortage search used ${codeLiteral(trace.fanOut.shortageKey)}.`
      : undefined,
    recallNames(profile, trace),
  ].filter((notice) => notice !== undefined);
  return notices.length > 0 ? notices.join(' ') : undefined;
}
