/**
 * @fileoverview Tool definition for surfacing the searchable field paths of an
 * openFDA endpoint or a dataset read from a file FDA publishes.
 * @module mcp-server/tools/definitions/describe-fields
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { internalError } from '@cyanheads/mcp-ts-core/errors';
import {
  countExpression,
  getCatalogedEndpoints,
  getFieldGroups,
  isFileEndpoint,
  letterCase,
  sortExpression,
} from '@/mcp-server/tools/field-catalog.js';

/** All endpoints with cataloged field data. */
const CATALOGED_ENDPOINTS = getCatalogedEndpoints() as [string, ...string[]];

/** How to write a query for an openFDA endpoint. */
const OPENFDA_QUERY_TIPS =
  'Use field:value syntax (e.g. generic_name:"carboplatin"). Put a value of several words in double quotes: openFDA searches a word with no field in every field. Combine filters with AND, OR, and NOT in capitals. openFDA gives AND and OR no precedence, so a query that uses both needs parentheses: (a:"x" OR b:"y") AND c:"z". Every phrase, group, range, and /regular expression/ must close, and a query cannot end on a backslash — write a literal delimiter as \\" \\( \\[ or \\\\. For listed fields, either bare or .exact works in openfda_count_values and sort — the server sends the verified countAs/sortAs form automatically; null means openFDA cannot aggregate or sort that field in any form. For a field not listed here, count identifier fields bare (product_ndc, application_number, pma_number, unique_aer_id_number) and free-text fields with .exact (e.g. patient.reaction.reactionmeddrapt.exact, openfda.brand_name.exact). Letter case is the case a value matches in, and the server sends a value that way where it can. Terms like a/b and A-12 are quoted automatically. On listed date fields, M/D/YYYY becomes YYYY-MM-DD, and a year or month alone (2024, 2024-01) means all of it, as a value or as a range bound. Date fields take YYYYMMDD and range syntax [20200101 TO 20221231] unless the field\'s note names another form.';

/** The same for a dataset read from a file FDA publishes, which this server searches itself. */
const FILE_QUERY_TIPS =
  'This dataset is a file FDA publishes, searched by this server. Use field:value syntax. A value matches whole words in any letter case, with or without accents; put several words in double quotes to match them in a row, and a value that holds a parenthesis or a slash, as "351(k)". Every other mark separates words too, except a period or comma inside a number. A word with no field is looked for in every field. .exact matches the whole value. Unquoted, * stands for any run of characters in a word (adalim*); /regular expressions/ do not work. Combine filters with AND, OR, and NOT in capitals. AND and OR have no precedence, so a query that uses both needs parentheses: (a:"x" OR b:"y") AND c:"z". _exists_:field finds records that carry a field and _missing_:field those that do not: a cell FDA left blank is an absent field. A field not listed here is an error, not zero matches. A true or false field takes only those words, and a field with a short list of values (status, license_type, panel) only the values on it. A date field takes YYYYMMDD, YYYY-MM-DD, or M/D/YYYY, a year or month alone (2026, 2026-01) for all of it, a range such as [20260101 TO 20261231] with * for an open end, or a text FDA wrote in place of a date. Every listed field sorts, and records without it come last. openfda_count_values does not take this dataset: to tally it, stage the search with stage: true and GROUP BY in openfda_dataframe_query. Every phrase, group, and range must close, and a query cannot end on a backslash.';

/** Catalog text for Markdown: the underscores of `_exists_` and `_missing_` would read as emphasis. */
const withOperatorsAsCode = (text: string) => text.replace(/\b(_exists_|_missing_)\b/g, '`$1`');

export const describeFieldsTool = tool('openfda_describe_fields', {
  description:
    'Return the searchable field paths for an openFDA endpoint or an FDA data file, grouped by category with type and description. Use before constructing a search query to find the correct dotted field path — field names differ per endpoint and are not discoverable from the tool schema alone.',
  annotations: { readOnlyHint: true },

  input: z.object({
    endpoint: z
      .enum(CATALOGED_ENDPOINTS)
      .describe(
        'openFDA endpoint to describe (e.g. "drug/event", "drug/shortages", "device/510k"), or a dataset read from an FDA file: "drug/purplebook", "drug/rems", "device/ai-enabled". Must be one of the cataloged endpoints.',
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
                        'Verified count expression for openfda_count_values (bare or .exact — either works for cataloged fields); null when not countable',
                      ),
                    sortAs: z
                      .string()
                      .nullable()
                      .describe(
                        'Verified single-key sort expression (bare or .exact — either works for cataloged fields); null when not sortable',
                      ),
                    letterCase: z.string().describe('Letter case a value matches in'),
                    note: z.string().describe('What this field contains'),
                  })
                  .describe('A single searchable field entry'),
              )
              .describe('Searchable fields in this group'),
          })
          .describe('A named group of related fields'),
      )
      .describe('Field groups for this endpoint'),
    queryTips: z.string().describe('Query syntax reminders relevant to this endpoint'),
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

    return {
      endpoint: input.endpoint,
      groups: groups.map((group) => ({
        label: group.label,
        fields: group.fields.map((field) => ({
          path: field.path,
          type: field.type,
          countAs: countExpression(field),
          sortAs: sortExpression(field),
          letterCase: letterCase(field),
          note: field.note,
        })),
      })),
      queryTips: isFileEndpoint(input.endpoint) ? FILE_QUERY_TIPS : OPENFDA_QUERY_TIPS,
    };
  },

  format: (result) => {
    const lines: string[] = [`## Searchable fields — \`${result.endpoint}\`\n`];

    for (const group of result.groups) {
      lines.push(`### ${group.label}`);
      lines.push('| Field path | Type | Count as | Sort as | Letter case | Description |');
      lines.push('|:---|:---|:---|:---|:---|:---|');
      for (const field of group.fields) {
        const countAs = field.countAs === null ? 'not countable' : `\`${field.countAs}\``;
        const sortAs = field.sortAs === null ? 'not sortable' : `\`${field.sortAs}\``;
        lines.push(
          `| \`${field.path}\` | ${field.type} | ${countAs} | ${sortAs} | ${field.letterCase} | ${withOperatorsAsCode(field.note)} |`,
        );
      }
      lines.push('');
    }

    lines.push(`**Query tips:** ${withOperatorsAsCode(result.queryTips)}`);

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
