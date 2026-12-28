import type { Context } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { withRetry } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Records the options the service hands `fetchWithTimeout` so the log-severity
// opt-out (`expectedStatuses`) is assertable — the severity itself is decided
// inside the framework helper, against its module-level logger.
const { fetchOptionsSpy, singleAttempt } = vi.hoisted(() => ({
  fetchOptionsSpy: vi.fn(),
  singleAttempt: (
    fn: (attempt: { signal: AbortSignal; remainingMs: number }) => Promise<unknown>,
  ) => fn({ signal: new AbortController().signal, remainingMs: Number.POSITIVE_INFINITY }),
}));

// Keep the real `fetchWithTimeout` so classification runs against the actual
// helper (it throws the status-mapped McpError the service reclassifies); only
// collapse `withRetry` to a single attempt so a reclassified error surfaces
// directly instead of retrying against the stubbed fetch. The deadline suite
// below restores the real `withRetry`, whose clock is what it tests.
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    withRetry: vi.fn(singleAttempt),
    fetchWithTimeout: (...args: Parameters<typeof actual.fetchWithTimeout>) => {
      fetchOptionsSpy(args[3]);
      return actual.fetchWithTimeout(...args);
    },
  };
});

import { countVerdict } from '@/mcp-server/tools/field-catalog.js';
import {
  OPENFDA_CALL_DEADLINE_MS,
  OpenFdaService,
  searchAfterOfNextLink,
} from '@/services/openfda/openfda-service.js';
import type { OpenFdaQueryParams } from '@/services/openfda/types.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

/**
 * Runs the enclosing suite under the real `withRetry` on fake timers, with
 * jitter at its midpoint so backoff is exactly 1 s, 2 s, then 4 s. The rest of
 * the file keeps the single-attempt stand-in.
 */
function useRealRetryLadder(): void {
  let random: { mockRestore: () => void };

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    vi.mocked(withRetry).mockImplementation(actual.withRetry);
    vi.useFakeTimers();
    random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.mocked(withRetry).mockImplementation(singleAttempt);
    vi.useRealTimers();
    random.mockRestore();
  });
}

