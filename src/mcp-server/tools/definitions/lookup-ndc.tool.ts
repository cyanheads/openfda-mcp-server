/**
 * @fileoverview MCP tool for looking up drugs in the openFDA NDC (National Drug
 * Code) Directory, or, with `dataset: "nsde"`, in the NDC SPL Data Elements file
 * (`other/nsde`), which holds one flat row per package, keyed by its 11-digit
 * NDC, ended packages included. A Directory record grows with its packaging
 * list, and a page holding a record over 24,000 bytes names its largest fields.
 * @module mcp-server/tools/definitions/lookup-ndc
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFieldHint } from '@/mcp-server/tools/field-catalog.js';
import {
  codeLiteral,
  emptyPageBody,
  formatRemainingFields,
  projectedRecordLines,
  recordItem,
  recordLine,
  searchLead,
} from '@/mcp-server/tools/format-utils.js';
import {
  type CursorQuery,
  cursorInput,
  cursorOutputShape,
  invalidCursorError,
  nextCursorField,
  resolveCursor,
} from '@/mcp-server/tools/pagination-cursor.js';
import {
  assertSkipWithinCeiling,
  blankAsUnset,
  CONJOINED_ARRAY_NOTICE_TOPIC,
  fieldSelection,
  fieldsDescription,
  notSortableError,
  optionalSortExpression,
  pageLimit,
  pageMetaOutput,
  paginationLimitReachedError,
  queryTooLongError,
  rateLimitedError,
  resolvePageSize,
  searchNoticeField,
  skipInput,
  sortDescription,
  upstreamError,
} from '@/mcp-server/tools/schema-utils.js';
import { enrichSearchPage } from '@/mcp-server/tools/search-enrichment.js';
import {
  malformedSearchError,
  prepareSearch,
  SEARCH_SYNTAX_NOTE,
  searchInput,
} from '@/mcp-server/tools/search-expression.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import {
  CANVAS_DISABLED_MESSAGE,
  canvasCapacityExhaustedError,
  canvasDisabledError,
  canvasIdInput,
  canvasNotFoundError,
  canvasOutputShape,
  canvasResult,
  STAGING_WORKFLOW,
  spillSearch,
  stageInput,
  varcharColumns,
} from '@/services/openfda/canvas-spill.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import { inlinePage, oversizedRecordOutputShape } from '@/services/openfda/page-budget.js';
import { projectionOutputShape, recordProjection } from '@/services/openfda/record-projection.js';

/**
 * Keys that tell one record apart, kept on every `fields`-projected record:
 * `product_ndc` on an NDC Directory record, `package_ndc11` and `package_ndc`
 * on an NSDE row (rare BLA rows carry `package_ndc` without `package_ndc11`).
 */
const IDENTITY_KEYS = ['product_ndc', 'package_ndc11', 'package_ndc'] as const;

/**
 * Canvas table projection for NDC directory records: every top-level field
 * `drug/ndc` returns (live, 2026-11-22), fixed so two stagings of the endpoint
 * always share one column set. Scalars are VARCHAR (`finished`, a boolean,
 * reads `'true'`/`'false'`); `route`, `pharm_class`, and the
 * ingredient/packaging/openfda structures are JSON columns. All nullable.
 */
const NDC_CANVAS_SCHEMA: ColumnSchema[] = [
  ...varcharColumns([
    'product_ndc',
    'product_id',
    'spl_id',
    'brand_name',
    'brand_name_base',
    'brand_name_suffix',
    'generic_name',
    'labeler_name',
    'dosage_form',
    'product_type',
    'marketing_category',
    'application_number',
    'marketing_start_date',
    'marketing_end_date',
    'listing_expiration_date',
    'dea_schedule',
    'finished',
  ]),
  { name: 'route', type: 'JSON', nullable: true },
  { name: 'active_ingredients', type: 'JSON', nullable: true },
  { name: 'packaging', type: 'JSON', nullable: true },
  { name: 'pharm_class', type: 'JSON', nullable: true },
  { name: 'openfda', type: 'JSON', nullable: true },
];

/**
 * Canvas table projection for NSDE rows: every top-level field `other/nsde`
 * returns, each a scalar, so all VARCHAR. All nullable.
 */
