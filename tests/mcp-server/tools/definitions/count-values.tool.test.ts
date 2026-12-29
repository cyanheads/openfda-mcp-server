import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openfda/openfda-service.js', () => ({
  getOpenFdaService: vi.fn(),
}));

vi.mock('@/services/canvas/canvas-accessor.js', () => ({
  getCanvas: vi.fn(() => undefined),
}));

import { countValuesTool } from '@/mcp-server/tools/definitions/count-values.tool.js';
import { describeFieldsTool } from '@/mcp-server/tools/definitions/describe-fields.tool.js';
import { lookupNdcTool } from '@/mcp-server/tools/definitions/lookup-ndc.tool.js';
import { searchAdverseEventsTool } from '@/mcp-server/tools/definitions/search-adverse-events.tool.js';
import { searchAnimalEventsTool } from '@/mcp-server/tools/definitions/search-animal-events.tool.js';
import { searchDeviceClearancesTool } from '@/mcp-server/tools/definitions/search-device-clearances.tool.js';
import { searchDrugApprovalsTool } from '@/mcp-server/tools/definitions/search-drug-approvals.tool.js';
import {
  getCatalogedEndpoints,
  isFileEndpoint,
  OBJECT_ARRAY_PATHS,
} from '@/mcp-server/tools/field-catalog.js';
import { phrasePlusHint } from '@/mcp-server/tools/search-expression.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import { codeLiteralsIn, renderCommonMark } from '../../../helpers/commonmark.js';
import { textOf } from '../../../helpers/content.js';

const mockQuery = vi.fn();

