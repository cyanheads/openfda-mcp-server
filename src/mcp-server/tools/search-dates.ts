/**
 * @fileoverview Calendar dates in a caller's `search`, on the fields the catalog
 * types as dates. openFDA reads a year or month alone as its first day, and a
 * day past the end of its month as a different day in each position, so
 * {@link rewriteSearchDates} sends the days the value names and
 * {@link impossibleDate} words the rejection where it names none.
 * drug/shortages also needs compact and unpadded dates rewritten because it
 * accepts epoch milliseconds and indexes values stored as MM/DD/YYYY.
 * @module mcp-server/tools/search-dates
 */

import { isCatalogedDatePath, isCatalogedField } from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';
import {
  type ParsedSearch,
  type SourceSpan,
  scanFieldClauses,
} from '@/mcp-server/tools/search-clauses.js';
import { parseComparedDates, splice } from '@/mcp-server/tools/search-rewrites.js';

/* --- one date value --- */

const LONGEST_DATE = 10;

/** `YYYY`, `YYYYMM`, or `YYYYMMDD`, the form `openfda_count_values` returns these fields' buckets in. */
const COMPACT_DATE = /^(?<year>\d{4})(?:(?<month>\d{2})(?<day>\d{2})?)?$/;
/** `YYYY-M-D`, `YYYY-M`, or either with slashes, one- or two-digit month and day. */
const YEAR_FIRST_DATE =
  /^(?<year>\d{4})(?<separator>[-/])(?<month>\d{1,2})(?:\k<separator>(?<day>\d{1,2}))?$/;
/** `M/D/YYYY`, one- or two-digit month and day, the stored form when zero-padded, or `M/YYYY`. */
const YEAR_LAST_DATE = /^(?<month>\d{1,2})\/(?:(?<day>\d{1,2})\/)?(?<year>\d{4})$/;
/** `2024*`, `202401*`, or `2024-01*`: it matches no stored date, and only one interval starts that way. */
const DATE_PREFIX = /^\d{4}(?:-?\d{2})?\*$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const MONTH_AND_YEAR = new Intl.DateTimeFormat('en', {
  month: 'long',
  timeZone: 'UTC',
  year: 'numeric',
});

/** Gregorian leap year: every fourth year, except centuries not divisible by 400. */
const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** What a value in one of the three date forms names. Every day is `YYYY-MM-DD`. */
type CalendarDate =
  | { readonly kind: 'day'; readonly day: string }
  /** A year or month alone. */
  | { readonly kind: 'interval'; readonly first: string; readonly last: string }
  /** A day 29 to 31 past the end of its month, whose last day is `last`. */
  | { readonly kind: 'past_month_end'; readonly last: string }
  /** A month or day no calendar has, as written. */
  | { readonly kind: 'none'; readonly missing: string };