const NSDE_CANVAS_SCHEMA = varcharColumns([
  'package_ndc11',
  'package_ndc',
  'proprietary_name',
  'dosage_form',
  'product_type',
  'billing_unit',
  'marketing_category',
  'application_number_or_citation',
  'marketing_start_date',
  'marketing_end_date',
  'inactivation_date',
  'reactivation_date',
]);

/** The endpoint each `dataset` value searches, and the table its rows stage into. */
const DATASETS = {
  ndc: { endpoint: 'drug/ndc', schema: NDC_CANVAS_SCHEMA },
  nsde: { endpoint: 'other/nsde', schema: NSDE_CANVAS_SCHEMA },
} as const;

/**
 * An NDC as a search can spell it: a 10- or 11-digit run, a hyphenated product
 * (4-4, 5-3, 5-4), or a hyphenated package (4-4-2, 5-3-2, 5-4-1, and 5-4-2, the
 * 11-digit form). A letter, digit, underscore, or hyphen on either side rules a
 * match out, which keeps it off dates, application numbers, UPCs, 9-digit runs,
 * and the digit runs inside a UUID. Every quantifier is bounded, so the scan is
 * linear in the length of the search.
 */
const NDC_TOKEN =
  /(?<![\w-])(?:\d{10,11}|\d{4}-\d{4}(?:-\d{2})?|\d{5}-\d{3}(?:-\d{2})?|\d{5}-\d{4}(?:-\d{1,2})?)(?![\w-])/;

/**
 * The NSDE search that resolves the first NDC-shaped value in `search`, worded
 * for an empty drug/ndc page, or `undefined` when `search` holds none. drug/ndc
 * holds only currently listed products, in hyphenated 10-digit form, so an
 * 11-digit NDC, an unhyphenated one, and an ended package all miss there; NSDE
 * keys each package by its 11 digits and keeps ended ones. An unhyphenated
 * 10-digit NDC is ambiguous — the padding zero of its 11-digit form can belong
 * to any segment — so its three hyphenations are named instead.
 */
export function nsdeRoute(search: string): string | undefined {
  const token = NDC_TOKEN.exec(search)?.[0];
  if (token === undefined) return;
  const digits = token.replaceAll('-', '');
  if (digits.length === 11) {
    return `${codeLiteral(token)} is an 11-digit NDC, a form drug/ndc does not hold: search ${codeLiteral(`package_ndc11:"${digits}"`)} with dataset "nsde", which returns its hyphenated package_ndc.`;
  }
  if (!token.includes('-')) {
    const [a, b, c] = [
      `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8)}`,
      `${digits.slice(0, 5)}-${digits.slice(5, 8)}-${digits.slice(8)}`,
      `${digits.slice(0, 5)}-${digits.slice(5, 9)}-${digits.slice(9)}`,
    ].map((ndc) => codeLiteral(ndc));
    return `${codeLiteral(token)} is an NDC without hyphens, which no field matches as written. It reads as ${a}, ${b}, or ${c}: search each as packaging.package_ndc here, or as package_ndc with dataset "nsde", which keeps packages whose marketing ended.`;
  }
  return `drug/ndc holds only currently listed products: search ${codeLiteral(`package_ndc:"${token}"`)} with dataset "nsde", which keeps packages whose marketing ended.`;
}

/** The base of the empty-result notice on `other/nsde`: the one spelling each NDC field takes. */
const NSDE_MISS = `No NSDE package rows matched the query. Each field matches one spelling: package_ndc11 11 digits without hyphens ("00093171201"), package_ndc the hyphenated 10-digit form ("0093-1712-01", or a product NDC such as "0093-1712" for all its packages), and proprietary_name the whole name in stored case ("Warfarin Sodium"; "warfarin sodium" and "Warfarin" match nothing). ${formatFieldHint('other/nsde')}`;

/** NSDE keys {@link nsdeRecordLines} renders verbatim before the rest of the row. */
const NSDE_RENDERED = new Set([
  'proprietary_name',
  'package_ndc',
  'package_ndc11',
  'marketing_end_date',
]);

/**
 * One NSDE row: headed by its proprietary name (falling back to its 11-digit
 * NDC, then its package NDC), then whichever NDC forms it carries, the
 * marketing end date when the row has one, and every other field it carries.
 */
