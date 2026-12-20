/**
 * @fileoverview openfda_count_values against the real OpenFdaService with a
 * stubbed HTTP boundary — the `Nothing to count` / `not_aggregatable`
 * classification exercised end to end, on both `structuredContent` and
 * `content[]`, through the tool's public contract.
 * @module tests/mcp-server/tools/definitions/count-values.classification.test
 */

import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { countValuesTool } from '@/mcp-server/tools/definitions/count-values.tool.js';
import { initOpenFdaService } from '@/services/openfda/openfda-service.js';
import { codeLiteralsIn, renderCommonMark } from '../../../helpers/commonmark.js';
import { textOfResult } from '../../../helpers/content.js';
import { NO_MATCHES, NOTHING_TO_COUNT } from '../../../helpers/upstream-responses.js';

const http = createFetchMock();

const ANALYZED_TEXT = () =>
  Response.json(
    {
      error: {
        code: 'SERVER_ERROR',
        message: 'Check your request and try again',
        details:
          '[illegal_argument_exception] Text fields are not optimised for operations that require per-document field data like aggregations and sorting, so these operations are disabled by default. Please use a keyword field instead. Alternatively, set fielddata=true on [device_class] in order to load field data by uninverting the inverted index.',
      },
    },
    { status: 500 },
  );
const TALLY = () =>
  Response.json({
    meta: { last_updated: '2026-09-18' },
    results: [{ term: 'LEVOTHYROXINE SODIUM', count: 431 }],
  });

type Endpoint = (typeof countValuesTool.input.shape.endpoint.options)[number];

/** Whether the request carries a `search` parameter. */
const scoped = (request: Request) => new URL(request.url).searchParams.has('search');

