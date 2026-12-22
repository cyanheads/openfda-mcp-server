/**
 * @fileoverview openfda_count_values truncation disclosure against the real
 * OpenFdaService with a stubbed HTTP boundary. openFDA count responses carry no
 * distinct-term total, so the tool asks for one term past `limit` and treats
 * that look-ahead row as the only completeness signal — asserted here on the
 * outgoing `limit` and on both `structuredContent` and `content[]`.
 * @module tests/mcp-server/tools/definitions/count-values.truncation.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { countValuesTool } from '@/mcp-server/tools/definitions/count-values.tool.js';
import { initOpenFdaService } from '@/services/openfda/openfda-service.js';
import { textOf, textOfResult } from '../../../helpers/content.js';
import { NO_MATCHES } from '../../../helpers/upstream-responses.js';

const http = createFetchMock();

/** A count response holding `n` terms ranked by descending count. */
const tally = (n: number) => () =>
  Response.json({
    meta: { last_updated: '2026-09-18', terms: {} },
    results: Array.from({ length: n }, (_, i) => ({ term: `TERM${i + 1}`, count: 1000 * (n - i) })),
  });

/**
 * A date-field count response: openFDA sends `{ time, count }` rows, one per
 * distinct date, in ascending date order, whatever `limit` asked for.
 */
const dateBuckets = (rows: Record<string, unknown>[]) => () =>
  Response.json({ meta: { last_updated: '2026-10-24' }, results: rows });

/** `drug/enforcement` `report_date` over January 2024, as openFDA answers it. */
const JAN_2024 = [
  { time: '20240103', count: 50 },
  { time: '20240110', count: 6 },
  { time: '20240117', count: 5 },
  { time: '20240124', count: 30 },
  { time: '20240131', count: 19 },
];

/** `n` ascending date buckets whose counts rise with the date. */
const risingBuckets = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ time: String(20000101 + i * 100), count: i + 1 }));

/** The table rows `format()` renders, one per term. */
const tableRows = (text: string) => text.split('\n').filter((line) => /^\| \d/.test(line));

/** The `limit` query parameter of the n-th upstream request. */
const sentLimit = (index = 0) => new URL(http.calls[index]!.request.url).searchParams.get('limit');

interface CountStructured {
  cap?: number;
  interval?: 'month' | 'quarter' | 'year';
  notice?: string;
  results: { term: string; count: number }[];
  shown?: number;
  termCount: number;
  truncated?: boolean;
  truncationCeiling?: number;
}

describe('openfda_count_values — truncation from the look-ahead row', () => {
  beforeAll(() => {
    initOpenFdaService();
  });

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  // #44 — the repro: a binary field asked for exactly as many terms as exist.
  it('reports an exhaustive list as complete when exactly limit terms exist', async () => {
    http.route({ match: () => true, respond: tally(2) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      limit: 2,
    });

    expect(result.isError).toBeFalsy();
    expect(sentLimit()).toBe('3');
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results.map((r) => r.term)).toEqual(['TERM1', 'TERM2']);
    expect(structured.termCount).toBe(2);
    expect(structured.truncated).toBeUndefined();
    expect(structured.shown).toBeUndefined();
    expect(structured.cap).toBeUndefined();
    expect(structured.truncationCeiling).toBeUndefined();
    expect(structured.notice).toBeUndefined();

    const text = textOfResult(result);
    expect(text).toContain('**2 terms**');
    expect(text).not.toMatch(/truncat|more distinct values/i);
  });

  it('discloses truncation, trimmed to limit, when the look-ahead row arrives', async () => {
    http.route({ match: () => true, respond: tally(3) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'patient.reaction.reactionmeddrapt.exact',
      limit: 2,
    });

    expect(sentLimit()).toBe('3');
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: 'TERM1', count: 3000 },
      { term: 'TERM2', count: 2000 },
    ]);
    expect(structured.termCount).toBe(2);
    expect(structured.truncated).toBe(true);
    expect(structured.shown).toBe(2);
    expect(structured.cap).toBe(2);
    expect(structured.truncationCeiling).toBe(2000);
    expect(structured.notice).toMatch(/more distinct values exist/i);
    expect(structured.notice).not.toMatch(/may exist/i);

    const text = textOfResult(result);
    expect(text).toContain('**2 terms**');
    expect(text).not.toContain('TERM3');
    expect(text).toMatch(/more distinct values exist/i);
  });

  it('sends openFDA one term past the limit below the 1000-term maximum', async () => {
    http.route({ match: () => true, respond: tally(1) });

    await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      limit: 999,
    });

    expect(sentLimit()).toBe('1000');
  });

  it('never sends openFDA more than its 1000-term count maximum', async () => {
    http.route({ match: () => true, respond: tally(1000) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'patient.reaction.reactionmeddrapt.exact',
      limit: 1000,
    });

    expect(sentLimit()).toBe('1000');
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.termCount).toBe(1000);
    expect(structured.truncated).toBeUndefined();
    expect(structured.shown).toBeUndefined();
    expect(structured.cap).toBeUndefined();
    expect(structured.notice).toMatch(/1000-term maximum/);
    expect(structured.notice).toMatch(/cannot show whether more distinct values exist/i);
    expect(structured.notice).not.toMatch(/raise limit/i);

    const text = textOfResult(result);
    expect(text).toMatch(/1000-term maximum/);
    expect(text).not.toMatch(/raise limit/i);
  });

  it('reports no truncation at limit 999 when 999 terms come back', async () => {
    http.route({ match: () => true, respond: tally(999) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      limit: 999,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(999);
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBeUndefined();
  });

  it('adds no truncation fields when fewer terms than the limit exist', async () => {
    http.route({ match: () => true, respond: tally(1) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      limit: 5,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1);
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBeUndefined();
    expect(textOfResult(result)).not.toMatch(/truncat|more distinct values/i);
  });

  it('keeps the zero-term notice for a search that matched nothing', async () => {
    http.route({ match: () => true, respond: NO_MATCHES });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      search: 'patient.drug.medicinalproduct:"zzznotadrugzzz"',
      limit: 2,
    });

    expect(result.isError).toBeFalsy();
    expect(http.calls).toHaveLength(1);
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([]);
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toMatch(/nothing matched/i);
    const text = textOfResult(result);
    expect(text).toContain('No count results.');
    expect(text).toMatch(/nothing matched/i);
  });

  // #67 — a term holding a line break or a pipe stays one row, one cell.
  it('renders each term in its own cell and row', async () => {
    const terms = [
      { term: 'FLORASTOR', count: 40 },
      { term: 'FLORASTOR (SACCHAROMYCES\nBOULARDII LYOPHILISED)', count: 17 },
      { term: 'A|B <E>', count: 3 },
    ];
    http.route({
      match: () => true,
      respond: () => Response.json({ meta: { last_updated: '2026-09-18' }, results: terms }),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'food/event',
      count: 'products.name_brand.exact',
      search: 'products.name_brand:"FLORASTOR"',
      limit: 10,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual(terms);
    const rows = textOfResult(result)
      .split('\n')
      .filter((line) => /^\| \d/.test(line));
    expect(rows).toEqual([
      '| 1 | FLORASTOR | 40 |',
      '| 2 | FLORASTOR (SACCHAROMYCES<br>BOULARDII LYOPHILISED) | 17 |',
      '| 3 | A\\|B \\<E> | 3 |',
    ]);
  });

  // #68 — an empty tally renders the dataset date structuredContent carries.
  it('renders the dataset date ahead of an empty tally', async () => {
    http.route(
      { match: () => true, once: true, respond: tally(1) },
      { match: () => true, respond: NO_MATCHES },
    );
    await runToolContract(countValuesTool, { endpoint: 'drug/event', count: 'serious' });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      search: 'patient.drug.medicinalproduct:"zzznotadrugzzz"',
    });

    const structured = result.structuredContent as unknown as { meta: { lastUpdated: string } };
    expect(structured.meta.lastUpdated).toBe('2026-09-18');
    const text = textOfResult(result);
    const date = text.indexOf('Data updated: 2026-09-18');
    expect(date).toBeGreaterThan(-1);
    expect(date).toBeLessThan(text.indexOf('No count results.'));
  });
});

