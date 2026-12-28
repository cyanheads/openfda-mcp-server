/**
 * @fileoverview FDA's list of AI-enabled medical devices: one record per
 * authorization, read from the one CSV file FDA replaces every few months.
 * @module services/fda-files/ai-enabled-devices
 */

import type { FileEndpoint } from '@/mcp-server/tools/field-catalog-files.js';
import { dateCell, textCell, toRecord } from './cells.js';
import { type FdaFile, fileError, readCsvFile } from './csv-file.js';
import { isDay } from './days.js';
import type { FileDataset } from './types.js';

const AI_DEVICE_FILE = {
  name: 'the list of AI-enabled devices',
  url: 'https://www.fda.gov/media/178541/download',
  columns: [
    'Date of Final Decision',
    'Submission Number',
    'Device',
    'Company',
    'Panel (Lead)',
    'Primary Product Code',
  ],
} as const satisfies FdaFile;

const WINDOWS_1252 = new TextDecoder('windows-1252');

/**
 * A cell's text. Some punctuation reached FDA's UTF-8 file as the number it has in
 * Windows-1252, a control character: U+0099 for a trademark sign.
 */
const punctuated = (cell: string) =>
  textCell(
    cell.replace(/[\u0080-\u009F]/g, (char) =>
      WINDOWS_1252.decode(Uint8Array.of(char.charCodeAt(0))),
    ),
  );

export const aiEnabledDevices: FileDataset = {
  endpoint: 'device/ai-enabled' satisfies FileEndpoint,
  async load(signal) {
    const { rows } = await readCsvFile(AI_DEVICE_FILE, signal);
    const records = rows.map((row) =>
      toRecord({
        submission_number: textCell(row['Submission Number']),
        decision_date: dateCell(row['Date of Final Decision']),
        device_name: punctuated(row.Device),
        company: punctuated(row.Company),
        panel: textCell(row['Panel (Lead)']),
        product_code: textCell(row['Primary Product Code']),
      }),
    );
    const lastUpdated = records
      .map((record) => record.decision_date)
      .filter(isDay)
      .sort()
      .at(-1);
    if (!lastUpdated) throw fileError(AI_DEVICE_FILE, 'no record has a decision date');
    return { lastUpdated, records };
  },
};
