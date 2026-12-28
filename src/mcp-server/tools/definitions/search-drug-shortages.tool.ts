/**
 * @fileoverview Tool for searching FDA drug shortage records via the drug/shortages
 * endpoint. Records are small, so `limit` reaches openFDA's 1000-record page maximum.
 * @module mcp-server/tools/definitions/search-drug-shortages
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { formatFieldHint } from '@/mcp-server/tools/field-catalog.js';
import {
  codeLiteral,
  emptyPageBody,
  formatRemainingFields,
  projectedRecordLines,
  recordLine,
  searchLead,
} from '@/mcp-server/tools/format-utils.js';
import { cursorInput, cursorOutputShape } from '@/mcp-server/tools/pagination-cursor.js';
import {
  fieldSelection,
  fieldsDescription,
  pageLimit,
  pageMetaOutput,
  searchNoticeField,
  skipInput,
  sortDescription,
  sortExpression,
} from '@/mcp-server/tools/schema-utils.js';
import {
  optionalSearchInput,
  SEARCH_ALIASES,
  SEARCH_SYNTAX_NOTE,
} from '@/mcp-server/tools/search-expression.js';
import { runSearchPage, searchPageErrors } from '@/mcp-server/tools/search-page.js';
import {
  canvasIdInput,
  canvasOutputShape,
  STAGING_WORKFLOW,
  stageInput,
  varcharColumns,
} from '@/services/openfda/canvas-spill.js';
import { oversizedRecordOutputShape } from '@/services/openfda/page-budget.js';
import { projectionOutputShape } from '@/services/openfda/record-projection.js';

/**
 * Keys that tell one record apart, kept on every `fields`-projected record. A
 * package can have two records, one per posting or per name it is sold under, so
 * `package_ndc` alone would leave a `Current` and a `To Be Discontinued` record
 * alike (29 of 1,579 packages; the three keys together separate all but one
 * pair, 2026-12-25).
 */
const IDENTITY_KEYS = ['package_ndc', 'initial_posting_date', 'presentation'] as const;

/**
 * The sort a bare browse sends: the most recently updated record first. Every
 * record's `update_date` is on or after its `initial_posting_date`, so a new
 * posting leads too.
 */
const NEWEST_FIRST = 'update_date:desc';

/**
 * Canvas table projection for drug shortage records — every top-level field the
 * endpoint returns, verified against live records. Scalars are VARCHAR (CAST in
 * SQL for math); the openfda cross-link block is a JSON column. openFDA sends
 * `therapeutic_category` as an array, staged as one comma-joined VARCHAR
 * (`Rheumatology,Oncology`) because SQL written against earlier releases reads
 * that text form; no category name contains a comma. All nullable — a record
 * lacking a field stages NULL, and the column set never follows the matched
 * rows, so two stagings of this endpoint always union.
 */
const DRUG_SHORTAGES_CANVAS_SCHEMA: ColumnSchema[] = [
  ...varcharColumns([
    'generic_name',
    'status',
    'availability',
    'therapeutic_category',
    'dosage_form',
    'presentation',
    'package_ndc',
    'company_name',
    'initial_posting_date',
    'update_date',
    'update_type',
    'discontinued_date',
    'change_date',
    'shortage_reason',
    'contact_info',
    'related_info',
    'related_info_link',
    'resolved_note',
  ]),
  { name: 'openfda', type: 'JSON', nullable: true },
];

