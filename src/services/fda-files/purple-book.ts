/**
 * @fileoverview FDA's Purple Book: one record per presentation of a licensed
 * biologic, read from the CSV file FDA posts for each month, some weeks into the
 * next one. A file holds two lists under the same header: this month's changes,
 * then every presentation. How it writes a number, a date, and a missing reference
 * product varies from month to month, and the readers here take every way the files
 * from January 2025 to November 2026 do.
 * @module services/fda-files/purple-book
 */

import type { FileEndpoint } from '@/mcp-server/tools/field-catalog-files.js';
import { dateCell, textCell, toRecord, zeroPadded } from './cells.js';
import { type CsvFile, type FdaFile, fileError, findCsvFile } from './csv-file.js';
import { isDay, monthNumber } from './days.js';
import type { FileContents, FileDataset } from './types.js';

/** What settles the century of a date FDA wrote with a two-digit year. */
interface Era {
  /** The first year a license numbered like this record's can date from. */
  readonly earliest: number;
  /** The year the file is read in. */
  readonly now: number;
}

type Read = (cell: string, era: Era) => string | undefined;

const blaNumber = (cell: string) => zeroPadded(cell, 6);

/** The BLA number as Drugs@FDA spells it. */
const applicationNumber = (cell: string) => {
  const number = blaNumber(cell);
  return number && `BLA${number}`;
};

/** A reference product, which some months read `N/A` where the others are blank. */
const referenceProduct = (cell: string) => (cell === 'N/A' ? undefined : textCell(cell));

/** `13-Mar-24`, how every date reads in some months and part of them in others. */
const SHORT_DATE = /^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/;

/**
 * A date cell. A two-digit year is the one from `first` to `last` that ends so. A
 * cell two years fit, or none, keeps its text: `13-Mar-24` is 1924 on 88 allergenic
 * extracts, where a guess would call them new.
 */
function dateFrom(cell: string, first: number, last: number): string | undefined {
  const [, day, month, digits] = SHORT_DATE.exec(cell) ?? [];
  if (!digits) return dateCell(cell);
  const year = last - ((last - Number(digits)) % 100);
  const date = dateCell(`${month} ${day}, ${year}`);
  return year >= first && year - 100 < first && isDay(date) ? date : textCell(cell);
}

/** The date of something FDA has done. */
const pastDate: Read = (cell, { earliest, now }) => dateFrom(cell, earliest, now);

/** The end of an exclusivity: at most 12 and a half years after a license. */
const expirationDate: Read = (cell, { now }) => dateFrom(cell, now + 13 - 99, now + 13);

/** Each field, the column it comes from, and how its cell reads, in the order a record lists them. */
const FIELDS = [
  ['application_number', 'BLA Number', applicationNumber],
  ['product_number', 'Product Number', (cell) => zeroPadded(cell, 3)],
  ['proprietary_name', 'Proprietary Name', textCell],
  ['proper_name', 'Proper Name', textCell],
  ['applicant', 'Applicant', textCell],
  ['license_type', 'License Type', textCell],
  ['ref_product_proprietary_name', 'Ref. Product Proprietary Name', referenceProduct],
  ['ref_product_proper_name', 'Ref. Product Proper Name', referenceProduct],
  ['interchangeable_approval_date', 'Inter. Approval Date', pastDate],
  ['interchangeable_supplement_number', 'Inter. Supplement Number', textCell],
  ['strength', 'Strength', textCell],
  ['dosage_form', 'Dosage Form', textCell],
  ['route', 'Route of Administration', textCell],
  ['product_presentation', 'Product Presentation', textCell],
  ['marketing_status', 'Marketing Status', textCell],
  ['licensure', 'Licensure', textCell],
  ['approval_date', 'Approval Date', pastDate],
  ['submission_type', 'Submission Type', textCell],
  ['supplement_number', 'Supplement Number', textCell],
  ['bla_number', 'BLA Number', blaNumber],
  ['license_number', 'License Number', (cell) => zeroPadded(cell, 4)],
  ['center', 'Center', textCell],
  ['first_licensure_date', 'Date of First Licensure', pastDate],
  ['ref_product_exclusivity_expiration_date', 'Ref. Product Exclusivity Exp. Date', expirationDate],
  [
    'first_interchangeable_exclusivity_expiration_date',
    'First Interchangeable Exclusivity Exp. Date',
    expirationDate,
  ],
  ['orphan_exclusivity_expiration_date', 'Orphan Exclusivity Exp. Date', expirationDate],
  ['patent_list_provided', 'Patent List Provided', textCell],
  ['monthly_change', 'N/R/U', textCell],
] as const satisfies readonly (readonly [field: string, column: string, read: Read])[];

