/**
 * @fileoverview Stubs for the datasets read from files FDA publishes: a fetch
 * that answers from a table of URLs, the bodies a file host sends, and a small
 * synthetic dataset for the tests of the shared code.
 * @module tests/helpers/fda-files
 */

import { type Mock, vi } from 'vitest';
import type { FieldEntry, FieldGroup } from '@/mcp-server/tools/field-catalog.js';
import { dateCell, flagCell, textCell, toRecord } from '@/services/fda-files/cells.js';
import { type FdaFile, readCsvFile } from '@/services/fda-files/csv-file.js';
import type { FileDataset } from '@/services/fda-files/types.js';

/** Makes the answer to one request, given what the reader sent. */
export type FileAnswer = (init: RequestInit) => Promise<Response> | Response;

/**
 * Stub the global `fetch` with one answer per URL. A request to any other URL
 * rejects, so a test that must send nothing to openFDA fails when it does. Undo it
 * with `vi.unstubAllGlobals()`.
 */
export function stubFileSite(answers: Readonly<Record<string, FileAnswer>>): Mock<typeof fetch> {
  const site = vi.fn<typeof fetch>(async (input, init = {}) => {
    const answer = answers[String(input)];
    if (!answer) throw new Error(`Unexpected request to ${input}`);
    return await answer(init);
  });
  vi.stubGlobal('fetch', site);
  return site;
}

/** A file served whole. */
export const csv =
  (body: string | Uint8Array<ArrayBuffer>): FileAnswer =>
  () =>
    new Response(body, { headers: { 'content-type': 'text/csv;charset=UTF-8' } });

/** A 404 from the site itself, as for a file not posted yet. */
export const notPosted: FileAnswer = () =>
  new Response('<html><title>Page Not Found</title></html>', { status: 404 });

/** FDA's refusal of a request: a redirect to a page that answers 404. */
export const refused: FileAnswer = () =>
  new Response(null, {
    status: 302,
    headers: { location: '/apology_objects/abuse-detection.html' },
  });

/** An answer with no more to it than its status. */
export const status =
  (code: number, headers?: Record<string, string>): FileAnswer =>
  () =>
    new Response('', { status: code, ...(headers && { headers }) });

/** An answer that never comes: it settles only when the request is aborted. */
export const hangs: FileAnswer = ({ signal }) =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/* --- a synthetic dataset --- */

export const WIDGETS = 'test/widgets';

const field = (path: string, type: FieldEntry['type']): FieldEntry => ({
  path,
  type,
  countable: 'none',
  sortable: 'both',
  caseSensitive: 'none',
  note: `The ${path}`,
});

/** The fields of {@link WIDGETS}, to mock into `FILE_FIELD_CATALOG`. */
export const WIDGET_FIELDS: FieldGroup[] = [
  {
    label: 'Widget',
    fields: [
      field('widget_id', 'string'),
      field('name', 'string'),
      field('maker', 'string'),
      field('strength', 'string'),
      field('kind', 'string'),
      field('made_date', 'date'),
      field('recalled', 'boolean'),
      field('parts.label', 'string'),
      field('parts.added_date', 'date'),
    ],
  },
];

export const WIDGET_FILE = {
  name: 'the widget file',
  url: 'https://files.fda.test/widgets.csv',
  columns: ['Id', 'Name', 'Maker', 'Strength', 'Kind', 'Made', 'Recalled'],
} as const satisfies FdaFile;

export const PART_FILE = {
  name: 'the widget parts file',
  url: 'https://files.fda.test/parts.csv',
  columns: ['Widget', 'Label', 'Added'],
} as const satisfies FdaFile;

/** Seven widgets in file order. W5 lacks most fields, and W6 has a text where a date goes. */
export const WIDGET_CSV = `Id,Name,Maker, Strength ,Kind,Made,Recalled
W1,Alpha-atto,"Dr. Reddy's",40MG/0.8ML,351(k) Interchangeable,"November 13, 2026",No
W2,Alpha-bwwd,Smith & Nephew,8ML,351(k) Biosimilar,"January 5, 2025",No
W3,ALPHA,Viz.ai,"100,000BAU/ML",351(a),"November 13, 2026",Yes
W4,Protégé beta,"Smith Kline, Inc.","10,000BAU/ML",351(a),"March 1, 2024",Yes
W5,N/A,,,,,
W6,Gamma v3.x,Viz  Ai,0.5,Disc*,Date TBD,No
W7,Delta v3.0,Nephew Smith,5,Disc,"February 28, 2026",No
`;

/** Parts of W1, W3, and W4. */
export const PART_CSV = `
Widget,Label,Added
W1,left spring,01/02/2020
W1,right gear,03/04/2024
W3,spring washer,05/06/2022
W4,gear,
`;

/** Both of the dataset's files, served whole. */
export const WIDGET_SITE = {
  [WIDGET_FILE.url]: csv(WIDGET_CSV),
  [PART_FILE.url]: csv(PART_CSV),
};

export const widgets: FileDataset = {
  endpoint: WIDGETS,
  async load(signal) {
    const [{ rows }, parts] = await Promise.all([
      readCsvFile(WIDGET_FILE, signal),
      readCsvFile(PART_FILE, signal),
    ]);
    const records = rows.map((row) =>
      toRecord({
        widget_id: textCell(row.Id),
        name: textCell(row.Name),
        maker: textCell(row.Maker),
        strength: textCell(row.Strength),
        kind: textCell(row.Kind),
        made_date: dateCell(row.Made),
        recalled: flagCell(row.Recalled),
        parts: parts.rows
          .filter((part) => part.Widget === row.Id)
          .map((part) =>
            toRecord({ label: textCell(part.Label), added_date: dateCell(part.Added) }),
          ),
      }),
    );
    return { records, lastUpdated: '2026-11' };
  },
};
