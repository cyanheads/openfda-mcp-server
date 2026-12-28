/**
 * @fileoverview Tool for searching openFDA animal and veterinary adverse event
 * reports. A page holding a record over 24,000 bytes names its largest fields.
 * @module mcp-server/tools/definitions/search-animal-events
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { formatFieldHint } from '@/mcp-server/tools/field-catalog.js';
import {
  codeLiteral,
  emptyPageBody,
  formatRemainingFields,
  listBlock,
  projectedRecordLines,
  recordItem,
  recordLine,
  renderValue,
  searchLead,
} from '@/mcp-server/tools/format-utils.js';
import { cursorInput, cursorOutputShape } from '@/mcp-server/tools/pagination-cursor.js';
import {
  CONJOINED_ARRAY_NOTICE_TOPIC,
  fieldSelection,
  fieldsDescription,
  pageLimit,
  pageMetaOutput,
  searchNoticeField,
  skipInput,
  sortDescription,
  sortExpression,
} from '@/mcp-server/tools/schema-utils.js';
import { fieldPathsNamed } from '@/mcp-server/tools/search-clauses.js';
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
 * Keys that tell one record apart, kept on every `fields`-projected record:
 * `unique_aer_id_number`.
 */
const IDENTITY_KEYS = ['unique_aer_id_number'] as const;

/** The sort a bare browse sends: the report FDA received most recently first. */
const NEWEST_FIRST = 'original_receive_date:desc';

/**
 * The value openFDA stores in place of every veterinary brand and manufacturer
 * name — FDA's `MSK` ("masked") null flavor.
 */
const MASKED = 'MSK';

/** Search fields that hold only {@link MASKED}, so a filter on a real name matches nothing. */
const MASKED_FIELDS = ['drug.brand_name', 'drug.manufacturer.name'] as const;

const MASKED_FIELD_GUIDANCE = `drug.brand_name and drug.manufacturer.name hold only "${MASKED}" (masked on every record), so a brand or manufacturer filter matches nothing. Search the ingredient on drug.active_ingredients.name, unsuffixed, or narrow to one approval with drug.manufacturer.registration_number (the full value, e.g. "USA-USFDACVM-N141426").`;

/**
 * Canvas table projection for veterinary adverse event records: one column per
 * top-level field the endpoint returns (verified live), fixed so every staging
 * of this endpoint unions with another. Scalars are VARCHAR (CAST in SQL for
 * math); objects and arrays are JSON columns. All nullable. A new
 * column goes at the end of its group, so the ones before it keep their order.
 */
const ANIMAL_EVENTS_CANVAS_SCHEMA: ColumnSchema[] = [
  ...varcharColumns([
    'unique_aer_id_number',
    'original_receive_date',
    'serious_ae',
    'primary_reporter',
    'type_of_information',
    'number_of_animals_affected',
    'number_of_animals_treated',
    'foreign_or_domestic',
  ]),
  { name: 'animal', type: 'JSON', nullable: true },
  { name: 'drug', type: 'JSON', nullable: true },
  { name: 'reaction', type: 'JSON', nullable: true },
  { name: 'outcome', type: 'JSON', nullable: true },
  ...varcharColumns([
    'report_id',
    'onset_date',
    'secondary_reporter',
    'treated_for_ae',
    'time_between_exposure_and_onset',
  ]),
  { name: 'receiver', type: 'JSON', nullable: true },
  { name: 'health_assessment_prior_to_exposure', type: 'JSON', nullable: true },
  { name: 'duration', type: 'JSON', nullable: true },
];