describe('openfda_count_values', () => {
  let ctx: ReturnType<typeof createMockContext<typeof countValuesTool.errors>>;

  beforeEach(() => {
    mockQuery.mockReset();
    vi.mocked(getOpenFdaService).mockReturnValue({ query: mockQuery } as never);
    ctx = createMockContext({ errors: countValuesTool.errors });
  });

  /**
   * #16 — openfda_count_values takes the openFDA endpoints
   * openfda_describe_fields does: the count tool's own list is the cataloged set,
   * so every countable endpoint has the count forms the service classifies
   * against. A dataset read from an FDA file is described and not counted.
   */
  it('accepts exactly the openFDA endpoints openfda_describe_fields describes', () => {
    const countEndpoints = [...countValuesTool.input.shape.endpoint.options].sort();
    const files = ['device/ai-enabled', 'drug/purplebook', 'drug/rems'];
    expect(getCatalogedEndpoints().filter(isFileEndpoint).sort()).toEqual(files);
    expect([...countEndpoints, ...files].sort()).toEqual([...getCatalogedEndpoints()].sort());
    expect([...describeFieldsTool.input.shape.endpoint.options].sort()).toEqual(
      [...getCatalogedEndpoints()].sort(),
    );
  });

  // #178 — a count is over the search a search tool would send, in one request.
  it('counts over both readings of and between two names', async () => {
    const G = 'patient.drug.openfda.generic_name.exact';
    const both = `${G}:("SACUBITRIL AND VALSARTAN" OR (SACUBITRIL AND VALSARTAN))`;
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [{ term: '1', count: 60_000 }],
    });
    await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/event',
        count: 'serious',
        search: `${G}:(sacubitril and valsartan)`,
      }),
      ctx,
    );
    expect(mockQuery.mock.calls.map(([, params]) => params.search)).toEqual([both]);
    expect(getEnrichment(ctx).effectiveQuery).toBe(both);
    expect(getEnrichment(ctx).notice).toBe(
      `Read \`and\` in \`${G}\` both as AND between values and as part of a name. For AND only, write \`${G}:(SACUBITRIL AND VALSARTAN)\`; for names only, \`${G}:"SACUBITRIL AND VALSARTAN"\`.`,
    );
  });

  it('passes count param to service', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'NAUSEA', count: 100 },
        { term: 'FATIGUE', count: 50 },
      ],
    });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/event',
        count: 'patient.reaction.reactionmeddrapt.exact',
      }),
      ctx,
    );

    expect(mockQuery).toHaveBeenCalledWith(
      'drug/event',
      expect.objectContaining({ count: 'patient.reaction.reactionmeddrapt.exact' }),
      ctx,
    );
    expect(result.results).toEqual([
      { term: 'NAUSEA', count: 100 },
      { term: 'FATIGUE', count: 50 },
    ]);
  });

  it('coerces term to string', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [{ term: 2026, count: 5 }],
    });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({ endpoint: 'drug/event', count: 'receivedate' }),
      ctx,
    );

    expect(result.results[0]!.term).toBe('2026');
  });

  // Term rows arrive ranked by openFDA; only date buckets are re-ranked (#78).
  it('keeps term rows in the order openFDA ranked them', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'B', count: 5 },
        { term: 'A', count: 5 },
        { term: 'C', count: 9 },
      ],
    });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({ endpoint: 'drug/event', count: 'serious', limit: 3 }),
      ctx,
    );

    expect(result.results.map((r) => r.term)).toEqual(['B', 'A', 'C']);
  });

  // #78 — a date field answers with `{ time, count }` rows.
  it('maps a date bucket to its date and ranks the buckets by count', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { time: '20240103', count: 5 },
        { time: '20240110', count: 8 },
      ],
    });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({ endpoint: 'drug/event', count: 'receivedate' }),
      ctx,
    );

    expect(result.results).toEqual([
      { term: '20240110', count: 8 },
      { term: '20240103', count: 5 },
    ]);
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('populates enrichment.termCount', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'NAUSEA', count: 100 },
        { term: 'FATIGUE', count: 50 },
      ],
    });

    await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/event',
        count: 'patient.reaction.reactionmeddrapt.exact',
      }),
      ctx,
    );

    const enrichment = getEnrichment(ctx);
    expect(enrichment.termCount).toBe(2);
  });

  // #44 — exactly `limit` terms is an exhaustive list, not a capped one.
  it('omits truncation when exactly limit terms come back', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'NAUSEA', count: 100 },
        { term: 'FATIGUE', count: 50 },
      ],
    });

    await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/event',
        count: 'patient.reaction.reactionmeddrapt.exact',
        limit: 2,
      }),
      ctx,
    );

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('discloses truncation when the look-ahead term past the limit comes back', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'NAUSEA', count: 100 },
        { term: 'FATIGUE', count: 50 },
        { term: 'HEADACHE', count: 20 },
      ],
    });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/event',
        count: 'patient.reaction.reactionmeddrapt.exact',
        limit: 2,
      }),
      ctx,
    );

    expect(mockQuery).toHaveBeenCalledWith(
      'drug/event',
      expect.objectContaining({ limit: 3 }),
      ctx,
    );
    expect(result.results).toHaveLength(2);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(2);
    expect(enrichment.cap).toBe(2);
    expect(enrichment.truncationCeiling).toBe(50);
  });

  it('omits truncation when fewer terms than the limit are returned', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [{ term: 'NAUSEA', count: 100 }],
    });

    await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/event',
        count: 'patient.reaction.reactionmeddrapt.exact',
        limit: 100,
      }),
      ctx,
    );

    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBeUndefined();
  });

  // An empty tally now carries one meaning only: the expression aggregates and the
  // filter matched nothing. A non-aggregatable expression throws from the service
  // (#34), so the notice points at the filter instead of blaming the field name.
  it('sets enrichment.notice and returns empty results when no terms match', async () => {
    mockQuery.mockResolvedValue({ meta: { lastUpdated: '' }, results: [] });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/ndc',
        count: 'dosage_form.exact',
        search: 'brand_name:"zzznotreal"',
      }),
      ctx,
    );

    expect(result.results).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toMatch(/nothing matched/i);
    expect(enrichment.notice).toContain('brand_name:"zzznotreal"');
    expect(enrichment.termCount).toBe(0);
  });

  // #57 — the service marks an empty tally whose matched records carry no value
  // for the field; that is not "nothing matched", and the notice says which.
  it('says the matched records carry no value when the service flags nothingToCount', async () => {
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-09-18', nothingToCount: true },
      results: [],
    });

    const result = await countValuesTool.handler(
      countValuesTool.input.parse({
        endpoint: 'drug/enforcement',
        count: 'openfda.generic_name.exact',
        search: '_missing_:openfda.generic_name',
      }),
      ctx,
    );

    expect(result.results).toEqual([]);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.termCount).toBe(0);
    expect(enrichment.notice).toContain('openfda.generic_name.exact');
    expect(enrichment.notice).toMatch(/carry no value/i);
    expect(enrichment.notice).toContain('_missing_:openfda.generic_name');
    expect(enrichment.notice).not.toMatch(/nothing matched/i);
  });

  it('formats as markdown table', () => {
    const content = countValuesTool.format!({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'NAUSEA', count: 1000 },
        { term: 'FATIGUE', count: 500 },
      ],
    });

    const text = textOf(content);
    expect(text).toContain('| # | Term | Count |');
    expect(text).toContain('NAUSEA');
    expect(text).toContain('FATIGUE');
    expect(text).toContain('2 terms');
  });

  it('formats empty results with the dataset date ahead of the empty-tally line (#68)', () => {
    const content = countValuesTool.format!({
      meta: { lastUpdated: '2026-07-31' },
      results: [],
    });

    expect(textOf(content)).toBe(
      '**0 terms** (total occurrences: 0) | Data updated: 2026-07-31\n\nNo count results.',
    );
  });

  // Issue #34 — a non-aggregatable count expression is a fixable query error, so it
  // reaches the caller as a distinct declared failure rather than an empty tally.
  describe('not_aggregatable (#34)', () => {
    it('declares the reason in the error contract with a recovery hint', () => {
      const entry = countValuesTool.errors?.find((e) => e.reason === 'not_aggregatable');

      expect(entry).toBeDefined();
      expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(entry?.recovery).toMatch(/\.exact/);
    });

    it('surfaces the service error instead of an empty result', async () => {
      mockQuery.mockRejectedValue(
        validationError('openFDA cannot aggregate "product_ndc.exact" on drug/ndc.', {
          reason: 'not_aggregatable',
        }),
      );

      const err = (await Promise.resolve(
        countValuesTool.handler(
          { endpoint: 'drug/ndc', count: 'product_ndc.exact', limit: 2 },
          ctx,
        ),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    // #40 — the mirror-image direction. Counting an analyzed text field without
    // .exact used to arrive as a generic query_error advising the caller to check
    // a field name that was already correct.
    it('carries the add-.exact direction to the caller as the same declared reason', async () => {
      mockQuery.mockRejectedValue(
        validationError(
          'openFDA cannot aggregate "classification" on drug/enforcement: it is an analyzed text field. Retry with "classification.exact" to tally whole values.',
          { reason: 'not_aggregatable', endpoint: 'drug/enforcement', count: 'classification' },
        ),
      );

      const err = (await Promise.resolve(
        countValuesTool.handler(
          { endpoint: 'drug/enforcement', count: 'classification', limit: 5 },
          ctx,
        ),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.data).toMatchObject({ reason: 'not_aggregatable' });
      expect(err.message).toContain('"classification.exact"');
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    // The declared recovery has to cover both directions now that both are
    // reachable — a hint naming only "drop .exact" is wrong half the time.
    it('declares a recovery hint covering both correction directions', () => {
      const recovery = countValuesTool.errors?.find((e) => e.reason === 'not_aggregatable')
        ?.recovery as string;

      expect(recovery).toMatch(/add \.exact/i);
      expect(recovery).toMatch(/drop \.exact/i);
    });

    // #49 — the catalog is the first stop; the suffix toggle is only for fields
    // outside it.
    it('points the declared recovery at the catalog count expression first', () => {
      const recovery = countValuesTool.errors?.find((e) => e.reason === 'not_aggregatable')
        ?.recovery as string;

      expect(recovery).toMatch(/openfda_describe_fields/);
      expect(recovery).toMatch(/countAs/);
    });
  });

  // #81 — caller text in a notice rides as a code literal on both surfaces.
  describe('caller text in the empty-tally notices', () => {
    const COUNT = 'openfda.brand_name.exact';
    const EMPTY = { meta: { lastUpdated: '2026-10-26' }, results: [] };

    /** The notice on both surfaces, and the code literals a CommonMark parse finds in its quote. */
    async function run(input: { count: string; search?: string }) {
      const result = await runToolContract(countValuesTool, { endpoint: 'drug/label', ...input });
      const notice = String((result.structuredContent as { notice?: string }).notice);
      const trailer = textOf(result.content, result.content.length - 1);
      const html = renderCommonMark(trailer.slice(trailer.indexOf('\n> ')));
      return { notice, html, literals: codeLiteralsIn(html) };
    }

    it('quotes the field and the search when nothing matched', async () => {
      mockQuery.mockResolvedValue(EMPTY);
      const search = 'openfda.brand_name:*cillin*zzz*';
      const { notice, html, literals } = await run({ count: COUNT, search });

      expect(notice).toContain(
        `\`${COUNT}\` is countable on drug/label, but nothing matched search: \`${search}\`. Broaden`,
      );
      expect(literals).toEqual([COUNT, search]);
      expect(html).not.toMatch(/<em>/);
    });

    it('quotes only the field when an unscoped count is empty', async () => {
      mockQuery.mockResolvedValue(EMPTY);
      const { notice, literals } = await run({ count: COUNT });

      expect(notice).toContain(`\`${COUNT}\` is countable on drug/label, but nothing matched. `);
      expect(literals).toEqual([COUNT]);
    });

    it('quotes the field and the search when the matched records carry no value', async () => {
      mockQuery.mockResolvedValue({ ...EMPTY, meta: { ...EMPTY.meta, nothingToCount: true } });
      const search = '_missing_:openfda.generic_name';
      const { notice, literals } = await run({ count: COUNT, search });

      expect(notice).toContain(`the records matching search: \`${search}\` carry no value`);
      expect(literals).toEqual([COUNT, search]);
    });

    // The search schema sends each line break as a space, so the notice quotes
    // the one-line search openFDA received.
    it('quotes a search holding a line break on one line, the break sent as a space', async () => {
      mockQuery.mockResolvedValue(EMPTY);
      const { notice, html, literals } = await run({
        count: COUNT,
        search: 'openfda.brand_name:"x"\nAND _exists_:openfda',
      });

      const sent = 'openfda.brand_name:"x" AND _exists_:openfda';
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: sent });
      expect(notice).toBe(
        '`openfda.brand_name.exact` is countable on drug/label, but nothing matched search: `openfda.brand_name:"x" AND _exists_:openfda`. Broaden or drop the search filter; call openfda_describe_fields for the endpoint field list.',
      );
      expect(literals).toEqual([COUNT, sent]);
      expect(html).not.toContain('<pre>');
    });
  });

  // #75 — the shared search input reads URL-form separators, and an empty tally
  // whose phrase holds a `+` says what that `+` meant.
  describe('shared search input', () => {
    it('sends URL-form + separators as spaces', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '' },
        results: [{ term: 'X', count: 1 }],
      });
      await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'serious',
        search: 'occurcountry:"US"+AND+serious:"1"',
      });
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({
        search: 'occurcountry:"US" AND serious:"1"',
      });
    });

    const PLUS_PHRASE = 'patient.reaction.reactionmeddrapt.exact:"INJECTION+SITE+PAIN"';

    it('appends the phrase + hint to a no-match notice on both surfaces', async () => {
      mockQuery.mockResolvedValue({ meta: { lastUpdated: '' }, results: [] });
      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'serious',
        search: PLUS_PHRASE,
      });
      const hint = phrasePlusHint(PLUS_PHRASE, 0) as string;
      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toMatch(/nothing matched search: .*\. Broaden/);
      expect(notice.endsWith(` ${hint}`)).toBe(true);
      expect(textOf(result.content, result.content.length - 1)).toContain(hint);
    });

    it('leaves the hint off when the matched records carry no value', async () => {
      mockQuery.mockResolvedValue({ meta: { lastUpdated: '', nothingToCount: true }, results: [] });
      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'serious',
        search: PLUS_PHRASE,
      });
      expect(String((result.structuredContent as { notice?: string }).notice)).not.toContain(
        'literal plus sign',
      );
    });
  });

  /**
   * #102 — `drug/shortages` reads an eight-digit date on its four date fields as
   * epoch milliseconds, so a calendar date on one is sent as `YYYY-MM-DD`. The
   * rewrite's forms are tabled at its seam (`search-dates.test.ts`); these
   * prove the wiring on this tool.
   */
  describe('shortage dates in search (#102)', () => {
    const TALLY = {
      meta: { lastUpdated: '2026-11-20' },
      results: [{ term: 'Current', count: 385 }],
    };
    const EMPTY = { meta: { lastUpdated: '2026-11-20' }, results: [] };

    it('sends a YYYYMMDD range on drug/shortages as YYYY-MM-DD', async () => {
      mockQuery.mockResolvedValue(TALLY);

      await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'status',
        search: 'initial_posting_date:[20260101 TO 20261231]',
      });

      expect(mockQuery.mock.calls[0]?.[0]).toBe('drug/shortages');
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({
        search: 'initial_posting_date:[2026-01-01 TO 2026-12-31]',
      });
    });

    it('normalizes a count-only endpoint filter in the request and miss notice (#143)', async () => {
      mockQuery.mockResolvedValue(EMPTY);
      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/covid19serology',
        count: 'date_performed',
        search: 'date_performed:01/02/2024+AND+a/b',
      });
      const sent = 'date_performed:"2024-01-02" AND "a/b"';
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: sent });
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(sent) });
      expect(textOf(result.content, result.content.length - 1)).toContain(sent);
    });

    it('uses the normalized search in a future-window recipe (#143)', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-11' },
        results: [
          { time: '20240120', count: 1 },
          { time: '62000401', count: 2 },
        ],
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-12-11T12:00:00Z'));
        const result = await runToolContract(countValuesTool, {
          endpoint: 'drug/event',
          count: 'receivedate',
          search: 'receivedate:1/20/2024 OR a/b',
          limit: 1,
          interval: 'year',
        });
        const recipe = '(receivedate:"2024-01-20" OR "a/b") AND receivedate:[20240101 TO 20261211]';
        expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(recipe) });
        expect(textOf(result.content, result.content.length - 1)).toContain(recipe);
      } finally {
        vi.useRealTimers();
      }
    });

    it('leaves a YYYYMMDD range on another endpoint as written', async () => {
      mockQuery.mockResolvedValue(TALLY);

      await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'serious',
        search: 'receivedate:[20260101 TO 20261231]',
      });

      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({
        search: 'receivedate:[20260101 TO 20261231]',
      });
    });

    it('quotes the search it sent in the no-match notice, on both surfaces', async () => {
      mockQuery.mockResolvedValue(EMPTY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'status',
        search: 'update_date:11/20/2026 AND generic_name:"zzz"',
      });

      const sent = 'update_date:"2026-11-20" AND generic_name:"zzz"';
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: sent });
      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toBe(
        `\`status\` is countable on drug/shortages, but nothing matched search: \`${sent}\`. Broaden or drop the search filter; call openfda_describe_fields for the endpoint field list.`,
      );
      expect(textOf(result.content, result.content.length - 1)).toContain(`> ${notice}`);
    });

    it.each([
      ['a value sent in its stored case', 'status:"current"', 'status:"Current"'],
      ['a value sent as written', 'generic_name:"carboplatin"', 'generic_name:"carboplatin"'],
    ])('echoes %s, on both surfaces (#156)', async (_what, search, sent) => {
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'dosage_form',
        search,
      });

      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: sent });
      expect(result.structuredContent).toMatchObject({ effectiveQuery: sent });
      expect(textOf(result.content, result.content.length - 1)).toContain(`Query: \`${sent}\``);
    });

    it.each([undefined, ''])('echoes no query for search %j (#156)', async (search) => {
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'dosage_form',
        ...(search !== undefined && { search }),
      });

      expect(result.structuredContent).not.toHaveProperty('effectiveQuery');
      expect(textOf(result.content, result.content.length - 1)).not.toContain('Query:');
    });

    describe('letter case on an empty tally (#156)', () => {
      const search = 'product_code:"lro"';
      const hint =
        '`product_code:"lro"` matches only in the letter case openFDA stores, which openfda_count_values shows.';
      const count = () =>
        runToolContract(countValuesTool, {
          endpoint: 'device/recall',
          count: 'recall_status',
          search,
        });

      it('names the value that matches only as stored, on both surfaces', async () => {
        mockQuery.mockResolvedValue(EMPTY);

        const result = await count();

        const { notice } = result.structuredContent as { notice?: string };
        expect(notice).toContain(hint);
        expect(textOf(result.content, result.content.length - 1)).toContain(`> ${notice}`);
      });

      it('says nothing when records matched and only the counted field is missing', async () => {
        mockQuery.mockResolvedValue({ ...EMPTY, meta: { ...EMPTY.meta, nothingToCount: true } });

        const result = await count();

        expect((result.structuredContent as { notice?: string }).notice).not.toContain(
          'letter case',
        );
      });
    });

    describe('words side by side on a field matched by its whole value (#187)', () => {
      const HINT =
        '`openfda.route.exact:(ORAL TOPICAL)` was matched as one value. For separate values, write `openfda.route.exact:(ORAL OR TOPICAL)`.';
      const count = async () => {
        const result = await runToolContract(countValuesTool, {
          endpoint: 'drug/label',
          count: 'openfda.product_type',
          search: 'openfda.route.exact:(oral topical)',
        });
        const { notice = '' } = result.structuredContent as { notice?: string };
        expect(textOf(result.content, result.content.length - 1)).toContain(`> ${notice}`);
        return notice;
      };

      it('says how they were read when nothing matched', async () => {
        mockQuery.mockResolvedValue(EMPTY);
        expect(await count()).toContain(HINT);
      });

      it('says nothing when records matched and only the counted field is missing', async () => {
        mockQuery.mockResolvedValue({ ...EMPTY, meta: { ...EMPTY.meta, nothingToCount: true } });
        expect(await count()).not.toContain('as one value');
      });
    });

    it('names a date-field group as sent when it matched nothing (#155)', async () => {
      mockQuery.mockResolvedValue(EMPTY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'status',
        search: 'update_date:(20261120 OR 2026-1)',
      });

      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toBe(
        '`status` is countable on drug/shortages, but nothing matched search: `update_date:("2026-11-20" OR [2026-01-01 TO 2026-01-31])`. Broaden or drop the search filter; call openfda_describe_fields for the endpoint field list.',
      );
      expect(textOf(result.content, result.content.length - 1)).toContain(`> ${notice}`);
    });

    // By year, 2025 held 10 reports, those of 1 January, where it has 18,646.
    it('counts by year over every day of the years a range names (#155)', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-11' },
        results: [
          { time: '20240105', count: 2 },
          { time: '20251231', count: 3 },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'receivedate',
        interval: 'year',
        search: 'patient.drug.medicinalproduct:"ozempic" AND receivedate:[2024 TO 2025]',
      });

      const sent = 'patient.drug.medicinalproduct:"ozempic" AND receivedate:[20240101 TO 20251231]';
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: sent });
      expect(result.structuredContent).toMatchObject({
        results: [
          { term: '2024', count: 2 },
          { term: '2025', count: 3 },
        ],
      });
    });

    it('fails on a date that does not exist, on both surfaces, before any request (#155)', async () => {
      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'receivedate',
        search: 'receivedate:[20241301 TO *]',
      });

      const message =
        'receivedate holds "20241301", which is not a date: there is no month 13. To fix it, write a day as YYYYMMDD or a whole month as YYYYMM.';
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { message, data: { reason: 'malformed_search' } },
      });
      expect(textOf(result.content, 0)).toContain(message);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    // The guard reads the caller's search, so a position it names counts the caller's characters.
    it('names a refused character at its position in the search as written', async () => {
      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'status',
        search: 'update_date:20261120 AND generic_name:a;b',
      });

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { message: string; data?: unknown } })
        .error;
      expect(error.data).toMatchObject({ reason: 'malformed_search' });
      expect(error.message).toContain('Search query holds ";" at position 40,');
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  /**
   * #100 — openFDA tests each clause against the whole record, so a count whose
   * AND-ed clauses fall under one array of objects tallies records where
   * different entries met them. The detector and its SQL are tabled at their
   * seam (`search-clauses.test.ts`); these prove the wiring on this tool.
   */
  describe('clauses one array entry must meet together (#100)', () => {
    const TALLY = { meta: { lastUpdated: '2026-11-20' }, results: [{ term: 'PFIZER', count: 3 }] };
    const EMPTY = { meta: { lastUpdated: '2026-11-20' }, results: [] };
    const TABLE =
      '**1 term** (total occurrences: 3) | Data updated: 2026-11-20\n\n| # | Term | Count |\n|---|------|-------|\n| 1 | PFIZER | 3 |';
    const NESTED =
      'submissions.submission_type:"ORIG" AND submissions.application_docs.type:"Label"';
    const NESTED_NOTICE = `Each clause is tested against the whole record, so the clauses on \`submissions.submission_type\` and \`submissions.application_docs.type\` can be met by different \`submissions\` entries. For one entry meeting them together, stage this search with openfda_search_drug_approvals (stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.submissions, '["json"]')) AS s) WHERE s->>'submission_type' ILIKE '%ORIG%' AND EXISTS (SELECT 1 FROM (SELECT unnest(from_json(s->'application_docs', '["json"]')) AS a) WHERE a->>'type' ILIKE '%Label%'))\`.`;

    const texts = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
    const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.structuredContent as { notice?: string }).notice;

    afterEach(() => {
      vi.mocked(getCanvas).mockReset();
    });

    it('names the drug/drugsfda search tool for a nested submissions.application_docs pair, on both surfaces', async () => {
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/drugsfda',
        count: 'sponsor_name',
        search: NESTED,
      });

      expect(result.structuredContent).toEqual({
        ...TALLY,
        termCount: 1,
        effectiveQuery: NESTED,
        notice: NESTED_NOTICE,
      });
      expect(texts(result)).toEqual([
        TABLE,
        `\n\n**termCount:** 1\nQuery: \`${NESTED}\`\n> ${NESTED_NOTICE}`,
      ]);
    });

    it.each([
      [
        'drug/ndc',
        'active_ingredients.name:"ASPIRIN" AND active_ingredients.strength:"81"',
        `Each clause is tested against the whole record, so the clauses on \`active_ingredients.name\` and \`active_ingredients.strength\` can be met by different \`active_ingredients\` entries. For one entry meeting them together, stage this search with openfda_lookup_ndc (stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.active_ingredients, '["json"]')) AS a) WHERE a->>'name' ILIKE '%ASPIRIN%' AND a->>'strength' ILIKE '%81%')\`.`,
      ],
      [
        'drug/event',
        'patient.drug.medicinalproduct:"aspirin" AND patient.drug.drugcharacterization:"1"',
        `Each clause is tested against the whole record, so the clauses on \`patient.drug.medicinalproduct\` and \`patient.drug.drugcharacterization\` can be met by different \`patient.drug\` entries. For one entry meeting them together, stage this search with openfda_search_adverse_events (category: "drug", stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(json_extract(t.patient, '$.drug'), '["json"]')) AS d) WHERE d->>'medicinalproduct' ILIKE '%aspirin%' AND d->>'drugcharacterization' ILIKE '%1%')\`.`,
      ],
      [
        'drug/orangebook',
        'patents.patent_number:"1" AND patents.drug_substance_flag:"true"',
        `Each clause is tested against the whole record, so the clauses on \`patents.patent_number\` and \`patents.drug_substance_flag\` can be met by different \`patents\` entries. For one entry meeting them together, stage this search with openfda_search_drug_approvals (dataset: "orangebook", stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.patents, '["json"]')) AS p) WHERE p->>'patent_number' ILIKE '%1%' AND p->>'drug_substance_flag' ILIKE '%true%')\`.`,
      ],
      [
        'animalandveterinary/event',
        'drug.route:"Oral" AND drug.dosage_form:"Tablet"',
        `Each clause is tested against the whole record, so the clauses on \`drug.route\` and \`drug.dosage_form\` can be met by different \`drug\` entries. For one entry meeting them together, stage this search with openfda_search_animal_events (stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.drug, '["json"]')) AS d) WHERE d->>'route' ILIKE '%Oral%' AND d->>'dosage_form' ILIKE '%Tablet%')\`.`,
      ],
      [
        'drug/drugsfda',
        'submissions.submission_type:"ORIG" AND submissions.submission_status_date:[20230101 TO *]',
        `Each clause is tested against the whole record, so the clauses on \`submissions.submission_type\` and \`submissions.submission_status_date\` can be met by different \`submissions\` entries. For one entry meeting them together, stage this search with openfda_search_drug_approvals (stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.submissions, '["json"]')) AS s) WHERE s->>'submission_type' ILIKE '%ORIG%' AND rpad(replace(s->>'submission_status_date', '-', ''), 8, '01') >= '20230101')\`.`,
      ],
      // The condition states no regular expression, so the notice names the clause it leaves out (#169).
      [
        'drug/drugsfda',
        'submissions.submission_type:"ORIG" AND submissions.submission_status:/A.*/',
        `Each clause is tested against the whole record, so the clauses on \`submissions.submission_type\` and \`submissions.submission_status\` can be met by different \`submissions\` entries. For one entry meeting them together, stage this search with openfda_search_drug_approvals (stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.submissions, '["json"]')) AS s) WHERE s->>'submission_type' ILIKE '%ORIG%')\`. That condition leaves out \`submissions.submission_status:/A.*/\`, which it cannot state, so compare it separately.`,
      ],
    ] as const)('names the %s search tool, on both surfaces', async (endpoint, search, notice) => {
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, { endpoint, count: 'serious', search });

      expect(result.structuredContent).toEqual({
        ...TALLY,
        termCount: 1,
        effectiveQuery: search,
        notice,
      });
      expect(texts(result)).toEqual([
        TABLE,
        `\n\n**termCount:** 1\nQuery: \`${search}\`\n> ${notice}`,
      ]);
    });

    // An Orange Book record holds one product, so a pair ties only on the ingredients under it.
    it('names the ingredient array under the one Orange Book product, on both surfaces', async () => {
      mockQuery.mockResolvedValue(TALLY);

      const search =
        'products.active_ingredients.name:"AMLODIPINE BESYLATE" AND products.active_ingredients.strength:"10MG"';
      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/orangebook',
        count: 'serious',
        search,
      });

      const notice = `Each clause is tested against the whole record, so the clauses on \`products.active_ingredients.name\` and \`products.active_ingredients.strength\` can be met by different \`products.active_ingredients\` entries. For one entry meeting them together, stage this search with openfda_search_drug_approvals (dataset: "orangebook", stage: true) and query the staged table, aliased t, in openfda_dataframe_query: \`WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(t.products, '["json"]')) AS p) WHERE EXISTS (SELECT 1 FROM (SELECT unnest(from_json(p->'active_ingredients', '["json"]')) AS a) WHERE a->>'name' ILIKE '%AMLODIPINE%BESYLATE%' AND a->>'strength' ILIKE '%10MG%'))\`.`;
      expect(result.structuredContent).toEqual({
        ...TALLY,
        termCount: 1,
        effectiveQuery: search,
        notice,
      });
      expect(texts(result)).toEqual([
        TABLE,
        `\n\n**termCount:** 1\nQuery: \`${search}\`\n> ${notice}`,
      ]);
    });

    it('joins the notice after the truncation guidance', async () => {
      mockQuery.mockResolvedValue({
        ...TALLY,
        results: [...TALLY.results, { term: 'MERCK', count: 2 }],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/drugsfda',
        count: 'sponsor_name',
        search: NESTED,
        limit: 1,
      });

      const notice = `Showing the top 1 term by count; more distinct values exist. Raise limit (max 1000) or narrow with search. ${NESTED_NOTICE}`;
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 1, notice });
      expect(texts(result).at(-1)).toContain(`> ${notice}`);
    });

    it('joins the notice after the limit clamp on a complete list', async () => {
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/drugsfda',
        count: 'sponsor_name',
        search: NESTED,
        limit: 5_000,
      });

      const notice = String(noticeOf(result));
      expect(notice).toMatch(/^\S.*5000.*1000.*\. Each clause is tested/s);
      expect(notice.endsWith(NESTED_NOTICE)).toBe(true);
      expect(notice.match(/Each clause is tested/g)).toHaveLength(1);
      expect(texts(result).at(-1)).toContain(`> ${notice}`);
    });

    it.each([
      ['matched nothing', EMPTY],
      [
        'matched records with no value for the field',
        { ...EMPTY, meta: { ...EMPTY.meta, nothingToCount: true } },
      ],
    ])('says nothing about entries when the search %s', async (_case, response) => {
      mockQuery.mockResolvedValue(response);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/drugsfda',
        count: 'sponsor_name',
        search: NESTED,
      });

      expect(result.structuredContent).toMatchObject({ results: [], termCount: 0 });
      expect(String(noticeOf(result))).toContain(
        '`sponsor_name` is countable on drug/drugsfda, but ',
      );
      expect(String(noticeOf(result))).not.toContain('Each clause is tested');
    });

    // A count with no conjoined pair under one array adds only the query it sent.
    it.each([
      [
        'drug/drugsfda',
        'clauses joined by OR',
        'submissions.submission_type:"ORIG" OR submissions.review_priority:"PRIORITY"',
      ],
      [
        'drug/drugsfda',
        'an array clause beside a top-level field',
        'submissions.submission_type:"ORIG" AND sponsor_name:"PFIZER"',
      ],
      [
        'drug/label',
        'an endpoint outside the array table',
        'openfda.brand_name:"X" AND openfda.generic_name:"Y"',
      ],
      [
        'drug/orangebook',
        'two fields of the one product an Orange Book record holds',
        'products.application_number:"210274" AND products.application_type:"N"',
      ],
    ] as const)('returns %s with %s and no notice', async (endpoint, _case, search) => {
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, {
        endpoint,
        count: 'sponsor_name',
        search,
      });

      expect(result.structuredContent).toEqual({ ...TALLY, termCount: 1, effectiveQuery: search });
      expect(texts(result)).toEqual([TABLE, `\n\n**termCount:** 1\nQuery: \`${search}\``]);
    });

    // drug/shortages lists no array of objects, so its date rewrite runs with no notice beside it.
    it('rewrites shortage dates and adds no notice, drug/shortages listing no array', async () => {
      expect(OBJECT_ARRAY_PATHS['drug/shortages']).toBeUndefined();
      mockQuery.mockResolvedValue(TALLY);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/shortages',
        count: 'status',
        search: 'initial_posting_date:[20260101 TO 20261231] AND update_date:20261120',
      });

      const sent = 'initial_posting_date:[2026-01-01 TO 2026-12-31] AND update_date:"2026-11-20"';
      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: sent });
      expect(result.structuredContent).toEqual({ ...TALLY, termCount: 1, effectiveQuery: sent });
      expect(texts(result)).toEqual([TABLE, `\n\n**termCount:** 1\nQuery: \`${sent}\``]);
    });

    /**
     * The route the notice gives works: the tool it names, called with the
     * selector the notice names, stages the counted endpoint into a table
     * holding the column its SQL reads, for every top array of every endpoint
     * the array table lists.
     */
    describe('the search tool it names stages the array as a column', () => {
      /** Endpoint, the tool the notice names, the selector input it names, and that selector as the notice writes it. */
      const STAGERS = [
        ['drug/drugsfda', searchDrugApprovalsTool, {}, ''],
        ['drug/event', searchAdverseEventsTool, { category: 'drug' }, 'category: "drug", '],
        ['device/event', searchAdverseEventsTool, { category: 'device' }, 'category: "device", '],
        ['food/event', searchAdverseEventsTool, { category: 'food' }, 'category: "food", '],
        ['animalandveterinary/event', searchAnimalEventsTool, {}, ''],
        ['drug/ndc', lookupNdcTool, {}, ''],
        [
          'drug/orangebook',
          searchDrugApprovalsTool,
          { dataset: 'orangebook' },
          'dataset: "orangebook", ',
        ],
        [
          'cosmetic/event',
          searchAdverseEventsTool,
          { category: 'cosmetic' },
          'category: "cosmetic", ',
        ],
        ['device/udi', searchDeviceClearancesTool, { pathway: 'udi' }, 'pathway: "udi", '],
      ] as const;
      /**
       * Where a top array holds one entry per record, the array under it whose
       * entries a pair can split: an Orange Book record holds one product.
       */
      const PAIRED_UNDER = new Map([['drug/orangebook products', 'products.active_ingredients']]);
      /** Each endpoint's listed arrays with no listed array above them. */
      const cases = STAGERS.flatMap(([endpoint, stager, selector, written]) => {
        const paths = OBJECT_ARRAY_PATHS[endpoint] ?? [];
        return paths
          .filter((path) => !paths.some((outer) => path.startsWith(`${outer}.`)))
          .map((array) => [endpoint, array, stager, selector, written] as const);
      });

      /** A canvas that drains what it is given and records the schema each table was registered with. */
      const stageOnto = () => {
        const schemas: { name: string }[][] = [];
        const instance = {
          canvasId: 'cv_count',
          isNew: true,
          registerTable: vi.fn(
            async (
              name: string,
              rows: AsyncIterable<unknown>,
              options: { schema: { name: string }[] },
            ) => {
              schemas.push(options.schema);
              let rowCount = 0;
              for await (const _row of rows) rowCount++;
              return { tableName: name, rowCount, columns: [] };
            },
          ),
          drop: vi.fn(),
        };
        vi.mocked(getCanvas).mockReturnValue({
          acquire: vi.fn().mockResolvedValue(instance),
        } as never);
        return schemas;
      };

      it('walks every openFDA endpoint of the array table, twenty-three top arrays', () => {
        expect(STAGERS.map(([endpoint]) => endpoint)).toEqual(
          Object.keys(OBJECT_ARRAY_PATHS).filter((endpoint) => !isFileEndpoint(endpoint)),
        );
        expect(cases.map(([endpoint, array]) => `${endpoint} ${array}`)).toEqual([
          'drug/drugsfda submissions',
          'drug/drugsfda products',
          'drug/event patient.drug',
          'drug/event patient.reaction',
          'device/event device',
          'device/event patient',
          'device/event mdr_text',
          'food/event products',
          'animalandveterinary/event drug',
          'animalandveterinary/event reaction',
          'animalandveterinary/event outcome',
          'drug/ndc active_ingredients',
          'drug/ndc packaging',
          'drug/orangebook products',
          'drug/orangebook patents',
          'drug/orangebook exclusivity',
          'cosmetic/event products',
          'device/udi identifiers',
          'device/udi product_codes',
          'device/udi premarket_submissions',
          'device/udi device_sizes',
          'device/udi storage',
          'device/udi customer_contacts',
        ]);
      });

      it.each(cases)('%s %s', async (endpoint, array, stager, selector, written) => {
        const paired = PAIRED_UNDER.get(`${endpoint} ${array}`) ?? array;
        const search = `${paired}.alpha:"x" AND ${paired}.beta:"y"`;
        mockQuery.mockResolvedValue(TALLY);
        const count = await runToolContract(countValuesTool, {
          endpoint,
          count: 'serious',
          search,
        });
        const notice = String(noticeOf(count));
        expect(notice).toContain(`different \`${paired}\` entries`);
        expect(notice).toContain(`stage this search with ${stager.name} (${written}stage: true)`);
        // An array under a plain object (`patient.drug`) is read out of its object column.
        const [column, ...rest] = array.split('.');
        expect(notice).toContain(
          rest.length > 0
            ? `unnest(from_json(json_extract(t.${column}, '$.${rest.join('.')}'), '["json"]'))`
            : `unnest(from_json(t.${array}, '["json"]'))`,
        );

        const schemas = stageOnto();
        mockQuery.mockReset();
        mockQuery.mockResolvedValue({
          meta: { total: 1, skip: 0, limit: 1, lastUpdated: '2026-11-20' },
          results: [{}],
        });
        const staged = await runToolContract(stager, {
          ...selector,
          search,
          stage: true,
          limit: 1,
        });

        expect(staged.isError).toBeFalsy();
        expect(new Set(mockQuery.mock.calls.map((call) => call[0]))).toEqual(new Set([endpoint]));
        expect(schemas[0]?.map((c) => c.name)).toContain(column);
      });
    });
  });

  // #119 — per-record primary identifier notices on non-empty tallies.
  describe('per-record primary identifier notices (#119)', () => {
    const ONE_ROW = { meta: { lastUpdated: '2026-12-06' }, results: [{ term: 'ID-1', count: 1 }] };
    const EMPTY = { meta: { lastUpdated: '2026-12-06' }, results: [] };

    it.each([
      ['drug/event', 'safetyreportid.exact', 'openfda_search_adverse_events', 'category: "drug"'],
      ['drug/label', 'set_id', 'openfda_get_drug_label', '_exists_:set_id'],
      ['drug/enforcement', 'recall_number.exact', 'openfda_search_recalls', 'category: "drug"'],
      ['drug/drugsfda', 'application_number', 'openfda_search_drug_approvals', 'limit: 1'],
      ['food/enforcement', 'recall_number.exact', 'openfda_search_recalls', 'category: "food"'],
      ['cosmetic/event', 'report_number', 'openfda_search_adverse_events', 'category: "cosmetic"'],
      [
        'device/event',
        'mdr_report_key.exact',
        'openfda_search_adverse_events',
        'category: "device"',
      ],
      ['device/510k', 'k_number.exact', 'openfda_search_device_clearances', 'pathway: "510k"'],
      [
        'device/recall',
        'product_res_number.exact',
        'openfda_search_recalls',
        'category: "device", endpoint: "recall"',
      ],
      ['device/enforcement', 'recall_number.exact', 'openfda_search_recalls', 'category: "device"'],
      [
        'animalandveterinary/event',
        'unique_aer_id_number',
        'openfda_search_animal_events',
        'limit: 1',
      ],
      ['tobacco/problem', 'report_id', 'openfda_search_tobacco_reports', 'limit: 1'],
      ['other/nsde', 'package_ndc11', 'openfda_lookup_ndc', '_exists_:package_ndc11'],
    ] as const)(
      'emits guidance naming %s %s -> %s on both surfaces without CommonMark corruption',
      async (endpoint, count, expectedTool, expectedFragment) => {
        mockQuery.mockResolvedValue(ONE_ROW);

        const result = await runToolContract(countValuesTool, { endpoint, count });
        const structured = result.structuredContent as { notice?: string };
        expect(structured.notice).toContain(expectedTool);
        expect(structured.notice).toContain(expectedFragment);
        expect(structured.notice).toContain('meta.total');

        const trailer = textOf(result.content, result.content.length - 1);
        expect(trailer).toContain(expectedTool);
        expect(trailer).toContain('meta.total');
        // `_exists_:<field>` must stay a code span, never `<em>exists</em>`.
        const html = renderCommonMark(trailer);
        expect(html).not.toContain('<em>');
      },
    );

    it('emits per-record guidance on other/substance unii without naming a search tool', async () => {
      mockQuery.mockResolvedValue(ONE_ROW);

      const result = await runToolContract(countValuesTool, {
        endpoint: 'other/substance',
        count: 'unii',
      });

      const notice = String((result.structuredContent as { notice?: string }).notice);
      expect(notice).toMatch(/identifies individual other\/substance records/i);
      expect(notice).not.toMatch(/openfda_(search|get|lookup)/);
      expect(textOf(result.content, result.content.length - 1)).toContain(notice);
    });

    it('omits per-record ID guidance on empty tallies (no matches and nothingToCount)', async () => {
      for (const response of [EMPTY, { ...EMPTY, meta: { ...EMPTY.meta, nothingToCount: true } }]) {
        mockQuery.mockResolvedValue(response);
        const result = await runToolContract(countValuesTool, {
          endpoint: 'drug/event',
          count: 'safetyreportid.exact',
          search: 'patient.drug.medicinalproduct:"zzz"',
        });
        const notice = String((result.structuredContent as { notice?: string }).notice);
        expect(notice).not.toContain('meta.total');
        expect(notice).not.toContain('identifies individual');
      }
    });

    it('joins per-record ID guidance with truncation, clamp, unreadable-row, and array-tie notices', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-06' },
        results: [
          { term: '10004506', count: 1 },
          { term: '10012287', count: 1 },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'safetyreportid.exact',
        search: 'patient.drug.medicinalproduct:"aspirin" AND patient.drug.drugcharacterization:"1"',
        limit: 1,
      });

      const structured = result.structuredContent as { truncated?: boolean; notice?: string };
      expect(structured.truncated).toBe(true);
      expect(structured.notice).toContain('Showing the top 1 term by count');
      expect(structured.notice).toContain(
        'openfda_search_adverse_events (category: "drug", limit: 1)',
      );
      expect(structured.notice).toContain('meta.total');
      expect(structured.notice).toContain('Each clause is tested against the whole record');
      expect(textOf(result.content, result.content.length - 1)).toContain(structured.notice ?? '');
    });
  });

  // #122 — optional interval rollup on date fields.
  describe('interval date-bucket rollup (#122)', () => {
    it('declares interval_requires_date_field as a handler-thrown ValidationError', () => {
      const entry = countValuesTool.errors?.find(
        (e) => e.reason === 'interval_requires_date_field',
      );
      expect(entry).toBeDefined();
      expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(entry).not.toHaveProperty('thrownBy');
      expect(entry?.recovery.split(/\s+/).length).toBeGreaterThanOrEqual(5);
    });

    it('rejects invalid interval values before calling upstream', async () => {
      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
        interval: 'week' as never,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: { code: -32602 } });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each([
      [
        'year',
        [
          { term: '2023', count: 12 },
          { term: '2024', count: 40 },
        ],
      ],
      [
        'quarter',
        [
          { term: '2023Q4', count: 12 },
          { term: '2024Q1', count: 15 },
          { term: '2024Q2', count: 25 },
        ],
      ],
      [
        'month',
        [
          { term: '2023-12', count: 12 },
          { term: '2024-01', count: 10 },
          { term: '2024-02', count: 0 },
          { term: '2024-03', count: 5 },
          { term: '2024-04', count: 25 },
        ],
      ],
    ] as const)(
      'rolls daily buckets up by %s in ascending order on both surfaces',
      async (interval, expected) => {
        mockQuery.mockResolvedValue({
          meta: { lastUpdated: '2026-11-25' },
          results: [
            { time: '20240402', count: 25 },
            { time: '20231215', count: 7 },
            { time: '20231220', count: 5 },
            { time: '20240105', count: 4 },
            { time: '20240128', count: 6 },
            { time: '20240331', count: 5 },
          ],
        });

        const result = await runToolContract(countValuesTool, {
          endpoint: 'device/event',
          count: 'date_received',
          interval,
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          meta: { lastUpdated: '2026-11-25' },
          results: expected,
          interval,
          termCount: expected.length,
        });

        const body = textOf(result.content, 0);
        expect(body).toContain(`| Interval: ${interval} | Data updated: 2026-11-25`);
        for (const [idx, row] of expected.entries()) {
          expect(body).toContain(`| ${idx + 1} | ${row.term} | ${row.count} |`);
        }
      },
    );

    it('rejects uncataloged non-date term responses with interval_requires_date_field', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-11-25' },
        results: [
          { term: '1', count: 500 },
          { term: '2', count: 300 },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'uncataloged_term_field',
        interval: 'year',
      });

      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as {
          error: {
            code: number;
            message: string;
            data?: { reason?: string; recovery?: { hint?: string } };
          };
        }
      ).error;
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('interval_requires_date_field');
      expect(error.data?.recovery?.hint).toMatch(/Omit interval/i);
      expect(textOf(result.content, 0)).toContain('interval_requires_date_field');
    });

    it.each([
      ['drug/event', 'serious'],
      ['drug/event', 'patient.reaction.reactionmeddrapt'],
      ['drug/event', 'patient.reaction.reactionmeddrapt.exact'],
      ['cosmetic/event', 'event_date'],
    ] as const)(
      'rejects cataloged non-date field %s %s before querying openFDA',
      async (endpoint, count) => {
        const result = await runToolContract(countValuesTool, {
          endpoint,
          count,
          search: 'x:"zzz"',
          interval: 'month',
        });

        expect(mockQuery).not.toHaveBeenCalled();
        expect(result.isError).toBe(true);
        const error = (
          result.structuredContent as { error: { code: number; data?: { reason?: string } } }
        ).error;
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data?.reason).toBe('interval_requires_date_field');
      },
    );

    it.each([
      ['device/event', 'date_received'],
      ['drug/event', 'uncataloged_date_field'],
    ] as const)(
      'returns an empty tally echoing interval on empty responses for %s %s',
      async (endpoint, count) => {
        mockQuery.mockResolvedValue({ meta: { lastUpdated: '2026-11-25' }, results: [] });

        const result = await runToolContract(countValuesTool, {
          endpoint,
          count,
          search: 'x:"zzz"',
          interval: 'quarter',
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          results: [],
          interval: 'quarter',
          termCount: 0,
        });
        expect(textOf(result.content, 0)).toBe(
          '**0 terms** (total occurrences: 0) | Interval: quarter | Data updated: 2026-11-25\n\nNo count results.',
        );
      },
    );

    it('excludes malformed time and non-numeric count rows and discloses them', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-11-25' },
        results: [
          { time: '20240115', count: 10 },
          { time: '20241301', count: 99 },
          { time: '20240010', count: 88 },
          { time: '20240100', count: 77 },
          { time: '20240132', count: 66 },
          { time: '2024-01-15', count: 55 },
          { time: 'notadate', count: 44 },
          { time: '20240120' },
          { time: '20240125', count: Number.NaN },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
        interval: 'month',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        results: { term: string; count: number }[];
        interval?: string;
        notice?: string;
      };
      expect(structured.results).toEqual([{ term: '2024-01', count: 10 }]);
      expect(structured.interval).toBe('month');
      expect(structured.notice).toMatch(/8 count rows/);
      expect(structured.notice).toMatch(/left out of the tally/i);
      expect(textOf(result.content, result.content.length - 1)).toContain('8 count rows');
    });

    it('omits interval from output and keeps format() unchanged when interval is omitted', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-11-25' },
        results: [{ time: '20240115', count: 10 }],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
      });

      expect(result.structuredContent).not.toHaveProperty('interval');
      expect(textOf(result.content, 0)).not.toContain('Interval:');
    });
  });

  // #150 — partial interval period disclosure.
  describe('partial interval period notice (#150)', () => {
    it('flags the returned period containing meta.lastUpdated when it ends after that date', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-09' },
        results: [
          { time: '20250601', count: 43422 },
          { time: '20260601', count: 32025 },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
        search: 'device.brand_name:"DreamStation"',
        interval: 'year',
      });

      const expected =
        'The newest 2026 record counted is dated 2026-06-01 (dataset updated 2026-12-09), so its count is partial.';
      expect((result.structuredContent as { notice?: string }).notice).toBe(expected);
      expect(textOf(result.content, result.content.length - 1)).toContain(expected);
    });

    it('emits no partial notice when the newest returned period ends before meta.lastUpdated', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-10-28' },
        results: [
          { time: '20260115', count: 10 },
          { time: '20260820', count: 20 },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'receivedate',
        interval: 'quarter',
      });

      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it('emits no partial notice when meta.lastUpdated is the exact last day of the period', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-31' },
        results: [{ time: '20260601', count: 15 }],
      });
      const yearRes = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
        interval: 'year',
      });
      expect((yearRes.structuredContent as { notice?: string }).notice).toBeUndefined();

      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2024-02-29' },
        results: [{ time: '20240210', count: 5 }],
      });
      const leapRes = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
        interval: 'month',
      });
      expect((leapRes.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it('flags only the update-date period in a window running past today (#141) and keeps the future note', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-09' },
        results: [
          { time: '20250601', count: 10 },
          { time: '20260601', count: 20 },
          { time: '20270601', count: 1 },
        ],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'receivedate',
        interval: 'year',
        limit: 2,
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('Showing the most recent 2 years of the 3 years counted.');
      expect(notice).toContain(
        'The newest 2026 record counted is dated 2026-06-01 (dataset updated 2026-12-09), so its count is partial.',
      );
      expect(notice).toContain('The newest period with records, 2027, is after today');
      expect(notice.match(/so its count is partial/g)).toHaveLength(1);
    });

    /**
     * #159 — the date is the newest this call counted in the flagged period, on
     * or before the update date (UTC today, 2026-12-11 here, when that is
     * unknown). A flagged period with none keeps the update-date sentence.
     */
    describe('the newest date counted (#159)', () => {
      beforeEach(() => {
        vi.useFakeTimers({ now: new Date('2026-12-11T12:00:00Z'), toFake: ['Date'] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      const noticeFor = async (
        lastUpdated: string,
        days: readonly string[],
        input: { interval: 'month' | 'quarter' | 'year'; limit?: number; search?: string },
      ) => {
        mockQuery.mockResolvedValue({
          meta: { lastUpdated },
          results: days.map((time) => ({ time, count: 2 })),
        });
        const result = await runToolContract(countValuesTool, {
          endpoint: 'animalandveterinary/event',
          count: 'original_receive_date',
          ...input,
        });
        expect(result.isError).toBeFalsy();
        const { notice } = result.structuredContent as { notice?: string };
        if (notice) expect(textOf(result.content, result.content.length - 1)).toContain(notice);
        return notice;
      };
      const dated = (period: string, newest: string, updated: string) =>
        `The newest ${period} record counted is dated ${newest} (${updated}), so its count is partial.`;

      it.each([
        [
          'months before the update date',
          '2026-10-05',
          ['20250601', '20260102', '20260626'],
          'year',
          dated('2026', '2026-06-26', 'dataset updated 2026-10-05'),
        ],
        [
          'days before it',
          '2026-12-09',
          ['20261201', '20261204'],
          'month',
          dated('2026-12', '2026-12-04', 'dataset updated 2026-12-09'),
        ],
        [
          'on it',
          '2026-12-09',
          ['20261001', '20261209'],
          'quarter',
          dated('2026Q4', '2026-12-09', 'dataset updated 2026-12-09'),
        ],
        [
          'before it, with future-dated records later in the period',
          '2026-10-05',
          ['20260626', '20261006', '20261230'],
          'year',
          dated('2026', '2026-06-26', 'dataset updated 2026-10-05'),
        ],
        [
          'before it, sent out of date order beside an invalid date',
          '2026-10-05',
          ['20260626', '20260301', '20260931'],
          'year',
          `${dated('2026', '2026-06-26', 'dataset updated 2026-10-05')} openFDA returned 1 count row with an invalid date or no numeric count; it is left out of the tally.`,
        ],
        [
          'on or before today, the update date unknown',
          'unknown',
          ['20260626', '20261215'],
          'year',
          dated('2026', '2026-06-26', 'dataset update date unknown'),
        ],
      ] as const)('names a date %s', async (_case, lastUpdated, days, interval, expected) => {
        expect(await noticeFor(lastUpdated, days, { interval })).toBe(expected);
      });

      it.each([
        [
          'an empty period between counted ones',
          '2026-10-05',
          ['20250601', '20270101'],
          '2026 holds records only through the 2026-10-05 update, so its count is partial.',
        ],
        [
          'only records dated after the update',
          '2026-10-05',
          ['20250601', '20261120'],
          '2026 holds records only through the 2026-10-05 update, so its count is partial.',
        ],
        [
          'only records dated after today, the update date unknown',
          '',
          ['20250601', '20261215'],
          '2026 holds records only through 2026-12-11 (dataset update date unknown), so its count is partial.',
        ],
      ] as const)(
        'keeps the update-date sentence on %s',
        async (_case, updated, days, expected) => {
          expect(await noticeFor(updated, days, { interval: 'year' })).toBe(expected);
        },
      );

      it('flags nothing when limit drops the period holding the update date', async () => {
        const notice = await noticeFor('2026-10-05', ['20260626', '20270601'], {
          interval: 'year',
          limit: 1,
        });
        expect(notice).toContain('Showing the most recent 1 year of the 2 years counted.');
        expect(notice).not.toContain('so its count is partial');
      });

      it('joins the sentence after a blank-search notice', async () => {
        expect(await noticeFor('unknown', ['20260101'], { interval: 'year', search: '' })).toBe(
          `Empty search "" was treated as omitted, so this tally counts across every record in the endpoint. ${dated('2026', '2026-01-01', 'dataset update date unknown')}`,
        );
      });

      it('says on interval that a partial period comes with its newest date', () => {
        expect(countValuesTool.input.shape.interval.description).toContain(
          'flags a partial period with the newest date counted in it',
        );
      });
    });

    it('is unchanged when interval is omitted', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-12-09' },
        results: [{ time: '20260601', count: 5 }],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/event',
        count: 'date_received',
      });

      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    });
  });

  // #148 — empty optional search string treated as unset with a caller-visible notice.
  describe('empty optional search (#148)', () => {
    it('treats search: "" as unfiltered and surfaces a notice', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-11-25' },
        results: [{ term: 'ASPIRIN', count: 5 }],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'patient.drug.medicinalproduct.exact',
        search: '',
      });

      expect(mockQuery.mock.calls[0]?.[1]).toMatchObject({ search: undefined });
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain(
        'Empty search "" was treated as omitted, so this tally counts across every record in the endpoint.',
      );
      expect(textOf(result.content, result.content.length - 1)).toContain(
        'Empty search "" was treated as omitted, so this tally counts across every record in the endpoint.',
      );
    });

    it('does not emit a blank-search notice when search is omitted', async () => {
      mockQuery.mockResolvedValue({
        meta: { lastUpdated: '2026-11-25' },
        results: [{ term: 'ASPIRIN', count: 5 }],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'patient.drug.medicinalproduct.exact',
      });

      expect((result.structuredContent as { notice?: string }).notice ?? '').not.toContain(
        'search was empty',
      );
    });
  });

  // #151 — automatic wrong_form count rewrite surfaces a notice on both surfaces and keeps #119 guidance.
  describe('automatic wrong_form count rewrite (#151)', () => {
    it('surfaces the count rewrite notice on bare-to-exact and exact-to-bare rewrites', async () => {
      mockQuery.mockResolvedValueOnce({
        meta: { lastUpdated: '2026-12-01' },
        results: [{ term: 'MEDTRONIC', count: 120 }],
        rewrittenCount: { from: 'applicant', to: 'applicant.exact' },
      });

      const bareResult = await runToolContract(countValuesTool, {
        endpoint: 'device/510k',
        count: 'applicant',
      });
      const bareNotice = (bareResult.structuredContent as { notice?: string }).notice;
      expect(bareNotice).toContain(
        'Counted "applicant.exact": openFDA aggregates this field only in that form.',
      );
      expect(textOf(bareResult.content, bareResult.content.length - 1)).toContain(
        'Counted "applicant.exact": openFDA aggregates this field only in that form.',
      );

      mockQuery.mockResolvedValueOnce({
        meta: { lastUpdated: '2026-12-01' },
        results: [{ term: '0002-1433', count: 1 }],
        rewrittenCount: { from: 'product_ndc.exact', to: 'product_ndc' },
      });

      const exactResult = await runToolContract(countValuesTool, {
        endpoint: 'drug/ndc',
        count: 'product_ndc.exact',
      });
      const exactNotice = (exactResult.structuredContent as { notice?: string }).notice;
      expect(exactNotice).toContain(
        'Counted "product_ndc": openFDA aggregates this field only in that form.',
      );
    });

    it('emits both the rewrite notice and #119 meta.total guidance for a rewritten primary record ID', async () => {
      mockQuery.mockResolvedValueOnce({
        meta: { lastUpdated: '2026-12-01' },
        results: [{ term: '10000001', count: 1 }],
        rewrittenCount: { from: 'safetyreportid', to: 'safetyreportid.exact' },
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'drug/event',
        count: 'safetyreportid',
      });
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain(
        'Counted "safetyreportid.exact": openFDA aggregates this field only in that form.',
      );
      expect(notice).toContain('openfda_search_adverse_events');
      expect(notice).toContain('meta.total');
      const trailer = textOf(result.content, result.content.length - 1);
      expect(trailer).toContain('Counted "safetyreportid.exact"');
      expect(trailer).toContain('meta.total');
    });

    it('emits no rewrite notice when the count expression was not rewritten', async () => {
      mockQuery.mockResolvedValueOnce({
        meta: { lastUpdated: '2026-12-01' },
        results: [{ term: 'MEDTRONIC', count: 120 }],
      });

      const result = await runToolContract(countValuesTool, {
        endpoint: 'device/510k',
        count: 'applicant.exact',
      });
      expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    });
  });
});

