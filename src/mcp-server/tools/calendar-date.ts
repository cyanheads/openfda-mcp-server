/**
 * @fileoverview What one numeric date value names. The rewrites of a `search`
 * and the search over an FDA data file both read dates here. It imports nothing
 * from this repo, so either can use it without an import cycle.
 * @module mcp-server/tools/calendar-date
 */

const LONGEST_DATE = 10;

/** `YYYY`, `YYYYMM`, or `YYYYMMDD`, the form `openfda_count_values` returns these fields' buckets in. */
const COMPACT_DATE = /^(?<year>\d{4})(?:(?<month>\d{2})(?<day>\d{2})?)?$/;
/** `YYYY-M-D`, `YYYY-M`, or either with slashes, one- or two-digit month and day. */
const YEAR_FIRST_DATE =
  /^(?<year>\d{4})(?<separator>[-/])(?<month>\d{1,2})(?:\k<separator>(?<day>\d{1,2}))?$/;
/** `M/D/YYYY`, one- or two-digit month and day, the stored form when zero-padded, or `M/YYYY`. */
const YEAR_LAST_DATE = /^(?<month>\d{1,2})\/(?:(?<day>\d{1,2})\/)?(?<year>\d{4})$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Gregorian leap year: every fourth year, except centuries not divisible by 400. */
const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** What a value in one of the three date forms names. Every day is `YYYY-MM-DD`. */
export type CalendarDate =
  | { readonly kind: 'day'; readonly day: string }
  /** A year or month alone. */
  | { readonly kind: 'interval'; readonly first: string; readonly last: string }
  /** A day 29 to 31 past the end of its month, whose last day is `last`. */
  | { readonly kind: 'past_month_end'; readonly last: string }
  /** A month or day no calendar has, as written. */
  | { readonly kind: 'none'; readonly missing: string };

/** The date a value spells, without its quotes. The length check bounds the work before any pattern runs. */
export function readDate(value: string): CalendarDate | undefined {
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
