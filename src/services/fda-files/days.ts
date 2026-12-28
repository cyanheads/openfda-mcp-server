/**
 * @fileoverview Days in a file dataset: how records hold one, and which one a
 * cell or a search value names. A search takes every spelling openFDA takes on
 * its own date fields, so a date query carries over.
 * @module services/fda-files/days
 */

import { readDate } from '@/mcp-server/tools/calendar-date.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a value is a day as records hold one, `YYYY-MM-DD`. */
export const isDay = (value: unknown): value is string =>
  typeof value === 'string' && DAY.test(value);

/** The day a numeric date spells, as `YYYY-MM-DD`, or `undefined` for any other text or a day that does not exist. */
export function calendarDay(text: string): string | undefined {
  const date = readDate(text);
  return date?.kind === 'day' ? date.day : undefined;
}

/** The UTC day of `date`, or `undefined` past the year 9999. */
function dayOf(date: Date): string | undefined {
  const day = date.toISOString().slice(0, 10);
  return isDay(day) ? day : undefined;
}

/** Milliseconds since 1970, from 1973 on. */
const EPOCH_MS = /^\d{12,13}$/;

/** `now`, `now-30d`, or `now-1y+6M`, with an optional rounding to the day. */
const RELATIVE = /^now((?:[+-]\d{1,4}[yMwdhHms]){0,3})(?:\/d)?$/;

const UNIT_MS = new Map([
  ['w', 604_800_000],
  ['d', 86_400_000],
  ['h', 3_600_000],
  ['H', 3_600_000],
  ['m', 60_000],
  ['s', 1_000],
]);

/** Move `date` by whole months, a day past the end of the new month as its last. */
function addMonths(date: Date, months: number): void {
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
}

/**
 * The day a search value names, as `YYYY-MM-DD`, or `undefined` when it names
 * none. `now` is the current time in epoch milliseconds. A year or month alone
 * names no day: `rewriteSearchDates` has already made it a range.
 */
export function dayNamed(text: string, now: number): string | undefined {
  const day = calendarDay(text);
  if (day) return day;
  if (EPOCH_MS.test(text)) return dayOf(new Date(Number(text)));
  const steps = RELATIVE.exec(text)?.[1];
  if (steps === undefined) return;
  const date = new Date(now);
  for (const [, count, unit = ''] of steps.matchAll(/([+-]\d+)(\w)/g)) {
    const amount = Number(count);
    if (unit === 'y' || unit === 'M') addMonths(date, unit === 'y' ? amount * 12 : amount);
    else date.setTime(date.getTime() + amount * (UNIT_MS.get(unit) as number));
  }
  return dayOf(date);
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
] as const;

/** The number of a month by its English name, `1` for January, or `undefined`. Three letters are enough. */
export function monthNumber(name: string): number | undefined {
  const at = MONTHS.findIndex((month) => month.startsWith(name.toLowerCase()));
  return name.length < 3 || at === -1 ? undefined : at + 1;
}