describe('openfda_count_values — field input alias (#171)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({
      meta: { lastUpdated: '2026-01-01' },
      results: [
        { term: 'NAUSEA', count: 100 },
        { term: 'FATIGUE', count: 50 },
      ],
    });
    vi.mocked(getOpenFdaService).mockReturnValue({ query: mockQuery } as never);
  });

  const FIELD = 'patient.reaction.reactionmeddrapt.exact';

  /** Calls the tool with raw wire arguments, as a client would send them. */
  const call = (args: Record<string, unknown>) => runToolContract(countValuesTool, args as never);

  /** The error a rejected call carries on `structuredContent`. */
  const errorOf = (result: Awaited<ReturnType<typeof call>>) =>
    (
      result.structuredContent as unknown as {
        error: {
          code: number;
          message: string;
          data?: { reason?: string; recovery?: { hint?: string } };
        };
      }
    ).error;

  it('answers field as it answers count, on both surfaces', async () => {
    const rest = { endpoint: 'drug/event', search: 'serious:1', limit: 10 };
    const withCount = await call({ ...rest, count: FIELD });
    const withField = await call({ ...rest, field: FIELD });

    expect(withField.isError).toBeUndefined();
    expect(withField.structuredContent).toMatchObject({
      results: [
        { term: 'NAUSEA', count: 100 },
        { term: 'FATIGUE', count: 50 },
      ],
    });
    expect(withField.structuredContent).toEqual(withCount.structuredContent);
    expect(textOf(withField.content)).toBe(textOf(withCount.content));
    expect(mockQuery.mock.calls[1]?.slice(0, 2)).toEqual(mockQuery.mock.calls[0]?.slice(0, 2));
    expect(mockQuery.mock.calls[1]?.[1]).toMatchObject({ count: FIELD });
  });

  it.each([
    ['the same path', FIELD],
    ['another path', 'serious'],
  ])('rejects field sent beside count with %s, naming the alias', async (_label, field) => {
    const result = await call({ endpoint: 'drug/event', count: FIELD, field });

    expect(result.isError).toBe(true);
    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    const hint = 'field is an alias of count; send one of them, not both.';
    expect(error.data?.recovery?.hint).toContain(hint);
    expect(textOf(result.content)).toContain(hint);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['neither count nor field', { endpoint: 'drug/event' }],
    ['a blank field', { endpoint: 'drug/event', field: '  ' }],
    ['a key that is no alias', { endpoint: 'drug/event', count: FIELD, facet: 'serious' }],
    ['an endpoint outside the enum', { endpoint: 'drug/nope', field: FIELD }],
  ])('still rejects %s', async (_label, args) => {
    const result = await call(args);

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_arguments' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('advertises count and not field', () => {
    const schema = z.toJSONSchema(countValuesTool.input, { io: 'input' }) as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(Object.keys(schema.properties)).toEqual([
      'endpoint',
      'count',
      'search',
      'interval',
      'limit',
    ]);
    expect(schema.required).toEqual(['endpoint', 'count']);
  });
});
