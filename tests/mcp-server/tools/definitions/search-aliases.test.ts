/**
 * @fileoverview The other names the ten tools with a `search` input take it by
 * (#180): `query`, `_query`, and `_search` on all of them, and `ndc` on
 * openfda_lookup_ndc. The framework resolves an alias before the strict input
 * schema, so every call runs through `runToolContract` and the real service,
 * with only the HTTP boundary stubbed.
 * @module tests/mcp-server/tools/definitions/search-aliases.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  createFetchMock,
  type RunToolContractOptions,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core/tools';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServerConfig } from '@/config/server-config.js';
import { countValuesTool } from '@/mcp-server/tools/definitions/count-values.tool.js';
import { drugProfileTool } from '@/mcp-server/tools/definitions/drug-profile.tool.js';
import { getDrugLabelTool } from '@/mcp-server/tools/definitions/get-drug-label.tool.js';
import { lookupNdcTool } from '@/mcp-server/tools/definitions/lookup-ndc.tool.js';
import { searchAdverseEventsTool } from '@/mcp-server/tools/definitions/search-adverse-events.tool.js';
import { searchAnimalEventsTool } from '@/mcp-server/tools/definitions/search-animal-events.tool.js';
import { searchDeviceClearancesTool } from '@/mcp-server/tools/definitions/search-device-clearances.tool.js';
import { searchDrugApprovalsTool } from '@/mcp-server/tools/definitions/search-drug-approvals.tool.js';
import { searchDrugShortagesTool } from '@/mcp-server/tools/definitions/search-drug-shortages.tool.js';
import { searchRecallsTool } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { searchTobaccoReportsTool } from '@/mcp-server/tools/definitions/search-tobacco-reports.tool.js';
import { initOpenFdaService } from '@/services/openfda/openfda-service.js';
import { textOfResult } from '../../../helpers/content.js';
import { toolsWithInput } from '../../../helpers/tool-registry.js';
import { NO_MATCHES } from '../../../helpers/upstream-responses.js';

/** Every tool whose query input is `search`, with the smallest call that lacks it. */
const SEARCH_TOOLS: ReadonlyArray<readonly [AnyToolDefinition, Record<string, unknown>]> = [
  [searchAdverseEventsTool, { category: 'drug' }],
  [searchAnimalEventsTool, {}],
  [searchDrugApprovalsTool, {}],
  [searchDrugShortagesTool, {}],
  [searchRecallsTool, { category: 'drug' }],
  [searchTobaccoReportsTool, {}],
  [searchDeviceClearancesTool, { pathway: '510k' }],
  [lookupNdcTool, {}],
  [getDrugLabelTool, {}],
  [countValuesTool, { endpoint: 'drug/event', count: 'serious' }],
];
const ROWS = SEARCH_TOOLS.map(([tool, base]) => [tool.name, tool, base] as const);

const RECALLS = { category: 'drug' };
const NDC = '0002-4462-30';
const http = createFetchMock();
let respond: (params: URLSearchParams) => Response;

/** One record, or one count bucket, as openFDA answers a match. */
const oneMatch = (params: URLSearchParams) =>
  Response.json(
    params.has('count')
      ? { meta: { last_updated: '2026-12-01' }, results: [{ term: '1', count: 2 }] }
      : {
          meta: { last_updated: '2026-12-01', results: { skip: 0, limit: 1, total: 1 } },
          results: [{ id: 'a' }],
        },
  );

/** Calls `tool`, returning its answer beside the openFDA requests it sent. */
async function call(
  tool: AnyToolDefinition,
  args: Record<string, unknown>,
  input?: RunToolContractOptions['input'],
) {
  const from = http.calls.length;
  const result = await runToolContract(tool, args, { ...(input && { input }) });
  return {
    result,
    structured: result.structuredContent as {
      effectiveQuery?: string;
      error?: { data?: { reason?: string; recovery?: { hint: string } }; message: string };
      notice?: string;
    },
    requests: http.calls.slice(from).map(({ request }) => request.url),
  };
}

/**
 * Asserts the call failed argument validation before any request, its message or
 * recovery hint saying `said` on both surfaces.
 */
