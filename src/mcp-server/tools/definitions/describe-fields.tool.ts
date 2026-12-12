/**
 * @fileoverview Tool definition for surfacing openFDA searchable field paths per endpoint.
 * @module mcp-server/tools/definitions/describe-fields
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError } from '@cyanheads/mcp-ts-core/errors';
import {
  countExpression,
  getCatalogedEndpoints,
  getFieldGroups,
  sortExpression,
} from '@/mcp-server/tools/field-catalog.js';

/** All endpoints with cataloged field data. */
const CATALOGED_ENDPOINTS = getCatalogedEndpoints() as [string, ...string[]];

export const describeFieldsTool = tool('openfda_describe_fields', {
  description:
    'Return the searchable field paths for an openFDA endpoint, grouped by category with type and description. Use before constructing a search query to find the correct dotted field path — field names differ per endpoint and are not discoverable from the tool schema alone.',
  annotations: { readOnlyHint: true },

  input: z.object({
    endpoint: z
      .enum(CATALOGED_ENDPOINTS)
      .describe(
        'openFDA endpoint to describe (e.g. "drug/event", "drug/shortages", "device/510k"). Must be one of the cataloged endpoints.',
      ),
  }),

  output: z.object({
    endpoint: z.string().describe('The endpoint these fields apply to'),
    groups: z
      .array(
        z
          .object({
            label: z.string().describe('Field group label'),
            fields: z
              .array(
                z
                  .object({
                    path: z.string().describe('Dotted field path for use in search queries'),
                    type: z.string().describe('Data type (string, date, integer, float, boolean)'),
                    countAs: z
                      .string()
                      .nullable()
                      .describe(
                        'Verified expression to pass as count in openfda_count_values (the bare path or path.exact); null when openFDA cannot aggregate the field in any form',
                      ),
                    sortAs: z
                      .string()
                      .nullable()
                      .describe(
                        'Verified single-key sort expression (bare path or path.exact); null when not sortable',
                      ),
                    note: z.string().describe('What this field contains'),
                  })
                  .describe('A single searchable field entry'),
              )
              .describe('Searchable fields in this group'),
          })
          .describe('A named group of related fields'),
      )
      .describe('Field groups for this endpoint'),
    queryTips: z.string().describe('openFDA query syntax reminders relevant to this endpoint'),
  }),

  handler(input, ctx) {
    const groups = getFieldGroups(input.endpoint);

    /**
     * Unreachable while input is constrained to cataloged endpoints; fails loudly
     * so a future catalog gap doesn't silently return wrong data.
     */
    if (!groups) {
      throw internalError(`No field catalog found for endpoint: ${input.endpoint}`, {
        endpoint: input.endpoint,
      });
    }

    ctx.log.info('Describe fields requested', { endpoint: input.endpoint });

    const queryTips =
      'Use field:value syntax (e.g. generic_name:"carboplatin"). Phrase matching requires double quotes. Combine filters with AND or OR. Every phrase, group, range, and /regular expression/ must close, and a query cannot end on a backslash — write a literal delimiter as \\" \\( \\[ or \\\\. For aggregation in openfda_count_values, pass the countAs expression listed for each field; null means openFDA cannot aggregate that field bare or with .exact. For sorting, pass the sortAs expression with :asc or :desc (e.g. receivedate:desc); null means openFDA cannot sort on that field as a single key (even if countAs is non-null). For a field not listed here, count identifier fields bare (product_ndc, application_number, pma_number, unique_aer_id_number) — openFDA already indexes them as keywords and rejects .exact on them as not countable. Free-text fields are the opposite: count them with .exact (e.g. patient.reaction.reactionmeddrapt.exact, openfda.brand_name.exact), since openFDA refuses to aggregate the analyzed field bare rather than tallying its words. Terms like a/b and A-12 are quoted automatically. On listed date fields, M/D/YYYY becomes YYYY-MM-DD in terms and range bounds. Inside a field group, write YYYY-MM-DD directly. Date fields take YYYYMMDD and range syntax [20200101 TO 20221231] unless the field\'s note names another form.';

    return {
      endpoint: input.endpoint,
      groups: groups.map((group) => ({
        label: group.label,
        fields: group.fields.map((field) => ({
          path: field.path,
          type: field.type,
          countAs: countExpression(field),
          sortAs: sortExpression(field),
          note: field.note,
        })),
      })),
      queryTips,
    };
  },

  format: (result) => {
    const lines: string[] = [`## Searchable fields — \`${result.endpoint}\`\n`];

    for (const group of result.groups) {
      lines.push(`### ${group.label}`);
      lines.push('| Field path | Type | Count as | Sort as | Description |');
      lines.push('|:---|:---|:---|:---|:---|');
      for (const field of group.fields) {
        const countAs = field.countAs === null ? 'not countable' : `\`${field.countAs}\``;
        const sortAs = field.sortAs === null ? 'not sortable' : `\`${field.sortAs}\``;
        const note = field.note.replace(/\b(_exists_|_missing_)\b/g, '`$1`');
        lines.push(`| \`${field.path}\` | ${field.type} | ${countAs} | ${sortAs} | ${note} |`);
      }
      lines.push('');
    }

    lines.push(`**Query tips:** ${result.queryTips}`);

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