function nsdeRecordLines(r: Record<string, unknown>): string[] {
  const ndcs = [
    r.package_ndc ? recordLine`**Package NDC:** ${r.package_ndc}` : undefined,
    r.package_ndc11 ? recordLine`**NDC11:** ${r.package_ndc11}` : undefined,
  ].filter(Boolean);
  return [
    recordLine`### ${r.proprietary_name || r.package_ndc11 || r.package_ndc || 'Unknown'}`,
    ...(ndcs.length > 0 ? [ndcs.join(' | ')] : []),
    ...(r.marketing_end_date ? [recordLine`**Marketing end date:** ${r.marketing_end_date}`] : []),
    ...formatRemainingFields(r, NSDE_RENDERED),
  ];
}

export const lookupNdcTool = tool('openfda_lookup_ndc', {
  description: `Look up drugs in the NDC (National Drug Code) Directory. Identify drug products by NDC code, find active ingredients, packaging details, or manufacturer info. Set dataset to nsde to resolve an 11-digit NDC or a package whose marketing ended. Pair with openfda_get_drug_label using the returned brand_name or set_id to read the package insert.${STAGING_WORKFLOW}`,
  annotations: { readOnlyHint: true },

  input: z.object({
    search: searchInput().describe(
      `openFDA search query, e.g. product_ndc:"0363-0218", brand_name:"aspirin", generic_name:"metformin", labeler_name:"walgreen", active_ingredients.name:"ASPIRIN". With dataset nsde each field takes one spelling: package_ndc11:"00093171201" (11 digits), package_ndc:"0093-1712-01" (hyphenated; "0093-1712" reaches every package of the product), proprietary_name:"Warfarin Sodium" (the whole name, case-sensitive). ${SEARCH_SYNTAX_NOTE}`,
    ),
    dataset: blankAsUnset(z.enum(['ndc', 'nsde']).default('ndc'), {
      field: 'dataset',
      tool: 'openfda_lookup_ndc',
    }).describe(
      'ndc: the NDC Directory, currently listed products with their packaging. nsde: the NDC SPL Data Elements file, one flat row per package keyed by its 11-digit package_ndc11, ended packages included.',
    ),
    sort: optionalSortExpression('openfda_lookup_ndc').describe(
      sortDescription({ example: 'marketing_start_date:desc' }),
    ),
    limit: pageLimit('drug/ndc', 'Records per page; a record grows with its packaging list.'),
    skip: skipInput,
    cursor: cursorInput,
    fields: fieldSelection()
      .optional()
      .describe(fieldsDescription(IDENTITY_KEYS, ['brand_name', 'active_ingredients.name'])),
    stage: stageInput,
    canvas_id: canvasIdInput,
  }),

  output: z.object({
    meta: pageMetaOutput,
    results: z
      .array(z.record(z.string(), z.any()))
      .describe(
        'NDC directory records — product_ndc, brand_name, generic_name, labeler_name, dosage_form, route, marketing_category, active_ingredients[], packaging[], listing_expiration_date. With dataset nsde, flat package rows — package_ndc11, package_ndc, proprietary_name, marketing_start_date, marketing_end_date, billing_unit, application_number_or_citation.',
      ),
    ...cursorOutputShape,
    ...oversizedRecordOutputShape,
    ...projectionOutputShape,
    ...canvasOutputShape,
  }),

  enrichment: {
    totalResults: z.number().describe('Total matching NDC records in the dataset'),
    effectiveQuery: z
      .string()
      .describe('Search filter applied to the NDC lookup, as submitted to openFDA'),
    notice: searchNoticeField([
      CONJOINED_ARRAY_NOTICE_TOPIC,
      'the NSDE search for an NDC drug/ndc does not hold',
    ]),
  },

  errors: [
    canvasDisabledError,
    canvasNotFoundError,
    canvasCapacityExhaustedError,
    rateLimitedError,
    upstreamError,
    queryTooLongError,
    malformedSearchError,
    {
      reason: 'query_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The search query was rejected by openFDA (malformed field name, invalid syntax).',
      recovery:
        'Verify field names using the openFDA field reference and correct boolean operators (AND/OR, quoted phrases).',
      thrownBy: 'service',
    },
    paginationLimitReachedError,
    invalidCursorError,
    notSortableError,
  ],

  async handler(input, ctx) {
    assertSkipWithinCeiling(input.skip, ctx);
    const { endpoint, schema } = DATASETS[input.dataset];
    const { search, searchNotice } = prepareSearch(endpoint, input.search, ctx);
    const size = resolvePageSize(input.limit, endpoint, ctx);
    const query: CursorQuery = { endpoint, search, sort: input.sort };
    const searchAfter = resolveCursor(input, query, ctx);
    const noMatch = () =>
      input.dataset === 'nsde'
        ? NSDE_MISS
        : `No NDC records matched the query. ${nsdeRoute(search) ?? 'Try broadening the search — use brand_name, generic_name, or active_ingredients.name fields.'} ${formatFieldHint('drug/ndc')}`;

    const projection = recordProjection(input.fields, IDENTITY_KEYS);
    const canvas = getCanvas();
    const staging = input.stage || input.canvas_id !== undefined;
    if (staging && !canvas) {
      throw ctx.fail('canvas_disabled', CANVAS_DISABLED_MESSAGE);
    }

    if (canvas && staging) {
      const spill = await spillSearch({
        endpoint: query.endpoint,
        search: query.search,
        sort: query.sort,
        canvasId: input.canvas_id,
        schema,
        limit: size.limit,
        skip: input.skip,
        projection,
        ctx,
      });
      const staged = canvasResult(spill);
      enrichSearchPage(ctx, { searchNotice, query, page: staged, size, noMatch, spill });
      return staged;
    }

    const service = getOpenFdaService();
    const response = await service.query(
      query.endpoint,
      {
        search: query.search,
        sort: query.sort,
        limit: size.limit,
        skip: input.skip,
        searchAfter,
      },
      ctx,
    );

    const page = {
      ...inlinePage(response, size.limit, projection),
      ...nextCursorField(response, query),
    };

    ctx.log.info('NDC lookup completed', {
      endpoint,
      search,
      total: response.meta.total,
      returned: page.results.length,
    });

    enrichSearchPage(ctx, { searchNotice, query, page, size, noMatch, response, searchAfter });
    return page;
  },

  format: (result) => {
    const lines = searchLead(result);
    if (result.results.length === 0) {
      lines.push(emptyPageBody(result, 'No NDC records found.'));
      return [{ type: 'text' as const, text: lines.join('\n') }];
    }

    const rendered = new Set([
      'brand_name',
      'generic_name',
      'product_ndc',
      'labeler_name',
      'dosage_form',
      'route',
      'marketing_category',
      'active_ingredients',
      'packaging',
      'listing_expiration_date',
    ]);

    for (const r of result.results) {
      if (result.projected_fields) {
        lines.push(...projectedRecordLines(r, IDENTITY_KEYS), '');
        continue;
      }
      if (r.package_ndc11 != null || r.package_ndc != null) {
        lines.push(...nsdeRecordLines(r), '');
        continue;
      }
      const title = r.brand_name ?? r.generic_name ?? r.product_ndc ?? 'Unknown';
      lines.push(recordLine`### ${title}`);
      lines.push(
        recordLine`**NDC:** ${r.product_ndc ?? 'N/A'} | **Labeler:** ${r.labeler_name ?? 'N/A'}`,
      );
      if (r.generic_name && r.brand_name) lines.push(recordLine`**Generic:** ${r.generic_name}`);
      if (r.dosage_form) lines.push(recordLine`**Form:** ${r.dosage_form}`);
      if (r.route)
        lines.push(
          recordLine`**Route:** ${(Array.isArray(r.route) ? r.route : [r.route]).join(', ')}`,
        );
      if (r.marketing_category) lines.push(recordLine`**Category:** ${r.marketing_category}`);

      const ingredients = r.active_ingredients ?? [];
      if (ingredients.length > 0) {
        lines.push(
          recordLine`**Active ingredients:** ${ingredients.map((i: Record<string, unknown>) => `${i.name}${i.strength ? ` (${i.strength})` : ''}`).join(', ')}`,
        );
      }

      const packaging = r.packaging ?? [];
      if (packaging.length > 0) {
        lines.push(`**Packaging:**`);
        for (const p of packaging) {
          lines.push(`- ${recordItem(`${p.package_ndc ?? ''}: ${p.description ?? 'N/A'}`)}`);
          // Marketing dates and the sample flag.
          lines.push(...formatRemainingFields(p, new Set(['package_ndc', 'description'])));
        }
        // A blank line ends the list; without it the next line continues the last item.
        lines.push('');
      }

      if (r.listing_expiration_date)
        lines.push(recordLine`**Listing expires:** ${r.listing_expiration_date}`);
      lines.push(...formatRemainingFields(r, rendered));
      lines.push('');
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