type Column = (typeof FIELDS)[number][1];

const COLUMNS: readonly Column[] = [...new Set(FIELDS.map(([, column]) => column))];

/** Both lists have this header, and the full one is under the second. */
const isHeader = ([first]: readonly string[]) => first === 'N/R/U';

/** How many months before the current one to look for a posted file. */
const LOOK_BACK_MONTHS = 6;

/** One month's file. */
interface MonthFile extends FdaFile<Column> {
  /** The month FDA posts it under, as `YYYY-MM`. */
  readonly month: string;
}

/** The file for the month `back` months before `now`. */
function monthFile(now: Date, back: number): MonthFile {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back));
  const month = start.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const year = start.getUTCFullYear();
  return {
    columns: COLUMNS,
    isHeader,
    month: start.toISOString().slice(0, 7),
    name: `the Purple Book file for ${month} ${year}`,
    url: `https://www.accessdata.fda.gov/drugsatfda_docs/PurpleBook/${year}/purplebook-search-${month.toLowerCase()}-data-download.csv`,
  };
}

/** The month the file's title row names, as `YYYY-MM`, or the one it is posted under where the title names none. */
function monthCovered(file: MonthFile, preamble: CsvFile['preamble']): string {
  const [, name = '', year] = /\b([A-Za-z]+)[.,]* (\d{4})\b/.exec(preamble[0]?.[0] ?? '') ?? [];
  const month = monthNumber(name);
  return month ? `${year}-${String(month).padStart(2, '0')}` : file.month;
}

function readContents(
  file: MonthFile,
  { preamble, rows }: CsvFile<Column>,
  now: number,
): FileContents {
  const headerAbove = preamble.findLastIndex(isHeader);
  if (headerAbove === -1) {
    throw fileError(
      file,
      "it holds one list of products, not the month's changes and then the full list",
    );
  }
  // Taking the longer list would load the month's changes once a full list is cut short of them.
  const changes = preamble.length - headerAbove - 1;
  if (rows.length < changes) {
    throw fileError(
      file,
      `its last list has ${rows.length} ${rows.length === 1 ? 'product' : 'products'} and the one above it ${changes}, so the last is not the full list`,
    );
  }
  return {
    lastUpdated: monthCovered(file, preamble),
    records: rows.map((row) => {
      const number = blaNumber(row['BLA Number']);
      if (number && !/^\d+$/.test(number)) {
        throw fileError(file, `BLA Number holds "${row['BLA Number']}", which is not a number`);
      }
      // The oldest licenses, renumbered 10xxxx, date from March 13, 1924 on. The rest began
      // as an NDA, which dates from 1938 at the earliest, or were numbered later. A row
      // with no number can be any of them.
      const earliest = number && !number.startsWith('10') ? 1938 : 1924;
      return toRecord(
        Object.fromEntries(
          FIELDS.map(([field, column, read]) => [field, read(row[column], { earliest, now })]),
        ),
      );
    }),
  };
}

export const purpleBook: FileDataset = {
  endpoint: 'drug/purplebook' satisfies FileEndpoint,
  async load(signal) {
    const now = new Date();
    for (let back = 0; back <= LOOK_BACK_MONTHS; back += 1) {
      const file = monthFile(now, back);
      const contents = await findCsvFile(file, signal);
      if (contents) return readContents(file, contents, now.getUTCFullYear());
    }
    throw fileError(
      monthFile(now, 0),
      `the site has not posted it, or the file for any of the ${LOOK_BACK_MONTHS} months before it`,
    );
  },
};
