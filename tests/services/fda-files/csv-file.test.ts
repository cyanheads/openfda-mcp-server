/**
 * @fileoverview The CSV reader at the fetch boundary, with the framework's fetch
 * and retry left real: what it sends, how it finds the header and decodes the
 * bytes, and each answer that is not the file, which must fail as `upstream_error`
 * rather than read as no records.
 * @module tests/services/fda-files/csv-file.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FdaFile, findCsvFile, readCsvFile } from '@/services/fda-files/csv-file.js';
import {
  csv,
  type FileAnswer,
  hangs,
  notPosted,
  refused,
  status,
  stubFileSite,
} from '../../helpers/fda-files.js';

const FILE = {
  name: 'the sample file',
  url: 'https://www.accessdata.fda.test/files/sample.csv',
  columns: ['Name', 'Made On'],
} as const satisfies FdaFile;

const OPEN = new AbortController().signal;

const serve = (answer: FileAnswer) => stubFileSite({ [FILE.url]: answer });
const read = (body: string | Uint8Array<ArrayBuffer>, file: FdaFile = FILE) => {
  serve(csv(body));
  return readCsvFile(file, OPEN);
};
const failureOf = async (promise: Promise<unknown>): Promise<McpError> => {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof McpError)) throw new Error(`Expected an McpError, got ${String(error)}`);
  return error;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('readCsvFile — what it sends', () => {
  it('names this server and its package version, and follows no redirect', async () => {
    const site = serve(csv('Name,Made On\nA,1\n'));
    await readCsvFile(FILE, OPEN);
    const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    const init = site.mock.calls[0]?.[1];
    const sent = new Headers(init?.headers);
    expect(sent.get('user-agent')).toBe(`openfda-mcp-server/${version}`);
    expect(init?.redirect).toBe('manual');
    expect(site).toHaveBeenCalledTimes(1);
  });
});

describe('readCsvFile — rows', () => {
  it('keys trimmed cells by trimmed header name, wherever the columns stand', async () => {
    const { preamble, rows } = await read(' Made On ,Extra,Name \n 2026 ,x,  Alpha  \n');
    expect(rows).toEqual([{ Name: 'Alpha', 'Made On': '2026' }]);
    expect(preamble).toEqual([]);
  });

  it('skips blank rows, and reads CRLF line ends and line breaks inside quotes', async () => {
    const { rows } = await read(
      '\r\nName,Made On\r\n"Alpha,\r\nthe ""first""",1\r\n,\r\n  , \r\nBeta,2\r\n',
    );
    expect(rows).toEqual([
      { Name: 'Alpha,\r\nthe "first"', 'Made On': '1' },
      { Name: 'Beta', 'Made On': '2' },
    ]);
  });

  it('reads the rows under the last header, and returns the ones above it', async () => {
    const file = { ...FILE, isHeader: (cells: readonly string[]) => cells[0] === 'Name' };
    const { preamble, rows } = await read(
      'Report - November 2026,\nName,Made On\nChanged,1\nName,Made On\nAlpha,1\nBeta,2\n',
      file,
    );
    expect(rows.map((row) => row.Name)).toEqual(['Alpha', 'Beta']);
    expect(preamble).toEqual([
      ['Report - November 2026', ''],
      ['Name', 'Made On'],
      ['Changed', '1'],
    ]);
  });

  it.each([
    ['UTF-8', new TextEncoder().encode('Name,Made On\nProtégé™,1\n')],
    ['UTF-8 with a byte order mark', new TextEncoder().encode('\uFEFFName,Made On\nProtégé™,1\n')],
    [
      'Windows-1252',
      // é is 0xE9 and ™ is 0x99 there; neither is valid UTF-8 where it stands.
      Uint8Array.from('Name,Made On\nProtégé\x99,1\n', (char) => char.charCodeAt(0)),
    ],
  ])('decodes %s', async (_encoding, bytes) => {
    expect((await read(bytes)).rows).toEqual([{ Name: 'Protégé™', 'Made On': '1' }]);
  });
});

describe('readCsvFile — an answer that is not the file', () => {
  const REFUSAL = /^Could not read the sample file from www\.accessdata\.fda\.test: (.+)\.$/;

  it.each<[string, FileAnswer, string]>([
    ['a redirect', refused, 'the site refused the request with a redirect (HTTP 302)'],
    [
      'a permanent redirect',
      status(301, { location: '/x' }),
      'the site refused the request with a redirect (HTTP 301)',
    ],
    ['a 403', status(403), 'the site answered HTTP 403'],
    ['a 404', notPosted, 'the site has no such file (HTTP 404)'],
    [
      'an HTML page as 200',
      csv(' \n<!DOCTYPE html><html></html>'),
      'the site sent an HTML page instead of the file',
    ],
    ['an empty body', csv(' \r\n'), 'the file is empty'],
    ['a quote never closed', csv('Name,Made On\n"Alpha,1\nBeta,2\n'), 'the file is not valid CSV'],
    ['a missing column', csv('Name,Date\nAlpha,1\n'), 'the file has no column named "Made On"'],
    ['two missing columns', csv('A,B\n1,2\n'), 'the file has no column named "Name", "Made On"'],
    ['a header alone', csv('Name,Made On\n , \n'), 'the file holds no records'],
    [
      'a row cut short',
      csv('Name,Made On\nAlpha,1\nBet'),
      'record 2 of 2 has 1 cell where the header has 2, so the file may be cut short',
    ],
    [
      'a row with a cell too many',
      csv('Name,Made On\nAlpha,1,2\nBeta,1\n'),
      'record 1 of 2 has 3 cells where the header has 2, so the file may be cut short',
    ],
  ])('fails on %s', async (_answer, answer, problem) => {
    const site = serve(answer);
    const error = await failureOf(readCsvFile(FILE, OPEN));
    expect(REFUSAL.exec(error.message)?.[1]).toBe(problem);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toEqual({
      reason: 'upstream_error',
      file: 'the sample file',
      host: 'www.accessdata.fda.test',
      recovery: {
        hint: `Retry after a short wait. If the error persists, open ${FILE.url} to see whether FDA still serves the sample file.`,
      },
    });
    // None of these comes back different a second later.
    expect(site).toHaveBeenCalledTimes(1);
  });

  it('fails when no row is the header', async () => {
    const error = await failureOf(read('A,B\n1,2\n', { ...FILE, isHeader: () => false }));
    expect(error.message).toContain('the file has no header row');
  });

  it('quotes none of the contents of a file it cannot parse', async () => {
    const error = await failureOf(read('Name,Made On\n"SECRET CONTENTS,1\n'));
    expect(JSON.stringify([error.message, error.data])).not.toContain('SECRET');
  });
});

describe('findCsvFile', () => {
  it('answers undefined on a direct 404 alone', async () => {
    serve(notPosted);
    expect(await findCsvFile(FILE, OPEN)).toBeUndefined();
    // Followed, FDA's refusal ends on a 404 too.
    serve(refused);
    expect((await failureOf(findCsvFile(FILE, OPEN))).data).toMatchObject({
      reason: 'upstream_error',
    });
  });

  it('reads a file that is there', async () => {
    serve(csv('Name,Made On\nAlpha,1\n'));
    expect((await findCsvFile(FILE, OPEN))?.rows).toHaveLength(1);
  });
});

describe('readCsvFile — trouble on the way', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const FINE = csv('Name,Made On\nAlpha,1\n');
  const dropped: FileAnswer = () => Promise.reject(new TypeError('fetch failed'));
  /** Answers each request with the next of `answers`, the last one from then on. */
  const inTurn = (...answers: FileAnswer[]): FileAnswer => {
    let next = 0;
    return (init) => (answers[Math.min(next++, answers.length - 1)] as FileAnswer)(init);
  };

  it.each<[string, FileAnswer]>([
    ['a 503', status(503)],
    ['a 429', status(429)],
    ['a dropped connection', dropped],
  ])('tries again after %s', async (_trouble, trouble) => {
    const site = serve(inTurn(trouble, FINE));
    const reading = readCsvFile(FILE, OPEN);
    await vi.advanceTimersByTimeAsync(999);
    expect(site).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await reading).rows).toHaveLength(1);
  });

  it.each<[string, FileAnswer, string]>([
    ['a 503', status(503), 'the site answered HTTP 503'],
    ['a 429', status(429), 'the site is limiting requests (HTTP 429)'],
    ['a dropped connection', dropped, 'the connection failed'],
  ])(
    'gives up on %s after three attempts, with no word of openFDA',
    async (_t, trouble, problem) => {
      const site = serve(trouble);
      const failing = failureOf(readCsvFile(FILE, OPEN));
      await vi.advanceTimersByTimeAsync(3_000);
      const error = await failing;
      expect(site).toHaveBeenCalledTimes(3);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.message).toContain(problem);
      expect(JSON.stringify([error.message, error.data])).not.toMatch(
        /api\.fda\.gov|API_KEY|openFDA/i,
      );
    },
  );

  it('fails at once when the site asks for a longer wait than the load has', async () => {
    const site = serve(status(429, { 'retry-after': '600' }));
    const failing = failureOf(readCsvFile(FILE, OPEN));
    await vi.advanceTimersByTimeAsync(0);
    expect((await failing).data).toMatchObject({ reason: 'upstream_error' });
    expect(site).toHaveBeenCalledTimes(1);
  });

  it('gives each attempt 15 s', async () => {
    const site = serve(inTurn(hangs, FINE));
    const reading = readCsvFile(FILE, OPEN);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(site).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect((await reading).rows).toHaveLength(1);
  });

  it.each([
    ['during a request', hangs],
    ['during a backoff', status(503)],
  ])('names the file when the deadline passes %s', async (_when, answer) => {
    serve(answer);
    const load = new AbortController();
    const failing = failureOf(readCsvFile(FILE, load.signal));
    await vi.advanceTimersByTimeAsync(500);
    load.abort(new DOMException('late', 'TimeoutError'));
    const error = await failing;
    expect(error.data).toMatchObject({ reason: 'upstream_error', file: 'the sample file' });
    expect(error.message).toContain('no complete answer came in time');
  });

  it('keeps a cancellation a cancellation', async () => {
    serve(hangs);
    const load = new AbortController();
    const failing = failureOf(readCsvFile(FILE, load.signal));
    await vi.advanceTimersByTimeAsync(500);
    load.abort(new Error('nobody is waiting'));
    expect((await failing).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('fails when the body stops before its end', async () => {
    const cut: FileAnswer = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('Name,Made On\nAlpha,1\n'));
            controller.error(new TypeError('terminated'));
          },
        }),
      );
    const site = serve(cut);
    const failing = failureOf(readCsvFile(FILE, OPEN));
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await failing).data).toMatchObject({ reason: 'upstream_error' });
    expect(site).toHaveBeenCalledTimes(3);
  });
});