/*
 * #78 — a date field counts into `{ time, count }` buckets. openFDA ignores
 * `limit` on them and sends every bucket in ascending date order, so the tool
 * ranks them itself and the truncation it reports is exact.
 */
describe('openfda_count_values — date-bucket counts', () => {
  beforeAll(() => {
    initOpenFdaService();
  });

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  // The issue repro, call 1.
  it('names each bucket by its date and keeps the top limit by count', async () => {
    http.route({ match: () => true, respond: dateBuckets(JAN_2024) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'report_date',
      search: 'report_date:[20240101 TO 20240131]',
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '20240103', count: 50 },
      { term: '20240124', count: 30 },
      { term: '20240131', count: 19 },
    ]);
    expect(structured.termCount).toBe(3);
    expect(structured.truncated).toBe(true);
    expect(structured.shown).toBe(3);
    expect(structured.cap).toBe(3);
    expect(structured.truncationCeiling).toBe(19);
    expect(structured.notice).toMatch(/of the 5 distinct dates/);
    expect(structured.notice).toMatch(/raise limit/i);
    expect(structured.notice).not.toMatch(/cannot show/i);

    const text = textOfResult(result);
    expect(text).not.toContain('undefined');
    expect(tableRows(text)).toEqual([
      '| 1 | 20240103 | 50 |',
      '| 2 | 20240124 | 30 |',
      '| 3 | 20240131 | 19 |',
    ]);
    expect(text).toMatch(/of the 5 distinct dates/);
  });

  it('returns every bucket, ranked, with no truncation when the dates fit the limit', async () => {
    http.route({ match: () => true, respond: dateBuckets(JAN_2024) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'report_date',
      search: 'report_date:[20240101 TO 20240131]',
      limit: 5,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results.map((r) => r.term)).toEqual([
      '20240103',
      '20240124',
      '20240131',
      '20240110',
      '20240117',
    ]);
    expect(structured.truncated).toBeUndefined();
    expect(structured.shown).toBeUndefined();
    expect(structured.truncationCeiling).toBeUndefined();
    expect(structured.notice).toBeUndefined();
    expect(textOfResult(result)).not.toMatch(/truncat|distinct/i);
  });

  it('breaks count ties by date ascending, whatever order the buckets arrive in', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([
        { time: '20240301', count: 7 },
        { time: '20240115', count: 7 },
        { time: '20240220', count: 9 },
        { time: '20240101', count: 7 },
      ]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'receivedate',
      limit: 3,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '20240220', count: 9 },
      { term: '20240101', count: 7 },
      { term: '20240115', count: 7 },
    ]);
    expect(structured.truncated).toBe(true);
    expect(structured.truncationCeiling).toBe(7);
  });

  // Every bucket is in hand, so even the 1000-term maximum truncates exactly.
  it('reports exact truncation at the 1000-term maximum, without the unknowable notice', async () => {
    http.route({ match: () => true, respond: dateBuckets(risingBuckets(1200)) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/510k',
      count: 'decision_date',
      limit: 1000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.results[0]).toEqual({ term: '20120001', count: 1200 });
    expect(structured.results.at(-1)).toEqual({ term: '20020101', count: 201 });
    expect(structured.truncated).toBe(true);
    expect(structured.shown).toBe(1000);
    expect(structured.cap).toBe(1000);
    expect(structured.truncationCeiling).toBe(201);
    expect(structured.notice).toMatch(/of the 1200 distinct dates/);
    expect(structured.notice).not.toMatch(/raise limit/i);
    expect(structured.notice).not.toMatch(/cannot show/i);

    const text = textOfResult(result);
    expect(text).toMatch(/of the 1200 distinct dates/);
    expect(text).not.toMatch(/cannot show|1000-term maximum/i);
  });

  it('calls exactly 1000 buckets at limit 1000 complete', async () => {
    http.route({ match: () => true, respond: dateBuckets(risingBuckets(1000)) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/510k',
      count: 'decision_date',
      limit: 1000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.results[0]!.count).toBe(1000);
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBeUndefined();
    expect(textOfResult(result)).not.toMatch(/cannot show|1000-term maximum|truncat/i);
  });

  // A bucket with no date or no numeric count cannot be named or ranked.
  it('leaves out sparse buckets and says so on both surfaces', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([
        { time: '20240103', count: 50 },
        { time: '20240110' },
        { count: 12 },
        { time: '20240124', count: 30 },
      ]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'report_date',
      limit: 10,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '20240103', count: 50 },
      { term: '20240124', count: 30 },
    ]);
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toMatch(/2 count rows/);
    expect(structured.notice).toMatch(/left out/i);

    const text = textOfResult(result);
    expect(text).not.toContain('undefined');
    expect(tableRows(text)).toHaveLength(2);
    expect(text).toMatch(/2 count rows/);
  });

  it('keeps the sparse-row disclosure alongside a truncated ranking', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([...JAN_2024, { time: '20240201', count: null }]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'report_date',
      limit: 2,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results.map((r) => r.term)).toEqual(['20240103', '20240124']);
    expect(structured.truncated).toBe(true);
    expect(structured.notice).toMatch(/of the 5 distinct dates/);
    expect(structured.notice).toMatch(/1 count row\b/);
  });

  it('does not call a tally of only unreadable rows a search that matched nothing', async () => {
    http.route({ match: () => true, respond: dateBuckets([{ time: '20240103' }, { count: 4 }]) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'report_date',
      search: 'report_date:[20240101 TO 20240131]',
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([]);
    expect(structured.notice).toMatch(/2 count rows/);
    expect(structured.notice).not.toMatch(/nothing matched/i);
    expect(textOfResult(result)).toContain('No count results.');
  });

  it('ranks a mixed response of term and date rows as date buckets', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([
        { time: '20240103', count: 5 },
        { term: 'ALPHA', count: 9 },
        { time: '20240110', count: 7 },
      ]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'receivedate',
      limit: 2,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: 'ALPHA', count: 9 },
      { term: '20240110', count: 7 },
    ]);
    expect(structured.truncated).toBe(true);
    expect(structured.notice).toMatch(/of the 3 distinct/);
  });

  it('keeps the zero-term notice for a date count whose search matched nothing', async () => {
    http.route({ match: () => true, respond: NO_MATCHES });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'receivedate',
      search: 'receivedate:[19000101 TO 19000102]',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([]);
    expect(structured.notice).toMatch(/nothing matched/i);
  });
});

