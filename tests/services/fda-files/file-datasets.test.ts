/**
 * @fileoverview The seam a file dataset plugs into: one registered object, reached
 * by `OpenFdaService.query()`, `runSearchPage`, and `spillSearch` with no request
 * to openFDA, held in a cache whose load callers share. A synthetic dataset of two
 * files stands in for the real ones.
 * @module tests/services/fda-files/file-datasets.test
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/mcp-server/tools/field-catalog-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/mcp-server/tools/field-catalog-files.js')>();
  const { WIDGETS, WIDGET_FIELDS } = await import('../../helpers/fda-files.js');
  return { FILE_FIELD_CATALOG: { ...actual.FILE_FIELD_CATALOG, [WIDGETS]: WIDGET_FIELDS } };
});

vi.mock('@/services/fda-files/datasets.js', async () => {
  const { widgets } = await import('../../helpers/fda-files.js');
  return { FILE_DATASETS: [widgets] };
});

import { PAGE_SIZES, type PageKind } from '@/mcp-server/tools/schema-utils.js';
import { runSearchPage, searchPageErrors } from '@/mcp-server/tools/search-page.js';
import { FILE_LOAD_DEADLINE_MS, FileDatasets } from '@/services/fda-files/file-datasets.js';
import type { FileDataset } from '@/services/fda-files/types.js';
import { varcharColumns } from '@/services/openfda/canvas-spill.js';
import {
  initOpenFdaService,
  OPENFDA_CALL_DEADLINE_MS,
  OpenFdaService,
} from '@/services/openfda/openfda-service.js';
import {
  csv,
  hangs,
  PART_FILE,
  stubFileSite,
  WIDGET_FILE,
  WIDGET_SITE,
  WIDGETS,
} from '../../helpers/fda-files.js';
import {
  DUCKDB_SUITE,
  installStagingCanvas,
  shutdownStagingCanvas,
} from '../../helpers/staging-canvas.js';

const ids = (records: readonly Record<string, unknown>[]) => records.map((r) => r.widget_id);
const failureOf = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('The call did not fail');
    },
    (error: unknown) => error,
  );

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OpenFdaService.query on a file dataset', () => {
  const service = () => new OpenFdaService({ baseUrl: 'https://api.fda.gov' });

  it('answers from the files in the shape of an openFDA page, and asks openFDA nothing', async () => {
    const site = stubFileSite(WIDGET_SITE);
    const page = await service().query(
      WIDGETS,
      { search: 'name:alpha', sort: 'made_date:desc', limit: 2, skip: 1 },
      createMockContext(),
    );
    expect(page).toEqual({
      meta: { total: 3, skip: 1, limit: 2, lastUpdated: '2026-11' },
      results: [
        expect.objectContaining({ widget_id: 'W3', recalled: true }),
        expect.objectContaining({ widget_id: 'W2', made_date: '2025-01-05' }),
      ],
    });
    expect(site.mock.calls.map(([url]) => String(url)).sort()).toEqual(
      [WIDGET_FILE.url, PART_FILE.url].sort(),
    );
  });

  it('leaves a blank cell and an empty list out of the record', async () => {
    stubFileSite(WIDGET_SITE);
    const { results } = await service().query(WIDGETS, { limit: 10 }, createMockContext());
    expect(results[4]).toEqual({ widget_id: 'W5', name: 'N/A' });
    expect(results[0]?.parts).toEqual([
      { label: 'left spring', added_date: '2020-01-02' },
      { label: 'right gear', added_date: '2024-03-04' },
    ]);
  });

  it('answers a page past the end with the total, and a search with no match with none', async () => {
    stubFileSite(WIDGET_SITE);
    const past = await service().query(WIDGETS, { limit: 5, skip: 7 }, createMockContext());
    expect(past).toMatchObject({ meta: { total: 7, skip: 7 }, results: [] });
    const none = await service().query(
      WIDGETS,
      { search: 'name:omega', limit: 5 },
      createMockContext(),
    );
    expect(none).toMatchObject({ meta: { total: 0, skip: 0 }, results: [] });
  });

  // A name the catalog lists and no reader serves must still never reach openFDA.
  it('fails without a request when no reader is registered', async () => {
    const site = stubFileSite({});
    const error = await failureOf(service().query('drug/rems', { limit: 1 }, createMockContext()));
    expect(error).toMatchObject({ code: JsonRpcErrorCode.InternalError });
    expect(site).not.toHaveBeenCalled();
  });
});

describe('the search page over a file dataset', DUCKDB_SUITE, () => {
  const probe = tool('probe_file_page', {
    description: 'Returns a page of widgets.',
    input: z.object({}),
    output: z.object({ results: z.array(z.any()).describe('Records.') }),
    enrichment: {
      totalResults: z.number().describe('Total matching records.'),
      effectiveQuery: z.string().optional().describe('The search as run.'),
      notice: z.string().optional().describe('Guidance for this page.'),
    },
    errors: searchPageErrors,
    handler: (input, ctx) =>
      runSearchPage({ skip: 0, stage: false, ...input }, ctx, {
        completed: 'Widget search completed',
        endpoint: WIDGETS as PageKind,
        identityKeys: ['widget_id'],
        newest: 'made_date:desc',
        noMatch: () => 'No widgets matched.',
        schema: [
          ...varcharColumns(['widget_id', 'name', 'made_date']),
          { name: 'recalled', type: 'BOOLEAN', nullable: true },
          { name: 'parts', type: 'JSON', nullable: true },
        ],
      }),
    format: () => [{ type: 'text' as const, text: 'page' }],
  });
  const TENANT = 'file-datasets';
  type Input = Partial<Parameters<typeof runSearchPage>[0]>;
  const run = async (input: Input) => {
    const ctx = createMockContext({ errors: probe.errors, tenantId: TENANT });
    const page = await probe.handler(input as never, ctx as never);
    return {
      enrichment: getEnrichment(ctx),
      page: page as Awaited<ReturnType<typeof runSearchPage>> & Record<string, unknown>,
    };
  };

  beforeEach(() => {
    Object.assign(PAGE_SIZES, { [WIDGETS]: { default: 3, cap: 5 } });
    initOpenFdaService();
    stubFileSite(WIDGET_SITE);
    installStagingCanvas(TENANT);
  });
  afterEach(() => shutdownStagingCanvas(TENANT));

  it('browses newest first, the dateless last, and pages by skip with no cursor', async () => {
    const first = await run({});
    expect(first.page.meta).toEqual({ total: 7, skip: 0, limit: 3, lastUpdated: '2026-11' });
    expect(ids(first.page.results)).toEqual(['W1', 'W3', 'W7']);
    expect(first.page.next_cursor).toBeUndefined();
    const last = await run({ skip: 5 });
    expect(ids(last.page.results)).toEqual(['W5', 'W6']);
  });

  it('clamps, projects, echoes the search, and says when nothing matched', async () => {
    const { enrichment, page } = await run({
      limit: 99,
      search: 'recalled:false',
      fields: ['name'],
    });
    expect(page.meta.limit).toBe(5);
    expect(page.results[0]).toEqual({ widget_id: 'W1', name: 'Alpha-atto' });
    expect(enrichment).toMatchObject({ effectiveQuery: 'recalled:false', totalResults: 4 });
    expect((await run({ search: 'name:omega' })).enrichment.notice).toContain(
      'No widgets matched.',
    );
  });

  it('carries the reason of a field the dataset lacks', async () => {
    const error = await failureOf(run({ search: 'brand_name:alpha' }));
    expect(error).toMatchObject({ data: { reason: 'query_error', endpoint: WIDGETS } });
    expect((error as Error).message).toContain('widget_id, name, maker');
  });

  it('stages every matched record and returns the same inline page', async () => {
    const inline = await run({ search: '_exists_:kind' });
    const staged = await run({ search: '_exists_:kind', stage: true });
    expect(staged.page.results).toEqual(inline.page.results);
    expect(staged.page).toMatchObject({ staged_rows: 6, spilled: true, meta: { total: 6 } });
    expect(staged.page.truncated).toBeUndefined();
  });
});

describe('FileDatasets — one load for every caller', () => {
  /** A dataset whose load settles when the test says so. */
  function controlled() {
    const loads: { reject: (e: unknown) => void; resolve: () => void; signal: AbortSignal }[] = [];
    const dataset: FileDataset = {
      endpoint: WIDGETS,
      load: (signal) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          loads.push({
            reject,
            resolve: () =>
              resolve({ records: [{ widget_id: `L${loads.length}` }], lastUpdated: 'x' }),
            signal,
          });
        }),
    };
    return { files: new FileDatasets([dataset]), loads };
  }
  const query = (files: FileDatasets, signal?: AbortSignal, ms = OPENFDA_CALL_DEADLINE_MS) =>
    files.query<Record<string, unknown>>(
      WIDGETS,
      { limit: 5 },
      createMockContext(signal ? { signal } : {}) as Context,
      Date.now() + ms,
    );

  it('shares one load between two calls at once, and sends none on a later call', async () => {
    const { files, loads } = controlled();
    const both = Promise.all([query(files), query(files)]);
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    loads[0]?.resolve();
    const [a, b] = await both;
    expect(a).toEqual(b);
    await query(files);
    expect(loads).toHaveLength(1);
  });

  it('answers the other caller when one cancels, and keeps the cancellation', async () => {
    const { files, loads } = controlled();
    const caller = new AbortController();
    const cancelled = failureOf(query(files, caller.signal));
    const waiting = query(files);
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    const reason = new Error('the caller left');
    caller.abort(reason);
    expect(await cancelled).toBe(reason);
    expect(loads[0]?.signal.aborted).toBe(false);
    loads[0]?.resolve();
    expect(ids((await waiting).results)).toEqual(['L1']);
  });

  it('stops a load no caller waits for, and starts another for the next', async () => {
    const { files, loads } = controlled();
    const caller = new AbortController();
    const cancelled = failureOf(query(files, caller.signal));
    await vi.waitFor(() => expect(loads).toHaveLength(1));
    caller.abort(new Error('the caller left'));
    await cancelled;
    expect(loads[0]?.signal.aborted).toBe(true);
    const next = query(files);
    await vi.waitFor(() => expect(loads).toHaveLength(2));
    loads[1]?.resolve();
    expect(ids((await next).results)).toEqual(['L2']);
  });

  it('reads the files again once the dataset has served six hours, and fails when that fails', async () => {
    vi.useFakeTimers({ now: 0 });
    const { files, loads } = controlled();
    const first = query(files);
    await vi.advanceTimersByTimeAsync(0);
    loads[0]?.resolve();
    await first;
    vi.setSystemTime(6 * 3_600_000 - 1);
    await query(files);
    expect(loads).toHaveLength(1);
    vi.setSystemTime(6 * 3_600_000);
    const refresh = failureOf(query(files));
    await vi.advanceTimersByTimeAsync(0);
    expect(loads).toHaveLength(2);
    const failure = new Error('the site is down');
    loads[1]?.reject(failure);
    expect(await refresh).toBe(failure);
  });

  it('settles a caller at its own deadline while the load goes on for the rest', async () => {
    vi.useFakeTimers({ now: 0 });
    const { files, loads } = controlled();
    const hurried = failureOf(query(files, undefined, 1_000));
    const patient = query(files);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await hurried).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', endpoint: WIDGETS },
    });
    loads[0]?.resolve();
    expect(ids((await patient).results)).toEqual(['L1']);
  });

  it('names the file that did not come, before the call that waits for it gives up', async () => {
    vi.useFakeTimers({ now: 0 });
    expect(FILE_LOAD_DEADLINE_MS).toBeLessThan(OPENFDA_CALL_DEADLINE_MS);
    stubFileSite({ ...WIDGET_SITE, [PART_FILE.url]: hangs });
    const failed = failureOf(
      new OpenFdaService({ baseUrl: 'https://api.fda.gov' }).query(
        WIDGETS,
        { limit: 1 },
        createMockContext(),
      ),
    );
    await vi.advanceTimersByTimeAsync(FILE_LOAD_DEADLINE_MS);
    const error = (await failed) as McpError;
    expect(error).toBeInstanceOf(McpError);
    expect(error.data).toMatchObject({ reason: 'upstream_error', file: PART_FILE.name });
    expect(error.message).toBe(
      'Could not read the widget parts file from files.fda.test: no complete answer came in time.',
    );
  });

  it('holds a dataset as large as the largest several times over', async () => {
    let loads = 0;
    // About 15 MB as the cache counts it: strings at two bytes a character.
    const records = Array.from({ length: 2_500 }, (_, i) => ({
      widget_id: String(i),
      name: `${i}`.padEnd(2_800, 'x'),
    }));
    const files = new FileDatasets([
      {
        endpoint: WIDGETS,
        load: async () => {
          loads += 1;
          return { records, lastUpdated: 'x' };
        },
      },
    ]);
    await query(files);
    await query(files);
    expect(loads).toBe(1);
  });
});

describe('a file that fails', () => {
  it('fails the call, whichever of the dataset’s files it is, and is not kept', async () => {
    const service = new OpenFdaService({ baseUrl: 'https://api.fda.gov' });
    const call = () => service.query(WIDGETS, { limit: 1 }, createMockContext());
    stubFileSite({ ...WIDGET_SITE, [PART_FILE.url]: csv('Widget,Label\nW1,spring\n') });
    expect(await failureOf(call())).toMatchObject({
      data: { reason: 'upstream_error', file: PART_FILE.name, host: 'files.fda.test' },
    });
    stubFileSite(WIDGET_SITE);
    expect((await call()).meta.total).toBe(7);
  });
});
