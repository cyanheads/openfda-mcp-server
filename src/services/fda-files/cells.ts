/**
 * @fileoverview Turns the cells of FDA's CSV files into record values. Each
 * reader answers `undefined` for a blank cell, and {@link toRecord} leaves such a
 * key out, so an absent value is never `''` or a guess.
 * @module services/fda-files/cells
 */

import { calendarDay, monthNumber } from './days.js';
import type { FileRecord } from './types.js';

/** `November 13, 2026`, the month in full or cut to three letters or more. */
const LONG_DATE = /^([A-Za-z]{3,9})\.? (\d{1,2}), ?(\d{4})$/;

/** A cell's text, a run of whitespace as one space. */
export function textCell(cell: string): string | undefined {
  return cell.replace(/\s+/g, ' ').trim() || undefined;
}

/** A number FDA writes at a fixed width, at times without its leading zeros. Other text stays as it is. */
export function zeroPadded(cell: string, width: number): string | undefined {
  return textCell(cell)?.replace(/^\d+$/, (digits) => digits.padStart(width, '0'));
}

/**
 * A date cell as `YYYY-MM-DD`, from `MM/DD/YYYY` or `Month D, YYYY`. A cell that
 * is not a real date (`Date TBD`) keeps its text.
 */
export function dateCell(cell: string): string | undefined {
  const text = textCell(cell);
  if (text === undefined) return;
  const [, name = '', day, year] = LONG_DATE.exec(text) ?? [];
  const month = monthNumber(name);
  return calendarDay(month ? `${month}/${day}/${year}` : text) ?? text;
}

const FLAGS = new Map([
  ['1', true],
  ['yes', true],
  ['0', false],
  ['no', false],
]);

/** A `1`/`0` or `Yes`/`No` cell as a boolean. Anything else is `undefined`, since a guess would read as a fact. */
export function flagCell(cell: string): boolean | undefined {
  return FLAGS.get(cell.trim().toLowerCase());
}

/** The record of these fields without the ones that hold nothing, an empty list included. */
export function toRecord(
  fields: Readonly<Record<string, FileRecord[string] | undefined>>,
): FileRecord {
  return Object.fromEntries(
    Object.entries(fields).filter(
      (entry): entry is [string, FileRecord[string]] =>
        entry[1] !== undefined && !(Array.isArray(entry[1]) && entry[1].length === 0),
    ),
  );
}