/*
 * #92 — a limit above the 1000-term cap returns the cap's worth with a notice;
 * the clamp itself is tabled in schema-utils.test.ts. The look-ahead runs on the
 * applied size, and the clamp disclosure joins whichever notice the call raises.
 */
describe('openfda_count_values — limit above the cap', () => {
  const CLAMP = 'limit=5000 is above the 1000-term cap for a count, so 1000 was applied.';

  beforeAll(() => {
    initOpenFdaService();
  });

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('returns 1000 terms and names the clamp beside the 1000-term maximum, on both surfaces', async () => {
    http.route({ match: () => true, respond: tally(1000) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'patient.reaction.reactionmeddrapt.exact',
      limit: 5000,
    });

    expect(sentLimit()).toBe('1000');
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.notice).toMatch(/^The term list reached openFDA's 1000-term maximum/);
    expect(structured.notice?.endsWith(` ${CLAMP}`)).toBe(true);
    const text = textOfResult(result);
    expect(tableRows(text)).toHaveLength(1000);
    expect(text).toContain(CLAMP);
    expect(text).toMatch(/1000-term maximum/);
  });

  it('names the clamp alone when the list it returns is complete', async () => {
    http.route({ match: () => true, respond: tally(7) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      limit: 5000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(7);
    expect(structured.truncated).toBeUndefined();
    expect(structured.notice).toBe(CLAMP);
    expect(textOfResult(result)).toContain(CLAMP);
  });

  it('joins the clamp to a truncated date ranking, with the cap applied', async () => {
    http.route({ match: () => true, respond: dateBuckets(risingBuckets(1200)) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/510k',
      count: 'decision_date',
      limit: 5000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.truncated).toBe(true);
    expect(structured.cap).toBe(1000);
    expect(structured.notice).toMatch(/^Showing the 1000 dates with the most records of the 1200/);
    expect(structured.notice?.endsWith(` ${CLAMP}`)).toBe(true);
  });

  it('joins the clamp to the sparse-row note when nothing else needs saying', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([{ time: '20240103', count: 50 }, { time: '20240110' }]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'report_date',
      limit: 5000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.notice).toBe(
      `openFDA returned 1 count row with no value or no numeric count; it is left out of the tally. ${CLAMP}`,
    );
  });

  it('joins the clamp to the zero-term notice', async () => {
    http.route({ match: () => true, respond: NO_MATCHES });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/event',
      count: 'serious',
      search: 'patient.drug.medicinalproduct:"zzznotadrugzzz"',
      limit: 5000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.notice).toMatch(/nothing matched/i);
    expect(structured.notice?.endsWith(` ${CLAMP}`)).toBe(true);
  });

  it('joins the clamp to the empty-tally notice for a field the matched records leave blank', async () => {
    http.route({
      match: () => true,
      respond: () =>
        Response.json(
          { error: { code: 'NOT_FOUND', message: 'Nothing to count' } },
          { status: 404 },
        ),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      count: 'classification.exact',
      search: '_missing_:classification',
      limit: 5000,
    });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([]);
    expect(structured.notice).toMatch(/carry no value for it, so the tally is empty/);
    expect(structured.notice?.endsWith(` ${CLAMP}`)).toBe(true);
  });

  it('runs the look-ahead on the default when limit is omitted', async () => {
    http.route({ match: () => true, respond: tally(1) });
    await runToolContract(countValuesTool, { endpoint: 'drug/event', count: 'serious' });
    expect(sentLimit()).toBe('101');
  });

  describe('with OPENFDA_CLAMP_LIMITS=false', () => {
    beforeEach(() => {
      vi.stubEnv('OPENFDA_CLAMP_LIMITS', 'false');
      resetServerConfig();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetServerConfig();
    });

    it('rejects limit 1001 at the schema maximum before any request', async () => {
      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'serious',
        limit: 1001,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
      expect(http.calls).toHaveLength(0);
    });

    it('advertises maximum 1000 on limit', () => {
      const limit = z.toJSONSchema(countValuesTool.input).properties?.limit;
      expect(limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 1000 });
    });
  });

  it('advertises no maximum on limit while clamping', () => {
    const limit = z.toJSONSchema(countValuesTool.input).properties?.limit;
    expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 100 });
    expect(limit).not.toHaveProperty('maximum');
  });
});