async function expectRejected(
  tool: AnyToolDefinition,
  args: Record<string, unknown>,
  said: string,
  input?: RunToolContractOptions['input'],
): Promise<void> {
  const { result, structured, requests } = await call(tool, args, input);
  expect(result.isError).toBe(true);
  expect(requests).toEqual([]);
  expect(structured.error?.data?.reason).toBe('invalid_arguments');
  expect(`${structured.error?.message}\n${structured.error?.data?.recovery?.hint}`).toContain(said);
  expect(textOfResult(result)).toContain(said);
}

beforeAll(() => {
  initOpenFdaService();
});

beforeEach(() => {
  respond = oneMatch;
  http.reset();
  http.route({
    match: (request) => new URL(request.url).origin === 'https://api.fda.gov',
    respond: (request) => respond(new URL(request.url).searchParams),
  });
  http.install();
});

afterEach(() => {
  http.restore();
  vi.unstubAllEnvs();
  resetServerConfig();
});

it('SEARCH_TOOLS has a row for exactly the tools that take search', () => {
  expect(ROWS.map(([name]) => name).sort()).toEqual(toolsWithInput('search'));
});

describe.each(ROWS)('%s', (_name, tool, base) => {
  it('sends the same request for query, _query, and _search as for search, and answers the same', async () => {
    const search = 'id:"x"';
    const canonical = await call(tool, { ...base, search });
    expect(canonical.result.isError).toBeFalsy();
    expect(canonical.requests).toHaveLength(1);
    // The enforcement endpoints get the query inside parentheses.
    expect(new URL(canonical.requests[0] ?? '').searchParams.get('search')).toContain(search);

    for (const alias of ['query', '_query', '_search']) {
      const aliased = await call(tool, { ...base, [alias]: search });
      expect(aliased.requests, alias).toEqual(canonical.requests);
      expect(aliased.result.structuredContent, alias).toEqual(canonical.result.structuredContent);
      expect(aliased.result.content, alias).toEqual(canonical.result.content);
    }
  });

  it('advertises search and no other name for it', () => {
    const { properties } = z.toJSONSchema(tool.input, { io: 'input' }) as {
      properties: Record<string, unknown>;
    };
    expect(properties).toHaveProperty('search');
    for (const alias of ['query', '_query', '_search', 'ndc']) {
      expect(properties).not.toHaveProperty(alias);
    }
  });
});

describe('the NDC lookup by ndc', () => {
  it.each(['ndc', 'NDC'])('reads %s as search', async (alias) => {
    const canonical = await call(lookupNdcTool, { search: NDC });
    const aliased = await call(lookupNdcTool, { [alias]: NDC });

    expect(canonical.requests).toHaveLength(1);
    expect(aliased.requests).toEqual(canonical.requests);
    expect(aliased.result.structuredContent).toEqual(canonical.result.structuredContent);
  });

  it('keeps the route to NSDE when an 11-digit NDC matches nothing', async () => {
    respond = NO_MATCHES;
    const { result, structured } = await call(lookupNdcTool, { ndc: '00002446230' });

    expect(result.isError).toBeFalsy();
    expect(structured).toMatchObject({ results: [], meta: { total: 0 } });
    expect(structured.notice).toContain('package_ndc11:"00002446230"');
    expect(textOfResult(result)).toContain('package_ndc11:"00002446230"');
  });
});

it('reads field as count beside query on openfda_count_values', async () => {
  const { requests } = await call(countValuesTool, {
    endpoint: 'drug/event',
    field: 'serious',
    query: 'id:"x"',
  });
  const params = new URL(requests[0] ?? '').searchParams;
  expect(params.get('count')).toBe('serious');
  expect(params.get('search')).toContain('id:"x"');
});

describe('an alias in another case', () => {
  it.each(['Query', 'QUERY'])('reads %s as search', async (alias) => {
    const { structured } = await call(searchRecallsTool, { ...RECALLS, [alias]: 'id:"x"' });
    expect(structured.effectiveQuery).toBe('id:"x"');
  });
});