describe('OpenFdaService', () => {
  let service: OpenFdaService;
  let ctx: Context;
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockReset();
    fetchOptionsSpy.mockReset();
    service = new OpenFdaService({ baseUrl: 'https://api.fda.gov' });
    ctx = createMockContext();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // `fetchWithTimeout` reads `.text()` + `.headers` on the error path, and the
  // service's success path reads `.text()` and the `Link` header. Return a
  // re-readable fake (not a real single-use Response) so one stub value can back
  // tests that call query twice.
  function mockResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: '',
      headers: new Headers(headers),
      text: () => Promise.resolve(text),
      json: () => Promise.resolve(typeof body === 'string' ? JSON.parse(body) : body),
    } as unknown as Response;
  }

  describe('query', () => {
    it('builds URL with all params', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          meta: { results: { total: 1, skip: 0, limit: 10 }, last_updated: '2026-01-01' },
          results: [{ id: '1' }],
        }),
      );

      await service.query(
        'drug/event',
        { search: 'aspirin', sort: 'receivedate:desc', limit: 5, skip: 10 },
        ctx,
      );

      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.pathname).toBe('/drug/event.json');
      expect(url.searchParams.get('search')).toBe('(aspirin)');
      expect(url.searchParams.get('sort')).toBe('receivedate:desc');
      expect(url.searchParams.get('limit')).toBe('5');
      expect(url.searchParams.get('skip')).toBe('10');
    });

    /*
     * #84 — on the enforcement endpoints openFDA appends its own product-type
     * clause to `search`, and a top-level `A OR B` then matches only `B`
     * (food/enforcement `cheese OR milk`: 1,675 against a 3,141 union). The
     * service sends every search grouped, so OR is a union on every endpoint.
     */
    describe('search grouping (#84)', () => {
      const OK = () =>
        mockResponse(200, {
          meta: { results: { total: 1, skip: 0, limit: 1 }, last_updated: '2026-01-01' },
          results: [{ id: '1' }],
        });
      const sent = () => new URL(mockFetch.mock.calls[0]![0]);

      it('sends a top-level OR inside one pair of parentheses', async () => {
        mockFetch.mockResolvedValue(OK());
        const search = 'product_description:"cheese" OR product_description:"milk"';

        await service.query('food/enforcement', { search, limit: 1 }, ctx);

        expect(sent().searchParams.get('search')).toBe(`(${search})`);
      });

      it.each([
        ['(a:x) OR (b:y)', '((a:x) OR (b:y))'],
        ['(a:x OR b:y)', '((a:x OR b:y))'],
        ['field:(a OR b)', '(field:(a OR b))'],
      ])(
        'wraps %j once, even when it already starts and ends with a paren',
        async (search, wire) => {
          mockFetch.mockResolvedValue(OK());

          await service.query('drug/enforcement', { search }, ctx);

          expect(sent().searchParams.get('search')).toBe(wire);
        },
      );

      it('wraps the search of a count request and leaves the count expression alone', async () => {
        mockFetch.mockResolvedValue(
          mockResponse(200, {
            meta: { last_updated: '2026-01-01' },
            results: [{ term: 'Class II', count: 1 }],
          }),
        );

        await service.query(
          'food/enforcement',
          { search: 'a:x OR b:y', count: 'classification.exact' },
          ctx,
        );

        expect(sent().searchParams.get('search')).toBe('(a:x OR b:y)');
        expect(sent().searchParams.get('count')).toBe('classification.exact');
      });

      it('sends no search parameter when the query has none', async () => {
        mockFetch.mockResolvedValue(OK());

        await service.query('drug/event', { count: 'serious' }, ctx);

        expect(sent().searchParams.has('search')).toBe(false);
      });

      // A space goes out as `+` (openFDA reads a space) and a literal plus as
      // `%2B` (openFDA reads a plus), with the parentheses percent-encoded.
      it('form-encodes the grouped search: a space as +, a plus as %2B', async () => {
        mockFetch.mockResolvedValue(OK());

        await service.query('device/udi', { search: 'brand_name.exact:"Bausch + Lomb"' }, ctx);

        expect(sent().search).toContain('search=%28brand_name.exact%3A%22Bausch+%2B+Lomb%22%29');
      });
    });

    it('includes api_key when configured', async () => {
      const serviceWithKey = new OpenFdaService({
        baseUrl: 'https://api.fda.gov',
        apiKey: 'my-key',
      });
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          meta: { results: { skip: 0, limit: 0, total: 0 }, last_updated: '' },
          results: [],
        }),
      );

      await serviceWithKey.query('drug/event', {}, ctx);

      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.searchParams.get('api_key')).toBe('my-key');
    });

    it('omits api_key when not configured', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          meta: { results: { skip: 0, limit: 0, total: 0 }, last_updated: '' },
          results: [],
        }),
      );

      await service.query('drug/event', {}, ctx);

      const url = new URL(mockFetch.mock.calls[0]![0]);
      expect(url.searchParams.has('api_key')).toBe(false);
    });

    it('normalizes successful response', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(200, {
          meta: { results: { total: 42, skip: 5, limit: 10 }, last_updated: '2026-03-01' },
          results: [{ name: 'aspirin' }],
        }),
      );

      const result = await service.query('drug/event', {}, ctx);

      expect(result.meta).toEqual({
        total: 42,
        skip: 5,
        limit: 10,
        lastUpdated: '2026-03-01',
      });
      expect(result.results).toEqual([{ name: 'aspirin' }]);
    });

    it('returns empty results for 404', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } }),
      );

      const result = await service.query('drug/event', { search: 'nonexistent' }, ctx);

      expect(result.results).toEqual([]);
      expect(result.meta.total).toBe(0);
    });

    it('preserves skip/limit from request when 404 returns no matches', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } }),
      );

      const result = await service.query('drug/event', { skip: 25000, limit: 10 }, ctx);

      expect(result.meta).toEqual({
        total: 0,
        skip: 25000,
        limit: 10,
        lastUpdated: 'unknown',
      });
    });

    it('falls back to cached lastUpdated on 404 after a prior success on same endpoint', async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse(200, {
          meta: { results: { total: 100, skip: 0, limit: 1 }, last_updated: '2026-04-28' },
          results: [{ id: '1' }],
        }),
      );
      mockFetch.mockResolvedValueOnce(
        mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } }),
      );
      // The total-recovery request for the past-end page (#47) — also a miss.
      mockFetch.mockResolvedValueOnce(
        mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } }),
      );

      await service.query('drug/event', { limit: 1 }, ctx);
      const second = await service.query('drug/event', { skip: 25000, limit: 1 }, ctx);

      expect(second.meta.lastUpdated).toBe('2026-04-28');
      expect(second.meta.skip).toBe(25000);
    });

    /*
     * #47 — openFDA answers a page past the end of a matched set with the same
     * `No matches found!` 404 as a query that matched nothing. At skip > 0 the
     * service asks for the total once (`skip=0&limit=0`, no sort), best-effort.
     */
    describe('past-end total recovery', () => {
      const NO_MATCHES = () =>
        mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } });
      const SEARCH = 'openfda.generic_name:"metformin"';
      const calledUrl = (index: number) => new URL(mockFetch.mock.calls[index]![0]);

      it('recovers the real total for a page past the end of the matched set', async () => {
        mockFetch.mockResolvedValueOnce(NO_MATCHES());
        mockFetch.mockResolvedValueOnce(
          mockResponse(200, {
            meta: { results: { skip: 0, limit: 0, total: 39 }, last_updated: '2026-09-17' },
            results: [],
          }),
        );

        const result = await service.query(
          'drug/enforcement',
          { search: SEARCH, sort: 'report_date:desc', limit: 1, skip: 39 },
          ctx,
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const recovery = calledUrl(1);
        expect(recovery.pathname).toBe('/drug/enforcement.json');
        expect(recovery.searchParams.get('search')).toBe(`(${SEARCH})`);
        expect(recovery.searchParams.get('skip')).toBe('0');
        expect(recovery.searchParams.get('limit')).toBe('0');
        expect(recovery.searchParams.has('sort')).toBe(false);
        expect(result).toEqual({
          meta: { total: 39, skip: 39, limit: 1, lastUpdated: '2026-09-17' },
          results: [],
        });
      });

      it('settles a genuine zero-match at skip > 0 with exactly one extra request', async () => {
        mockFetch.mockResolvedValue(NO_MATCHES());

        const result = await service.query(
          'drug/enforcement',
          { search: 'openfda.generic_name:"zzznotadrugzzz"', limit: 1, skip: 5 },
          ctx,
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(result.meta).toEqual({ total: 0, skip: 5, limit: 1, lastUpdated: 'unknown' });
      });

      it('returns the empty page marked unverified when the recovery request fails', async () => {
        mockFetch.mockResolvedValueOnce(NO_MATCHES());
        mockFetch.mockResolvedValueOnce(
          mockResponse(503, '<html><body>503 Service Temporarily Unavailable</body></html>'),
        );

        const result = await service.query(
          'drug/enforcement',
          { search: SEARCH, limit: 1, skip: 39 },
          ctx,
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(result).toEqual({
          meta: { total: 0, skip: 39, limit: 1, lastUpdated: 'unknown', totalUnverified: true },
          results: [],
        });
      });

      it('makes no extra request for a 404 at skip=0', async () => {
        mockFetch.mockResolvedValue(NO_MATCHES());

        await service.query('drug/enforcement', { search: SEARCH, limit: 1, skip: 0 }, ctx);

        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('makes no extra request for a count query that matched nothing', async () => {
        mockFetch.mockResolvedValue(NO_MATCHES());

        const result = await service.query(
          'drug/event',
          { search: SEARCH, count: 'serious', limit: 3 },
          ctx,
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(result.meta.total).toBe(0);
      });
    });

    // #22 — openFDA answers a valid zero-match query with 404. Without the opt-out
    // the framework helper logs every non-2xx at error level, so an expected empty
    // search read as an operational failure in the logs while the tool response was
    // a normal success.
    it('marks 404 as an expected status so a handled no-match is not logged as a fetch error', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } }),
      );

      const result = await service.query('drug/drugsfda', { search: 'sponsor_name:"pfizer"' }, ctx);

      expect(result.results).toEqual([]);
      expect(fetchOptionsSpy).toHaveBeenCalledWith(
        expect.objectContaining({ expectedStatuses: [404] }),
      );
    });

    it('classifies off the canonical status/body fields on error.data', async () => {
      // 0.10.15 added Response-aligned `status`/`body` alongside the legacy
      // `statusCode`/`responseBody` aliases. Classification keys on the canonical
      // pair; reading a field the helper does not emit would fall through to the
      // "no HTTP status" branch and rethrow the raw helper error untouched.
      mockFetch.mockResolvedValue(
        mockResponse(400, { error: { message: 'Skip value must 25000 or less.' } }),
      );

      const err = (await service
        .query('drug/event', { skip: 26000 }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'pagination_limit_reached' });
      expect(err.message).toMatch(/pagination limit reached/i);
    });

    // The retry ladder honors `data.retryAfter`, so the rate-limit error keeps it, in whole seconds.
    it('carries openFDA’s Retry-After on the rate-limit error', async () => {
      mockFetch.mockResolvedValue({
        ...mockResponse(429, { error: { message: 'Too many requests' } }),
        headers: new Headers({ 'retry-after': '30' }),
      });

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;
      expect(err.data).toMatchObject({ reason: 'rate_limited', retryAfter: 30 });
    });

    it('throws McpError on 429', async () => {
      mockFetch.mockResolvedValue(mockResponse(429, { error: { message: 'Too many requests' } }));

      await expect(service.query('drug/event', {}, ctx)).rejects.toThrow(McpError);
      await expect(service.query('drug/event', {}, ctx)).rejects.toThrow(/rate limit/i);
    });

    it('throws McpError on 5xx', async () => {
      mockFetch.mockResolvedValue(mockResponse(503, { error: { message: 'Service unavailable' } }));

      await expect(service.query('drug/event', {}, ctx)).rejects.toThrow(McpError);
      await expect(service.query('drug/event', {}, ctx)).rejects.toThrow(/upstream/i);
    });

    it('throws McpError on 400', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(400, { error: { message: 'Invalid search syntax' } }),
      );

      await expect(service.query('drug/event', {}, ctx)).rejects.toThrow(McpError);
      await expect(service.query('drug/event', {}, ctx)).rejects.toThrow(/query error/i);
    });

    it('throws skip-ceiling error on 400 with 25000 message', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(400, {
          error: { message: 'Skip value must 25000 or less.' },
        }),
      );

      await expect(service.query('drug/event', { skip: 26000 }, ctx)).rejects.toThrow(
        /pagination limit/i,
      );
    });

    // A search_after cursor reads past the ceiling too (#97), so the way past it
    // is each tool's declared recovery, not this shared message.
    it('states the skip ceiling as a fact, with no inline route past it', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(400, {
          error: { code: 'BAD_REQUEST', message: 'Skip value must 25000 or less.' },
        }),
      );

      const err = (await service
        .query('drug/event', { skip: 26000 }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.message).toBe('Pagination limit reached: skip cannot exceed 25000.');
      expect(err.data).toMatchObject({
        reason: 'pagination_limit_reached',
        endpoint: 'drug/event',
      });
      expect(err.data).not.toHaveProperty('recovery');
    });

    it('keeps a 400 that only echoes 25000 inside the query a query error', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(400, {
          error: {
            code: 'BAD_REQUEST',
            message: 'Search not supported: (patient.patientweight:25000;)',
          },
        }),
      );

      const err = (await service
        .query('drug/event', { search: 'patient.patientweight:25000;' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'query_error' });
    });

    it('throws Unauthorized McpError on 401', async () => {
      mockFetch.mockResolvedValue(mockResponse(401, { error: { message: 'Unauthorized' } }));

      const err = await service.query('drug/event', {}, ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      const mcpErr = err as McpError;
      // Code -32006 = Unauthorized
      expect(mcpErr.code).toBe(-32006);
      expect(mcpErr.data).toMatchObject({ reason: 'unauthorized' });
    });

    it('throws Forbidden McpError on 403', async () => {
      mockFetch.mockResolvedValue(mockResponse(403, { error: { message: 'Forbidden' } }));

      const err = await service.query('drug/event', {}, ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      const mcpErr = err as McpError;
      // Code -32005 = Forbidden
      expect(mcpErr.code).toBe(-32005);
      expect(mcpErr.data).toMatchObject({ reason: 'forbidden' });
    });

    it('401/403 errors are non-transient — withRetry would not retry them', async () => {
      // withRetry only retries McpError with codes RateLimited(-32003), ServiceUnavailable(-32000),
      // or Timeout(-32004). Unauthorized(-32006) and Forbidden(-32005) are outside that set.
      // Verify the thrown error codes are correct so the caller (withRetry) won't retry.
      const TRANSIENT_CODES = new Set([-32000, -32003, -32004]);

      mockFetch.mockResolvedValue(mockResponse(401, { error: { message: 'Unauthorized' } }));
      const err401 = (await service
        .query('drug/event', {}, ctx)
        .catch((e: unknown) => e)) as McpError;
      expect(TRANSIENT_CODES.has(err401.code)).toBe(false);

      mockFetch.mockReset();
      mockFetch.mockResolvedValue(mockResponse(403, { error: { message: 'Forbidden' } }));
      const err403 = (await service
        .query('drug/event', {}, ctx)
        .catch((e: unknown) => e)) as McpError;
      expect(TRANSIENT_CODES.has(err403.code)).toBe(false);
    });

    it('throws a typed McpError on an unexpected status', async () => {
      mockFetch.mockResolvedValue(mockResponse(418, { error: { message: "I'm a teapot" } }));

      const err = await service.query('drug/event', {}, ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).message).toMatch(/418/);
    });

    // The framework keeps the captured upstream body off the client envelope, so
    // the pass-through error carries openFDA's own reason in its message instead.
    it('carries the openFDA error text in the message of an unexpected-status error', async () => {
      mockFetch.mockResolvedValue(mockResponse(418, { error: { message: "I'm a teapot" } }));

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;
      expect(err.message).toBe("openFDA returned HTTP 418: I'm a teapot");
      expect(err.data).toMatchObject({ status: 418 });
    });

    // A proxy in front of openFDA answers some failures with an HTML page: its
    // markup is no reason, so the message keeps the page's title or the status.
    it('names an HTML error page by its title, never its markup', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(
          413,
          '<html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n<center><h1>413 Request Entity Too Large</h1></center>\r\n<hr><center>openresty</center>\r\n</body>\r\n</html>',
        ),
      );

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;
      expect(err.message).toBe('openFDA returned HTTP 413: 413 Request Entity Too Large');
    });

    // `data.status` stays on the error: `openfda_drug_profile` keys its own 414 handling on it.
    it.each([
      ['a search', {}],
      ['a count', { count: 'serious' }],
      ['a cursor page', { searchAfter: { position: 1, value: '0=1' } }],
    ])('fails %s openFDA answers 414 as query_too_long, in one request', async (_name, params) => {
      mockFetch.mockResolvedValue(
        mockResponse(414, '<html><head><title>414 Request-URI Too Large</title></head></html>'),
      );

      const err = (await service
        .query('drug/event', { search: 'serious:1', ...params }, ctx)
        .catch((e: unknown) => e)) as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.message).toBe('openFDA refused the request as too long (HTTP 414).');
      expect(err.data).toEqual({ reason: 'query_too_long', endpoint: 'drug/event', status: 414 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('falls back to the status for an HTML error page with no title', async () => {
      mockFetch.mockResolvedValue(mockResponse(502, '<html>502 Bad Gateway</html>'));

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;
      expect(err.message).toBe('openFDA upstream error: HTTP 502');
    });
  });

  /*
   * #103 — openFDA HTML-escapes the `error.message` it sends (`"` `&` `<` `>`
   * `'` as `&quot;` `&amp;` `&lt;` `&gt;` `&#39;`), so the query it echoes there
   * comes back mangled. `error.details` on a 5xx is sent unescaped.
   */
  describe('upstream message entities (#103)', () => {
    const failure = async (status: number, body: unknown) => {
      mockFetch.mockResolvedValue(mockResponse(status, body));
      return (await service
        .query('drug/ndc', { search: 'brand_name:x' }, ctx)
        .catch((e: unknown) => e)) as McpError;
    };
    const QUERY_ERROR_TAIL =
      'Check field names and query syntax — use AND/OR for boolean operators, quotes for exact match.';

    it('decodes the five escapes in a 400 message, giving back the query as sent', async () => {
      const err = await failure(400, {
        error: {
          code: 'BAD_REQUEST',
          message:
            'Search not supported: (brand_name:&quot;a &amp; b &lt; c &gt; d &#39; e&quot; ;)',
        },
      });

      expect(err.data).toMatchObject({ reason: 'query_error' });
      expect(err.message).toBe(
        `openFDA query error: Search not supported: (brand_name:"a & b < c > d ' e" ;). ${QUERY_ERROR_TAIL}`,
      );
    });

    // The caller's own `&amp;` comes back `&amp;amp;`: one pass restores it, a second would not.
    it('decodes in one pass, so entity text in the query survives as written', async () => {
      const err = await failure(400, {
        error: {
          code: 'BAD_REQUEST',
          message: 'Search not supported: (brand_name:&quot;x &amp;amp; y &amp;#39; z&quot;)',
        },
      });

      expect(err.message).toBe(
        `openFDA query error: Search not supported: (brand_name:"x &amp; y &#39; z"). ${QUERY_ERROR_TAIL}`,
      );
    });

    it('leaves a 5xx details string exactly as openFDA sent it', async () => {
      const details =
        '[parse_exception] parse_exception: Encountered " "-" "- "" at line 1, column 23. Was expecting &lt;x&gt; &amp; "y"';
      const err = await failure(500, {
        error: { code: 'SERVER_ERROR', message: 'Check your request and try again', details },
      });

      expect(err.data).toMatchObject({ reason: 'query_error' });
      expect(err.message).toBe(`openFDA query error: ${details}. ${QUERY_ERROR_TAIL}`);
    });

    it('decodes the message of a 5xx that carries no details', async () => {
      const err = await failure(503, {
        error: { message: 'Index &quot;drugndc&quot; unavailable' },
      });

      expect(err.data).toMatchObject({ reason: 'upstream_error' });
      expect(err.message).toBe('openFDA upstream error: Index "drugndc" unavailable');
    });

    it('decodes the message of an unexpected status', async () => {
      const err = await failure(418, { error: { message: 'I&#39;m a teapot &amp; a kettle' } });

      expect(err.message).toBe("openFDA returned HTTP 418: I'm a teapot & a kettle");
    });

    it('keeps a raw, non-JSON body as sent', async () => {
      const err = await failure(503, 'upstream said &quot;no&quot;');

      expect(err.message).toBe('openFDA upstream error: upstream said &quot;no&quot;');
    });
  });

  /*
   * An error body off openFDA's `{ error: { message, details } }` shape — a
   * field of another type, a bare `error` string, JSON that is no object — is
   * classified by its status as any other, and its message is the raw body.
   */
  describe('error bodies off the expected shape', () => {
    const failure = async (status: number, body: string) => {
      mockFetch.mockResolvedValue(mockResponse(status, body));
      return (await service
        .query('drug/ndc', { search: 'brand_name:x' }, ctx)
        .catch((e: unknown) => e)) as McpError;
    };
    const TAIL =
      'Check field names and query syntax — use AND/OR for boolean operators, quotes for exact match.';

    const OFF_SHAPE: Array<[string, string]> = [
      ['error.message an object', '{"error":{"code":"BAD_REQUEST","message":{"text":"x"}}}'],
      ['error.message an array', '{"error":{"code":"BAD_REQUEST","message":["a","b"]}}'],
      ['error.message a number', '{"error":{"code":"BAD_REQUEST","message":42}}'],
      ['error.message null', '{"error":{"code":"BAD_REQUEST","message":null}}'],
      [
        'error.details an object beside a string message',
        '{"error":{"message":"m","details":{"x":1}}}',
      ],
      ['error a string', '{"error":"Search not supported"}'],
      ['a JSON string', '"Search not supported"'],
      ['a JSON number', '42'],
      ['JSON null', 'null'],
      ['a JSON array', '[{"error":{"message":"x"}}]'],
    ];

    it.each(OFF_SHAPE)(
      'a 400 with %s is a query_error carrying the raw body',
      async (_label, body) => {
        const err = await failure(400, body);

        expect(err).toBeInstanceOf(McpError);
        expect(err.data).toMatchObject({ reason: 'query_error' });
        expect(err.message).toBe(`openFDA query error: ${body}. ${TAIL}`);
      },
    );

    it.each(OFF_SHAPE)(
      'a 500 with %s is an upstream_error carrying the raw body',
      async (_label, body) => {
        const err = await failure(500, body);

        expect(err).toBeInstanceOf(McpError);
        expect(err.data).toMatchObject({ reason: 'upstream_error' });
        expect(err.message).toBe(`openFDA upstream error: ${body}`);
      },
    );

    // A null field reads as absent, as it always has: the message still answers.
    it('reads a null details as absent and keeps the message', async () => {
      const err = await failure(
        500,
        '{"error":{"message":"Index &quot;x&quot; down","details":null}}',
      );

      expect(err.data).toMatchObject({ reason: 'upstream_error' });
      expect(err.message).toBe('openFDA upstream error: Index "x" down');
    });
  });

  /*
   * #97 — a page read at skip 0 or by `search_after` carries a `rel="next"`
   * link whose `search_after` value continues the walk, past skip 25,000 too.
   * The service keeps only that parameter, sends it back beside `skip=0` as
   * openFDA's own link does, and reports the walk position as `meta.skip`.
   * The `Link` values below are openFDA's own (captured 2026-11-22, no key).
   */
  describe('search_after continuation (#97)', () => {
    const SORTED_LINK =
      '<https://api.fda.gov/food/event.json?search=%28date_created%3A%5B20201101%20TO%2020221231%5D%29&sort=date_created%3Adesc&limit=3&skip=0&search_after=0%3D1672358400000%3B1%3D21Av9aEBE00QUgYiPfaI>; rel="next"';
    const UNSORTED_LINK =
      '<https://api.fda.gov/drug/enforcement.json?search=%28openfda.generic_name%3A%22metformin%22%29&limit=20&skip=0&search_after=0%3D7bbc2fc0e663af3c01d8cf7358a0a12d561b01aefac1826d19a4d398c8d6ee05>; rel="next"';
    const KEYWORD_LINK =
      '<https://api.fda.gov/drug/enforcement.json?search=%28recalling_firm%3A%22johnson%22%29&sort=recalling_firm.exact%3Aasc&limit=2&skip=0&search_after=0%3DJohnson%2520%2526%2520Johnson%3B1%3D60348ca75bbe126c993c1ab5fa489343ac584b4578ad6b5b92ffe240a06b2131>; rel="next"';
    /** openFDA's link from a page read at skip > 0: it pages by `skip`, with no `search_after`. */
    const SKIP_LINK =
      '<https://api.fda.gov/food/event.json?search=%28date_created%3A%5B20201101%20TO%2020221231%5D%29&sort=date_created%3Adesc&limit=3&skip=6>; rel="next"';
    const KEYWORD_VALUE =
      '0=Johnson%20%26%20Johnson;1=60348ca75bbe126c993c1ab5fa489343ac584b4578ad6b5b92ffe240a06b2131';
    const NO_MATCHES = { error: { code: 'NOT_FOUND', message: 'No matches found!' } };
    const page = (
      results: unknown[],
      meta: { skip: number; limit: number; total: number },
      link?: string,
    ) =>
      mockResponse(
        200,
        { meta: { results: meta, last_updated: '2026-11-21' }, results },
        link === undefined ? undefined : { link },
      );
    const sentQuery = (call: number) => new URL(mockFetch.mock.calls[call]![0]).searchParams;

    describe('searchAfterOfNextLink', () => {
      it.each<[string, string | null, string | undefined]>([
        ['a sorted page', SORTED_LINK, '0=1672358400000;1=21Av9aEBE00QUgYiPfaI'],
        [
          'an unsorted page',
          UNSORTED_LINK,
          '0=7bbc2fc0e663af3c01d8cf7358a0a12d561b01aefac1826d19a4d398c8d6ee05',
        ],
        ['a keyword sort, its value percent-encoded inside', KEYWORD_LINK, KEYWORD_VALUE],
        ['a skip-style link', SKIP_LINK, undefined],
        ['no header', null, undefined],
        ['an empty header', '', undefined],
        ['an unquoted rel', '<https://h.example/x.json?search_after=0%3D1>; rel=next', '0=1'],
        [
          'a rel in another case',
          '<https://h.example/x.json?search_after=0%3D1>;REL="Next"',
          '0=1',
        ],
        [
          'a rel list naming next',
          '<https://h.example/x.json?search_after=0%3D1>; rel="prev next"',
          '0=1',
        ],
        [
          'rel after another parameter',
          '<https://h.example/x.json?search_after=0%3D1>; title="a; b"; rel="next"',
          '0=1',
        ],
        [
          'a next link after a prev link',
          '<https://h.example/x.json?search_after=0%3D0>; rel="prev", <https://h.example/x.json?search_after=0%3D2>; rel="next"',
          '0=2',
        ],
        [
          'only a prev link',
          '<https://h.example/x.json?search_after=0%3D0>; rel="prev"',
          undefined,
        ],
        ['a link with no rel', '<https://h.example/x.json?search_after=0%3D1>', undefined],
        [
          'a target with no angle brackets',
          'https://h.example/x.json?search_after=0%3D1; rel="next"',
          undefined,
        ],
        ['an unparseable target', '<http://[::1>; rel="next"', undefined],
        ['a relative target', '</x.json?search_after=0%3D1>; rel="next"', undefined],
        [
          'an empty search_after',
          '<https://h.example/x.json?skip=0&search_after=>; rel="next"',
          undefined,
        ],
      ])('reads %s', (_label, header, expected) => {
        expect(searchAfterOfNextLink(header)).toBe(expected);
      });

      it.each<[string, (n: number) => string]>([
        ['repeated openers with no closer', (n) => `${'<'.repeat(n - 1)}\n`],
        ['one unclosed opener before a long run', (n) => `<${'a'.repeat(n - 2)}\n`],
        ['repeated empty link-values', (n) => `${'<>'.repeat(n / 2 - 1)}\n`],
        ['one target before a long parameter run', (n) => `<x>; rel=${' '.repeat(n - 10)}\n`],
        ['one target before many empty parameters', (n) => `<x>${';'.repeat(n - 4)}\n`],
        ['one target before a long rel list', (n) => `<x>; rel="${'a '.repeat(n / 2 - 6)}\n`],
        [
          'one next link with a long target',
          (n) => `<https://h.example/x.json?search_after=0%3D${'a'.repeat(n - 60)}>; rel="next"\n`,
        ],
        [
          'prev links between line breaks throughout',
          (n) => '<x>; rel="prev"  \r\n'.repeat(n / 20),
        ],
        ['openers between line breaks throughout', (n) => '<a  \r\n'.repeat(n / 6)],
      ])('stays linear on %s', { timeout: 0 }, (_name, build) => {
        const { t5k, t320k } = linearTiming(searchAfterOfNextLink, build(5_040), build(322_560));
        expect(t320k / t5k).toBeLessThan(256);
        expect(t320k).toBeLessThan(500_000);
      });
    });

    it('sends search_after beside skip=0 and the request’s own search, sort, and limit', async () => {
      mockFetch.mockResolvedValue(page([], { skip: 0, limit: 3, total: 30231 }));

      await service.query(
        'food/event',
        {
          search: 'date_created:[20201101 TO 20221231]',
          sort: 'date_created:desc',
          limit: 3,
          skip: 7,
          searchAfter: { value: '0=1672358400000;1=21Av9aEBE00QUgYiPfaI', position: 3 },
        },
        ctx,
      );

      const sent = new URL(mockFetch.mock.calls[0]![0]);
      expect([...sent.searchParams.keys()]).toEqual([
        'search',
        'sort',
        'limit',
        'skip',
        'search_after',
      ]);
      // openFDA refuses a skip above 0 beside search_after (400), and its own link sends 0.
      expect(sent.searchParams.get('skip')).toBe('0');
      // Byte for byte what openFDA's own link (SORTED_LINK) sends.
      expect(sent.search).toContain(
        '&skip=0&search_after=0%3D1672358400000%3B1%3D21Av9aEBE00QUgYiPfaI',
      );
    });

    it('sends a keyword sort value back exactly as openFDA linked it', async () => {
      mockFetch.mockResolvedValueOnce(
        page(
          [{ recall_number: 'D-1' }, { recall_number: 'D-2' }],
          { skip: 0, limit: 2, total: 34 },
          KEYWORD_LINK,
        ),
      );
      mockFetch.mockResolvedValueOnce(
        page([{ recall_number: 'D-3' }], { skip: 0, limit: 2, total: 34 }),
      );
      const params = {
        search: 'recalling_firm:"johnson"',
        sort: 'recalling_firm.exact:asc',
        limit: 2,
      };

      const first = await service.query('drug/enforcement', params, ctx);
      await service.query(
        'drug/enforcement',
        { ...params, searchAfter: { value: first.nextSearchAfter!, position: 2 } },
        ctx,
      );

      expect(first.nextSearchAfter).toBe(KEYWORD_VALUE);
      expect(new URL(mockFetch.mock.calls[1]![0]).search).toContain(
        '&search_after=0%3DJohnson%2520%2526%2520Johnson%3B1%3D60348ca75bbe126c993c1ab5fa489343ac584b4578ad6b5b92ffe240a06b2131',
      );
    });

    it('returns the next link’s search_after as the only trace of the link', async () => {
      mockFetch.mockResolvedValue(
        page([{ id: '1' }], { skip: 0, limit: 1, total: 9 }, UNSORTED_LINK),
      );

      const result = await service.query('drug/enforcement', { search: 'x', limit: 1 }, ctx);

      expect(result.nextSearchAfter).toBe(
        '0=7bbc2fc0e663af3c01d8cf7358a0a12d561b01aefac1826d19a4d398c8d6ee05',
      );
      expect(Object.keys(result).sort()).toEqual(['meta', 'nextSearchAfter', 'results']);
      expect(JSON.stringify(result)).not.toContain('api.fda.gov');
    });

    it.each([
      ['a skip-style link', SKIP_LINK],
      ['no Link header', undefined],
    ])('leaves nextSearchAfter absent for %s', async (_label, link) => {
      mockFetch.mockResolvedValue(page([{ id: '1' }], { skip: 3, limit: 3, total: 9 }, link));

      const result = await service.query('food/event', { search: 'x', limit: 3, skip: 3 }, ctx);

      expect(result).not.toHaveProperty('nextSearchAfter');
      expect(result.meta.skip).toBe(3);
    });

    /*
     * A sorted walk that reaches records lacking the sort field (openFDA sorts
     * them last) gets a link whose value for that key is a missing-value marker:
     * Long.MIN or Long.MAX printed through a double on a date sort, empty on a
     * keyword sort. Following it answers HTTP 500 `parse_exception` (date) or
     * loops (keyword: ascending restarts the walk, descending repeats a page), so
     * the service reports the link as blocked instead of offering it. Marker
     * values captured 2026-11-25.
     */
    describe('a next link the walk cannot follow', () => {
      const linkFor = (value: string) =>
        `<https://api.fda.gov/food/enforcement.json?search=%28x%29&sort=termination_date%3Adesc&limit=1&skip=0&search_after=${encodeURIComponent(value)}>; rel="next"`;
      const query = (searchAfter?: { value: string; position: number }) =>
        service.query(
          'food/enforcement',
          {
            search: 'x',
            sort: 'termination_date:desc',
            limit: 1,
            ...(searchAfter && { searchAfter }),
          },
          ctx,
        );

      it.each([
        [
          'a descending date sort',
          '0=-9223372036854776000;1=00344b6d2928e2b155d7e31e23d8f88bdf4e8653e7acaa0fde49cc85c5ba6ff3',
        ],
        [
          'an ascending date sort',
          '0=9223372036854776000;1=1bf6d1ba3d3385305ff4d941b9d5da1cb32fb1f347284204551f3e3d4926a551',
        ],
        ['a keyword sort', '0=;1=02022732827474e38b14dbc9f210e1612b79a4f9c471f4b88df337e215bfcfcb'],
        ['the second key of a two-key sort', '0=1790726400000;1=;2=27325286'],
        ['the exact Long.MIN', '0=-9223372036854775808;1=27325286'],
        ['the exact Long.MAX', '0=9223372036854775807;1=27325286'],
      ])(
        'reports the marker link of %s as blocked, never as nextSearchAfter',
        async (_label, value) => {
          mockFetch.mockResolvedValue(
            page([{ id: '1' }], { skip: 0, limit: 1, total: 9 }, linkFor(value)),
          );

          const result = await query();

          expect(result).not.toHaveProperty('nextSearchAfter');
          expect(result.searchAfterBlocked).toBe('missing_sort_value');
        },
      );

      it('reports a link that repeats the value the page was read with as a repeated link', async () => {
        const sent = '0=Acme%20Corp;1=27325286';
        mockFetch.mockResolvedValue(
          page([{ id: '1' }], { skip: 0, limit: 1, total: 9 }, linkFor(sent)),
        );

        const result = await query({ value: sent, position: 4 });

        expect(result).not.toHaveProperty('nextSearchAfter');
        expect(result.searchAfterBlocked).toBe('repeated_link');
      });

      /*
       * The link names the page's last record, so a page linked with the value it
       * was read with ends where the walk stood: its records are the ones before
       * that position, already returned, and the next unread record is at it.
       */
      it('reports a repeated page at the walk position its records start', async () => {
        const sent = '0=Acme%20Corp;1=27325286';
        mockFetch.mockResolvedValue(
          page([{ id: '1' }, { id: '2' }], { skip: 0, limit: 2, total: 9 }, linkFor(sent)),
        );

        const result = await query({ value: sent, position: 6 });

        expect(result.searchAfterBlocked).toBe('repeated_link');
        expect(result.meta.skip).toBe(4);
      });

      /*
       * A descending keyword walk settles on one page it repeats under the
       * marker link it was read with, so both checks fire. The repeat wins: its
       * records were already returned, and a staging drain must not take them
       * twice, where a marker page's records are new.
       */
      it('reports a marker link that repeats the value the page was read with as a repeated link', async () => {
        const marker = '0=;1=x';
        const read = (sent: string) => {
          // The page's last record lacks the keyword sort's field.
          mockFetch.mockResolvedValue(
            page([{ id: '1' }], { skip: 0, limit: 1, total: 9 }, linkFor(marker)),
          );
          return service.query(
            'device/classification',
            {
              search: 'device_class:"3"',
              sort: 'regulation_number.exact:asc',
              limit: 1,
              searchAfter: { value: sent, position: 4 },
            },
            ctx,
          );
        };

        // The premise: read with any other value, the same link is the missing-value marker.
        expect((await read('0=Acme;1=w')).searchAfterBlocked).toBe('missing_sort_value');
        const result = await read(marker);

        expect(result).not.toHaveProperty('nextSearchAfter');
        expect(result.searchAfterBlocked).toBe('repeated_link');
      });

      it.each([
        ['an unsorted walk', '0=7bbc2fc0e663af3c01d8cf7358a0a12d561b01aefac1826d19a4d398c8d6ee05'],
        ['a date value', '0=1672358400000;1=21Av9aEBE00QUgYiPfaI'],
        ['a keyword value', KEYWORD_VALUE],
        ['a tiebreaker id alone that reads like the marker', '0=-9223372036854776000'],
        ['a longer number that starts like the marker', '0=-92233720368547760001;1=27325286'],
      ])('keeps %s as nextSearchAfter', async (_label, value) => {
        mockFetch.mockResolvedValue(
          page([{ id: '1' }], { skip: 0, limit: 1, total: 9 }, linkFor(value)),
        );

        const result = await query({ value: '0=0;1=earlier', position: 4 });

        expect(result.nextSearchAfter).toBe(value);
        expect(result).not.toHaveProperty('searchAfterBlocked');
      });

      /*
       * A keyword sort writes the same empty value for a record lacking the field
       * and for one holding "", and openFDA continues only the second, so the
       * page's last record tells them apart. Captured 2026-11-25:
       * device/classification class-3 records hold regulation_number "" and walk
       * on by `regulation_number.exact:asc`.
       */
      const keywordWalk = (sort: string, records: Record<string, unknown>[], value: string) => {
        mockFetch.mockResolvedValue(
          page(records, { skip: 0, limit: records.length, total: 530 }, linkFor(value)),
        );
        return service.query(
          'device/classification',
          {
            search: 'device_class:"3"',
            sort,
            limit: records.length,
            searchAfter: { value: '0=;1=earlier', position: 2 },
          },
          ctx,
        );
      };

      it.each<[string, string, Record<string, unknown>[], string]>([
        [
          'a keyword field the last record holds as ""',
          'regulation_number.exact:asc',
          [{ id: '1', regulation_number: '' }],
          '0=;1=abc',
        ],
        [
          'an array field holding ""',
          'openfda.brand_name.exact:asc',
          [{ id: '1', openfda: { brand_name: [''] } }],
          '0=;1=abc',
        ],
        [
          'the second key of a two-key sort, held as ""',
          'decision_date:desc,regulation_number.exact:asc',
          [{ id: '1', decision_date: '20200101', regulation_number: '' }],
          '0=1577836800000;1=;2=abc',
        ],
      ])(
        'keeps the empty value of %s as nextSearchAfter, which openFDA continues',
        async (_label, sort, records, value) => {
          const result = await keywordWalk(sort, records, value);

          expect(result.nextSearchAfter).toBe(value);
          expect(result).not.toHaveProperty('searchAfterBlocked');
        },
      );

      it.each<[string, string, Record<string, unknown>[], string]>([
        [
          'the last record lacks the field, though an earlier one holds ""',
          'regulation_number.exact:asc',
          [{ id: '1', regulation_number: '' }, { id: '2' }],
          '0=;1=abc',
        ],
        [
          'the last record holds an empty array',
          'openfda.brand_name.exact:asc',
          [{ id: '1', openfda: { brand_name: [] } }],
          '0=;1=abc',
        ],
        [
          'the last record lacks the second key of a two-key sort',
          'decision_date:desc,regulation_number.exact:asc',
          [{ id: '1', decision_date: '20200101' }],
          '0=1577836800000;1=;2=abc',
        ],
      ])(
        'blocks the empty value as a missing sort value when %s',
        async (_label, sort, records, value) => {
          const result = await keywordWalk(sort, records, value);

          expect(result).not.toHaveProperty('nextSearchAfter');
          expect(result.searchAfterBlocked).toBe('missing_sort_value');
        },
      );
    });

    it('reports the walk position as meta.skip, where openFDA reports 0', async () => {
      mockFetch.mockResolvedValue(
        page([{ id: '4' }], { skip: 0, limit: 1, total: 9 }, UNSORTED_LINK),
      );

      const result = await service.query(
        'drug/enforcement',
        { search: 'x', limit: 1, searchAfter: { value: '0=abc', position: 3 } },
        ctx,
      );

      expect(result.meta).toEqual({ total: 9, skip: 3, limit: 1, lastUpdated: '2026-11-21' });
    });

    /**
     * openFDA's `search_after` paging over `ids` in the order given: up to
     * `limit` records after the one `search_after` names (`0=<id>`), a
     * `rel="next"` link carrying the last record's key whenever the page is full
     * (openFDA links an exactly full last page too), `No matches found!` for a
     * page with nothing in it, and the bare total for `limit=0`. A cursor page
     * reports `skip: 0`, as openFDA does.
     */
    const fakeOpenFda = (ids: readonly string[]) => async (input: string) => {
      const query = new URL(input).searchParams;
      const limit = Number(query.get('limit'));
      if (limit === 0) return page([], { skip: 0, limit: 0, total: ids.length });
      const after = query.get('search_after');
      const start = after === null ? Number(query.get('skip')) : ids.indexOf(after.slice(2)) + 1;
      const records = ids.slice(start, start + limit);
      if (records.length === 0) return mockResponse(404, NO_MATCHES);
      const last = records[records.length - 1];
      const link =
        records.length === limit
          ? `<https://api.fda.gov/drug/event.json?search=%28x%29&limit=${limit}&skip=0&search_after=0%3D${last}>; rel="next"`
          : undefined;
      return page(
        records.map((id) => ({ id })),
        { skip: after === null ? start : 0, limit, total: ids.length },
        link,
      );
    };

    it('walks every record once, in order, across changing page sizes to a short last page', async () => {
      mockFetch.mockImplementation(
        fakeOpenFda(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9']),
      );
      const seen: string[] = [];
      const starts: number[] = [];
      let next: string | undefined;

      for (const limit of [3, 2, 4, 4]) {
        const result = await service.query<{ id: string }>(
          'drug/event',
          {
            search: 'x',
            limit,
            ...(next === undefined
              ? { skip: 0 }
              : { searchAfter: { value: next, position: seen.length } }),
          },
          ctx,
        );
        starts.push(result.meta.skip);
        seen.push(...result.results.map((record) => record.id));
        next = result.nextSearchAfter;
        if (next === undefined) break;
      }

      expect(seen).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9']);
      expect(starts).toEqual([0, 3, 5, 9]);
      expect(next).toBeUndefined();
      expect([1, 2, 3].map((call) => sentQuery(call).get('search_after'))).toEqual([
        '0=r2',
        '0=r4',
        '0=r8',
      ]);
      expect([1, 2, 3].map((call) => sentQuery(call).get('skip'))).toEqual(['0', '0', '0']);
    });

    it('takes the past-end recovery when the link from an exactly full last page 404s', async () => {
      mockFetch.mockImplementation(fakeOpenFda(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']));
      const base = { search: 'x', sort: 'receivedate:desc', limit: 3 };

      const first = await service.query('drug/event', { ...base, skip: 0 }, ctx);
      const last = await service.query(
        'drug/event',
        { ...base, searchAfter: { value: first.nextSearchAfter!, position: 3 } },
        ctx,
      );
      const past = await service.query(
        'drug/event',
        { ...base, searchAfter: { value: last.nextSearchAfter!, position: 6 } },
        ctx,
      );

      expect(last.results).toHaveLength(3);
      expect(last.nextSearchAfter).toBe('0=r5');
      expect(past).toStrictEqual({
        meta: { total: 6, skip: 6, limit: 3, lastUpdated: '2026-11-21' },
        results: [],
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
      const recovery = sentQuery(3);
      expect(recovery.get('limit')).toBe('0');
      expect(recovery.get('skip')).toBe('0');
      expect(recovery.has('search_after')).toBe(false);
      expect(recovery.has('sort')).toBe(false);
    });

    it('returns the walk position with the total unverified when that recovery fails', async () => {
      mockFetch.mockImplementation(async (input: string) =>
        new URL(input).searchParams.get('limit') === '0'
          ? mockResponse(503, '<html><body>503 Service Temporarily Unavailable</body></html>')
          : mockResponse(404, NO_MATCHES),
      );

      const past = await service.query(
        'drug/event',
        { search: 'x', limit: 3, searchAfter: { value: '0=r5', position: 6 } },
        ctx,
      );

      expect(past).toStrictEqual({
        meta: { total: 0, skip: 6, limit: 3, lastUpdated: 'unknown', totalUnverified: true },
        results: [],
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    describe('under the retry ladder', () => {
      useRealRetryLadder();

      it('resends the same search_after and keeps the link of the attempt whose body it read', async () => {
        const staleLink =
          '<https://api.fda.gov/drug/event.json?search=%28x%29&limit=2&skip=0&search_after=0%3Dstale>; rel="next"';
        mockFetch
          .mockResolvedValueOnce(mockResponse(503, '<html><body>503</body></html>'))
          // Headers arrive, then the body read fails: that attempt's link must not survive it.
          .mockResolvedValueOnce({
            ...page([], { skip: 0, limit: 2, total: 9 }, staleLink),
            json: () => Promise.reject(serviceUnavailable('body read failed')),
            text: () => Promise.reject(serviceUnavailable('body read failed')),
          })
          .mockResolvedValueOnce(
            page(
              [{ id: 'r3' }, { id: 'r4' }],
              { skip: 0, limit: 2, total: 9 },
              '<https://api.fda.gov/drug/event.json?search=%28x%29&limit=2&skip=0&search_after=0%3Dr4>; rel="next"',
            ),
          );

        const pending = service.query<{ id: string }>(
          'drug/event',
          { search: 'x', limit: 2, searchAfter: { value: '0=r2', position: 3 } },
          ctx,
        );
        await vi.runAllTimersAsync();
        const result = await pending;

        expect(mockFetch).toHaveBeenCalledTimes(3);
        expect([0, 1, 2].map((call) => sentQuery(call).get('search_after'))).toEqual([
          '0=r2',
          '0=r2',
          '0=r2',
        ]);
        expect(result.results.map((record) => record.id)).toEqual(['r3', 'r4']);
        expect(result.meta.skip).toBe(3);
        expect(result.nextSearchAfter).toBe('0=r4');
      });
    });
  });

  /*
   * Four 15 s attempts plus backoff run ~65–69 s, past the 60 s request timeout
   * MCP SDK clients default to. One deadline bounds every attempt, every backoff,
   * and the side requests a call makes, under the real `withRetry` on fake timers.
   */
  describe('call deadline', () => {
    /** A fetch that never answers — it rejects only when its signal aborts. */
    const hangUntilAborted = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    /** Whether `promise` has settled, sampled without awaiting it. */
    const track = (promise: Promise<unknown>) => {
      const state = { settled: false };
      promise.then(
        () => (state.settled = true),
        () => (state.settled = true),
      );
      return state;
    };

    useRealRetryLadder();

    it('defaults to 50 s for one call', () => {
      expect(OPENFDA_CALL_DEADLINE_MS).toBe(50_000);
    });

    it('settles a call whose every attempt times out inside the default deadline', async () => {
      mockFetch.mockImplementation(hangUntilAborted);

      const pending = service
        .query('drug/event', { search: 'patient.drug.medicinalproduct:"x"' }, ctx)
        .catch((e: unknown) => e);
      const state = track(pending);
      await vi.advanceTimersByTimeAsync(50_000);

      expect(state.settled).toBe(true);
      const err = (await pending) as McpError;
      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      expect(err.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 50_000 });
      // 15 s, 1 s, 15 s, 2 s, 15 s — the 4 s backoff would outlast the 2 s left.
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });

    it('cuts the first attempt at a caller deadline shorter than the attempt timeout', async () => {
      mockFetch.mockImplementation(hangUntilAborted);

      const pending = service
        .query('drug/event', {}, ctx, { deadlineAtMs: Date.now() + 5_000 })
        .catch((e: unknown) => e);
      const state = track(pending);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(state.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(state.settled).toBe(true);
      const err = (await pending) as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      expect(err.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 5_000 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('sends no request once its deadline has passed', async () => {
      mockFetch.mockImplementation(hangUntilAborted);

      const pending = service
        .query('drug/event', {}, ctx, { deadlineAtMs: Date.now() })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1);
      const err = (await pending) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      expect(err.data).toMatchObject({ reason: 'retry_deadline_exceeded' });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('keeps a caller cancel a cancellation, never a deadline expiry', async () => {
      mockFetch.mockImplementation(hangUntilAborted);
      const controller = new AbortController();

      const pending = service
        .query('drug/event', {}, createMockContext({ signal: controller.signal }), {
          deadlineAtMs: Date.now() + 5_000,
        })
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort();
      const err = (await pending) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('bounds the past-end total recovery by the same deadline', async () => {
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) =>
        new URL(url).searchParams.get('limit') === '0'
          ? hangUntilAborted(url, init)
          : mockResponse(404, { error: { code: 'NOT_FOUND', message: 'No matches found!' } }),
      );

      const pending = service.query(
        'drug/enforcement',
        { search: 'openfda.generic_name:"metformin"', limit: 1, skip: 39 },
        ctx,
        { deadlineAtMs: Date.now() + 5_000 },
      );
      const state = track(pending);
      await vi.advanceTimersByTimeAsync(5_000);

      // Its own 15 s attempt timeout would have held the call open three times longer.
      expect(state.settled).toBe(true);
      expect((await pending).meta).toMatchObject({ total: 0, skip: 39, totalUnverified: true });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('bounds the "Nothing to count" confirm by the same deadline', async () => {
      // The scoped count answers `Nothing to count`; the unscoped confirm never answers.
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) =>
        new URL(url).searchParams.has('search')
          ? mockResponse(404, { error: { code: 'NOT_FOUND', message: 'Nothing to count' } })
          : hangUntilAborted(url, init),
      );

      const pending = service
        .query(
          'drug/enforcement',
          {
            count: 'openfda.generic_name.exact',
            search: '_missing_:openfda.generic_name',
            limit: 5,
          },
          ctx,
          { deadlineAtMs: Date.now() + 5_000 },
        )
        .catch((e: unknown) => e);
      const state = track(pending);
      await vi.advanceTimersByTimeAsync(5_000);

      expect(state.settled).toBe(true);
      const err = (await pending) as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      expect(err.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 5_000 });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  /*
   * #112 — a 200 whose body is not openFDA's JSON: a proxy's HTML page served
   * as 200, a body cut short, JSON off the envelope. Each is the outage a 5xx
   * page is, answered with the wrong status, so it fails as a retryable
   * upstream_error naming the endpoint and the status — never as a caller error,
   * and never as an empty page. Under the real `withRetry`: four attempts, 1 s,
   * 2 s, and 4 s apart, well inside the 50 s call deadline.
   */
  describe('a 200 whose body is not openFDA JSON (#112)', () => {
    useRealRetryLadder();

    const META = '{"results":{"skip":0,"limit":1,"total":7},"last_updated":"2026-11-20"}';
    const failure = async (body: string) => {
      mockFetch.mockImplementation(async () => mockResponse(200, body));
      const pending = service
        .query('drug/drugsfda', { search: 'sponsor_name:"PFIZER"', limit: 1 }, ctx)
        .catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      return (await pending) as McpError;
    };

    const BODIES: Array<[string, string, string]> = [
      [
        'an HTML page',
        '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title> Gateway maintenance </title></head><body><h1>Back soon</h1></body></html>',
        'an HTML page titled "Gateway maintenance" instead of JSON',
      ],
      [
        'an HTML page with no title',
        '<html><body>503</body></html>',
        'an HTML page instead of JSON',
      ],
      [
        'an HTML page after a line break',
        '\r\n  <html><head><title>Bad Gateway</title></head></html>',
        'an HTML page titled "Bad Gateway" instead of JSON',
      ],
      ['an empty body', '', 'an empty body instead of JSON'],
      ['a whitespace-only body', ' \r\n', 'an empty body instead of JSON'],
      ['plain text', 'Service Unavailable', 'a body that is not valid JSON'],
      [
        'JSON cut mid-object',
        `{"meta":${META},"results":[{"application_number":"NDA0`,
        'a body that is not valid JSON',
      ],
      ['an empty object', '{}', 'JSON that is not an openFDA response'],
      ['an empty array', '[]', 'JSON that is not an openFDA response'],
      ['null', 'null', 'JSON that is not an openFDA response'],
      ['results as a string', '{"meta":{},"results":"x"}', 'JSON that is not an openFDA response'],
      ['meta with no results', `{"meta":${META}}`, 'JSON that is not an openFDA response'],
      ['results with no meta', '{"results":[]}', 'JSON that is not an openFDA response'],
      [
        'results as an object',
        `{"meta":${META},"results":{"a":1}}`,
        'JSON that is not an openFDA response',
      ],
      [
        'a record that is no object',
        `{"meta":${META},"results":[{"id":"1"},2]}`,
        'JSON that is not an openFDA response',
      ],
      [
        'a null record',
        `{"meta":${META},"results":[null]}`,
        'JSON that is not an openFDA response',
      ],
      [
        'an array record',
        `{"meta":${META},"results":[["x"]]}`,
        'JSON that is not an openFDA response',
      ],
      [
        'pagination with no total',
        '{"meta":{"results":{"skip":0,"limit":1}},"results":[]}',
        'JSON that is not an openFDA response',
      ],
      [
        'a numeric last_updated',
        '{"meta":{"last_updated":20261120},"results":[]}',
        'JSON that is not an openFDA response',
      ],
    ];

    it.each(BODIES)(
      'fails %s as an upstream_error after four attempts, naming the endpoint and status',
      async (_label, body, what) => {
        const err = await failure(body);

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.data).toMatchObject({
          reason: 'upstream_error',
          endpoint: 'drug/drugsfda',
          status: 200,
          retryAttempts: 4,
        });
        expect(err.message).toBe(
          `openFDA upstream error: drug/drugsfda answered HTTP 200 with ${what}. (failed after 4 attempts)`,
        );
        expect(mockFetch).toHaveBeenCalledTimes(4);
      },
    );

    it.each(BODIES.filter(([, body]) => body.trim().length > 1))(
      'keeps the body of %s out of the error',
      async (_label, body) => {
        const err = await failure(body);

        expect(err.message).not.toContain(body);
        expect(err.message).not.toMatch(/[<>{}]/);
        expect(JSON.stringify(err.data)).not.toContain(body);
      },
    );

    it('reads an HTML title only from the head of the page', async () => {
      const err = await failure(
        `<html><head>${' '.repeat(4_096)}<title>Far down</title></head></html>`,
      );

      expect(err.message).toBe(
        'openFDA upstream error: drug/drugsfda answered HTTP 200 with an HTML page instead of JSON. (failed after 4 attempts)',
      );
    });

    it('recovers on a later attempt that answers openFDA JSON', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(200, '<html><title>Gateway maintenance</title></html>'))
        .mockResolvedValueOnce(mockResponse(200, '{}'))
        .mockResolvedValueOnce(
          mockResponse(200, `{"meta":${META},"results":[{"application_number":"NDA012345"}]}`),
        );

      const pending = service.query('drug/drugsfda', { limit: 1 }, ctx);
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(result).toEqual({
        meta: { total: 7, skip: 0, limit: 1, lastUpdated: '2026-11-20' },
        results: [{ application_number: 'NDA012345' }],
      });
    });

    /*
     * openFDA's served envelopes, as sampled across the paged endpoints: a count
     * answer has no `meta.results`, and a `limit=0` page (the past-end total
     * recovery) has no records. Both parse; the extra `meta` keys stay out.
     */
    it.each<[string, string, { total: number; limit: number }, unknown[]]>([
      [
        'a term count',
        '{"meta":{"disclaimer":"d","terms":"t","license":"l","last_updated":"2026-11-20"},"results":[{"term":"Class II","count":4},{"term":"Class I","count":2}]}',
        { total: 0, limit: 0 },
        [
          { term: 'Class II', count: 4 },
          { term: 'Class I', count: 2 },
        ],
      ],
      [
        'a date count',
        '{"meta":{"disclaimer":"d","terms":"t","license":"l","last_updated":"2026-11-20"},"results":[{"time":"20200101","count":3}]}',
        { total: 0, limit: 0 },
        [{ time: '20200101', count: 3 }],
      ],
      [
        'a limit=0 page',
        '{"meta":{"disclaimer":"d","terms":"t","license":"l","last_updated":"2026-11-20","results":{"skip":0,"limit":0,"total":39}},"results":[]}',
        { total: 39, limit: 0 },
        [],
      ],
    ])('parses %s', async (_label, body, page, results) => {
      mockFetch.mockResolvedValue(mockResponse(200, body));

      const result = await service.query('drug/enforcement', { limit: 0 }, ctx);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        meta: { ...page, skip: 0, lastUpdated: '2026-11-20' },
        results,
      });
    });

    /*
     * The body is read whole before it is parsed, so a read the call's deadline
     * or the caller's cancel cuts keeps its own class: only a body that arrived
     * and failed to parse is reclassified.
     */
    describe('a body read cut short', () => {
      /** A 200 whose body streams one chunk, then stalls until the request is aborted. */
      const stalledBody = async (_url: string, init?: RequestInit) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`{"meta":${META},"results":[`));
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { status: 200 },
        );

      it('keeps a body read the deadline cuts a deadline timeout', async () => {
        mockFetch.mockImplementation(stalledBody);

        const pending = service
          .query('drug/drugsfda', { limit: 1 }, ctx, { deadlineAtMs: Date.now() + 5_000 })
          .catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(5_000);
        const err = (await pending) as McpError;

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.Timeout);
        expect(err.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 5_000 });
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('keeps a body read the caller cancels a cancellation', async () => {
        mockFetch.mockImplementation(stalledBody);
        const controller = new AbortController();

        const pending = service
          .query('drug/drugsfda', { limit: 1 }, createMockContext({ signal: controller.signal }))
          .catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(1_000);
        controller.abort();
        const err = (await pending) as McpError;

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('5xx query-error reclassification (#14, #23)', () => {
    // withRetry retries only ServiceUnavailable(-32000), RateLimited(-32003), and
    // Timeout(-32004). A reclassified query_error (ValidationError -32007) is
    // outside that set, so it fails fast instead of retrying a deterministic
    // upstream parse failure.
    const TRANSIENT_CODES = new Set([-32000, -32003, -32004]);

    // Verbatim openFDA 500 body for a malformed search (unbalanced quote).
    const PARSER_500 = JSON.stringify({
      error: {
        code: 'SERVER_ERROR',
        message: 'Check your request and try again',
        details:
          '[token_mgr_error] token_mgr_error: Lexical error at line 1, column 39.  Encountered: <EOF> after : "\\"aspirin"',
      },
    });
    // Verbatim openFDA 500 body for a count on a non-keyword text field.
    const AGGREGATION_500 = JSON.stringify({
      error: {
        code: 'SERVER_ERROR',
        message: 'Check your request and try again',
        details:
          '[illegal_argument_exception] Text fields are not optimised for operations that require per-document field data like aggregations and sorting, so these operations are disabled by default. Please use a keyword field instead.',
      },
    });
    // Verbatim openFDA 500 body for a sort/filter on a field absent from the
    // index mapping — e.g. receivedate:desc on the food/device event indices,
    // which lack the field. Deterministic and user-fixable, never a real outage.
    const SHARD_500 = JSON.stringify({
      error: {
        code: 'SERVER_ERROR',
        message: 'Check your request and try again',
        details:
          '[query_shard_exception] No mapping found for [receivedate] in order to sort on, index="foodevent"',
      },
    });

    it('reclassifies a malformed-search 500 as a non-retryable query_error', async () => {
      mockFetch.mockResolvedValue(mockResponse(500, PARSER_500));

      const err = (await service
        .query('drug/event', { search: 'patient.drug.medicinalproduct:"aspirin' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.data).toMatchObject({ reason: 'query_error' });
      expect(err.code).toBe(-32007); // ValidationError
      expect(TRANSIENT_CODES.has(err.code)).toBe(false);
      expect(err.message).toMatch(/lexical error/i); // parser detail preserved
    });

    // #40 — a count on an analyzed text field is the `.exact`-missing case, not a
    // syntax error: the field name is already right. It reaches the caller as
    // not_aggregatable naming <field>.exact, and the surviving upstream advice
    // (fielddata=true, a server-side index setting) is dropped.
    // An expression outside the field catalog has no verified form, so the
    // correction stays hedged (#49 makes cataloged fields definitive).
    it('routes a count-on-analyzed-text 500 to not_aggregatable naming the .exact subfield', async () => {
      mockFetch.mockResolvedValue(mockResponse(500, AGGREGATION_500));
      // The premise: an openFDA field the catalog does not record.
      expect(countVerdict('device/classification', 'review_code')).toEqual({ kind: 'uncataloged' });

      const err = (await service
        .query('device/classification', { count: 'review_code' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({
        reason: 'not_aggregatable',
        endpoint: 'device/classification',
        count: 'review_code',
      });
      expect(err.code).toBe(-32007); // ValidationError — outside withRetry's transient set
      expect(TRANSIENT_CODES.has(err.code)).toBe(false);
      expect(err.message).toContain('"review_code.exact"'); // the add-suffix correction
      expect(err.message).toMatch(/analyzed text field/i);
      expect(err.message).not.toMatch(/fielddata/i); // unreachable server-side advice dropped
      // Not every analyzed field has a keyword subfield: `reason_for_recall.exact`
      // on drug/enforcement answers `Nothing to count`, whose own correction is to
      // drop the suffix. Naming the catalog is what stops the two hints bouncing a
      // caller between them.
      expect(err.message).toMatch(/nothing to count/i);
      expect(err.message).toMatch(/openfda_describe_fields for device\/classification/);
    });

    // Without a count, the same exception is not the .exact case — it stays a
    // generic query_error carrying the upstream detail.
    it('keeps an illegal_argument_exception 500 a query_error when the query has no count', async () => {
      mockFetch.mockResolvedValue(mockResponse(500, AGGREGATION_500));

      const err = (await service
        .query('device/classification', { search: 'device_class:"2"' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'query_error' });
      expect(err.code).toBe(-32007);
      expect(err.message).toMatch(/keyword field/i); // openFDA's own text preserved
    });

    it('points at a keyword field rather than doubling .exact when the count already carries it', async () => {
      mockFetch.mockResolvedValue(mockResponse(500, AGGREGATION_500));

      const err = (await service
        .query('drug/enforcement', { count: 'openfda.brand_name.exact' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(err.message).toMatch(/openfda_describe_fields/);
      expect(err.message).not.toContain('.exact.exact');
    });

    it('routes an unmapped-sort 500 (query_shard_exception) to a non-retryable not_sortable', async () => {
      // A food/device query sorted by receivedate (a drug-only field) returns
      // HTTP 500 query_shard_exception. Without a marker it fell through to the
      // generic 5xx branch and advised a retry that can never succeed (#23); the
      // field it names is a sort key the endpoint lacks (#113).
      mockFetch.mockResolvedValue(mockResponse(500, SHARD_500));

      const err = (await service
        .query('food/event', { sort: 'receivedate:desc' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.data).toMatchObject({ reason: 'not_sortable', field: 'receivedate' });
      expect(err.code).toBe(-32007); // ValidationError
      expect(TRANSIENT_CODES.has(err.code)).toBe(false);
    });

    it('keeps a query_shard_exception 500 a query_error when the query has no sort', async () => {
      mockFetch.mockResolvedValue(mockResponse(500, SHARD_500));

      const err = (await service
        .query('food/event', { search: 'date_created:[20200101 TO 20201231]' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'query_error' });
      expect(err.message).toMatch(/no mapping found for \[receivedate\]/i); // shard detail preserved
    });

    // #33 — openFDA returns parse_exception for grammar failures the tokenizer
    // accepts: unbalanced brackets/parens, a dangling AND/OR, a half-open range,
    // and a bare _exists_:. Without the marker these classified as retryable
    // upstream_error — four requests and ~9s of backoff on a query that can never
    // succeed, plus a recovery hint telling the agent to check api.fda.gov status.
    const parseException = (detail: string) =>
      JSON.stringify({
        error: {
          code: 'SERVER_ERROR',
          message: 'Check your request and try again',
          details: detail,
        },
      });

    const PARSE_EXCEPTION_QUERIES: Array<[string, string]> = [
      [
        '(patient.drug.medicinalproduct:"aspirin"',
        '[parse_exception] parse_exception: Encountered "<EOF>" at line 1, column 29. Was expecting one of: <AND> ... <OR> ...',
      ],
      [
        'openfda.brand_name:[[[',
        '[parse_exception] parse_exception: Encountered "[" at line 1, column 21.',
      ],
      [
        'recalling_firm:"pfizer" AND',
        '[parse_exception] parse_exception: Encountered "<EOF>" at line 1, column 27.',
      ],
      [
        'effective_time:[20200101 TO]',
        '[parse_exception] parse_exception: Encountered "]" at line 1, column 28.',
      ],
      ['_exists_:', '[parse_exception] parse_exception: Encountered "<EOF>" at line 1, column 9.'],
    ];

    it.each(PARSE_EXCEPTION_QUERIES)(
      'reclassifies the parse_exception 500 for %s as a non-retryable query_error',
      async (search, detail) => {
        mockFetch.mockResolvedValue(mockResponse(500, parseException(detail)));

        const err = (await service
          .query('drug/event', { search }, ctx)
          .catch((e: unknown) => e)) as McpError;

        expect(err).toBeInstanceOf(McpError);
        expect(err.data).toMatchObject({ reason: 'query_error' });
        expect(err.code).toBe(-32007); // ValidationError
        expect(TRANSIENT_CODES.has(err.code)).toBe(false);
        expect(err.message).toMatch(/parse_exception/i);
        expect(err.message).toMatch(/line 1, column/i); // parser location preserved
        expect(err.message).toMatch(/query syntax/i); // query-syntax recovery guidance attached
      },
    );

    it('leaves a marker-free 500 as a retryable upstream_error', async () => {
      mockFetch.mockResolvedValue(
        mockResponse(500, { error: { message: 'Internal server error' } }),
      );

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'upstream_error' });
      expect(err.code).toBe(-32000); // ServiceUnavailable
      expect(TRANSIENT_CODES.has(err.code)).toBe(true);
    });

    it('leaves a generic-message 500 with no specific marker as a retryable upstream_error', async () => {
      // openFDA's generic SERVER_ERROR wrapper carries "Check your request and try again"
      // on every application-level failure, including transient ES conditions. Without a
      // specific Lucene/ES exception marker it is indistinguishable from a recoverable
      // outage, so it must stay retryable rather than pinning as a query_error.
      mockFetch.mockResolvedValue(
        mockResponse(500, {
          error: { code: 'SERVER_ERROR', message: 'Check your request and try again' },
        }),
      );

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'upstream_error' });
      expect(err.code).toBe(-32000); // ServiceUnavailable
      expect(TRANSIENT_CODES.has(err.code)).toBe(true);
    });

    it('leaves a gateway 502 with no openFDA error body as a retryable upstream_error', async () => {
      mockFetch.mockResolvedValue(mockResponse(502, '<html>502 Bad Gateway</html>'));

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'upstream_error' });
      expect(err.code).toBe(-32000);
      expect(TRANSIENT_CODES.has(err.code)).toBe(true);
    });
  });

  /*
   * #113 — openFDA refuses a sort key in three shapes, each naming the field: a
   * 400 for a first key it will not sort by as written, a 5xx
   * `query_shard_exception` for a key with no mapping on the index, and a 5xx
   * `illegal_argument_exception` for analyzed text past the first key. Each is
   * not_sortable, naming the field, the endpoint, and the form to try — never the
   * AND/OR advice, the `fielddata=true` advice, or the index name and uuid.
   * Bodies as openFDA sends them, pretty-printed (captured 2026-11-25).
   */
  describe('sort refusals (#113)', () => {
    const errorBody = (code: string, message: string, details?: string) =>
      JSON.stringify(
        { error: { code, message, ...(details !== undefined && { details }) } },
        null,
        2,
      );
    const NON_ANALYZED_400 = (field: string) =>
      errorBody('BAD_REQUEST', `Sorting allowed by non-analyzed fields only: ${field}`);
    const NO_MAPPING_500 = (field: string, index: string) =>
      errorBody(
        'SERVER_ERROR',
        'Check your request and try again',
        `[query_shard_exception] No mapping found for [${field}] in order to sort on, with { index="${index}" & index_uuid="dgBiOlh3Sre4eYKIAIsD2g" }`,
      );
    const ANALYZED_500 = (field: string) =>
      errorBody(
        'SERVER_ERROR',
        'Check your request and try again',
        `[illegal_argument_exception] Text fields are not optimised for operations that require per-document field data like aggregations and sorting, so these operations are disabled by default. Please use a keyword field instead. Alternatively, set fielddata=true on [${field}] in order to load field data by uninverting the inverted index. Note that this can use significant memory.`,
      );
    const BOTH_WAYS = 'a field that fails both ways cannot be sorted, so sort on another field.';

    /** label, endpoint, sort, status, body, field, diagnosis, recovery hint */
    const REFUSALS: Array<[string, string, string, number, string, string, string, string]> = [
      [
        'an uncataloged bare first key openFDA will not sort by (400)',
        'drug/ndc',
        'brand_name_base:asc',
        400,
        NON_ANALYZED_400('brand_name_base'),
        'brand_name_base',
        'openFDA cannot sort drug/ndc by "brand_name_base" as written: it sorts by non-analyzed fields only.',
        `Sort on "brand_name_base.exact" instead; ${BOTH_WAYS}`,
      ],
      [
        'uncataloged analyzed text past the first key (5xx illegal_argument_exception)',
        'drug/enforcement',
        'report_date:desc, product_quantity:asc',
        500,
        ANALYZED_500('product_quantity'),
        'product_quantity',
        'openFDA cannot sort drug/enforcement by "product_quantity": it is an analyzed text field.',
        `Sort on "product_quantity.exact" instead; ${BOTH_WAYS}`,
      ],
      [
        'an uncataloged .exact form the field lacks (5xx query_shard_exception)',
        'drug/enforcement',
        'openfda.generic_name.exact:asc',
        500,
        NO_MAPPING_500('openfda.generic_name.exact', 'recall'),
        'openfda.generic_name.exact',
        'openFDA cannot sort drug/enforcement by "openfda.generic_name.exact": the field has no sortable mapping on drug/enforcement.',
        `Sort on "openfda.generic_name" instead; ${BOTH_WAYS}`,
      ],
      [
        'a field the endpoint lacks (5xx query_shard_exception)',
        'food/event',
        'receivedate:desc',
        500,
        NO_MAPPING_500('receivedate', 'foodevent'),
        'receivedate',
        'openFDA cannot sort food/event by "receivedate": the field has no sortable mapping on food/event.',
        "Sort on another field; openfda_describe_fields for food/event lists each field's sortAs expression.",
      ],
    ];

    const refusal = async (endpoint: string, params: OpenFdaQueryParams) =>
      (await service
        .query(endpoint, { limit: 1, ...params }, ctx)
        .catch((e: unknown) => e)) as McpError;

    it.each(REFUSALS)(
      'raises not_sortable for %s, naming the field and the form to try',
      async (_label, endpoint, sort, status, body, field, diagnosis, hint) => {
        mockFetch.mockResolvedValue(mockResponse(status, body));

        const err = await refusal(endpoint, { search: 'x:"y"', sort });

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toEqual({ reason: 'not_sortable', endpoint, field, recovery: { hint } });
        // The hint closes the message verbatim, so content[] states it once.
        expect(err.message).toBe(`${diagnosis} ${hint}`);
        expect(err.message).not.toMatch(/AND\/OR|quote|fielddata|index=|index_uuid/);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it('reads the field from the tail of a body past the 500-byte capture', async () => {
      const field = 'patient.drug.openfda.pharm_class_epc';
      const body = ANALYZED_500(field);
      // The premise: openFDA's 521-byte answer, kept as head and tail around an elision.
      expect(new TextEncoder().encode(body).byteLength).toBe(521);
      mockFetch.mockResolvedValue(new Response(body, { status: 500 }));

      const err = await refusal('drug/event', { sort: `receivedate:desc,${field}:asc` });

      expect(err.data).toMatchObject({ reason: 'not_sortable', endpoint: 'drug/event', field });
      expect(err.message).toBe(
        `openFDA cannot sort drug/event by "${field}": it is an analyzed text field. Sort on "${field}.exact" instead; ${BOTH_WAYS}`,
      );
    });

    // The sort grammar takes a key with no direction, and openFDA's refusal names it as sent.
    it.each([
      [
        'a first key',
        'drug/ndc',
        'brand_name_base',
        400,
        NON_ANALYZED_400('brand_name_base'),
        'brand_name_base',
      ],
      [
        'a later key',
        'drug/enforcement',
        'report_date:desc,product_quantity',
        500,
        ANALYZED_500('product_quantity'),
        'product_quantity',
      ],
    ])(
      'raises not_sortable naming %s sent with no direction',
      async (_label, endpoint, sort, status, body, field) => {
        mockFetch.mockResolvedValue(mockResponse(status, body));

        const err = await refusal(endpoint, { sort });

        expect(err.data).toMatchObject({ reason: 'not_sortable', endpoint, field });
      },
    );

    // A key past 200 characters, inside the 500-byte capture: the refusal names it whole.
    const LONG_KEY = `sort_key.${'k'.repeat(221)}`;
    it.each([
      [
        'a first key openFDA will not sort by (400)',
        'drug/ndc',
        `${LONG_KEY}:asc`,
        400,
        NON_ANALYZED_400(LONG_KEY),
      ],
      [
        'a later key with no mapping (5xx)',
        'drug/enforcement',
        `report_date:desc,${LONG_KEY}:asc`,
        500,
        NO_MAPPING_500(LONG_KEY, 'recall'),
      ],
    ])(
      'raises not_sortable naming a 230-character key in %s',
      async (_label, endpoint, sort, status, body) => {
        expect(LONG_KEY).toHaveLength(230);
        expect(new TextEncoder().encode(body).byteLength).toBeLessThan(500);
        mockFetch.mockResolvedValue(new Response(body, { status }));

        const err = await refusal(endpoint, { sort });

        expect(err.data).toMatchObject({ reason: 'not_sortable', endpoint, field: LONG_KEY });
        expect(err.message).not.toMatch(/AND\/OR|quote|index=|index_uuid/);
      },
    );

    /** label, endpoint, params, status, body, reason */
    const UNCHANGED: Array<[string, string, OpenFdaQueryParams, number, string, string]> = [
      [
        'a 400 that is no sort refusal, on a sorted request',
        'drug/ndc',
        { search: 'brand_name:x;', sort: 'brand_name.exact:asc' },
        400,
        errorBody('BAD_REQUEST', 'Search not supported: (brand_name:x;)'),
        'query_error',
      ],
      [
        'a refusal naming a field the sort does not hold',
        'drug/ndc',
        { sort: 'generic_name.exact:asc' },
        400,
        NON_ANALYZED_400('brand_name'),
        'query_error',
      ],
      [
        'analyzed text on a request with no sort',
        'drug/enforcement',
        { search: 'classification:"Class I"' },
        500,
        ANALYZED_500('classification'),
        'query_error',
      ],
      [
        'analyzed text on a count',
        'device/classification',
        { count: 'review_code', sort: 'review_code:asc' },
        500,
        ANALYZED_500('review_code'),
        'not_aggregatable',
      ],
      [
        'a search_after that does not fit the sort',
        'drug/event',
        { sort: 'receivedate:desc', searchAfter: { value: '0=1;1=a;2=b', position: 3 } },
        500,
        errorBody(
          'SERVER_ERROR',
          'Check your request and try again',
          '[illegal_argument_exception] search_after has 3 value(s) but sort has 2.',
        ),
        'query_error',
      ],
    ];

    it.each(UNCHANGED)(
      'keeps %s as before',
      async (_label, endpoint, params, status, body, reason) => {
        mockFetch.mockResolvedValue(mockResponse(status, body));

        const err = await refusal(endpoint, params);

        expect(err).toBeInstanceOf(McpError);
        expect(err.data).toMatchObject({ reason });
      },
    );

    describe('from the field catalog (#117, #151)', () => {
      it('auto-rewrites bare-to-exact and exact-to-bare sort keys, preserving direction and multi-key order (#151)', async () => {
        const okPage = () =>
          mockResponse(
            200,
            JSON.stringify({
              meta: { last_updated: '2026-12-01', results: { skip: 0, limit: 1, total: 1 } },
              results: [{ id: '1' }],
            }),
          );

        mockFetch.mockResolvedValueOnce(okPage());
        const exactRes = await service.query(
          'drug/label',
          { sort: 'openfda.is_original_packager:asc', limit: 1 },
          ctx,
        );
        expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('sort')).toBe(
          'openfda.is_original_packager.exact:asc',
        );
        expect(exactRes.rewrittenSort).toEqual({
          from: 'openfda.is_original_packager:asc',
          rewrittenKeys: ['openfda.is_original_packager.exact'],
          to: 'openfda.is_original_packager.exact:asc',
        });

        mockFetch.mockResolvedValueOnce(okPage());
        const bareRes = await service.query(
          'drug/event',
          { sort: 'receivedate.exact:desc', limit: 1 },
          ctx,
        );
        expect(new URL(mockFetch.mock.calls[1]![0] as string).searchParams.get('sort')).toBe(
          'receivedate:desc',
        );
        expect(bareRes.rewrittenSort).toEqual({
          from: 'receivedate.exact:desc',
          rewrittenKeys: ['receivedate'],
          to: 'receivedate:desc',
        });

        mockFetch.mockResolvedValueOnce(okPage());
        const multiRes = await service.query(
          'drug/enforcement',
          { sort: 'report_date:desc,classification:asc,status:desc', limit: 1 },
          ctx,
        );
        expect(new URL(mockFetch.mock.calls[2]![0] as string).searchParams.get('sort')).toBe(
          'report_date:desc,classification.exact:asc,status.exact:desc',
        );
        expect(multiRes.rewrittenSort).toEqual({
          from: 'report_date:desc,classification:asc,status:desc',
          rewrittenKeys: ['classification.exact', 'status.exact'],
          to: 'report_date:desc,classification.exact:asc,status.exact:desc',
        });

        // Already-valid sort passes through untouched with no rewrittenSort.
        mockFetch.mockResolvedValueOnce(okPage());
        const validRes = await service.query(
          'drug/enforcement',
          { sort: 'report_date:desc,classification.exact:asc', limit: 1 },
          ctx,
        );
        expect(validRes.rewrittenSort).toBeUndefined();
      });

      it('uses the openfda_describe_fields fallback (never flipping back) when a substituted sort key fails upstream (#151)', async () => {
        mockFetch.mockResolvedValueOnce(
          mockResponse(500, NO_MAPPING_500('openfda.is_original_packager.exact', 'druglabel')),
        );
        const exactFailed = await refusal('drug/label', {
          sort: 'openfda.is_original_packager:asc',
        });
        expect(exactFailed.data).toMatchObject({
          reason: 'not_sortable',
          endpoint: 'drug/label',
          field: 'openfda.is_original_packager.exact',
        });
        expect(exactFailed.message).toContain('openfda_describe_fields for drug/label');
        expect(exactFailed.message).not.toContain('Sort on "openfda.is_original_packager" instead');

        mockFetch.mockResolvedValueOnce(mockResponse(400, NON_ANALYZED_400('receivedate')));
        const bareFailed = await refusal('drug/event', { sort: 'receivedate.exact:desc' });
        expect(bareFailed.data).toMatchObject({
          reason: 'not_sortable',
          endpoint: 'drug/event',
          field: 'receivedate',
        });
        expect(bareFailed.message).toContain('openfda_describe_fields for drug/event');
        expect(bareFailed.message).not.toContain('Sort on "receivedate.exact" instead');
      });

      it.each([
        [
          'drug/event',
          'patient.patientweight',
          'patient.patientweight:asc',
          400,
          NON_ANALYZED_400('patient.patientweight'),
          'patient.patientweight',
          'receivedate',
        ],
        [
          'drug/event',
          'patient.patientweight.exact',
          'patient.patientweight.exact:asc',
          500,
          NO_MAPPING_500('patient.patientweight.exact', 'drugevent'),
          'patient.patientweight',
          'receivedate',
        ],
        [
          'drug/enforcement',
          'product_description.exact',
          'product_description.exact:asc',
          500,
          NO_MAPPING_500('product_description.exact', 'recall'),
          'product_description',
          'classification.exact',
        ],
        [
          'drug/enforcement',
          'event_id',
          'event_id:asc',
          400,
          NON_ANALYZED_400('event_id'),
          'event_id',
          'report_date',
        ],
      ])(
        'says %s %s has no sortable form, lists alternatives, and never offers the other suffix',
        async (endpoint, field, sort, status, body, baseField, expectedAlt) => {
          mockFetch.mockResolvedValue(mockResponse(status, body));

          const err = await refusal(endpoint, { sort });

          expect(err.data).toMatchObject({ reason: 'not_sortable', endpoint, field });
          expect(err.message).toContain(`"${baseField}" has no sortable form`);
          expect(err.message).toContain(expectedAlt);
          const withoutCallerField = err.message.replace(`"${field}"`, '');
          expect(withoutCallerField).not.toContain(`"${baseField}.exact"`);
          expect(withoutCallerField).not.toContain(`Sort on "${baseField}"`);
          const hint = (err.data as { recovery?: { hint?: string } }).recovery?.hint ?? '';
          expect(hint).toContain(`openfda_describe_fields for ${endpoint}`);
          expect(hint).toContain('sortAs');
          expect(err.message.endsWith(hint)).toBe(true);
        },
      );

      it('retains a hedged fallback without .exact.exact when a recorded-sortable key fails upstream', async () => {
        mockFetch.mockResolvedValueOnce(mockResponse(500, ANALYZED_500('classification.exact')));
        const analyzedErr = await refusal('drug/enforcement', {
          sort: 'report_date:desc,classification.exact:asc',
        });
        expect(analyzedErr.data).toMatchObject({
          reason: 'not_sortable',
          endpoint: 'drug/enforcement',
          field: 'classification.exact',
        });
        expect(analyzedErr.message).not.toContain('.exact.exact');
        expect(analyzedErr.message).toContain('openfda_describe_fields for drug/enforcement');

        mockFetch.mockResolvedValueOnce(
          mockResponse(500, NO_MAPPING_500('classification.exact', 'recall')),
        );
        const noMappingErr = await refusal('drug/enforcement', {
          sort: 'classification.exact:asc',
        });
        expect(noMappingErr.message).toContain('Sort on "classification" instead;');
        expect(noMappingErr.message).not.toContain('.exact.exact');

        mockFetch.mockResolvedValueOnce(mockResponse(400, NON_ANALYZED_400('receivedate')));
        const remappedBareErr = await refusal('drug/event', { sort: 'receivedate:desc' });
        expect(remappedBareErr.message).toContain('Sort on "receivedate.exact" instead;');
        expect(remappedBareErr.message).toContain(BOTH_WAYS);
      });
    });

    describe('under the retry ladder', () => {
      useRealRetryLadder();

      it.each(REFUSALS)(
        'fails %s on its one request',
        async (_label, endpoint, sort, status, body) => {
          mockFetch.mockImplementation(async () => mockResponse(status, body));

          const pending = refusal(endpoint, { sort });
          await vi.runAllTimersAsync();
          const err = await pending;

          expect(err.data).toMatchObject({ reason: 'not_sortable' });
          expect(err.data).not.toHaveProperty('retryAttempts');
          expect(mockFetch).toHaveBeenCalledTimes(1);
        },
      );
    });
  });

  // #34 — openFDA answers a count query with two distinguishable 404s. Collapsing
  // both into an empty tally left the agent no signal to fix the expression.
  describe('404 disambiguation for count queries (#34)', () => {
    const notFound404 = (message: string) =>
      JSON.stringify({ error: { code: 'NOT_FOUND', message } });

    // Uncataloged expression, unscoped: the hedged drop-suffix correction (#34/#40).
    it('raises a non-retryable not_aggregatable error for a "Nothing to count" 404', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, notFound404('Nothing to count.')));

      const err = (await service
        .query('drug/ndc', { count: 'packaging.package_ndc.exact', limit: 2 }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(-32007); // ValidationError — outside withRetry's transient set
      expect(err.data).toMatchObject({
        reason: 'not_aggregatable',
        endpoint: 'drug/ndc',
        count: 'packaging.package_ndc.exact',
      });
      expect(err.message).toContain('packaging.package_ndc.exact');
      expect(err.message).toContain('"packaging.package_ndc"'); // the bare-field correction
      // The drop-suffix correction is the dominant case, not a certainty: on
      // drug/enforcement, `reason_for_recall` answers the 5xx and
      // `reason_for_recall.exact` answers this 404, so each direction's fix is the
      // other's failure. Naming the catalog is what stops the two hints looping.
      expect(err.message).toMatch(/openfda_describe_fields for drug\/ndc/);
    });

    it('points at a keyword field when the unaggregatable expression carries no .exact suffix', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, notFound404('Nothing to count.')));

      const err = (await service
        .query('drug/event', { count: 'patient.drug.drugbatchnumb' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(err.message).toMatch(/openfda_describe_fields/);
    });

    it('keeps a "No matches found!" 404 an empty result, not an error', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, notFound404('No matches found!')));

      const result = await service.query(
        'drug/ndc',
        { count: 'dosage_form.exact', search: 'brand_name:"zzzzznotarealdrug"', limit: 2 },
        ctx,
      );

      expect(result.results).toEqual([]);
      expect(result.meta.total).toBe(0);
      expect(result.meta.nothingToCount).toBeUndefined();
    });
  });

  // #49 — for a cataloged field the correction is the live-verified expression, so
  // the two hedged hints can no longer bounce a caller between two failing forms.
  describe('not_aggregatable from the field catalog (#49)', () => {
    const NOTHING_TO_COUNT_404 = JSON.stringify({
      error: { code: 'NOT_FOUND', message: 'Nothing to count' },
    });
    const AGGREGATION_500 = JSON.stringify({
      error: {
        code: 'SERVER_ERROR',
        message: 'Check your request and try again',
        details:
          '[illegal_argument_exception] Text fields are not optimised for operations that require per-document field data like aggregations and sorting, so these operations are disabled by default. Please use a keyword field instead. Alternatively, set fielddata=true on [device_class] in order to load field data by uninverting the inverted index. Note that this can use significant memory.',
      },
    });
    const failure = (endpoint: string, count: string, search?: string) =>
      service
        .query(endpoint, { count, limit: 10, ...(search ? { search } : {}) }, ctx)
        .catch((e: unknown) => e) as Promise<McpError>;

    it.each([
      ['bare (5xx)', 'device_class', AGGREGATION_500, 500],
      ['.exact (404)', 'device_class.exact', NOTHING_TO_COUNT_404, 404],
    ])('says a field with no countable form has none — %s', async (_label, count, body, status) => {
      mockFetch.mockResolvedValue(mockResponse(status, body));

      const err = await failure('device/classification', count, 'product_code:"DXN"');

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(-32007);
      expect(err.data).toMatchObject({
        reason: 'not_aggregatable',
        endpoint: 'device/classification',
        count,
      });
      expect(err.message).toMatch(/"device_class" has no countable form/);
      // Neither suffix direction is offered — both are recorded as failing. (The
      // message echoes the caller's own expression once; nothing else names a form.)
      expect(err.message.replace(`"${count}"`, '')).not.toContain('"device_class.exact"');
      expect(err.message).not.toMatch(/retry with/i);
      expect(err.message).not.toMatch(/fielddata/i);
      expect(err.message).toContain('medical_specialty_description.exact');
      const hint = (err.data as { recovery?: { hint?: string } }).recovery?.hint ?? '';
      expect(hint).not.toMatch(/add \.exact|drop \.exact/i);
      expect(hint).toMatch(/openfda_describe_fields/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('auto-rewrites cataloged wrong-form count expressions before sending upstream (#151)', async () => {
      const okCount = () =>
        mockResponse(
          200,
          JSON.stringify({
            meta: { last_updated: '2026-12-01' },
            results: [{ term: 'Class I', count: 42 }],
          }),
        );

      mockFetch.mockResolvedValueOnce(okCount());
      const bareToExact = await service.query(
        'drug/enforcement',
        { count: 'classification', limit: 3 },
        ctx,
      );
      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('count')).toBe(
        'classification.exact',
      );
      expect(bareToExact.rewrittenCount).toEqual({
        from: 'classification',
        to: 'classification.exact',
      });

      mockFetch.mockResolvedValueOnce(okCount());
      const exactToBare = await service.query(
        'drug/ndc',
        { count: 'product_ndc.exact', limit: 3 },
        ctx,
      );
      expect(new URL(mockFetch.mock.calls[1]![0] as string).searchParams.get('count')).toBe(
        'product_ndc',
      );
      expect(exactToBare.rewrittenCount).toEqual({
        from: 'product_ndc.exact',
        to: 'product_ndc',
      });

      // Already-valid and `both` forms pass through unchanged without rewrittenCount.
      mockFetch.mockResolvedValueOnce(okCount());
      const valid = await service.query(
        'drug/enforcement',
        { count: 'classification.exact', limit: 3 },
        ctx,
      );
      expect(valid.rewrittenCount).toBeUndefined();
    });

    it('falls back to openfda_describe_fields (never flipping back) when a substituted count fails upstream (#151)', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(500, AGGREGATION_500));
      const exactFailed = await failure('drug/enforcement', 'classification');
      expect(exactFailed.data).toMatchObject({
        reason: 'not_aggregatable',
        count: 'classification.exact',
      });
      expect(exactFailed.message).toContain('openfda_describe_fields for drug/enforcement');
      expect(exactFailed.message).not.toContain('Count "classification" instead');
      expect(exactFailed.message).not.toContain('.exact.exact');

      mockFetch.mockResolvedValueOnce(mockResponse(404, NOTHING_TO_COUNT_404));
      const bareFailed = await failure('drug/ndc', 'product_ndc.exact');
      expect(bareFailed.data).toMatchObject({
        reason: 'not_aggregatable',
        count: 'product_ndc',
      });
      expect(bareFailed.message).toContain('openfda_describe_fields for drug/ndc');
      expect(bareFailed.message).not.toContain('Retry with the bare field');
      expect(bareFailed.message).not.toContain('product_ndc.exact');
    });

    // The catalog records `classification.exact` as countable, so a 5xx on it means
    // openFDA's mapping moved — the hedged message is the honest fallback.
    it('falls back to the hedged message when a recorded form itself fails', async () => {
      mockFetch.mockResolvedValue(mockResponse(500, AGGREGATION_500));

      const err = await failure('drug/enforcement', 'classification.exact');

      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(err.message).toMatch(/openfda_describe_fields/);
      expect(err.message).not.toContain('.exact.exact');
    });
  });

  // #57 — `Nothing to count` is data-level: a countable expression answers it when
  // the search matched only records that carry no value for the field.
  describe('"Nothing to count" on a countable expression (#57)', () => {
    const NOTHING_TO_COUNT_404 = JSON.stringify({
      error: { code: 'NOT_FOUND', message: 'Nothing to count' },
    });
    // A count answer carries no `meta.results`.
    const TALLY_200 = {
      meta: { last_updated: '2026-09-18' },
      results: [{ term: 'LEVOTHYROXINE SODIUM', count: 431 }],
    };

    it('returns an empty tally for a cataloged countable expression, without a second request', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NOTHING_TO_COUNT_404));

      const result = await service.query(
        'drug/enforcement',
        { count: 'classification.exact', search: '_missing_:classification', limit: 5 },
        ctx,
      );

      expect(result.results).toEqual([]);
      expect(result.meta.total).toBe(0);
      expect(result.meta.nothingToCount).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('returns an empty tally for either form of a field that counts both ways', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NOTHING_TO_COUNT_404));

      const result = await service.query(
        'device/udi',
        { count: 'product_codes.code', search: '_missing_:product_codes.code', limit: 5 },
        ctx,
      );

      expect(result.meta.nothingToCount).toBe(true);
    });

    it('confirms an uncataloged expression unscoped, then returns an empty tally', async () => {
      mockFetch
        .mockResolvedValueOnce(mockResponse(404, NOTHING_TO_COUNT_404))
        .mockResolvedValueOnce(mockResponse(200, TALLY_200));

      const result = await service.query(
        'drug/enforcement',
        {
          count: 'openfda.generic_name.exact',
          search: '_missing_:openfda.generic_name',
          limit: 5,
        },
        ctx,
      );

      expect(result.results).toEqual([]);
      expect(result.meta.nothingToCount).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const confirm = new URL(mockFetch.mock.calls[1]![0]);
      expect(confirm.searchParams.get('count')).toBe('openfda.generic_name.exact');
      expect(confirm.searchParams.has('search')).toBe(false);
      expect(confirm.searchParams.get('limit')).toBe('1');
    });

    it('keeps the hedged not_aggregatable when the unscoped confirm has nothing to count too', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NOTHING_TO_COUNT_404));

      const err = (await service
        .query('drug/enforcement', { count: 'city.exact', search: 'state:"IL"', limit: 5 }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.code).toBe(-32007);
      expect(err.data).toMatchObject({
        reason: 'not_aggregatable',
        endpoint: 'drug/enforcement',
        count: 'city.exact',
      });
      expect(err.message).toContain('"city"'); // #40's drop-suffix correction
      expect(err.message).not.toContain('.exact.exact');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('does not confirm an uncataloged expression when the count was already unscoped', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NOTHING_TO_COUNT_404));

      const err = (await service
        .query('drug/enforcement', { count: 'city.exact' }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Unscoped there is no search to blame: a recorded-countable expression that
    // has nothing to count means openFDA remapped the index, which must surface.
    it('fails a cataloged countable expression that has nothing to count unscoped', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NOTHING_TO_COUNT_404));

      const err = (await service
        .query('drug/enforcement', { count: 'classification.exact', limit: 5 }, ctx)
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(err.message).toMatch(/openfda_describe_fields/);
      expect(err.message).not.toContain('.exact.exact');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('still fails a cataloged field with no countable form under a search', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NOTHING_TO_COUNT_404));

      const err = (await service
        .query(
          'drug/enforcement',
          { count: 'reason_for_recall.exact', search: 'state:"IL"', limit: 5 },
          ctx,
        )
        .catch((e: unknown) => e)) as McpError;

      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(err.message).toMatch(/has no countable form/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  // openFDA answers a search that matched nothing with `No matches found!` before
  // it looks at the count expression, so an expression the catalog records as
  // failing reaches that 404 too. An empty tally there would read as "countable,
  // nothing matched" and send the caller to broaden a search that can never count.
  describe('"No matches found!" on an expression the catalog records as failing', () => {
    const NO_MATCHES_404 = JSON.stringify({
      error: { code: 'NOT_FOUND', message: 'No matches found!' },
    });

    it('raises not_aggregatable for a field with no countable form', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NO_MATCHES_404));

      const err = (await service
        .query(
          'device/classification',
          { count: 'device_class.exact', search: 'product_code:"ZZZQQ"', limit: 3 },
          ctx,
        )
        .catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.data).toMatchObject({ reason: 'not_aggregatable', count: 'device_class.exact' });
      expect(err.message).toMatch(/"device_class" has no countable form/);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('returns an empty tally with rewrittenCount when a rewritten expression hits a scoped 404 (#151)', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NO_MATCHES_404));

      const result = await service.query(
        'drug/ndc',
        { count: 'product_ndc.exact', search: 'brand_name:"zzznotadrugzzz"', limit: 3 },
        ctx,
      );

      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('count')).toBe(
        'product_ndc',
      );
      expect(result.results).toEqual([]);
      expect(result.rewrittenCount).toEqual({ from: 'product_ndc.exact', to: 'product_ndc' });
    });

    it('keeps the empty tally for a recorded countable expression', async () => {
      mockFetch.mockResolvedValue(mockResponse(404, NO_MATCHES_404));

      const result = await service.query(
        'drug/ndc',
        { count: 'product_ndc', search: 'brand_name:"zzznotadrugzzz"', limit: 3 },
        ctx,
      );

      expect(result.results).toEqual([]);
      expect(result.meta.nothingToCount).toBeUndefined();
      expect(result.rewrittenCount).toBeUndefined();
    });

    // #151 — primary record identifiers given in the wrong form are rewritten to
    // their countable form instead of failing; on a scoped 404 they return an
    // empty tally, and on an unscoped "Nothing to count" (stale catalog) they
    // fall back to openfda_describe_fields without flipping back.
    it('rewrites wrong-form primary record identifiers on scoped 404s and unscoped fallbacks (#151)', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse(404, NO_MATCHES_404));
      const scoped = await service.query(
        'drug/event',
        { count: 'safetyreportid', search: 'patient.drug.medicinalproduct:"zzz"', limit: 3 },
        ctx,
      );
      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('count')).toBe(
        'safetyreportid.exact',
      );
      expect(scoped.results).toEqual([]);
      expect(scoped.rewrittenCount).toEqual({
        from: 'safetyreportid',
        to: 'safetyreportid.exact',
      });

      mockFetch.mockResolvedValueOnce(
        mockResponse(
          404,
          JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Nothing to count' } }),
        ),
      );
      const staleLabel = (await service
        .query('drug/label', { count: 'set_id.exact', limit: 3 }, ctx)
        .catch((e: unknown) => e)) as McpError;
      expect(staleLabel.data).toMatchObject({ reason: 'not_aggregatable', count: 'set_id' });
      expect(staleLabel.message).toContain('openfda_describe_fields for drug/label');
      expect(staleLabel.message).not.toContain('set_id.exact');

      mockFetch.mockResolvedValueOnce(
        mockResponse(
          404,
          JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Nothing to count' } }),
        ),
      );
      const staleSubstance = (await service
        .query('other/substance', { count: 'unii.exact', limit: 3 }, ctx)
        .catch((e: unknown) => e)) as McpError;
      expect(staleSubstance.data).toMatchObject({ reason: 'not_aggregatable', count: 'unii' });
      expect(staleSubstance.message).toContain('openfda_describe_fields for other/substance');
      expect(staleSubstance.message).not.toContain('unii.exact');
    });
  });

  // 0.13.23 — `fetchWithTimeout` follows redirects itself across runtimes and
  // rejects loops (`too_many_redirects`) and non-HTTP(S) targets (`invalid_url`)
  // as status-less `ValidationError`s that `classifyError` bubbles untouched and
  // `withRetry` does not retry.
  describe('redirect refusals', () => {
    useRealRetryLadder();

    it('bubbles a redirect loop as non-retried ValidationError (too_many_redirects)', async () => {
      mockFetch.mockImplementation(() =>
        Promise.resolve(
          mockResponse(302, '', { location: 'https://api.fda.gov/drug/event.json?loop=1' }),
        ),
      );

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'too_many_redirects', maxRedirects: 127 });
      // 1 initial hop + 127 redirects = 128 fetches; `withRetry` does not retry it.
      expect(mockFetch).toHaveBeenCalledTimes(128);
    });

    it('bubbles a non-HTTP(S) redirect target as non-retried ValidationError (invalid_url)', async () => {
      mockFetch.mockResolvedValue(mockResponse(302, '', { location: 'file:///etc/passwd' }));

      const err = (await service.query('drug/event', {}, ctx).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'invalid_url' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });
});

describe('getOpenFdaService', () => {
  it('throws when not initialized', async () => {
    vi.resetModules();
    const { getOpenFdaService: fresh } = await import('@/services/openfda/openfda-service.js');
    expect(() => fresh()).toThrow(/not initialized/);
  });
});