/*
 * #122 — optional `interval` ("month" | "quarter" | "year") sums daily
 * `{ time, count }` buckets chronologically and truncates by recency (newest
 * `limit` periods ascending) without `truncationCeiling`.
 */
describe('openfda_count_values — interval rollups (#122)', () => {
  /** Generate `n` distinct monthly `{ time, count }` buckets starting at 1950-01. */
  const monthlyBuckets = (n: number) =>
    Array.from({ length: n }, (_, i) => {
      const year = 1950 + Math.floor(i / 12);
      const month = String((i % 12) + 1).padStart(2, '0');
      // Give older months larger counts to verify recency truncation keeps newest, not largest.
      return { time: `${year}${month}15`, count: n - i };
    });

  beforeAll(() => {
    initOpenFdaService();
  });

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('keeps the newest limit periods ascending and omits truncationCeiling when truncated', async () => {
    http.route({ match: () => true, respond: dateBuckets(monthlyBuckets(101)) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/event',
      count: 'date_received',
      search: 'device.brand_name:"dreamstation"',
      interval: 'month',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.interval).toBe('month');
    expect(structured.results).toHaveLength(100);
    // Oldest month (1950-01, count 101) was dropped even though it had the highest count.
    expect(structured.results[0]).toEqual({ term: '1950-02', count: 100 });
    expect(structured.results.at(-1)).toEqual({ term: '1958-05', count: 1 });
    expect(structured.termCount).toBe(100);
    expect(structured.truncated).toBe(true);
    expect(structured.shown).toBe(100);
    expect(structured.cap).toBe(100);
    expect(structured.truncationCeiling).toBeUndefined();
    expect(structured.notice).toContain(
      'Showing the most recent 100 months of the 101 months counted.',
    );
    expect(structured.notice).toMatch(/Raise limit \(max 1000\)/);

    const text = textOfResult(result);
    expect(text).toContain('| Interval: month |');
    expect(text).toContain('Showing the most recent 100 months of the 101 months counted.');
    expect(text).not.toContain('1950-01');
  });

  it('calls exactly 1000 rolled-up periods at limit 1000 complete without the 1000-term unknowable notice', async () => {
    http.route({ match: () => true, respond: dateBuckets(monthlyBuckets(1000)) });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/event',
      count: 'date_received',
      interval: 'month',
      limit: 1000,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.termCount).toBe(1000);
    expect(structured.interval).toBe('month');
    expect(structured.truncated).toBeUndefined();
    expect(structured.truncationCeiling).toBeUndefined();
    // One bucket on the 15th of each month, 2026-10 included, with last_updated 2026-10-24: only the partial-period note applies.
    expect(structured.notice).toBe(
      'The newest 2026-10 record counted is dated 2026-10-15 (dataset updated 2026-10-24), so its count is partial.',
    );
    expect(textOfResult(result)).not.toMatch(/1000-term maximum|cannot show|truncat/i);
  });

  it('truncates >1000 periods at limit 1000 without suggesting Raise limit and joins clamp/unreadable/tie notes', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([...monthlyBuckets(1005), { time: 'bad-date', count: 5 }]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/event',
      count: 'date_received',
      search: 'device.brand_name:"dreamstation" AND device.generic_name:"cpap"',
      interval: 'month',
      limit: 5000,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(1000);
    expect(structured.truncated).toBe(true);
    expect(structured.cap).toBe(1000);
    expect(structured.truncationCeiling).toBeUndefined();
    expect(structured.notice).toContain(
      'Showing the most recent 1000 months of the 1005 months counted.',
    );
    expect(structured.notice).not.toMatch(/Raise limit/i);
    expect(structured.notice).toMatch(/1 count row\b/);
    expect(structured.notice).toContain('limit=5000 is above the 1000-term cap');
    expect(structured.notice).toContain('openFDA matches each clause against the whole record');
    expect(textOfResult(result)).toContain(structured.notice ?? '');
  });

  it('rolls up slash-stored drug/shortages dates returned as YYYYMMDD buckets', async () => {
    http.route({
      match: () => true,
      respond: dateBuckets([
        { time: '20250105', count: 3 },
        { time: '20250610', count: 7 },
        { time: '20260301', count: 11 },
      ]),
    });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/shortages',
      count: 'initial_posting_date',
      interval: 'year',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '2025', count: 10 },
      { term: '2026', count: 11 },
    ]);
    expect(structured.interval).toBe('year');
  });

  it('rejects empty 404 on cataloged non-date fields and returns empty tally on date fields', async () => {
    http.route({ match: () => true, respond: NO_MATCHES });

    const nonDate = await runToolContract(countValuesTool, {
      endpoint: 'cosmetic/event',
      count: 'event_date',
      search: 'report_number:"zzz"',
      interval: 'year',
    });
    expect(nonDate.isError).toBe(true);
    expect(nonDate.structuredContent).toMatchObject({
      error: { code: -32007, data: { reason: 'interval_requires_date_field' } },
    });

    const dateRes = await runToolContract(countValuesTool, {
      endpoint: 'device/event',
      count: 'date_received',
      search: 'device.brand_name:"zzz"',
      interval: 'year',
    });
    expect(dateRes.isError).toBeFalsy();
    expect(dateRes.structuredContent).toMatchObject({
      results: [],
      interval: 'year',
      termCount: 0,
    });
  });
});

