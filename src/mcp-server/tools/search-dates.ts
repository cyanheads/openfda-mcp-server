/**
 * @fileoverview Convert calendar dates on cataloged search fields to YYYY-MM-DD.
 * drug/shortages also needs compact and unpadded dates rewritten because it
 * accepts epoch milliseconds and indexes values stored as MM/DD/YYYY.
 * @module mcp-server/tools/search-dates
 */

import { isCatalogedDatePath, isCatalogedField } from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';
import { type SourceSpan, scanFieldClauses } from '@/mcp-server/tools/search-clauses.js';

const LONGEST_DATE = 10;

/** `YYYYMMDD`, the form `openfda_count_values` returns these fields' buckets in. */
const COMPACT_DATE = /^(\d{4})(\d{2})(\d{2})$/;
/** `M/D/YYYY`, one- or two-digit month and day, the stored form when zero-padded. */
const SLASHED_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
/** `YYYY-M-D`, one- or two-digit month and day. */
const DASHED_DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Gregorian leap year: every fourth year, except centuries not divisible by 400. */
const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * The year, month, and day a value spells in one of the three date forms. Every
 * group takes part in a match; the defaults only satisfy `noUncheckedIndexedAccess`.
 */
function dateParts(value: string): { year: string; month: string; day: string } | undefined {
  const yearFirst = COMPACT_DATE.exec(value) ?? DASHED_DATE.exec(value);
  if (yearFirst) {
    const [, year = '', month = '', day = ''] = yearFirst;
    return { year, month, day };
  }
  const slashed = SLASHED_DATE.exec(value);
  if (slashed) {
    const [, month = '', day = '', year = ''] = slashed;
    return { year, month, day };
  }
  return;
}

/**
 * One term or bound on a cataloged date field, as zero-padded
 * `YYYY-MM-DD` when it spells a real calendar date as `YYYYMMDD`, `M/D/YYYY`, or
 * `YYYY-M-D` (one- or two-digit month and day). Any other value comes back
 * unchanged: `*`, epoch milliseconds, a date-time, date math such as `now-30d`,
 * and a date that does not exist (month 13, 30 February, 29 February outside a
 * leap year). Pass the value without its quotes. The length check bounds the
 * work before any pattern runs.
 */
export function canonicalSearchDate(value: string): string {
  if (value.length > LONGEST_DATE) return value;
  const parts = dateParts(value);
  if (!parts) return value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  // A month outside 1–12 has no entry in the table.
  const monthDays = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  if (monthDays === undefined || day < 1 || day > monthDays) return value;
  return `${parts.year}-${parts.month.padStart(2, '0')}-${parts.day.padStart(2, '0')}`;
}

/**
 * Rewrite slash dates on cataloged date fields after spacing and before quoting
 * joined terms. Keep compact and dashed spellings outside drug/shortages for
 * cursor compatibility. Explicit clauses have disjoint value spans in source
 * order when groups are skipped, so one pass preserves all other syntax.
 */
export function rewriteSearchDates(endpoint: string, search: string): string {
  const shortages = endpoint === 'drug/shortages';
  if (!shortages && !search.includes('/')) return search;
  const pieces: string[] = [];
  let copiedTo = 0;
  const rewrite = (span: SourceSpan, quote: boolean) => {
    const written = search.slice(span.start, span.end);
    if (!shortages && !written.includes('/')) return;
    const date = canonicalSearchDate(written);
    if (date === written) return;
    pieces.push(search.slice(copiedTo, span.start), quote ? `"${date}"` : date);
    copiedTo = span.end;
  };

  for (const { field, value } of scanFieldClauses(search)) {
    if (!isCatalogedDatePath(endpoint, field)) continue;
    if (value.kind === 'term') rewrite(value.span, !value.quoted);
    else if (value.kind === 'range') {
      for (const { span } of value.bounds) rewrite(span, false);
    }
  }

  if (pieces.length === 0) return search;
  pieces.push(search.slice(copiedTo));
  return pieces.join('');
}

/**
 * The empty-result hint for a search holding a `field:(…)` group on one of the
 * four date fields, or `undefined` when it holds none. {@link rewriteSearchDates}
 * keeps a group's date format, so `update_date:(20261120 OR 20261119)`
 * matches nothing; the hint names the first such group's field and the form to
 * write. One {@link scanFieldClauses} pass, so linear in the length of the query.
 *
 * Pass the normalized query and add the returned text to the tool's
 * no-match notice, which only a zero-total page carries.
 */
export function shortageDateGroupHint(search: string | undefined): string | undefined {
  if (search === undefined) return;
  const group = scanFieldClauses(search).find(
    ({ field, value }) => value.kind === 'group' && isCatalogedDatePath('drug/shortages', field),
  );
  if (!group) return;
  return `Dates inside the ${group.field}:(...) group keep their original format, so write each one YYYY-MM-DD.`;
}

/**
 * Empty-result hint when a search carries a valid `M/D/YYYY` date on a field
 * outside the endpoint's catalog (#145). {@link rewriteSearchDates} only
 * converts cataloged date fields, so an uncataloged date field's slash date
 * goes out quoted and never matches openFDA's date index. Returns `undefined`
 * when `total > 0`, when `search` holds no `/`, or when no uncataloged clause
 * holds a calendar `M/D/YYYY` value. Linear in `search.length`.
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
      if (!SLASHED_DATE.test(written)) continue;
      const iso = canonicalSearchDate(written);
      if (iso === written) continue;
      const compact = iso.replaceAll('-', '');
      return `${codeLiteral(field)} is not in this server's date field catalog, so its slash date (${codeLiteral(written)}) was sent as written; if it is an openFDA date field, write it as YYYYMMDD (e.g. ${compact}) or YYYY-MM-DD (e.g. ${iso}).`;
    }
  }
  return;
}