export const searchAnimalEventsTool = tool('openfda_search_animal_events', {
  description: `Search adverse event reports for veterinary drugs and devices submitted to the FDA Center for Veterinary Medicine. Records include animal species, breed, age, weight, drug name and route, adverse reactions (using VeDDRA terminology), and outcome. Use to investigate safety signals for veterinary products, find reports by animal species or drug, or explore reaction patterns. Brand and manufacturer names are masked as "MSK" on every record (the FDA null flavor for withheld data), so find a product by active ingredient on drug.active_ingredients.name, unsuffixed. An ingredient search spans every product containing it and cannot attribute reports to one brand; drug.manufacturer.registration_number (the full value, e.g. "USA-USFDACVM-N141426") narrows it to one approval.${STAGING_WORKFLOW}`,
  annotations: { readOnlyHint: true },
  inputAliases: SEARCH_ALIASES,

  input: z.object({
    search: optionalSearchInput('openfda_search_animal_events').describe(
      `openFDA search query, e.g. animal.species:"Dog", drug.active_ingredients.name:"Fluralaner", reaction.veddra_term_name:"Vomiting", serious_ae:"true". Omit to browse newest first. ${SEARCH_SYNTAX_NOTE}`,
    ),
    sort: sortExpression()
      .optional()
      .describe(sortDescription({ newest: NEWEST_FIRST })),
    limit: pageLimit('animalandveterinary/event', 'Records per page.'),
    skip: skipInput,
    cursor: cursorInput,
    fields: fieldSelection()
      .optional()
      .describe(fieldsDescription(IDENTITY_KEYS, ['original_receive_date', 'animal.species'])),
    stage: stageInput,
    canvas_id: canvasIdInput,
  }),

  output: z.object({
    meta: pageMetaOutput,
    results: z
      .array(z.record(z.string(), z.any()))
      .describe(
        'Animal adverse event records. Key fields: unique_aer_id_number, original_receive_date, serious_ae, animal (species, gender, breed, age, weight), drug[] (brand_name, active_ingredients, route, dose, administered_by), reaction[] (veddra_term_name, number_of_animals_affected), outcome[] (medical_status), primary_reporter, type_of_information.',
      ),
    ...cursorOutputShape,
    ...oversizedRecordOutputShape,
    ...projectionOutputShape,
    ...canvasOutputShape,
  }),

  enrichment: {
    totalResults: z.number().describe('Total matching animal adverse event records in the dataset'),
    effectiveQuery: z
      .string()
      .optional()
      .describe('Search filter applied to the query, as submitted to openFDA'),
    notice: searchNoticeField([CONJOINED_ARRAY_NOTICE_TOPIC]),
  },

  errors: searchPageErrors,

  handler(input, ctx) {
    return runSearchPage(input, ctx, {
      endpoint: 'animalandveterinary/event',
      identityKeys: IDENTITY_KEYS,
      newest: NEWEST_FIRST,
      schema: ANIMAL_EVENTS_CANVAS_SCHEMA,
      noMatch: (search) => {
        const named = search ? fieldPathsNamed(search) : [];
        const maskedFieldNote = MASKED_FIELDS.some((field) => named.includes(field))
          ? ` ${MASKED_FIELD_GUIDANCE}`
          : '';
        return `No animal adverse event reports matched${search ? ` search: ${codeLiteral(search)}` : ''}. Try broader filters — use animal.species, drug.active_ingredients.name, or reaction.veddra_term_name fields.${maskedFieldNote} ${formatFieldHint('animalandveterinary/event')}`;
      },
      completed: 'Animal adverse event search completed',
    });
  },

  format: (result) => {
    const lines = searchLead(result);
    if (result.results.length === 0) {
      lines.push(emptyPageBody(result, 'No animal adverse event reports found.'));
      return [{ type: 'text' as const, text: lines.join('\n') }];
    }

    for (const r of result.results) {
      if (result.projected_fields) {
        lines.push(...projectedRecordLines(r, IDENTITY_KEYS), '');
        continue;
      }
      lines.push(recordLine`### Report ${r.unique_aer_id_number ?? 'N/A'}`);
      lines.push(
        recordLine`**Received:** ${r.original_receive_date ?? 'N/A'} | **Serious:** ${r.serious_ae === 'true' ? 'Yes' : r.serious_ae === 'false' ? 'No' : (r.serious_ae ?? 'N/A')}`,
      );

      // Animal details
      const animal = r.animal as Record<string, unknown> | undefined;
      if (animal) {
        const speciesBreed = [
          animal.species,
          animal.breed
            ? typeof animal.breed === 'object'
              ? ((animal.breed as Record<string, unknown>).breed_component as string)
              : String(animal.breed)
            : null,
        ]
          .filter(Boolean)
          .join(', ');
        if (speciesBreed) lines.push(recordLine`**Animal:** ${speciesBreed}`);

        const age = animal.age as Record<string, unknown> | undefined;
        const weight = animal.weight as Record<string, unknown> | undefined;
        const animalDetails = [
          animal.gender,
          animal.reproductive_status && animal.reproductive_status !== 'NOT APPLICABLE'
            ? animal.reproductive_status
            : null,
          age?.min ? `age ${age.min} ${age.unit ?? ''}`.trim() : null,
          weight?.min ? `weight ${weight.min} ${weight.unit ?? ''}`.trim() : null,
        ]
          .filter(Boolean)
          .join(' | ');
        if (animalDetails) lines.push(`  ${recordItem(animalDetails)}`);
        // Breed detail, age/weight qualifiers, physiological status, sex code.
        lines.push(...formatRemainingFields(animal, new Set(['species', 'gender'])));
      }

      // Each reaction's animal count, accuracy, and VeDDRA code and version follow its own item.
      lines.push(
        ...listBlock(
          'Reactions',
          (r.reaction as Record<string, unknown>[] | undefined) ?? [],
          (rx) => [rx.veddra_term_name || 'Unknown'],
          ['veddra_term_name'],
        ),
      );

      // Drugs
      const drugs = (r.drug as Record<string, unknown>[] | undefined) ?? [];
      if (drugs.length > 0) {
        lines.push('**Drugs:**');
        for (const d of drugs) {
          const ingredients = (d.active_ingredients as Record<string, unknown>[] | undefined) ?? [];
          const ingredientNames = ingredients
            .map((i) => i.name)
            .filter(Boolean)
            .join(', ');
          const masked = d.brand_name === MASKED;
          const name =
            (masked ? undefined : (d.brand_name as string)) || ingredientNames || 'Unknown';
          const qualifiers = [
            masked ? `brand masked: ${MASKED}` : null,
            [
              d.route ? `via ${d.route}` : null,
              d.administered_by ? `by ${d.administered_by}` : null,
            ]
              .filter(Boolean)
              .join(', '),
          ]
            .filter(Boolean)
            .join('; ');
          lines.push(`- ${recordItem(`${name}${qualifiers ? ` (${qualifiers})` : ''}`)}`);
          /**
           * Ingredient doses, lot number, dosage form, manufacturer, ATC code — a
           * masked manufacturer name labelled the way the brand is, never shown as a firm.
           */
          const maker = d.manufacturer as Record<string, unknown> | undefined;
          const remaining =
            maker?.name === MASKED
              ? {
                  ...d,
                  manufacturer: [`name masked: ${MASKED}`, renderValue({ ...maker, name: null })]
                    .filter(Boolean)
                    .join('; '),
                }
              : d;
          lines.push(
            ...formatRemainingFields(
              remaining,
              new Set(['brand_name', 'route', 'administered_by']),
            ),
          );
        }
        // A blank line ends the list; without it the next line continues the last item.
        lines.push('');
      }

      // One status per group of animals, so each keeps its own count.
      lines.push(
        ...listBlock(
          'Outcomes',
          (r.outcome as Record<string, unknown>[] | undefined) ?? [],
          (o) => [o.medical_status || 'Unknown'],
          ['medical_status'],
        ),
      );

      // Reporter and type
      if (r.primary_reporter) lines.push(recordLine`**Reporter:** ${r.primary_reporter}`);
      if (r.type_of_information) lines.push(recordLine`**Type:** ${r.type_of_information}`);
      if (r.foreign_or_domestic) lines.push(recordLine`**Origin:** ${r.foreign_or_domestic}`);

      /**
       * Render remaining top-level fields — the serious_ae code, receiver,
       * secondary reporter, treatment context, health assessment, counts.
       */
      const rendered = new Set([
        'unique_aer_id_number',
        'original_receive_date',
        'animal',
        'reaction',
        'drug',
        'outcome',
        'primary_reporter',
        'type_of_information',
        'foreign_or_domestic',
      ]);
      const numberInfo = [
        r.number_of_animals_treated ? `treated: ${r.number_of_animals_treated}` : null,
        r.number_of_animals_affected ? `affected: ${r.number_of_animals_affected}` : null,
      ]
        .filter(Boolean)
        .join(', ');
      if (numberInfo) lines.push(recordLine`**Animals:** ${numberInfo}`);
      rendered.add('number_of_animals_treated');
      rendered.add('number_of_animals_affected');

      lines.push(...formatRemainingFields(r, rendered));
      lines.push('');
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