/**
 * #133 — openFDA sends only non-empty days on a date count, and every one of
 * them (it ignores `limit` there), so a period it sent no bucket for had no
 * records. The rollup emits it as 0 between the first and last period with
 * records, and `limit` and the truncation notice count calendar periods.
 */
describe('openfda_count_values — empty periods in an interval rollup (#133)', () => {
  /**
   * `drug/event` `receivedate` for the issue's semaglutide search, as openFDA
   * answered it (dataset 2026-10-28): 13 days, none in April–June 2020.
   */
  const SEMAGLUTIDE_DAYS = [
    { time: '20200227', count: 1 },
    { time: '20200730', count: 1 },
    { time: '20200812', count: 1 },
    { time: '20201002', count: 2 },
    { time: '20201016', count: 1 },
    { time: '20201105', count: 1 },
    { time: '20201213', count: 1 },
    { time: '20201231', count: 1 },
    { time: '20210223', count: 1 },
    { time: '20210224', count: 1 },
    { time: '20210311', count: 1 },
    { time: '20210312', count: 1 },
    { time: '20210330', count: 1 },
  ];
  const SEMAGLUTIDE_SEARCH =
    'patient.drug.openfda.generic_name:"semaglutide" AND patient.reaction.reactionmeddrapt.exact:("Suicidal ideation" OR "Suicide attempt") AND receivedate:[20200101 TO 20210331]';

  const daysResponse = (rows: Record<string, unknown>[]) => () =>
    Response.json({ meta: { last_updated: '2026-10-28' }, results: rows });

  /** The `format()` body: header, blank line, then one table row per term. */
  const body = (header: string, rows: [string, number][]) =>
    [
      header,
      '',
      '| # | Term | Count |',
      '|---|------|-------|',
      ...rows.map(([term, count], i) => `| ${i + 1} | ${term} | ${count} |`),
    ].join('\n');

  const run = (args: Record<string, unknown>) =>
    runToolContract(countValuesTool, { endpoint: 'drug/event', count: 'receivedate', ...args });

  beforeAll(() => {
    initOpenFdaService();
  });

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  it('emits the empty quarter as 0 and counts it, on both surfaces (the repro at limit 10)', async () => {
    http.route({ match: () => true, respond: daysResponse(SEMAGLUTIDE_DAYS) });

    const result = await run({ search: SEMAGLUTIDE_SEARCH, interval: 'quarter', limit: 10 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      meta: { lastUpdated: '2026-10-28' },
      results: [
        { term: '2020Q1', count: 1 },
        { term: '2020Q2', count: 0 },
        { term: '2020Q3', count: 2 },
        { term: '2020Q4', count: 6 },
        { term: '2021Q1', count: 5 },
      ],
      interval: 'quarter',
      termCount: 5,
      effectiveQuery: SEMAGLUTIDE_SEARCH,
    });
    expect(textOf(result.content, 0)).toBe(
      body('**5 terms** (total occurrences: 14) | Interval: quarter | Data updated: 2026-10-28', [
        ['2020Q1', 1],
        ['2020Q2', 0],
        ['2020Q3', 2],
        ['2020Q4', 6],
        ['2021Q1', 5],
      ]),
    );
  });

  it('keeps an empty quarter at the oldest edge of the limit window, counted toward limit', async () => {
    http.route({ match: () => true, respond: daysResponse(SEMAGLUTIDE_DAYS) });

    const result = await run({ search: SEMAGLUTIDE_SEARCH, interval: 'quarter', limit: 4 });

    const notice =
      'Showing the most recent 4 quarters of the 5 quarters counted. Raise limit (max 1000) or narrow search to at most 4 quarters to list every one.';
    expect(result.structuredContent).toEqual({
      meta: { lastUpdated: '2026-10-28' },
      results: [
        { term: '2020Q2', count: 0 },
        { term: '2020Q3', count: 2 },
        { term: '2020Q4', count: 6 },
        { term: '2021Q1', count: 5 },
      ],
      interval: 'quarter',
      termCount: 4,
      effectiveQuery: SEMAGLUTIDE_SEARCH,
      truncated: true,
      shown: 4,
      cap: 4,
      notice,
    });
    expect(textOf(result.content, 0)).toBe(
      body('**4 terms** (total occurrences: 13) | Interval: quarter | Data updated: 2026-10-28', [
        ['2020Q2', 0],
        ['2020Q3', 2],
        ['2020Q4', 6],
        ['2021Q1', 5],
      ]),
    );
    expect(textOfResult(result)).toContain(notice);
  });

  it('names calendar quarters in the notice when the empty one falls outside the window (the repro at limit 3)', async () => {
    http.route({ match: () => true, respond: daysResponse(SEMAGLUTIDE_DAYS) });

    const result = await run({ search: SEMAGLUTIDE_SEARCH, interval: 'quarter', limit: 3 });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '2020Q3', count: 2 },
      { term: '2020Q4', count: 6 },
      { term: '2021Q1', count: 5 },
    ]);
    expect(structured.termCount).toBe(3);
    expect(structured.truncated).toBe(true);
    expect(structured.truncationCeiling).toBeUndefined();
    expect(structured.notice).toBe(
      'Showing the most recent 3 quarters of the 5 quarters counted. Raise limit (max 1000) or narrow search to at most 3 quarters to list every one.',
    );
    expect(textOfResult(result)).toContain(
      'Showing the most recent 3 quarters of the 5 quarters counted.',
    );
  });

  it('reads in the singular at limit 1, counting the calendar quarters behind the one kept', async () => {
    http.route({ match: () => true, respond: daysResponse(SEMAGLUTIDE_DAYS) });

    const result = await run({ search: SEMAGLUTIDE_SEARCH, interval: 'quarter', limit: 1 });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([{ term: '2021Q1', count: 5 }]);
    expect(structured.shown).toBe(1);
    expect(structured.cap).toBe(1);
    expect(structured.notice).toBe(
      'Showing the most recent 1 quarter of the 5 quarters counted. Raise limit (max 1000) or narrow search to at most 1 quarter to list every one.',
    );
    expect(tableRows(textOf(result.content, 0))).toEqual(['| 1 | 2021Q1 | 5 |']);
    expect(textOfResult(result)).toContain(structured.notice ?? '');
  });

  it('adds nothing to a series of one period, at any limit', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20240105', count: 3 },
        { time: '20240220', count: 4 },
      ]),
    });

    for (const limit of [1, 100]) {
      const result = await run({ interval: 'quarter', limit });

      expect(result.structuredContent).toEqual({
        meta: { lastUpdated: '2026-10-28' },
        results: [{ term: '2024Q1', count: 7 }],
        interval: 'quarter',
        termCount: 1,
      });
      expect(tableRows(textOf(result.content, 0))).toEqual(['| 1 | 2024Q1 | 7 |']);
    }
  });

  it.each([
    [
      'month',
      [
        { time: '20231215', count: 4 },
        { time: '20240210', count: 6 },
      ],
      [
        ['2023-12', 4],
        ['2024-01', 0],
        ['2024-02', 6],
      ],
    ],
    [
      'quarter',
      [
        { time: '20231115', count: 4 },
        { time: '20240505', count: 6 },
      ],
      [
        ['2023Q4', 4],
        ['2024Q1', 0],
        ['2024Q2', 6],
      ],
    ],
    [
      'year',
      [
        { time: '19860601', count: 2 },
        { time: '19890310', count: 3 },
      ],
      [
        ['1986', 2],
        ['1987', 0],
        ['1988', 0],
        ['1989', 3],
      ],
    ],
  ] as const)(
    'fills empty %s periods across a year boundary on both surfaces',
    async (interval, days, periods) => {
      http.route({ match: () => true, respond: daysResponse([...days]) });

      const result = await run({ interval });

      const structured = result.structuredContent as unknown as CountStructured;
      expect(structured.results).toEqual(periods.map(([term, count]) => ({ term, count })));
      expect(structured.termCount).toBe(periods.length);
      expect(structured.truncated).toBeUndefined();
      expect(structured.notice).toBeUndefined();
      expect(tableRows(textOf(result.content, 0))).toEqual(
        periods.map(([term, count], i) => `| ${i + 1} | ${term} | ${count} |`),
      );
    },
  );

  it('keeps the newest calendar months across a year boundary, the empty one counted', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20231215', count: 4 },
        { time: '20240210', count: 6 },
      ]),
    });

    const result = await run({ interval: 'month', limit: 2 });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '2024-01', count: 0 },
      { term: '2024-02', count: 6 },
    ]);
    expect(structured.notice).toBe(
      'Showing the most recent 2 months of the 3 months counted. Raise limit (max 1000) or narrow search to at most 2 months to list every one.',
    );
  });

  it('emits nothing before the first or after the last period with records, whatever range search names', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20200315', count: 2 },
        { time: '20200920', count: 3 },
      ]),
    });

    const search = 'receivedate:[20180101 TO 20221231]';
    const result = await run({ search, interval: 'year' });

    expect(result.structuredContent).toEqual({
      meta: { lastUpdated: '2026-10-28' },
      results: [{ term: '2020', count: 5 }],
      interval: 'year',
      termCount: 1,
      effectiveQuery: search,
    });
  });

  it('never gives an invalid date a period, past either end, and still discloses it', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20231232', count: 8 },
        { time: '20240105', count: 3 },
        { time: 'bad-date', count: 9 },
        { time: '20240320', count: 4 },
        { time: '20241301', count: 7 },
      ]),
    });

    const result = await run({ interval: 'month' });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '2024-01', count: 3 },
      { term: '2024-02', count: 0 },
      { term: '2024-03', count: 4 },
    ]);
    expect(structured.termCount).toBe(3);
    expect(structured.notice).toBe(
      'openFDA returned 3 count rows with an invalid date or no numeric count; they are left out of the tally.',
    );
    expect(tableRows(textOf(result.content, 0))).toEqual([
      '| 1 | 2024-01 | 3 |',
      '| 2 | 2024-02 | 0 |',
      '| 3 | 2024-03 | 4 |',
    ]);
    expect(textOfResult(result)).toContain(structured.notice ?? '');
  });

  // Characterization: the paths without interval add no empty days or terms.
  it('ranks only the days openFDA sent on a date count without interval, byte-identical', async () => {
    http.route({ match: () => true, respond: daysResponse(SEMAGLUTIDE_DAYS) });

    const result = await run({ limit: 3 });

    const notice =
      'Showing the 3 dates with the most records of the 13 distinct dates counted. Raise limit (max 1000) or narrow search to at most 3 dates to list every one.';
    expect(result.structuredContent).toEqual({
      meta: { lastUpdated: '2026-10-28' },
      results: [
        { term: '20201002', count: 2 },
        { term: '20200227', count: 1 },
        { term: '20200730', count: 1 },
      ],
      termCount: 3,
      truncated: true,
      shown: 3,
      cap: 3,
      truncationCeiling: 1,
      notice,
    });
    expect(textOf(result.content, 0)).toBe(
      body('**3 terms** (total occurrences: 4) | Data updated: 2026-10-28', [
        ['20201002', 2],
        ['20200227', 1],
        ['20200730', 1],
      ]),
    );
  });

  it('names one kept date and one kept term in the singular', async () => {
    http.route({ match: () => true, respond: daysResponse(SEMAGLUTIDE_DAYS) });

    const result = await run({ limit: 1 });

    expect(result.structuredContent).toMatchObject({
      results: [{ term: '20201002', count: 2 }],
      notice:
        'Showing the 1 date with the most records of the 13 distinct dates counted. Raise limit (max 1000) or narrow search to at most 1 date to list every one.',
    });
    expect(textOf(result.content, 0)).toBe(
      body('**1 term** (total occurrences: 2) | Data updated: 2026-10-28', [['20201002', 2]]),
    );
  });

  it('leaves a non-date tally whose terms read as periods as openFDA ranked it, byte-identical', async () => {
    http.route({
      match: () => true,
      respond: () =>
        Response.json({
          meta: { last_updated: '2026-10-28' },
          results: [
            { term: '2021Q1', count: 5 },
            { term: '2020Q1', count: 1 },
          ],
        }),
    });

    const result = await run({ count: 'uncataloged_period_label.exact' });

    expect(result.structuredContent).toEqual({
      meta: { lastUpdated: '2026-10-28' },
      results: [
        { term: '2021Q1', count: 5 },
        { term: '2020Q1', count: 1 },
      ],
      termCount: 2,
    });
    expect(textOf(result.content, 0)).toBe(
      body('**2 terms** (total occurrences: 6) | Data updated: 2026-10-28', [
        ['2021Q1', 5],
        ['2020Q1', 1],
      ]),
    );
  });
});