describe('openfda_count_values — upstream classification', () => {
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

  // #57 — the repro: an uncataloged but countable expression under a search that
  // matches only records lacking the field.
  it('returns an empty tally with a no-values notice when the matched records lack the field', async () => {
    http.route(
      { match: scoped, respond: NOTHING_TO_COUNT },
      { match: (request) => !scoped(request), respond: TALLY },
    );

    const result = await runToolContract(countValuesTool, {
      endpoint: 'drug/enforcement',
      search: '_missing_:openfda.generic_name',
      count: 'openfda.generic_name.exact',
      limit: 5,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      results: unknown[];
      termCount: number;
      notice?: string;
    };
    expect(structured.results).toEqual([]);
    expect(structured.termCount).toBe(0);
    expect(structured.notice).toContain('openfda.generic_name.exact');
    expect(structured.notice).toMatch(/carry no value/i);
    expect(structured.notice).not.toMatch(/nothing matched/i);

    const text = textOfResult(result);
    expect(text).toContain('No count results.');
    expect(text).toContain('openfda.generic_name.exact');
    expect(text).toMatch(/carry no value/i);
    expect(http.calls).toHaveLength(2);
  });

  // #49 — steps 1 and 2 of the repro: each form fails, and neither message offers
  // the other form, on either surface.
  it.each([
    ['device_class', ANALYZED_TEXT],
    ['device_class.exact', NOTHING_TO_COUNT],
  ])('fails %s as not_aggregatable with no suffix toggle', async (count, respond) => {
    http.route({ match: () => true, respond });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/classification',
      search: 'product_code:"DXN"',
      count,
      limit: 10,
    });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data?: Record<string, unknown> };
      }
    ).error;
    expect(error.code).toBe(-32007);
    expect(error.data).toMatchObject({ reason: 'not_aggregatable', count });
    expect(error.message).toMatch(/"device_class" has no countable form/);

    const text = textOfResult(result);
    expect(text).toMatch(/has no countable form/);
    // The caller's own expression is echoed once; no other form is named.
    expect(text.replaceAll(`"${count}"`, '')).not.toContain('"device_class.exact"');
    expect(text).not.toMatch(/retry with|add \.exact|drop \.exact/i);
    expect(text).not.toMatch(/fielddata/i);
    expect(http.calls).toHaveLength(1);
  });

  /**
   * #96 — `submission_type_id` fails both ways upstream (a 5xx bare, `Nothing to
   * count` with .exact). Uncataloged, the 5xx hint said to retry with .exact and
   * the 404 hint said to drop it: a loop. Cataloged as counting in no form, each
   * failure says so and names no other form.
   */
  it.each([
    ['submission_type_id', ANALYZED_TEXT],
    ['submission_type_id.exact', NOTHING_TO_COUNT],
  ])('fails %s as not_aggregatable without offering the other form', async (count, respond) => {
    http.route({ match: () => true, respond });

    const result = await runToolContract(countValuesTool, {
      endpoint: 'device/classification',
      count,
      limit: 10,
    });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data?: Record<string, unknown> };
      }
    ).error;
    expect(error.code).toBe(-32007);
    expect(error.data).toMatchObject({ reason: 'not_aggregatable', count });
    expect(error.message).toMatch(/"submission_type_id" has no countable form/);
    expect(error.message).toContain('summary_malfunction_reporting');

    const text = textOfResult(result);
    expect(text).toMatch(/has no countable form/);
    // The caller's own expression is echoed once; .exact is never offered.
    expect(text.replaceAll(`"${count}"`, '')).not.toContain('"submission_type_id.exact"');
    expect(text).not.toMatch(/retry with|add \.exact|drop \.exact/i);
    expect(http.calls).toHaveLength(1);
  });

  /**
   * Endpoints this batch adds (#93, #94, #95). A cataloged form is sent as
   * written and tallied; a form the catalog records as failing is refused from
   * the catalog's verdict, here on a search that matched nothing, where openFDA
   * answers before it reads the count expression.
   */
  describe('endpoints added to the count list', () => {
    it.each<[Endpoint, string, string]>([
      ['drug/orangebook', 'products.application_type', 'A'],
      ['transparency/crl', 'approver_center.exact', 'Center for Drug Evaluation and Research'],
      ['other/nsde', 'billing_unit', 'EA'],
      ['cosmetic/event', 'patient.gender', 'Female'],
    ])('counts %s %s in its cataloged form', async (endpoint, count, term) => {
      http.route({
        match: () => true,
        respond: () =>
          Response.json({
            meta: { last_updated: '2026-11-20' },
            results: [{ term, count: 38068 }],
          }),
      });

      const result = await runToolContract(countValuesTool, { endpoint, count, limit: 5 });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        results: [{ term, count: 38068 }],
        termCount: 1,
      });
      expect(textOfResult(result)).toContain(`| 1 | ${term} | 38068 |`);
      expect(http.calls).toHaveLength(1);
      const url = new URL(http.calls[0]?.request.url ?? '');
      expect(url.pathname).toBe(`/${endpoint}.json`);
      expect(url.searchParams.get('count')).toBe(count);
    });

    it.each<[Endpoint, string, string]>([
      ['drug/orangebook', 'products.brand_name', 'products.brand_name.exact'],
      ['cosmetic/event', 'reactions', 'reactions.exact'],
    ])(
      'auto-rewrites wrong-form %s %s to %s before querying (#151)',
      async (endpoint, count, expected) => {
        http.route({
          match: () => true,
          respond: () =>
            Response.json({
              meta: { last_updated: '2026-12-06' },
              results: [{ term: 'SAMPLE', count: 4 }],
            }),
        });

        const result = await runToolContract(countValuesTool, {
          endpoint,
          count,
          search: 'product_number:"999"',
          limit: 5,
        });

        expect(result.isError).toBeFalsy();
        expect(http.calls).toHaveLength(1);
        expect(new URL(http.calls[0]?.request.url ?? '').searchParams.get('count')).toBe(expected);
        expect((result.structuredContent as { notice?: string }).notice).toContain(
          `Counted "${expected}": openFDA aggregates this field only in that form.`,
        );
      },
    );

    it.each<[Endpoint, string, RegExp]>([
      ['transparency/crl', 'text.exact', /"text" has no countable form .*company_name\.exact/],
      ['other/nsde', 'package_ndc', /"package_ndc" has no countable form .*package_ndc11/],
    ])('refuses %s %s from the catalog verdict', async (endpoint, count, message) => {
      http.route({ match: () => true, respond: NO_MATCHES });

      const result = await runToolContract(countValuesTool, {
        endpoint,
        count,
        search: 'product_number:"999"',
        limit: 5,
      });

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as {
          error: { code: number; message: string; data?: Record<string, unknown> };
        }
      ).error;
      expect(error.data).toMatchObject({ reason: 'not_aggregatable', count });
      expect(error.message).toMatch(message);
      expect(textOfResult(result)).toMatch(message);
      expect(http.calls).toHaveLength(1);
    });
  });

  // #119 + #151 — per-record primary identifier guidance rides on rewritten and direct tallies.
  describe('per-record primary identifier guidance (#119)', () => {
    const ID_TALLY = (term: string) => () =>
      Response.json({
        meta: { last_updated: '2026-12-06' },
        results: [{ term, count: 1 }],
      });

    it('rewrites wrong-form safetyreportid and attaches both rewrite and search-tool meta.total guidance (#151)', async () => {
      http.route({ match: () => true, respond: ID_TALLY('10004506') });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'safetyreportid',
        search: 'patient.drug.medicinalproduct:"sumatriptan"',
      });

      expect(result.isError).toBeFalsy();
      expect(http.calls).toHaveLength(1);
      expect(new URL(http.calls[0]?.request.url ?? '').searchParams.get('count')).toBe(
        'safetyreportid.exact',
      );
      const structured = result.structuredContent as { notice?: string };
      expect(structured.notice).toContain(
        'Counted "safetyreportid.exact": openFDA aggregates this field only in that form.',
      );
      expect(structured.notice).toContain('openfda_search_adverse_events');
      expect(structured.notice).toContain('meta.total');

      const text = textOfResult(result);
      expect(text).toContain('Counted "safetyreportid.exact"');
      expect(text).toContain('openfda_search_adverse_events');
      expect(text).toContain('meta.total');
    });

    it.each<[Endpoint, string, string, string]>([
      ['drug/label', 'set_id.exact', 'set_id', 'openfda_get_drug_label'],
      ['other/nsde', 'package_ndc11.exact', 'package_ndc11', 'openfda_lookup_ndc'],
    ])(
      'rewrites unscoped wrong-form %s %s and renders _exists_:%s as an unescaped code span (#151)',
      async (endpoint, count, baseField, toolName) => {
        http.route({ match: () => true, respond: ID_TALLY('ID-1') });

        const result = await runToolContract(countValuesTool, { endpoint, count });

        expect(result.isError).toBeFalsy();
        expect(new URL(http.calls[0]?.request.url ?? '').searchParams.get('count')).toBe(baseField);
        const text = textOfResult(result);
        expect(text).toContain(`Counted "${baseField}"`);
        expect(text).toContain(toolName);
        expect(text).not.toContain('\\_exists\\_');
        expect(codeLiteralsIn(renderCommonMark(text))).toContain(`_exists_:${baseField}`);
      },
    );

    it('emits per-record ID notice on non-empty safetyreportid.exact tally on both surfaces', async () => {
      http.route({ match: () => true, respond: ID_TALLY('10004506') });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'safetyreportid.exact',
        search: 'patient.drug.medicinalproduct:"sumatriptan"',
        limit: 3,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        results: { term: string; count: number }[];
        notice?: string;
      };
      expect(structured.results).toEqual([{ term: '10004506', count: 1 }]);
      expect(structured.notice).toContain('openfda_search_adverse_events');
      expect(structured.notice).toContain('category: "drug"');
      expect(structured.notice).toContain('limit: 1');
      expect(structured.notice).toContain('meta.total');

      const text = textOfResult(result);
      expect(text).toContain('openfda_search_adverse_events');
      expect(text).toContain('meta.total');
    });

    it('omits per-record ID notice on repeating ID field device/event report_number.exact', async () => {
      http.route({ match: () => true, respond: ID_TALLY('MW5001234') });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'report_number.exact',
        limit: 3,
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { notice?: string };
      expect(structured.notice).toBeUndefined();
      expect(textOfResult(result)).not.toContain('meta.total');
    });
  });
});