/** The date a value spells, without its quotes. The length check bounds the work before any pattern runs. */
function readDate(value: string): CalendarDate | undefined {
  if (value.length > LONGEST_DATE) return;
  const match =
    COMPACT_DATE.exec(value) ?? YEAR_FIRST_DATE.exec(value) ?? YEAR_LAST_DATE.exec(value);
  if (!match) return;
  const { year, month, day } = match.groups ?? {};
  const iso = (m: number, d: number) =>
    `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (month === undefined) return { kind: 'interval', first: iso(1, 1), last: iso(12, 31) };
  const m = Number(month);
  // A month outside 1–12 has no entry in the table.
  const monthDays = m === 2 && isLeapYear(Number(year)) ? 29 : DAYS_IN_MONTH[m - 1];
  if (monthDays === undefined) return { kind: 'none', missing: `month ${month}` };
  if (day === undefined) return { kind: 'interval', first: iso(m, 1), last: iso(m, monthDays) };
  const d = Number(day);
  if (d < 1 || d > 31) return { kind: 'none', missing: `day ${day}` };
  return d > monthDays
    ? { kind: 'past_month_end', last: iso(m, monthDays) }
    : { kind: 'day', day: iso(m, d) };
}

/**
 * One term or bound on a cataloged date field, as zero-padded
 * `YYYY-MM-DD` when it spells a real calendar date as `YYYYMMDD`, `M/D/YYYY`,
 * `YYYY-M-D`, or `YYYY/M/D` (one- or two-digit month and day). Any other value comes back
 * unchanged: `*`, epoch milliseconds, a date-time, date math such as `now-30d`,
 * a year or month alone, and a date that does not exist (month 13, 30 February,
 * 29 February outside a leap year). Pass the value without its quotes.
 */
export function canonicalSearchDate(value: string): string {
  const date = readDate(value);
  return date?.kind === 'day' ? date.day : value;
}

/* --- the dates a search holds --- */

/**
 * Where a date stands: on its own, or as a bound compared against the first or
 * the last day of the interval it names. `[`, `>=`, `}`, and `<` compare the
 * first, `]`, `<=`, `{`, and `>` the last.
 */
type Position = 'term' | 'first' | 'last';

/** A calendar date on a cataloged date field. */
interface DateValue {
  readonly date: CalendarDate;
  readonly field: string;
  readonly position: Position;
  readonly quoted: boolean;
  /** The value's characters, without its quotes. */
  readonly span: SourceSpan;
}

/** A slash date ending where a value can. */
const WHOLE_SLASHED_DATE =
  /(?:\d{1,2}\/(?:\d{1,2}\/)?\d{4}|\d{4}\/\d{1,2}(?:\/\d{1,2})?)(?=[\s)]|$)/y;

/** A comparator's bound, a slash date whole. The parser reads its first slash as a regular expression, as openFDA does. */
function comparedSpan(search: string, span: SourceSpan): SourceSpan {
  WHOLE_SLASHED_DATE.lastIndex = span.start;
  if (!WHOLE_SLASHED_DATE.test(search)) return span;
  return { start: span.start, end: WHOLE_SLASHED_DATE.lastIndex };
}

/** The date one span spells in `position`, if it does. A year glued to a slash is part of something longer. */
function dateAt(search: string, { start, end }: SourceSpan, position: Position) {
  if (search[start - 1] === '/' || search[end] === '/') return;
  const text = search.slice(start, end);
  const isPrefix = position === 'term' && DATE_PREFIX.test(text);
  return readDate(isPrefix ? text.slice(0, -1) : text);
}

/**
 * Every calendar date on a date field, in source order: terms, range bounds,
 * comparators, and the same inside a `field:( … )` group. What the parser made
 * of the rest of a slash date after a comparator is passed over.
 */
function* searchDates(
  endpoint: string,
  search: string,
  { clauseNodes }: ParsedSearch,
): Generator<DateValue> {
  let readTo = 0;
  for (const { field, value } of clauseNodes) {
    if (!isCatalogedDatePath(endpoint, field)) continue;
    if (value.kind === 'term') {
      const { quoted, span } = value;
      const date = span.start < readTo ? undefined : dateAt(search, span, 'term');
      if (date) yield { date, field, position: 'term', quoted, span };
    } else if (value.kind === 'range') {
      for (const [index, bound] of value.bounds.entries()) {
        const { quoted } = bound;
        const span = value.open ? comparedSpan(search, bound.span) : bound.span;
        readTo = span.end;
        const isLower = value.open ? value.open === 'upper' : index === 0;
        const position = (isLower ? value.lowerInclusive : !value.upperInclusive)
          ? 'first'
          : 'last';
        const date = dateAt(search, span, position);
        if (date) yield { date, field, position, quoted, span };
      }
    }
  }
}

/** A day in the form the endpoint matches. */
const spelled = (endpoint: string, day: string) =>
  endpoint === 'drug/shortages' ? day : day.replaceAll('-', '');

/** What replaces one date, or `undefined` where it goes out as written or names no day. */
function dateEdit(
  endpoint: string,
  search: string,
  { date, position, quoted, span }: DateValue,
): { span: SourceSpan; text: string } | undefined {
  switch (date.kind) {
    case 'day': {
      const written = search.slice(span.start, span.end);
      // The other endpoints match a compact or unpadded day, and one sent as written keeps its cursors valid.
      const matches = endpoint !== 'drug/shortages' && !written.includes('/');
      if (matches || written === date.day) return;
      return { span, text: position === 'term' && !quoted ? `"${date.day}"` : date.day };
    }
    case 'interval': {
      const first = spelled(endpoint, date.first);
      const last = spelled(endpoint, date.last);
      if (position !== 'term') return { span, text: position === 'first' ? first : last };
      // An unclosed phrase stays, for the delimiter check to reject.
      if (quoted && search[span.end] !== '"') return;
      return {
        span: quoted ? { start: span.start - 1, end: span.end + 1 } : span,
        text: `[${first} TO ${last}]`,
      };
    }
    case 'past_month_end':
      return position === 'last' ? { span, text: spelled(endpoint, date.last) } : undefined;
    case 'none':
      return;
  }
}

/**
 * Send each calendar date on a cataloged date field as the days it names. A year
 * or month alone is a range as a term and the edge its position compares as a
 * bound; a day past the end of its month is the month's last day where the last
 * day is compared. Runs before joined terms are quoted. A date it leaves as
 * written because it does not exist fails in {@link impossibleDate}.
 */
export function rewriteSearchDates(endpoint: string, search: string): string {
  if (!/\d/.test(search)) return search;
  const edits = [...searchDates(endpoint, search, parseComparedDates(search))].flatMap(
    (value) => dateEdit(endpoint, search, value) ?? [],
  );
  return splice(search, edits);
}

/**
 * The rejection for the first date that does not exist, or `undefined`. openFDA
 * matches the wrong records with one: `receivedate:20240231` answers every
 * report up to the end of February, `receivedate:>=20240231` every report. Pass
 * the search as {@link rewriteSearchDates} left it, with its parse.
 */
export function impossibleDate(
  endpoint: string,
  search: string,
  parsed: ParsedSearch,
): string | undefined {
  for (const { date, field, position, span } of searchDates(endpoint, search, parsed)) {
    const holds = `${field} holds "${search.slice(span.start, span.end)}"`;
    if (date.kind === 'none') {
      const [day, month] =
        endpoint === 'drug/shortages' ? ['YYYY-MM-DD', 'YYYY-MM'] : ['YYYYMMDD', 'YYYYMM'];
      return `${holds}, which is not a date: there is no ${date.missing}. To fix it, write a day as ${day} or a whole month as ${month}.`;
    }
    if (date.kind === 'past_month_end' && position !== 'last') {
      const month = MONTH_AND_YEAR.format(new Date(date.last));
      return `${holds}, a date that does not exist: ${month} ends on ${spelled(endpoint, date.last)}. To fix it, write that day or another date that exists.`;
    }
  }
  return;
}

/**
 * Empty-result hint when a search carries a valid `M/D/YYYY` or `YYYY/M/D` date on a field
 * outside the endpoint's catalog (#145). {@link rewriteSearchDates} only
 * converts cataloged date fields, so an uncataloged date field's slash date
 * goes out quoted and never matches openFDA's date index. Returns `undefined`
 * when `total > 0`, when `search` holds no `/`, or when no uncataloged clause
 * holds a calendar slash date. Linear in `search.length`.
 */
export function uncatalogedSlashDateHint(
  endpoint: string,
  search: string | undefined,
  total: number,
): string | undefined {
  if (total > 0 || search === undefined || !search.includes('/')) return;
  for (const { field, value } of scanFieldClauses(search)) {
    if (isCatalogedField(endpoint, field)) continue;
    const spans =
      value.kind === 'term'
        ? [value.span]
        : value.kind === 'range'
          ? value.bounds.map((b) => b.span)
          : [];
    for (const span of spans) {
      const written = search.slice(span.start, span.end);
      if (!written.includes('/')) continue;
      const iso = canonicalSearchDate(written);
      if (iso === written) continue;
      const compact = iso.replaceAll('-', '');
      return `${codeLiteral(field)} is not in this server's date field catalog, so its slash date (${codeLiteral(written)}) was sent as written; if it is an openFDA date field, write it as YYYYMMDD (e.g. ${compact}) or YYYY-MM-DD (e.g. ${iso}).`;
    }
  }
  return;
}
