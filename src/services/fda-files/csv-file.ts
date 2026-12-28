/**
 * @fileoverview Reads one CSV file FDA publishes, and refuses whatever comes back
 * that is not the file. Every failure is a retryable `upstream_error` naming the
 * file and its host, so a refusal is never read as a dataset with no records.
 * @module services/fda-files/csv-file
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import {
  csvParser,
  fetchWithTimeout,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';

/** A CSV file FDA publishes. */
export interface FdaFile<Column extends string = string> {
  /** Header names the reader needs. A file missing one fails. */
  readonly columns: readonly Column[];
  /**
   * Picks the header out of the file's rows: the last row it accepts. Left out, the
   * header is the first row.
   */
  readonly isHeader?: (cells: readonly string[]) => boolean;
  /** What errors call it, after "Could not read", e.g. `the Purple Book file for November 2026`. */
  readonly name: string;
  readonly url: string;
}

/** A row's cells by header name, each trimmed. A blank cell is `''`. */
export type FileRow<Column extends string = string> = Readonly<Record<Column, string>>;

/** The contents of a CSV file. */
export interface CsvFile<Column extends string = string> {
  /** The rows above the header, their cells trimmed. */
  readonly preamble: readonly (readonly string[])[];
  /** At least one. */
  readonly rows: readonly FileRow<Column>[];
}

/** Timeout for one attempt. The signal a load passes bounds them all. */
const ATTEMPT_TIMEOUT_MS = 15_000;

const { version } = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')));

/**
 * `accessdata.fda.gov` refuses some agents, Bun's default and one carrying a URL
 * among them, so the header holds a name and a version.
 */
const USER_AGENT = `openfda-mcp-server/${version}`;

/**
 * The error for a file that could not be read, or whose contents are not what
 * FDA publishes. `problem` completes "Could not read <file> from <host>: …", with
 * no closing period.
 */
export function fileError(file: FdaFile, problem: string, options?: ErrorOptions): McpError {
  const { host } = new URL(file.url);
  return serviceUnavailable(
    `Could not read ${file.name} from ${host}: ${problem}.`,
    {
      reason: 'upstream_error',
      file: file.name,
      host,
      recovery: {
        hint: `Retry after a short wait. If the error persists, open ${file.url} to see whether FDA still serves ${file.name}.`,
      },
    },
    options,
  );
}

/** Read `file`. An answer of 404 fails like any other. */
export async function readCsvFile<const Column extends string>(
  file: FdaFile<Column>,
  signal: AbortSignal,
): Promise<CsvFile<Column>> {
  const contents = await findCsvFile(file, signal);
  if (!contents) throw fileError(file, 'the site has no such file (HTTP 404)');
  return contents;
}

/** Read `file`, or `undefined` when the site answers 404 itself, as it does for a file not posted yet. */
export async function findCsvFile<const Column extends string>(
  file: FdaFile<Column>,
  signal: AbortSignal,
): Promise<CsvFile<Column> | undefined> {
  const bytes = await download(file, signal);
  return bytes && toRows(file, await parseCells(file, decode(bytes)));
}

/** The file's bytes, or `undefined` on a 404. */
async function download(file: FdaFile, signal: AbortSignal): Promise<ArrayBuffer | undefined> {
  const operation = `FDA file: ${file.name}`;
  const context = requestContextService.createRequestContext({ operation });
  try {
    return await withRetry(
      async () => {
        // Followed, FDA's refusal is a 404, which reads as a file not posted yet. Unfollowed it is a 302.
        const response = await fetchWithTimeout(file.url, ATTEMPT_TIMEOUT_MS, context, {
          expectedStatuses: [404],
          headers: { 'User-Agent': USER_AGENT },
          redirect: 'manual',
          signal,
        });
        return await response.arrayBuffer();
      },
      { baseDelayMs: 1_000, context, maxDelayMs: 5_000, maxRetries: 2, operation, signal },
    );
  } catch (cause) {
    // No caller is left to answer. A deadline is a failure to report.
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw cause;
    const failure = cause instanceof McpError ? cause : undefined;
    const status = failure?.data?.status;
    if (status === 404) return;
    const timedOut = signal.aborted || failure?.code === JsonRpcErrorCode.Timeout;
    throw fileError(file, downloadProblem(status, timedOut), { cause });
  }
}

/** Why a download failed. */
function downloadProblem(status: unknown, timedOut: boolean): string {
  if (typeof status !== 'number') {
    return timedOut ? 'no complete answer came in time' : 'the connection failed';
  }
  if (status < 400) return `the site refused the request with a redirect (HTTP ${status})`;
  if (status === 429) return 'the site is limiting requests (HTTP 429)';
  return `the site answered HTTP ${status}`;
}

/** FDA publishes UTF-8, with or without a byte order mark, and in some months Windows-1252. */
function decode(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** The file's rows that hold anything, as trimmed cells. */
async function parseCells(file: FdaFile, text: string): Promise<string[][]> {
  const start = text.trimStart();
  if (start === '') throw fileError(file, 'the file is empty');
  if (start.startsWith('<')) {
    throw fileError(file, 'the site sent an HTML page instead of the file');
  }
  try {
    // No `newline` option: these files end lines with CRLF or LF, some with CRLF inside quotes.
    const { data } = await csvParser.parse<string[]>(text, {
      delimiter: ',',
      skipEmptyLines: 'greedy',
    });
    return data.map((cells) => cells.map((cell) => cell.trim()));
  } catch (cause) {
    // The parser's own error quotes a sample of the contents.
    throw fileError(file, 'the file is not valid CSV', { cause });
  }
}

/** Key each row under the header by the header's names. */
function toRows<Column extends string>(
  file: FdaFile<Column>,
  table: readonly string[][],
): CsvFile<Column> {
  const at = file.isHeader ? table.findLastIndex(file.isHeader) : 0;
  const header = table[at];
  if (!header) throw fileError(file, 'the file has no header row');

  const missing = file.columns.filter((column) => !header.includes(column));
  if (missing.length > 0) {
    throw fileError(
      file,
      `the file has no column named ${missing.map((column) => `"${column}"`).join(', ')}`,
    );
  }

  const rows = table.slice(at + 1);
  if (rows.length === 0) throw fileError(file, 'the file holds no records');
  const uneven = rows.findIndex((cells) => cells.length !== header.length);
  if (uneven !== -1) {
    const cells = rows[uneven]?.length;
    throw fileError(
      file,
      `record ${uneven + 1} of ${rows.length} has ${cells} ${cells === 1 ? 'cell' : 'cells'} where the header has ${header.length}, so the file may be cut short`,
    );
  }
  const columns = file.columns.map((column) => [column, header.indexOf(column)] as const);
  return {
    preamble: table.slice(0, at),
    rows: rows.map(
      (cells) =>
        Object.fromEntries(columns.map(([column, i]) => [column, cells[i]])) as FileRow<Column>,
    ),
  };
}
