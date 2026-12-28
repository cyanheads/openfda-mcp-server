/**
 * @fileoverview `runSearchPage` at its own seam: which fault answers a call that
 * has several, what each spec field decides (the default sort, the text and log
 * fields that read the search as sent), and the log line an inline page writes
 * and a staged one does not. A probe tool runs it, so the contract it declares is
 * `searchPageErrors` alone. What each tool puts in its spec is asserted in that
 * tool's suite, and what every page discloses in the cross-tool contract suites.
 * @module tests/mcp-server/tools/search-page.test
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/canvas/canvas-accessor.js', () => {
  let _canvas: unknown;
  return {
    getCanvas: () => _canvas,
    __setMock: (c: unknown) => {
      _canvas = c;
    },
  };
});

vi.mock('@/services/openfda/openfda-service.js', () => {
  let _svc: unknown;
  return {
    getOpenFdaService: () => _svc,
    __setMock: (s: unknown) => {
      _svc = s;
    },
  };
});

import { runSearchPage, searchPageErrors } from '@/mcp-server/tools/search-page.js';
import { varcharColumns } from '@/services/openfda/canvas-spill.js';
import { setCanvasMock, setSvcMock } from '../../helpers/mock-setters.js';

type Input = Partial<Parameters<typeof runSearchPage>[0]>;
type Spec = Parameters<typeof runSearchPage>[2];

const SPEC: Spec = {
  completed: 'Probe search completed',
  endpoint: 'tobacco/problem',
  identityKeys: ['report_id'],
  noMatch: () => 'No probe records matched.',
  schema: varcharColumns(['report_id']),
};

/** The spec the probe hands `runSearchPage`, set by {@link run}. */
let spec: Spec;

const probe = tool('probe_search_page', {
  description: 'Returns the search page under test.',
  input: z.object({}),
  output: z.object({ results: z.array(z.any()).describe('Records.') }),
  enrichment: {
    totalResults: z.number().describe('Total matching records.'),
    effectiveQuery: z.string().optional().describe('The search as sent.'),
    notice: z.string().optional().describe('Guidance for this page.'),
  },
  errors: searchPageErrors,
  handler: (input, ctx) => runSearchPage({ skip: 0, stage: false, ...input }, ctx, spec),
  format: () => [{ type: 'text' as const, text: 'page' }],
});

/** openFDA answering every request with `total` matched records and one on the page. */
const query = vi.fn();
function answer(total: number) {
  query.mockImplementation(async (_endpoint: string, params: { limit: number; skip: number }) => ({
    meta: { total, skip: params.skip, limit: params.limit, lastUpdated: '2026-12-20' },
    results: total > 0 ? [{ report_id: '1' }] : [],
  }));
}

function run(input: Input, overrides: Partial<Spec> = {}) {
  spec = { ...SPEC, ...overrides };
  const ctx = createMockContext({ errors: probe.errors });
  return { ctx, page: probe.handler(input as never, ctx as never) };
}

/** Every line the call logged, as `[message, data]`. */
function logged(ctx: unknown) {
  const { log } = ctx as Context;
  return (log as unknown as { calls: { data?: unknown; msg: string }[] }).calls.map(
    ({ data, msg }) => [msg, data],
  );
}

beforeEach(async () => {
  query.mockReset();
  answer(1);
  await setSvcMock({ query });
  await setCanvasMock(undefined);
});

describe('runSearchPage — which fault answers', () => {
  const SKIP = { skip: 25_001 };
  const SEARCH = { search: 'report_id:"unbalanced' };
  const CURSOR = { cursor: 'AAAA' };
  const STAGE = { stage: true };

  // Each row also carries every fault below it; DataCanvas is off throughout.
  it.each([
    ['pagination_limit_reached', { ...SKIP, ...SEARCH, ...CURSOR, ...STAGE }],
    ['malformed_search', { ...SEARCH, ...CURSOR, ...STAGE }],
    ['invalid_cursor', { ...CURSOR, ...STAGE }],
    ['canvas_disabled', STAGE],
    ['canvas_disabled', { canvas_id: 'cv_prior0001' }],
  ])('answers %s first, with no upstream request', async (reason, input) => {
    await expect(run(input).page).rejects.toMatchObject({ data: { reason } });
    expect(query).not.toHaveBeenCalled();
  });
});

