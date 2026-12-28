/**
 * @fileoverview The one page every multi-row search tool returns:
 * {@link runSearchPage} takes a call from its validated input to the inline or
 * staged page with its enrichment, and {@link searchPageErrors} lists what it can
 * fail with. A tool supplies what is its own — the endpoint, identity keys,
 * default sort, staged columns, no-match text, and log line — and runs any guard
 * of its own first.
 * @module mcp-server/tools/search-page
 */

import type { Context, Enrich, TypedFail } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { sortOrNewest } from '@/mcp-server/tools/default-sort.js';
import { isFileEndpoint } from '@/mcp-server/tools/field-catalog.js';
import {
  type CursorQuery,
  invalidCursorError,
  nextCursorField,
  resolveCursor,
} from '@/mcp-server/tools/pagination-cursor.js';
import {
  assertSkipWithinCeiling,
  hasBlankSearch,
  notSortableError,
  type PageKind,
  paginationLimitReachedError,
  queryError,
  queryTooLongError,
  rateLimitedError,
  resolvePageSize,
  upstreamError,
} from '@/mcp-server/tools/schema-utils.js';
import { fieldPathsNamed } from '@/mcp-server/tools/search-clauses.js';
import { enrichSearchPage } from '@/mcp-server/tools/search-enrichment.js';
import { malformedSearchError, prepareSearch } from '@/mcp-server/tools/search-expression.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import {
  canvasCapacityExhaustedError,
  canvasDisabledError,
  canvasNotFoundError,
  canvasResult,
  spillSearch,
} from '@/services/openfda/canvas-spill.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import { inlinePage } from '@/services/openfda/page-budget.js';
import { pageProjection } from '@/services/openfda/record-projection.js';

/**
 * Every reason {@link runSearchPage} can fail with, to spread into the tool's
 * `errors[]` — a tool that leaves it out does not compile. A tool whose endpoint
 * follows another input adds `limitAboveCapError`, which a single-endpoint tool's
 * `limit` schema rules out.
 */
export const searchPageErrors = [
  canvasDisabledError,
  canvasNotFoundError,
  canvasCapacityExhaustedError,
  rateLimitedError,
  upstreamError,
  queryTooLongError,
  malformedSearchError,
  queryError,
  paginationLimitReachedError,
  invalidCursorError,
  notSortableError,
] as const;

/** The slice of a handler's `ctx` the page needs, its `fail` accepting every {@link searchPageErrors} reason. */
type SearchPageContext = Context & {
  enrich: Enrich<{ totalResults: number }>;
  fail: TypedFail<(typeof searchPageErrors)[number]['reason']>;
};

/** The inputs every search tool shares; `include` only on a tool whose endpoints leave paths out. */
interface SearchPageInput {
  canvas_id?: string | undefined;
  cursor?: string | undefined;
  fields?: readonly string[] | undefined;
  include?: readonly string[] | undefined;
  limit?: number | undefined;
  search?: string | undefined;
  skip: number;
  sort?: string | undefined;
  stage: boolean;
}

/** What one call's tool supplies. Both callbacks get `search` as sent to openFDA. */
interface SearchPageSpec {
  /** Message logged once an inline page is read; a staged one logs its own, in `spillSearch`. */
  completed: string;
  /** What the dataset leaves out or ends at, said on every page. Gets the page's `meta.lastUpdated`. */
  coverage?: ((lastUpdated: string) => string) | undefined;
  endpoint: PageKind;
  /** Keys that tell one record apart, kept on every `fields`-projected record. */
  identityKeys: readonly string[];
  /** Fields the `completed` line carries before `total` and `returned`. */
  logFields?: (search: string | undefined) => Record<string, unknown>;
  /** The sort of a call with neither `search` nor `sort`; omitted where the endpoint has none. */
  newest?: string | undefined;
  /** The no-match hint, wrapped by `emptyResultMessage` when the page is empty. */
  noMatch: (search: string | undefined) => string;
  /** The staged table's columns. */
  schema: ColumnSchema[];
}

/**
 * Run a search tool's call: the skip ceiling, the search pipeline, the page
 * size, the default sort, the cursor, and the record cut, in that order and all
 * before any upstream request; then the page, staged when the call asks for it
 * and inline otherwise, with its total, query echo, and notice set on `ctx`.
 */
export async function runSearchPage(
  input: SearchPageInput,
  ctx: SearchPageContext,
  {
    completed,
    coverage,
    endpoint,
    identityKeys,
    logFields,
    newest,
    noMatch,
    schema,
  }: SearchPageSpec,
) {
  // The ceiling is openFDA's. Past the end of a file is an empty page that says so.
  if (!isFileEndpoint(endpoint)) assertSkipWithinCeiling(input.skip, ctx);
  const { search, searchNotice } = prepareSearch(endpoint, input.search, ctx);
  const size = resolvePageSize(input.limit, endpoint, ctx);
  const query: CursorQuery = { endpoint, search, sort: sortOrNewest(input, newest) };
  const searchAfter = resolveCursor(input, query, ctx);
  const projection = pageProjection(endpoint, identityKeys, {
    fields: input.fields,
    include: input.include,
    searched: search ? fieldPathsNamed(search) : undefined,
  });
  const call = {
    blankSearch: hasBlankSearch(input),
    include: input.include,
    noMatch: () => noMatch(search),
    query,
    searchNotice,
    size,
  };

  if (input.stage || input.canvas_id !== undefined) {
    if (!getCanvas()) {
      throw ctx.fail(
        'canvas_disabled',
        'Staging requires DataCanvas. Set CANVAS_PROVIDER_TYPE=duckdb, or drop stage/canvas_id for the inline page.',
      );
    }
    const spill = await spillSearch({
      ...query,
      canvasId: input.canvas_id,
      schema,
      limit: size.limit,
      skip: input.skip,
      projection,
      ctx,
    });
    const page = canvasResult(spill);
    enrichSearchPage(ctx, { ...call, coverage: coverage?.(page.meta.lastUpdated), page, spill });
    return page;
  }

  const response = await getOpenFdaService().query(
    endpoint,
    { search, sort: query.sort, limit: size.limit, skip: input.skip, searchAfter },
    ctx,
  );
  const page = {
    ...inlinePage(response, size.limit, projection),
    ...nextCursorField(response, query),
  };
  ctx.log.info(completed, {
    ...logFields?.(search),
    total: response.meta.total,
    returned: page.results.length,
  });
  enrichSearchPage(ctx, {
    ...call,
    coverage: coverage?.(page.meta.lastUpdated),
    page,
    response,
    searchAfter,
  });
  return page;
}