export const searchDrugShortagesTool = tool('openfda_search_drug_shortages', {
  description: `Search FDA drug shortage records. Returns per-package shortage status, availability, therapeutic category, dosage form, manufacturer, and dates. Use to check whether a drug is currently in shortage, find all oncology drugs with supply issues, or retrieve the openfda block (brand_name, product_ndc, rxcui) to chain into openfda_get_drug_label or openfda_lookup_ndc.${STAGING_WORKFLOW}`,
  annotations: { readOnlyHint: true },
  inputAliases: SEARCH_ALIASES,

  input: z.object({
    search: optionalSearchInput('openfda_search_drug_shortages').describe(
      `openFDA search query, e.g. status:"Current", therapeutic_category:"Oncology", generic_name:"carboplatin", company_name:"pfizer", update_date:[2026-01-01 TO 2026-12-31]. Dates on initial_posting_date, update_date, discontinued_date, and change_date are stored MM/DD/YYYY and written YYYY-MM-DD; one written YYYYMMDD, M/D/YYYY, or YYYY-M-D is rewritten, and a year or month alone means all of it. Omit to browse newest first. ${SEARCH_SYNTAX_NOTE} Call openfda_describe_fields({ endpoint: "drug/shortages" }) for the complete field list.`,
    ),
    sort: sortExpression()
      .optional()
      .describe(sortDescription({ newest: NEWEST_FIRST })),
    limit: pageLimit('drug/shortages', 'Records per page.'),
    skip: skipInput,
    cursor: cursorInput,
    fields: fieldSelection()
      .optional()
      .describe(fieldsDescription(IDENTITY_KEYS, ['generic_name', 'status'])),
    stage: stageInput,
    canvas_id: canvasIdInput,
  }),

  output: z.object({
    meta: pageMetaOutput,
    results: z
      .array(z.record(z.string(), z.any()))
      .describe(
        'Drug shortage records. Key fields: generic_name, status ("Current", "To Be Discontinued", or "Resolved"), availability, therapeutic_category, dosage_form, presentation, package_ndc, company_name, contact_info, initial_posting_date, update_date, update_type. openfda block contains brand_name, product_ndc, rxcui, spl_set_id for cross-linking.',
      ),
    ...cursorOutputShape,
    ...oversizedRecordOutputShape,
    ...projectionOutputShape,
    ...canvasOutputShape,
  }),

  enrichment: {
    totalResults: z.number().describe('Total matching drug shortage records in the dataset'),
    effectiveQuery: z
      .string()
      .optional()
      .describe('Search filter applied to the drug/shortages query, as submitted to openFDA'),
    notice: searchNoticeField(),
  },

  errors: searchPageErrors,

  handler(input, ctx) {
    return runSearchPage(input, ctx, {
      endpoint: 'drug/shortages',
      identityKeys: IDENTITY_KEYS,
      newest: NEWEST_FIRST,
      schema: DRUG_SHORTAGES_CANVAS_SCHEMA,
      noMatch: (search) =>
        `No drug shortage records matched${search ? ` search: ${codeLiteral(search)}` : ''}. Try broader filters or check field names. ${formatFieldHint('drug/shortages')}`,
      completed: 'Drug shortage search completed',
      logFields: (search) => ({ search }),
    });
  },

  format: (result) => {
    const lines = searchLead(result);
    if (result.results.length === 0) {
      lines.push(emptyPageBody(result, 'No drug shortage records found.'));
      return [{ type: 'text' as const, text: lines.join('\n') }];
    }

    const rendered = new Set([
      'generic_name',
      'status',
      'availability',
      'therapeutic_category',
      'dosage_form',
      'presentation',
      'company_name',
      'contact_info',
      'initial_posting_date',
      'update_date',
      'update_type',
      'openfda',
    ]);

    for (const r of result.results) {
      if (result.projected_fields) {
        lines.push(...projectedRecordLines(r, IDENTITY_KEYS), '');
        continue;
      }
      lines.push(recordLine`### ${r.generic_name ?? 'Unknown'}`);
      lines.push(recordLine`**Status:** ${r.status ?? 'N/A'}`);

      if (r.availability) lines.push(recordLine`**Availability:** ${r.availability}`);
      // openFDA sends therapeutic_category as an array; a bare string is rendered as is.
      const category = r.therapeutic_category as string[] | string | undefined;
      if (category) {
        const categories = Array.isArray(category) ? category.join(', ') : category;
        lines.push(recordLine`**Therapeutic category:** ${categories}`);
      }
      if (r.dosage_form) lines.push(recordLine`**Dosage form:** ${r.dosage_form}`);
      if (r.presentation) lines.push(recordLine`**Presentation:** ${r.presentation}`);
      if (r.company_name) lines.push(recordLine`**Manufacturer:** ${r.company_name}`);
      if (r.contact_info) lines.push(recordLine`**Contact:** ${r.contact_info}`);

      const dates = [
        r.initial_posting_date ? `first posted ${r.initial_posting_date}` : null,
        r.update_date ? `updated ${r.update_date}` : null,
        r.update_type ? `(${r.update_type})` : null,
      ]
        .filter(Boolean)
        .join(' | ');
      if (dates) lines.push(recordLine`**Timeline:** ${dates}`);

      // OpenFDA cross-links (brand name, NDC, RxCUI for chaining)
      const openfda = r.openfda as Record<string, unknown> | undefined;
      if (openfda) {
        const brandNames = (openfda.brand_name as string[] | undefined) ?? [];
        const rxcui = (openfda.rxcui as string[] | undefined) ?? [];
        const ndc = (openfda.product_ndc as string[] | undefined) ?? [];
        const crossLinks = [
          brandNames.length > 0 ? `brand: ${brandNames.join(', ')}` : null,
          ndc.length > 0 ? `NDC: ${ndc[0]}` : null,
          rxcui.length > 0 ? `RxCUI: ${rxcui[0]}` : null,
        ]
          .filter(Boolean)
          .join(' | ');
        if (crossLinks) lines.push(recordLine`**OpenFDA:** ${crossLinks}`);
        /**
         * Remaining openfda leaves — the full NDC/RxCUI lists, spl ids, substance,
         * product type, route, UNII, application number — each labeled
         * `OpenFDA <field>`: they describe the linked label, and some share a name
         * with the record's own fields (`package_ndc`) but not its value.
         */
        const leaves = Object.fromEntries(
          Object.entries(openfda).map(([key, value]) => [`OpenFDA_${key}`, value]),
        );
        lines.push(...formatRemainingFields(leaves, new Set(['OpenFDA_brand_name'])));
      }

      lines.push(...formatRemainingFields(r, rendered));
      lines.push('');
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