describe('an alias beside another name for the same input', () => {
  it.each<[string, AnyToolDefinition, Record<string, unknown>, string]>([
    ['equal', searchRecallsTool, { ...RECALLS, search: 'a', query: 'a' }, 'query'],
    ['different', searchRecallsTool, { ...RECALLS, search: 'a', query: 'b' }, 'query'],
    ['a blank search', searchRecallsTool, { ...RECALLS, search: '', query: 'b' }, 'query'],
    ['a null search', searchRecallsTool, { ...RECALLS, search: null, query: 'b' }, 'query'],
    ['a blank query', searchRecallsTool, { ...RECALLS, search: 'a', query: '' }, 'query'],
    ['Query', searchRecallsTool, { ...RECALLS, search: 'a', Query: 'b' }, 'Query'],
    ['ndc and search', lookupNdcTool, { search: 'a', ndc: NDC }, 'ndc'],
    [
      'a blank search and a repaired option',
      searchRecallsTool,
      { ...RECALLS, endpoint: 'Enforcement', sort: '', search: '', query: 'b' },
      'query',
    ],
  ])('is rejected with the names to choose from: %s', async (_case, tool, args, alias) => {
    await expectRejected(tool, args, `${alias} is an alias of search; send one of them, not both.`);
  });

  it('is rejected when ndc comes with query', async () => {
    await expectRejected(
      lookupNdcTool,
      { ndc: NDC, query: 'a' },
      'ndc and query are aliases of search; send one of them, not both.',
    );
  });

  // A client-added `_` key is dropped where the tool already has the input it stands for.
  it.each(['_query', '_search'])('lets search win over %s', async (alias) => {
    for (const extra of [{}, { endpoint: 'Enforcement', sort: '' }]) {
      const { result, structured } = await call(searchRecallsTool, {
        ...RECALLS,
        ...extra,
        search: 'id:"x"',
        [alias]: 'id:"y"',
      });
      expect(result.isError).toBeFalsy();
      expect(structured.effectiveQuery).toBe('id:"x"');
    }
  });
});

describe('a blank alias', () => {
  const BLANK = 'Empty search "" was treated as omitted';

  it.each(['query', '_query', '_search'])(
    'reads %s: "" as a blank search, with its notice on both surfaces',
    async (alias) => {
      const canonical = await call(searchRecallsTool, { ...RECALLS, search: '' });
      const { result, structured, requests } = await call(searchRecallsTool, {
        ...RECALLS,
        [alias]: '',
      });
      expect(requests).toEqual(canonical.requests);
      expect(structured.notice).toContain(BLANK);
      expect(textOfResult(result)).toContain(BLANK);
    },
  );

  it('is rejected with OPENFDA_BLANK_AS_UNSET=false, and where search is required', async () => {
    await expectRejected(lookupNdcTool, { ndc: '' }, 'search:');
    await expectRejected(getDrugLabelTool, { query: '' }, 'search:');

    vi.stubEnv('OPENFDA_BLANK_AS_UNSET', 'false');
    resetServerConfig();
    for (const alias of ['query', '_query', '_search']) {
      await expectRejected(searchRecallsTool, { ...RECALLS, [alias]: '' }, 'search:', {
        blankAsUnset: false,
      });
    }
  });

  it('reads null as unset, with no notice', async () => {
    const { requests, structured } = await call(searchRecallsTool, { ...RECALLS, query: null });
    expect(new URL(requests[0] ?? '').searchParams.has('search')).toBe(false);
    expect(structured.notice ?? '').not.toContain(BLANK);
  });

  it('is rejected when it holds only whitespace', async () => {
    await expectRejected(searchRecallsTool, { ...RECALLS, query: '  ' }, 'search:');
  });
});

describe('names that stay rejected', () => {
  it.each<[string, AnyToolDefinition, Record<string, unknown>]>([
    ['q', searchRecallsTool, { ...RECALLS, q: 'a' }],
    ['ndc', getDrugLabelTool, { ndc: NDC }],
    ['ndc', searchRecallsTool, { ...RECALLS, ndc: NDC }],
    ['query', drugProfileTool, { query: 'semaglutide' }],
  ])('%s, by name', async (key, tool, args) => {
    await expectRejected(tool, args, `"${key}"`);
  });
});
