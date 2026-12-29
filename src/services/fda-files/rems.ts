/**
 * @fileoverview FDA's REMS programs (Risk Evaluation and Mitigation Strategies):
 * one record per program, joined from three CSV files FDA writes from the same
 * tables, for programs, their versions, and their products.
 * @module services/fda-files/rems
 */

import type { FileEndpoint } from '@/mcp-server/tools/field-catalog-files.js';
import { decodeEntities } from '@/services/openfda/html-entities.js';
import { dateCell, flagCell, textCell, toRecord, zeroPadded } from './cells.js';
import { type FdaFile, type FileRow, fileError, readCsvFile } from './csv-file.js';
import { calendarDay, isDay } from './days.js';
import type { FileDataset, FileRecord } from './types.js';

const fileUrl = (event: string) =>
  `https://www.accessdata.fda.gov/scripts/cder/rems/index.cfm?event=${event}.page`;

const PROGRAM_FILE = {
  name: 'the REMS program file',
  url: fileUrl('csvAllRems'),
  columns: ['REMSID', 'Drug Name', 'REMS Shared System', 'Website', 'Inactive_Flag'],
} as const satisfies FdaFile;

/** Each requirement, and the version flag that says whether the program has it. */
const REQUIREMENTS = [
  ['medication_guide', 'Medication_Guide_Flag'],
  ['communication_plan', 'Communication_Plan_Flag'],
  ['elements_to_assure_safe_use', 'Elements_to_Assure_Safe_Use_Flag'],
  ['implementation_system', 'Implementation_System_Flag'],
  ['prescriber_certification', 'Prescriber_Certification_Flag'],
  ['dispenser_certification', 'Dispenser_Certification_Flag'],
  ['patient_enrollment', 'Patient_Enrollment_Flag'],
  ['prescriber_training', 'Prescriber_Training_Flag'],
] as const;

/**
 * The status each flag of the newest version gives, the first one set winning.
 * Released comes first: Adempas moved to a shared program in 2022 and was released
 * from it in 2026.
 */
const VERSION_STATUSES = [
  ['Released_Flag', 'released'],
  ['Moved_to_Shared_System_Flag', 'moved to shared system'],
  ['Current_Approved_Flag', 'current'],
] as const;

const VERSION_FILE = {
  name: 'the REMS version file',
  url: fileUrl('csvModification'),
  columns: [
    'REMSID',
    'VersionID',
    'Version_Date',
    'REMS_Goals',
    ...VERSION_STATUSES.map(([column]) => column),
    ...REQUIREMENTS.map(([, column]) => column),
  ],
} as const satisfies FdaFile;

const PRODUCT_FILE = {
  name: 'the REMS product file',
  url: fileUrl('csvRemsProduct'),
  columns: [
    'REMSID',
    'Established_Name',
    'Trade_Name',
    'Dosage_Form',
    'Application_Type',
    'Application_Number',
    'Added_Date',
    'Approval_Date',
    'Withdrawal_Date',
    'Label_Link',
  ],
} as const satisfies FdaFile;

type Program = FileRow<(typeof PROGRAM_FILE.columns)[number]>;
type Version = FileRow<(typeof VERSION_FILE.columns)[number]>;
type Product = FileRow<(typeof PRODUCT_FILE.columns)[number]>;

/**
 * A flag, or `undefined` where the cell is blank. Any other text fails the file:
 * read as unknown, a change in how FDA writes its flags would leave every program
 * without a status, and a search for the current ones would find none.
 */
function flagIn(file: FdaFile, column: string, cell: string): boolean | undefined {
  const flag = flagCell(cell);
  if (flag === undefined && cell !== '') {
    throw fileError(file, `${column} holds "${cell}", which is neither yes nor no`);
  }
  return flag;
}

/**
 * The day of a version, or `''` for the few FDA gives no date, which come before
 * every dated one. Any other text fails the file: read as no date, the newest version
 * would give way to an older one, and the program would keep requirements FDA ended.
 */
function versionDay({ Version_Date }: Version): string {
  const text = dateCell(Version_Date);
  if (text === undefined) return '';
  const day = calendarDay(text);
  if (!day) {
    throw fileError(VERSION_FILE, `Version_Date holds "${Version_Date}", which is not a date`);
  }
  return day;
}

/** The number of a version. Text that is none fails the file, since the order of its rows would settle a tie. */
function versionNumber({ VersionID }: Version): number {
  if (!/^\d+$/.test(VersionID)) {
    throw fileError(VERSION_FILE, `VersionID holds "${VersionID}", which is not a number`);
  }
  return Number(VersionID);
}

/**
 * A program's versions, newest last. The date decides and not `VersionID`, which
 * runs in another order on 128 of 342 programs: by number, Clozapine's newest
 * version is one from 2023 that still required certified pharmacies. The number
 * settles only two versions of one day.
 */
function byDate(versions: readonly Version[]): Version[] {
  return versions.toSorted((a, b) => {
    const [left, right] = [versionDay(a), versionDay(b)];
    if (left !== right) return left < right ? -1 : 1;
    return versionNumber(a) - versionNumber(b);
  });
}

/**
 * Whether a program is in force. `Inactive_Flag` alone reads `Active` on a released
 * program, and `Current_Approved_Flag` alone stays set on one whose products are all
 * withdrawn. `undefined` where the files do not say: no version, or a blank flag
 * ahead of the one that would settle it.
 */