describe('runSearchPage — the default sort', () => {
  it.each([
    ['newest on a bare browse', 'date_submitted:desc', {}, 'date_submitted:desc'],
    ['no sort on a bare browse of an endpoint with none', undefined, {}, undefined],
    ['the caller’s sort where the endpoint has none', undefined, { sort: 'a:asc' }, 'a:asc'],
  ])('sends %s', async (_case, newest, input, sort) => {
    await run(input, { newest }).page;
    expect(query.mock.calls.map(([, params]) => params.sort)).toEqual([sort]);
  });
});

describe('runSearchPage — the search a tool’s own text reads', () => {
  it('hands noMatch and logFields the search as sent, not as the caller wrote it', async () => {
    answer(0);
    const { ctx, page } = run(
      { search: 'report_id:“1”' },
      {
        logFields: (search) => ({ dataset: 'probe', search }),
        noMatch: (search) => `Nothing matched ${search}.`,
      },
    );
    await page;

    const sent = 'report_id:"1"';
    expect(query.mock.calls[0]?.[1].search).toBe(sent);
    expect(getEnrichment(ctx).notice).toContain(`Nothing matched ${sent}.`);
    expect(logged(ctx)).toContainEqual([
      'Probe search completed',
      { dataset: 'probe', search: sent, total: 0, returned: 0 },
    ]);
  });
});

/*
 * #178 — `and` between two names on a field that lists several values can be `AND` or
 * a word of one stored name. The search sends both readings in one request.
 */
describe('runSearchPage — the readings of and between two names', () => {
  it.each([116_184, 0])('sends both in one request, and says so at %i', async (total) => {
    answer(total);
    const G = 'patient.drug.openfda.generic_name.exact';
    const both = `${G}:("SACUBITRIL AND VALSARTAN" OR (SACUBITRIL AND VALSARTAN))`;
    const { ctx, page } = run(
      { search: `${G}:(sacubitril and valsartan)` },
      { endpoint: 'drug/event' },
    );
    await page;
    expect(query.mock.calls.map(([, params]) => params.search)).toEqual([both]);
    expect(getEnrichment(ctx).effectiveQuery).toBe(both);
    expect(getEnrichment(ctx).notice).toContain(
      `Read \`and\` in \`${G}\` both as AND between values and as part of a name. `,
    );
  });
});

describe('runSearchPage — what the dataset covers', () => {
  const COVERS = {
    coverage: (lastUpdated: string) => `Probe records run through ${lastUpdated}.`,
  };
  const LINE = 'Probe records run through 2026-12-20.';

  it.each([
    ['a page of records', 1, LINE],
    ['an empty page, after the no-match hint', 0, `No probe records matched. ${LINE}`],
  ])('says it on %s', async (_page, total, notice) => {
    answer(total);
    const { ctx, page } = run({}, COVERS);
    await page;
    expect(getEnrichment(ctx).notice).toBe(notice);
  });

  it('says it on a staged page', async () => {
    await setCanvasMock({
      acquire: async () => ({
        canvasId: 'cv_probe',
        registerTable: async (tableName: string, source: AsyncIterable<unknown>) => {
          let rowCount = 0;
          for await (const _row of source) rowCount++;
          return { tableName, rowCount, columns: [] };
        },
      }),
    });
    const { ctx, page } = run({ stage: true }, COVERS);
    await page;
    expect(getEnrichment(ctx).notice).toContain(LINE);
  });

  it('says nothing for a dataset that states no limit', async () => {
    const { ctx, page } = run({});
    await page;
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });
});

describe('runSearchPage — the completed line', () => {
  it('logs an inline page with its total and record count alone when the tool adds no fields', async () => {
    const { ctx, page } = run({});
    await page;
    expect(logged(ctx)).toEqual([['Probe search completed', { total: 1, returned: 1 }]]);
  });

  it('leaves a staged page to the line spillSearch logs', async () => {
    await setCanvasMock({
      acquire: async () => ({
        canvasId: 'cv_probe',
        registerTable: async (tableName: string, source: AsyncIterable<unknown>) => {
          let rowCount = 0;
          for await (const _row of source) rowCount++;
          return { tableName, rowCount, columns: [] };
        },
      }),
    });
    const { ctx, page } = run({ stage: true });

    expect(await page).toMatchObject({ canvas_id: 'cv_probe', staged_rows: 1 });
    expect(logged(ctx).map(([msg]) => msg)).toEqual(['Staged search on canvas']);
  });
});
