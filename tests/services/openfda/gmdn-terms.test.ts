/**
 * @fileoverview The GMDN carve-out on `device/udi` (#184), at the service's own
 * seam: every answer the service returns has the licensed block removed, a sort
 * that would put a term in `next_cursor` fails before any request, and a filter
 * or a count on the block goes out as written.
 * @module tests/services/openfda/gmdn-terms.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenFdaService } from '@/services/openfda/openfda-service.js';
import type { OpenFdaQueryParams } from '@/services/openfda/types.js';
import { LIVE_UDI } from '../../fixtures/device-records.js';

/** Anything the licensed block holds, its key included. */
const LICENSED = /gmdn|LICENSED/i;

describe('GMDN terms on device/udi (#184)', () => {
  const mockFetch = vi.fn();
  let ctx: Context;
  let service: OpenFdaService;

  const answer = (body: unknown) =>
    mockFetch.mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 }));
  const page = (results: unknown[], total = results.length) => ({
    meta: { last_updated: '2026-12-01', results: { skip: 0, limit: results.length, total } },
    results,
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockReset();
    ctx = createMockContext();
    service = new OpenFdaService({ baseUrl: 'https://api.fda.gov' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<[string, OpenFdaQueryParams]>([
    ['a page', { search: 'identifiers.id:"08717648227325"', limit: 25, skip: 0 }],
    ['a filter on the block itself', { search: 'gmdn_terms.code:"00000"', limit: 25, skip: 0 }],
    ['a continuation', { limit: 3, searchAfter: { position: 3, value: '0=1;1=a' } }],
  ])('takes the block off every record of %s and leaves the rest whole', async (_name, params) => {
    answer(page(LIVE_UDI));

    const { results } = await service.query('device/udi', params, ctx);

    expect(results).toHaveLength(LIVE_UDI.length);
    expect(JSON.stringify(results)).not.toMatch(LICENSED);
    for (const [i, record] of results.entries()) {
      expect({ ...record, gmdn_terms: LIVE_UDI[i]?.gmdn_terms }).toEqual(LIVE_UDI[i]);
    }
  });

  it('logs none of the block, at any level', async () => {
    answer(page(LIVE_UDI));
    const logged: unknown[] = [];
    for (const level of ['debug', 'info', 'notice', 'warning', 'error'] as const) {
      vi.spyOn(ctx.log, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }

    await service.query('device/udi', { search: 'brand_name:"XIENCE Sierra"' }, ctx);

    expect(logged).not.toHaveLength(0);
    expect(JSON.stringify(logged)).not.toMatch(LICENSED);
  });

  it.each([
    'gmdn_terms.name:asc',
    'gmdn_terms.name.exact:desc',
    'gmdn_terms.code:desc',
    'gmdn_terms.definition',
    'gmdn_terms',
    'publish_date:desc,gmdn_terms.code:asc',
    ' brand_name.exact:asc , gmdn_terms.code_status:asc ',
  ])('refuses sort "%s" as not_sortable before any request, saying why', async (sort) => {
    const field = sort.split(',').at(-1)?.trim().split(':')[0];
    answer(page(LIVE_UDI));

    const error = await service.query('device/udi', { sort, limit: 1 }, ctx).catch((e) => e);

    expect(error).toBeInstanceOf(McpError);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'not_sortable', endpoint: 'device/udi', field });
    expect(error.message).toContain(`"${field}"`);
    expect(error.message).toContain('licensed');
    expect(error.message).toContain('next_cursor');
    expect(error.message).toContain(error.data.recovery.hint);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends a sort on every other field, and one on a name that only starts alike', async () => {
    answer(page([]));
    await service.query('device/udi', { sort: 'publish_date:desc' }, ctx);
    await service.query('device/udi', { sort: 'gmdn_terms_x:asc' }, ctx);
    const sorts = mockFetch.mock.calls.map(([url]) => new URL(url).searchParams.get('sort'));
    expect(sorts).toEqual(['publish_date:desc', 'gmdn_terms_x:asc']);
  });

  it('counts the block as before', async () => {
    answer({ meta: { last_updated: '2026-12-01' }, results: [{ term: 'A term', count: 3 }] });

    const { results } = await service.query(
      'device/udi',
      { count: 'gmdn_terms.name', search: 'gmdn_terms.code:"00000"', limit: 5 },
      ctx,
    );

    expect(results).toEqual([{ term: 'A term', count: 3 }]);
    const sent = new URL(mockFetch.mock.calls[0]?.[0]).searchParams;
    expect(sent.get('count')).toBe('gmdn_terms.name.exact');
    expect(sent.get('search')).toBe('(gmdn_terms.code:"00000")');
  });
});