/**
 * The window a truncated rollup keeps ends at the newest period with records, so
 * one record dated in the future (`drug/event` `receiptdate` holds stray values
 * centuries ahead) fills the window with empty periods past the real series. The
 * notice offers a search ending today only when it would keep a readable day,
 * grouping the caller's clauses before the bound. Raising `limit` lists every period
 * only while at most 1000 were counted.
 */
describe('openfda_count_values — window notices past the real series', () => {
  const daysResponse = (rows: Record<string, unknown>[]) => () =>
    Response.json({ meta: { last_updated: '2026-12-05' }, results: rows });

  const run = (args: Record<string, unknown>) =>
    runToolContract(countValuesTool, { endpoint: 'drug/event', count: 'receivedate', ...args });

  beforeAll(() => {
    initOpenFdaService();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
    vi.useRealTimers();
  });

  it('says a future-dated period ends the window and gives the bound that ends it at today', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '19770615', count: 1 },
        { time: '20260310', count: 5 },
        { time: '20260905', count: 7 },
        { time: '62000401', count: 1 },
      ]),
    });

    const result = await run({ interval: 'month', limit: 12 });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toHaveLength(12);
    expect(structured.results[0]).toEqual({ term: '6199-05', count: 0 });
    expect(structured.results.at(-1)).toEqual({ term: '6200-04', count: 1 });
    expect(structured.notice).toBe(
      'Showing the most recent 12 months of the 50675 months counted. Narrow search to at most 12 months to list every one. The newest period with records, 6200-04, is after today, so the window ends there. To end it at today, search `receivedate:[19770601 TO 20261211]`.',
    );
    expect(textOfResult(result)).toContain(structured.notice ?? '');
  });

  it('groups the caller search before the bound, so an OR in it stays one clause', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20260310', count: 5 },
        { time: '62000401', count: 1 },
      ]),
    });

    const result = await run({
      interval: 'year',
      limit: 3,
      search: 'patient.drug.medicinalproduct:"furosemide" OR patient.drug.medicinalproduct:"lasix"',
    });

    expect((result.structuredContent as unknown as CountStructured).notice).toContain(
      'To end it at today, search `(patient.drug.medicinalproduct:"furosemide" OR patient.drug.medicinalproduct:"lasix") AND receivedate:[20260101 TO 20261211]`.',
    );
  });

  it('names the year and quarter periods the same way', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20240220', count: 4 },
        { time: '20550411', count: 1 },
      ]),
    });

    const years = await run({ interval: 'year', limit: 5 });
    expect((years.structuredContent as unknown as CountStructured).notice).toContain(
      'The newest period with records, 2055, is after today, so the window ends there. To end it at today, search `receivedate:[20240101 TO 20261211]`.',
    );

    const quarters = await run({ interval: 'quarter', limit: 5 });
    expect((quarters.structuredContent as unknown as CountStructured).notice).toContain(
      'The newest period with records, 2055Q2, is after today, so the window ends there. To end it at today, search `receivedate:[20240101 TO 20261211]`.',
    );
  });

  it.each([
    ['month', '20261201'],
    ['quarter', '20261001'],
    ['year', '20260101'],
  ])('offers a %s bound when the earliest readable day is today', async (interval, start) => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20261211', count: 3 },
        { time: '20301001', count: 1 },
      ]),
    });

    const result = await run({ interval, limit: 2, search: 'serious:1 OR serious:2' });
    const recipe = `To end it at today, search \`(serious:1 OR serious:2) AND receivedate:[${start} TO 20261211]\`.`;
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(recipe) });
    expect(textOfResult(result)).toContain(recipe);
  });

  it.each([
    ['month', '2030-09', '2030-10'],
    ['quarter', '2030Q3', '2030Q4'],
    ['year', '2029', '2030'],
  ])(
    'keeps a future-only %s window without suggesting an empty search',
    async (interval, gap, last) => {
      for (const first of ['20270101', '20261212']) {
        http.route({
          match: () => true,
          once: true,
          respond: daysResponse([
            { time: '20260230', count: 9 },
            { time: first, count: 3 },
            { time: '20301001', count: 1 },
          ]),
        });

        const result = await run({ interval, limit: 2 });
        expect(result.structuredContent).toMatchObject({
          results: [
            { term: gap, count: 0 },
            { term: last, count: 1 },
          ],
          truncated: true,
        });
        const { notice } = z.object({ notice: z.string() }).parse(result.structuredContent);
        for (const surface of [notice, textOfResult(result)]) {
          expect(surface).toContain('All readable dates are in the future.');
          expect(surface).toContain('1 count row with an invalid date');
          expect(surface).not.toContain('receivedate:[');
        }
      }
    },
  );

  it('adds nothing when the newest period with records is the current one', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20250115', count: 2 },
        { time: '20261205', count: 3 },
      ]),
    });

    const result = await run({ interval: 'month', limit: 6 });

    expect((result.structuredContent as unknown as CountStructured).notice).toBe(
      'Showing the most recent 6 months of the 24 months counted. Raise limit (max 1000) or narrow search to at most 6 months to list every one. The newest 2026-12 record counted is dated 2026-12-05 (dataset updated 2026-12-05), so its count is partial.',
    );
  });

  it('adds nothing to an untruncated series that reaches past today, every period shown', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '20261105', count: 3 },
        { time: '20270115', count: 1 },
      ]),
    });

    const result = await run({ interval: 'month' });

    const structured = result.structuredContent as unknown as CountStructured;
    expect(structured.results).toEqual([
      { term: '2026-11', count: 3 },
      { term: '2026-12', count: 0 },
      { term: '2027-01', count: 1 },
    ]);
    // No future-window notice; only #150's partial note for the in-progress 2026-12 bucket.
    expect(structured.notice).toBe(
      '2026-12 holds records only through the 2026-12-05 update, so its count is partial.',
    );
  });

  it('offers no Raise limit when more periods are counted than the 1000 maximum', async () => {
    http.route({
      match: () => true,
      respond: daysResponse([
        { time: '10100101', count: 1 },
        { time: '20260101', count: 2 },
      ]),
    });

    const result = await run({ interval: 'year', limit: 100 });

    expect((result.structuredContent as unknown as CountStructured).notice).toBe(
      'Showing the most recent 100 years of the 1017 years counted. Narrow search to at most 100 years to list every one. The newest 2026 record counted is dated 2026-01-01 (dataset updated 2026-12-05), so its count is partial.',
    );
  });

  it('offers no Raise limit when more dates are ranked than the 1000 maximum', async () => {
    http.route({ match: () => true, respond: dateBuckets(risingBuckets(1200)) });

    const result = await run({ limit: 5 });

    expect((result.structuredContent as unknown as CountStructured).notice).toBe(
      'Showing the 5 dates with the most records of the 1200 distinct dates counted. Narrow search to at most 5 dates to list every one.',
    );
  });
});