function statusOf(program: Program, newest: Version | undefined): string | undefined {
  if (program.Inactive_Flag === 'Inactive') return 'inactive';
  if (program.Inactive_Flag !== 'Active') {
    if (program.Inactive_Flag === '') return;
    throw fileError(
      PROGRAM_FILE,
      `Inactive_Flag holds "${program.Inactive_Flag}", which is neither Active nor Inactive`,
    );
  }
  if (!newest) return;
  for (const [column, status] of VERSION_STATUSES) {
    const flag = flagIn(VERSION_FILE, column, newest[column]);
    if (flag !== false) return flag && status;
  }
  return;
}

/** Program goals from HTML to plain text, each paragraph and list item on a line of its own. */
function goalsText(html: string): string | undefined {
  const lines = (textCell(html) ?? '')
    .replace(/<li(?: [^<>]*)?> ?(?:<p> ?)?/gi, '\n- ')
    // A `<` before anything but a tag name is text: `[eGFR] < 30 mL/min`.
    .replace(/<\/?[a-z][^<>]*>/gi, '\n')
    .split('\n')
    .map((line) => line.trim());
  return (
    decodeEntities(lines.filter((line) => line !== '' && line !== '-').join('\n')) || undefined
  );
}

/** A set ID opening the link, which some rows follow with a query and one replaces with a PDF address. */
const SET_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;

/** The applications a REMS can cover, as Drugs@FDA writes them ahead of a number. */
const APPLICATION_TYPES = ['NDA', 'ANDA', 'BLA'];

/**
 * The application number as Drugs@FDA spells it: FDA's file puts a backtick ahead of
 * it and has lost some leading zeros. A type or number in other words fails the file.
 * Joined as they stand (`N021880`), they would leave a search for `NDA021880` with no
 * program.
 */
function applicationNumber({ Application_Number, Application_Type }: Product): string | undefined {
  if (Application_Type !== '' && !APPLICATION_TYPES.includes(Application_Type)) {
    throw fileError(
      PRODUCT_FILE,
      `Application_Type holds "${Application_Type}", which is not NDA, ANDA, or BLA`,
    );
  }
  const digits = Application_Number.replace(/^`/, '').trim();
  if (!/^\d*$/.test(digits)) {
    throw fileError(
      PRODUCT_FILE,
      `Application_Number holds "${Application_Number}", which is not a number`,
    );
  }
  const number = zeroPadded(digits, 6);
  return number && `${Application_Type}${number}`;
}

const productRecord = (row: Product): FileRecord =>
  toRecord({
    trade_name: textCell(row.Trade_Name),
    established_name: textCell(row.Established_Name),
    dosage_form: textCell(row.Dosage_Form),
    application_number: applicationNumber(row),
    application_type: textCell(row.Application_Type),
    added_date: dateCell(row.Added_Date),
    approval_date: dateCell(row.Approval_Date),
    withdrawal_date: dateCell(row.Withdrawal_Date),
    label_set_id: SET_ID.exec(row.Label_Link)?.[0].toLowerCase(),
  });

function programRecord(
  program: Program,
  versions: readonly Version[] = [],
  products: readonly Product[] = [],
): FileRecord {
  const dated = byDate(versions);
  const newest = dated.at(-1);
  return toRecord({
    rems_id: program.REMSID,
    rems_name: textCell(program['Drug Name']),
    status: statusOf(program, newest),
    approval_date: dated.map(versionDay).find(isDay),
    version_date: newest && dateCell(newest.Version_Date),
    shared_system: flagIn(PROGRAM_FILE, 'REMS Shared System', program['REMS Shared System']),
    ...(newest &&
      Object.fromEntries(
        REQUIREMENTS.map(([field, column]) => [
          field,
          flagIn(VERSION_FILE, column, newest[column]),
        ]),
      )),
    goals: newest && goalsText(newest.REMS_Goals),
    website: textCell(program.Website),
    products: products.map(productRecord),
  });
}

/** Rows by program. A row whose program the program file lacks fails its file, since dropping it would hide a REMS. */
function byProgram<Row extends { readonly REMSID: string }>(
  file: FdaFile,
  rows: readonly Row[],
  programs: ReadonlySet<string>,
): Map<string, Row[]> {
  const groups = Map.groupBy(rows, (row) => row.REMSID);
  for (const id of groups.keys()) {
    if (!programs.has(id)) {
      throw fileError(
        file,
        `it has rows for REMS ${id}, which the REMS program file does not list`,
      );
    }
  }
  return groups;
}

export const rems: FileDataset = {
  endpoint: 'drug/rems' satisfies FileEndpoint,
  async load(signal) {
    const [programs, versions, products] = await Promise.all([
      readCsvFile(PROGRAM_FILE, signal),
      readCsvFile(VERSION_FILE, signal),
      readCsvFile(PRODUCT_FILE, signal),
    ]);
    const ids = new Set(programs.rows.map((row) => row.REMSID));
    const versionsOf = byProgram(VERSION_FILE, versions.rows, ids);
    const productsOf = byProgram(PRODUCT_FILE, products.rows, ids);
    const lastUpdated = versions.rows.map(versionDay).sort().at(-1);
    if (!lastUpdated) throw fileError(VERSION_FILE, 'no version has a date');
    return {
      lastUpdated,
      records: programs.rows.map((row) =>
        programRecord(row, versionsOf.get(row.REMSID), productsOf.get(row.REMSID)),
      ),
    };
  },
};
