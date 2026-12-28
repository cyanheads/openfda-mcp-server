/**
 * @fileoverview Tests for openfda_describe_fields tool.
 * @module tests/mcp-server/tools/definitions/describe-fields.tool.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it } from 'vitest';

import { describeFieldsTool } from '@/mcp-server/tools/definitions/describe-fields.tool.js';
import { getCatalogedEndpoints } from '@/mcp-server/tools/field-catalog.js';
import { codeLiteralsIn, renderCommonMark } from '../../../helpers/commonmark.js';
import { textOf, textOfResult } from '../../../helpers/content.js';

describe('openfda_describe_fields', () => {
  let ctx: ReturnType<typeof createMockContext<typeof describeFieldsTool.errors>>;

  beforeEach(() => {
    ctx = createMockContext({ errors: describeFieldsTool.errors });
  });

  it('returns groups for drug/event', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/event' }),
      ctx,
    );

    expect(result.endpoint).toBe('drug/event');
    expect(result.groups.length).toBeGreaterThan(0);
    expect(result.queryTips).toBeTruthy();
  });

  // #90 fold-in — the coded drug/event fields carry their code meanings and
  // count form in the content[] table.
  it('renders the coded drug/event fields with their code meanings (#90)', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/event' }),
      ctx,
    );
    const text = textOf(describeFieldsTool.format!(result));

    expect(text).toMatch(
      /^\| `patient\.patientonsetageunit` \| string \| not countable \| not sortable \| any \| [^|]*802 = month[^|]*\|$/m,
    );
    expect(text).toMatch(
      /^\| `patient\.drug\.actiondrug` \| string \| `patient\.drug\.actiondrug` \| not sortable \| any \| [^|]*1 = drug withdrawn[^|]*\|$/m,
    );
  });

  it('returns groups for drug/shortages', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/shortages' }),
      ctx,
    );

    expect(result.endpoint).toBe('drug/shortages');
    // Should include status and generic_name fields
    const allPaths = result.groups.flatMap((g) => g.fields.map((f) => f.path));
    expect(allPaths).toContain('status');
    expect(allPaths).toContain('generic_name');
    expect(allPaths).toContain('therapeutic_category');
  });

  it('returns groups for device/510k', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'device/510k' }),
      ctx,
    );

    expect(result.endpoint).toBe('device/510k');
    const allPaths = result.groups.flatMap((g) => g.fields.map((f) => f.path));
    expect(allPaths).toContain('k_number');
    expect(allPaths).toContain('applicant');
  });

  it('every field entry has path, type, and note', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/event' }),
      ctx,
    );

    for (const group of result.groups) {
      for (const field of group.fields) {
        expect(field.path).toBeTruthy();
        expect(field.type).toBeTruthy();
        expect(field.note).toBeTruthy();
      }
    }
  });

  it('format renders a markdown table with field paths', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/shortages' }),
      ctx,
    );
    const content = describeFieldsTool.format!(result);

    const text = textOf(content);
    expect(text).toContain('drug/shortages');
    expect(text).toContain('| `generic_name`');
    expect(text).toContain('| `status`');
    expect(text).toContain('Query tips:');
  });

  it('format includes all groups as headings', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'animalandveterinary/event' }),
      ctx,
    );
    const content = describeFieldsTool.format!(result);

    const text = textOf(content);
    expect(text).toContain('### Report');
    expect(text).toContain('### Animal');
    expect(text).toContain('### Drug');
  });

  it('queryTips tells how to group AND with OR, and what a word with no field does', async () => {
    const result = await runToolContract(describeFieldsTool, { endpoint: 'drug/label' });
    const { queryTips } = result.structuredContent as { queryTips: string };

    expect(queryTips).toContain('(a:"x" OR b:"y") AND c:"z"');
    expect(queryTips).toContain('searches a word with no field in every field');
    expect(textOfResult(result)).toContain(queryTips);
  });

  it('queryTips says what the letter-case column is for (#156)', async () => {
    const result = await runToolContract(describeFieldsTool, { endpoint: 'drug/shortages' });
    const { queryTips } = result.structuredContent as { queryTips: string };
    expect(queryTips).toContain('Letter case is the case a value matches in');
    expect(textOfResult(result)).toContain(queryTips);
  });

  it('queryTips says what a year or month alone means, and gives field groups no rule of their own (#155)', async () => {
    const result = await runToolContract(describeFieldsTool, { endpoint: 'drug/shortages' });
    const { queryTips } = result.structuredContent as { queryTips: string };

    expect(queryTips).toContain('a year or month alone (2024, 2024-01) means all of it');
    expect(queryTips).not.toContain('Inside a field group');
    expect(textOfResult(result)).toContain(queryTips);
  });

  it('queryTips mentions syntax reminders', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/label' }),
      ctx,
    );

    expect(result.queryTips).toContain('.exact');
    expect(result.queryTips).toContain('AND');
  });

  // Issue #34 — the tips used to present .exact as the default for every string
  // field, steering callers straight into "Nothing to count" on the identifier
  // fields openFDA already indexes as keywords.
  it('queryTips does not present .exact as the default for string fields', async () => {
    const { queryTips } = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/ndc' }),
      ctx,
    );

    expect(queryTips).not.toContain('Append .exact to string fields');
    expect(queryTips).toMatch(/count identifier fields bare/i);
    expect(queryTips).toContain('product_ndc');
    expect(queryTips).toMatch(/free-text fields/i);
  });

  // Issue #62 — drug/shortages dates answer 404 to every YYYYMMDD query, so the
  // generic tip defers to the field note, which names the accepted forms.
  it('queryTips defers the date format to the field note (#62)', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/shortages' }),
      ctx,
    );

    expect(result.queryTips).not.toContain('Date fields accept YYYYMMDD format');
    expect(result.queryTips).toMatch(/unless the field's note names another form/);

    const text = textOf(describeFieldsTool.format!(result));
    expect(text).toMatch(
      /\| `update_date` \| date \| `update_date` \| `update_date` \| any \| [^|]*\[2026-01-01 TO 2026-12-31\][^|]*\|$/m,
    );
  });

  // The tips are where a caller learns query syntax before writing a `search`, so
  // they state the delimiter rule the handlers enforce locally. They also must not
  // promise that counting an analyzed field bare tallies its words — openFDA
  // refuses that with illegal_argument_exception (drug/label openfda.brand_name).
  it('queryTips states the delimiter rule and the .exact direction for free-text fields', async () => {
    const { queryTips } = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/label' }),
      ctx,
    );

    expect(queryTips).toMatch(/must close/i);
    expect(queryTips).toContain('/regular expression/');
    expect(queryTips).toContain('M/D/YYYY becomes YYYY-MM-DD');
    expect(queryTips).toMatch(/cannot end on a backslash/i);
    expect(queryTips).toContain('openfda.brand_name.exact');
    expect(queryTips).not.toMatch(/tallies individual words/i);
  });

  // Issue #49 — every field carries the count expression a live probe verified,
  // so a caller can pick a countable field before openfda_count_values rejects it.
  describe('count expression (#49)', () => {
    const countAsByPath = (result: {
      groups: { fields: { path: string; countAs: string | null }[] }[];
    }) => new Map(result.groups.flatMap((g) => g.fields.map((f) => [f.path, f.countAs] as const)));

    it('marks the uncountable device/classification fields and names the .exact form', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'device/classification' }),
        ctx,
      );
      const countAs = countAsByPath(result);

      for (const path of [
        'device_class',
        'product_code',
        'implant_flag',
        'life_sustain_support_flag',
        'gmp_exempt_flag',
        'third_party_flag',
      ]) {
        expect(countAs.get(path)).toBeNull();
      }
      expect(countAs.get('medical_specialty_description')).toBe(
        'medical_specialty_description.exact',
      );
      expect(countAs.get('openfda.k_number')).toBe('openfda.k_number');
    });

    // #96 — the classification fields a product-code lookup reads, with their probed forms.
    it('lists the device/classification submission type and malfunction-reporting fields on both surfaces', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'device/classification' }),
        ctx,
      );
      const countAs = countAsByPath(result);
      expect(countAs.get('submission_type_id')).toBeNull();
      expect(countAs.get('summary_malfunction_reporting')).toBe('summary_malfunction_reporting');
      expect(countAs.get('openfda.pma_number')).toBe('openfda.pma_number');

      const text = textOf(describeFieldsTool.format!(result));
      expect(text).toMatch(
        /^\| `submission_type_id` \| string \| not countable \| not sortable \| any \| [^|]*"4" = 510\(k\) exempt[^|]*\|$/m,
      );
      expect(text).toMatch(
        /^\| `device_class` \| string \| not countable \| not sortable \| any \| [^|]*"f" \(HDE[^|]*\|$/m,
      );
      expect(text).toContain(
        '| `summary_malfunction_reporting` | string | `summary_malfunction_reporting` | `summary_malfunction_reporting` |',
      );
    });

    // #107 — the original-packager flag, the filter that isolates the NDA holder's label.
    // #117 — counts both ways, sorts only as .exact.
    it('lists drug/label openfda.is_original_packager as a boolean on both surfaces', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/label' }),
        ctx,
      );
      const field = result.groups
        .flatMap((g) => g.fields)
        .find((f) => f.path === 'openfda.is_original_packager');
      expect(field).toMatchObject({
        type: 'boolean',
        countAs: 'openfda.is_original_packager',
        sortAs: 'openfda.is_original_packager.exact',
      });
      expect(textOf(describeFieldsTool.format!(result))).toContain(
        '| `openfda.is_original_packager` | boolean | `openfda.is_original_packager` | `openfda.is_original_packager.exact` |',
      );
    });

    it('renders the count and sort expressions in the content[] table', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'device/classification' }),
        ctx,
      );
      const text = textOf(describeFieldsTool.format!(result));

      expect(text).toContain(
        '| Field path | Type | Count as | Sort as | Letter case | Description |',
      );
      expect(text).toMatch(/\| `device_class` \| string \| not countable \| not sortable \|/);
      expect(text).toContain(
        '| `medical_specialty_description` | string | `medical_specialty_description.exact` | `medical_specialty_description.exact` |',
      );
    });

    it('queryTips points at the per-field count and sort expressions and notes automatic form rewrite (#151)', async () => {
      const { queryTips } = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/enforcement' }),
        ctx,
      );

      expect(queryTips).toMatch(/countAs/);
      expect(queryTips).toMatch(/sortAs/);
      expect(queryTips).toMatch(/either bare or \.exact works/i);
    });

    // #89 — the Drugs@FDA product name, which openfda.brand_name misses on every
    // application openFDA never harmonized.
    it('lists drug/drugsfda products.brand_name with count and sort form .exact on both surfaces', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/drugsfda' }),
        ctx,
      );

      expect(countAsByPath(result).get('products.brand_name')).toBe('products.brand_name.exact');
      expect(textOf(describeFieldsTool.format!(result))).toContain(
        '| `products.brand_name` | string | `products.brand_name.exact` | `products.brand_name.exact` |',
      );
    });
  });

  /**
   * #156 — the case a value must be in, per form, reaches both surfaces: the
   * `letterCase` string in structuredContent is the Letter case cell in content[].
   */
  describe('letter case (#156)', () => {
    it.each([
      ['device/510k', 'product_code', 'upper'],
      ['device/510k', 'k_number', '.exact: upper'],
      ['device/510k', 'applicant', '.exact: as stored'],
      ['device/510k', 'decision_date', 'any'],
      ['device/udi', 'is_rx', 'lower'],
      ['drug/shortages', 'status', 'as stored'],
    ])('%s %s reads %j on both surfaces', async (endpoint, path, letterCase) => {
      const result = await runToolContract(describeFieldsTool, { endpoint });

      expect(result.isError).toBeFalsy();
      const { groups } = result.structuredContent as {
        groups: { fields: { letterCase: string; path: string }[] }[];
      };
      expect(groups.flatMap((g) => g.fields).find((f) => f.path === path)?.letterCase).toBe(
        letterCase,
      );
      const row = textOfResult(result)
        .split('\n')
        .find((line) => line.startsWith(`| \`${path}\` |`));
      expect(row?.split(' | ')[4]).toBe(letterCase);
    });

    it('keeps the cell short on every cataloged field', async () => {
      for (const endpoint of getCatalogedEndpoints()) {
        const { groups } = await describeFieldsTool.handler(
          describeFieldsTool.input.parse({ endpoint }),
          ctx,
        );
        for (const { letterCase, path } of groups.flatMap((g) => g.fields)) {
          expect(letterCase, `${endpoint} ${path}`).toMatch(
            /^(?:any|(?:\.exact: )?(?:upper|lower|as stored))$/,
          );
        }
      }
    });
  });

  // #162 — the lists a barcode or lot number is looked up in.
  it('lists the recall code lists on both surfaces, neither countable nor sortable (#162)', async () => {
    for (const [endpoint, paths] of [
      ['device/recall', ['code_info']],
      ['device/enforcement', ['code_info', 'more_code_info']],
    ] as const) {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint }),
        ctx,
      );
      const text = textOf(describeFieldsTool.format!(result));
      for (const path of paths) {
        expect(result.groups.flatMap((g) => g.fields).find((f) => f.path === path)).toMatchObject({
          type: 'string',
          countAs: null,
          sortAs: null,
          letterCase: 'any',
        });
        expect(text).toContain(`| \`${path}\` | string | not countable | not sortable | any |`);
      }
    }
  });

  // #117 + #129 — sortAs alongside countAs and newly cataloged join/filter fields.
  describe('sortAs (#117) and newly cataloged fields (#129)', () => {
    it('surfaces sortAs: null / not sortable for fields that count bare but cannot sort', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/event' }),
        ctx,
      );
      const fields = new Map(
        result.groups.flatMap((g) => g.fields.map((f) => [f.path, f] as const)),
      );
      expect(fields.get('patient.patientweight')).toMatchObject({
        type: 'float',
        countAs: 'patient.patientweight',
        sortAs: null,
      });
      expect(fields.get('patient.patientonsetage')).toMatchObject({
        type: 'float',
        countAs: 'patient.patientonsetage',
        sortAs: null,
      });
      expect(fields.get('seriousnessdeath')).toMatchObject({
        type: 'string',
        countAs: 'seriousnessdeath',
        sortAs: 'seriousnessdeath',
      });
      expect(fields.get('seriousnesscongenitalanomali')).toMatchObject({
        type: 'string',
        countAs: 'seriousnesscongenitalanomali',
        sortAs: 'seriousnesscongenitalanomali',
      });
      expect(fields.get('occurcountry')).toMatchObject({
        type: 'string',
        countAs: 'occurcountry.exact',
        sortAs: 'occurcountry.exact',
      });

      const text = textOf(describeFieldsTool.format!(result));
      expect(text).toContain(
        '| `patient.patientweight` | float | `patient.patientweight` | not sortable |',
      );
      expect(text).toContain(
        '| `patient.patientonsetage` | float | `patient.patientonsetage` | not sortable |',
      );
      expect(text).toContain(
        '| `seriousnessdeath` | string | `seriousnessdeath` | `seriousnessdeath` |',
      );
      expect(text).toContain(
        '| `seriousnesscongenitalanomali` | string | `seriousnesscongenitalanomali` | `seriousnesscongenitalanomali` |',
      );
    });

    it('surfaces device/recall, enforcement, drug/shortages, and drug/drugsfda #129 fields on both surfaces', async () => {
      const recall = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'device/recall' }),
        ctx,
      );
      const recallText = textOf(describeFieldsTool.format!(recall));
      expect(recallText).toContain('| `k_numbers` | string | `k_numbers` | `k_numbers` |');
      expect(recallText).toContain(
        '| `distribution_pattern` | string | not countable | not sortable |',
      );

      const enforcement = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/enforcement' }),
        ctx,
      );
      const eventId = enforcement.groups
        .flatMap((g) => g.fields)
        .find((f) => f.path === 'event_id');
      expect(eventId).toMatchObject({ type: 'string', countAs: 'event_id', sortAs: null });
      expect(textOf(describeFieldsTool.format!(enforcement))).toContain(
        '| `event_id` | string | `event_id` | not sortable |',
      );

      const shortages = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/shortages' }),
        ctx,
      );
      const shortagesText = textOf(describeFieldsTool.format!(shortages));
      expect(shortagesText).toContain(
        '| `shortage_reason` | string | `shortage_reason.exact` | `shortage_reason.exact` |',
      );
      expect(shortagesText).toContain(
        '| `resolved_note` | string | `resolved_note` | `resolved_note` |',
      );

      const drugsfda = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/drugsfda' }),
        ctx,
      );
      const drugsfdaText = textOf(describeFieldsTool.format!(drugsfda));
      expect(drugsfdaText).toContain(
        '| `products.active_ingredients.name` | string | `products.active_ingredients.name.exact` | `products.active_ingredients.name.exact` |',
      );
      expect(drugsfdaText).toContain('TA = tentative approval');
    });
  });

  /**
   * Endpoints this batch catalogs (#93, #94, #95): each is describable, and a
   * field's count form reaches both surfaces — `countAs` in structuredContent,
   * the Count-as cell in the content[] table.
   */
  describe.each<[string, string, string, string | null, string | null, string]>([
    [
      'drug/orangebook',
      'Patents',
      'patents.patent_number',
      'patents.patent_number',
      'patents.patent_number',
      'string',
    ],
    ['transparency/crl', 'Text', 'text', null, null, 'string'],
    ['other/nsde', 'Package', 'package_ndc11', 'package_ndc11', 'package_ndc11', 'string'],
    [
      'cosmetic/event',
      'Products and reactions',
      'reactions',
      'reactions.exact',
      'reactions.exact',
      'string',
    ],
  ])('%s', (endpoint, groupLabel, path, countAs, sortAs, type) => {
    it(`lists ${path} under ${groupLabel} on both surfaces`, async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint }),
        ctx,
      );
      expect(result.endpoint).toBe(endpoint);
      const group = result.groups.find((g) => g.label === groupLabel);
      expect(group?.fields.find((f) => f.path === path)).toMatchObject({ type, countAs, sortAs });

      const text = textOf(describeFieldsTool.format!(result));
      expect(text).toContain(`## Searchable fields — \`${endpoint}\``);
      expect(text).toContain(`### ${groupLabel}`);
      const countCell = countAs === null ? 'not countable' : `\`${countAs}\``;
      const sortCell = sortAs === null ? 'not sortable' : `\`${sortAs}\``;
      expect(text).toContain(`| \`${path}\` | ${type} | ${countCell} | ${sortCell} |`);
      for (const field of result.groups.flatMap((g) => g.fields)) {
        expect(text).toContain(`| \`${field.path}\` | ${field.type} |`);
      }
    });
  });

  /**
   * #136 — the 510(k) and PMA fields a review-time, panel, or supplement question
   * needs: every field reaches both surfaces, and one field per count and sort
   * form shows its expression in each.
   */
  describe.each<[string, number, [string, string, string | null, string | null][]]>([
    [
      'device/510k',
      21,
      [
        ['date_received', 'date', 'date_received', 'date_received'],
        ['advisory_committee', 'string', 'advisory_committee.exact', 'advisory_committee.exact'],
        ['country_code', 'string', 'country_code', 'country_code'],
        ['decision_description', 'string', null, null],
        [
          'openfda.registration_number',
          'string',
          'openfda.registration_number',
          'openfda.registration_number',
        ],
        ['openfda.fei_number', 'string', 'openfda.fei_number', 'openfda.fei_number'],
      ],
    ],
    [
      'device/pma',
      20,
      [
        ['supplement_number', 'string', 'supplement_number', 'supplement_number'],
        ['supplement_type', 'string', 'supplement_type.exact', 'supplement_type.exact'],
        ['supplement_reason', 'string', null, null],
        ['openfda.device_class', 'string', 'openfda.device_class', 'openfda.device_class'],
        [
          'openfda.registration_number',
          'string',
          'openfda.registration_number',
          'openfda.registration_number',
        ],
        ['openfda.fei_number', 'string', 'openfda.fei_number', 'openfda.fei_number'],
      ],
    ],
  ])('%s (#136)', (endpoint, total, rows) => {
    it(`lists ${total} fields with countAs and sortAs on both surfaces`, async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint }),
        ctx,
      );
      const fields = result.groups.flatMap((g) => g.fields);
      expect(fields).toHaveLength(total);

      const text = textOf(describeFieldsTool.format!(result));
      for (const [path, type, countAs, sortAs] of rows) {
        expect(
          fields.find((f) => f.path === path),
          path,
        ).toMatchObject({ type, countAs, sortAs });
        const countCell = countAs === null ? 'not countable' : `\`${countAs}\``;
        const sortCell = sortAs === null ? 'not sortable' : `\`${sortAs}\``;
        expect(text).toContain(`| \`${path}\` | ${type} | ${countCell} | ${sortCell} |`);
      }
      for (const field of fields) expect(text).toContain(`| \`${field.path}\` | ${field.type} |`);
    });
  });

  /**
   * drug/shortages harmonized openfda leaves: every field reaches both surfaces,
   * and one field per count and sort form shows its expression in each, so
   * openfda_search_drug_shortages callers can find openfda.generic_name.
   */
  it('lists 33 drug/shortages fields with the openfda leaves on both surfaces', async () => {
    const result = await describeFieldsTool.handler(
      describeFieldsTool.input.parse({ endpoint: 'drug/shortages' }),
      ctx,
    );
    const fields = result.groups.flatMap((g) => g.fields);
    expect(fields).toHaveLength(33);

    const text = textOf(describeFieldsTool.format!(result));
    const rows: [string, string, string, string][] = [
      ['status', 'string', 'status', 'status'],
      [
        'openfda.generic_name',
        'string',
        'openfda.generic_name.exact',
        'openfda.generic_name.exact',
      ],
      ['openfda.package_ndc', 'string', 'openfda.package_ndc.exact', 'openfda.package_ndc.exact'],
    ];
    for (const [path, type, countAs, sortAs] of rows) {
      expect(
        fields.find((f) => f.path === path),
        path,
      ).toMatchObject({ type, countAs, sortAs });
      expect(text).toContain(`| \`${path}\` | ${type} | \`${countAs}\` | \`${sortAs}\` |`);
    }
    for (const field of fields) expect(text).toContain(`| \`${field.path}\` | ${field.type} |`);

    const orClause = 'generic_name:"ORAL SEMAGLUTIDE" OR openfda.generic_name:"ORAL SEMAGLUTIDE"';
    expect(fields.find((f) => f.path === 'openfda.generic_name')?.note).toContain(orClause);
    expect(text).toMatch(
      /^\| `openfda\.generic_name` \| string \| `openfda\.generic_name\.exact` \| `openfda\.generic_name\.exact` \| \.exact: upper \| [^|]*generic_name:"ORAL SEMAGLUTIDE" OR openfda\.generic_name:"ORAL SEMAGLUTIDE"[^|]*\|$/m,
    );
  });

  // Issue #16 — the count-only endpoints exposed by openfda_count_values now have
  // field catalogs, so openfda_describe_fields accepts them too.
  const countOnlyEndpoints: Array<[string, string]> = [
    ['device/classification', 'product_code'],
    ['device/registrationlisting', 'registration.registration_number'],
    ['device/udi', 'identifiers.id'],
    ['device/covid19serology', 'igg_result'],
    ['other/substance', 'unii'],
  ];

  it('accepts the five count-only endpoints in its input enum (issue #16)', () => {
    for (const [endpoint] of countOnlyEndpoints) {
      expect(() => describeFieldsTool.input.parse({ endpoint })).not.toThrow();
    }
  });

  it.each(countOnlyEndpoints)(
    'returns a representative field group for %s (issue #16)',
    async (endpoint, expectedPath) => {
      const input = describeFieldsTool.input.parse({ endpoint });
      const result = await describeFieldsTool.handler(input, ctx);

      expect(result.endpoint).toBe(endpoint);
      expect(result.groups.length).toBeGreaterThan(0);
      const allPaths = result.groups.flatMap((g) => g.fields.map((f) => f.path));
      expect(allPaths).toContain(expectedPath);
    },
  );

  it('renders every cataloged endpoint with zero unintended <em> emphasis and preserves _exists_ as code', async () => {
    for (const endpoint of getCatalogedEndpoints()) {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint }),
        ctx,
      );
      const html = renderCommonMark(textOf(describeFieldsTool.format!(result)));
      expect(html, `unexpected <em> in ${endpoint} table`).not.toContain('<em>');
      if (endpoint === 'drug/event') {
        const existsLiterals = codeLiteralsIn(html).filter((lit) => lit === '_exists_');
        expect(existsLiterals).toHaveLength(6);
      }
    }
  });

  // #181, #182, #183 — what a caller has to know before reading one of FDA's files.
  describe('file datasets (#181, #182, #183)', () => {
    const FILES = ['drug/purplebook', 'drug/rems', 'device/ai-enabled'];

    it.each([
      ['drug/purplebook', 'license_type', 'license_type:"351(k)" covers both'],
      ['drug/purplebook', 'license_type', 'It belongs to a presentation, not a BLA'],
      ['drug/purplebook', 'marketing_status', 'other than safety, purity, and potency'],
      ['drug/purplebook', 'marketing_status', 'A revoked license can still read "Rx"'],
      ['drug/purplebook', 'ref_product_proprietary_name', 'Pebrilzo, BLA761501'],
      ['drug/purplebook', 'strength', 'can lack a multiplication sign'],
      ['drug/purplebook', 'first_licensure_date', 'Absent does not mean none'],
      ['drug/purplebook', 'orphan_exclusivity_expiration_date', 'does not mean no exclusivity'],
      ['drug/rems', 'status', 'search the drug again with status:current'],
      [
        'device/ai-enabled',
        'submission_number',
        'pma_number:"P130020" AND supplement_number:"S005"',
      ],
      ['device/ai-enabled', 'submission_number', 'k_number on pathway "510k"'],
      ['device/ai-enabled', 'device_name', 'may still use AI'],
      ['device/ai-enabled', 'company', 'not always spelled as applicant'],
      ['device/ai-enabled', 'panel', '"Clinical Toxcicology", misspelled'],
    ])('%s says on both surfaces of %s: %s', async (endpoint, path, fact) => {
      const result = await runToolContract(describeFieldsTool, { endpoint });
      const { groups } = result.structuredContent as {
        groups: { fields: { note: string; path: string }[] }[];
      };
      const note = groups.flatMap((g) => g.fields).find((f) => f.path === path)?.note;
      expect(note).toContain(fact);
      expect(textOfResult(result)).toContain(fact);
    });

    it('says in the group headings what the REMS flags and products cover', async () => {
      const text = textOfResult(
        await runToolContract(describeFieldsTool, { endpoint: 'drug/rems' }),
      );
      expect(text).toContain('newest version (pair with status');
      expect(text).toContain('every product that was ever in the program');
    });

    it.each(FILES)('gives %s tips that are true of a file', async (endpoint) => {
      const { queryTips } = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint }),
        ctx,
      );
      expect(queryTips).not.toMatch(/openFDA|countAs|sortAs/);
      expect(queryTips).toContain('A field not listed here is an error, not zero matches.');
      expect(queryTips).toContain('openfda_count_values does not take this dataset');
      expect(queryTips).toContain('GROUP BY in openfda_dataframe_query');
    });

    it('renders the tips on content[] with no character read as Markdown', async () => {
      const result = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/rems' }),
        ctx,
      );
      const html = renderCommonMark(textOf(describeFieldsTool.format!(result)));
      const rendered = html
        .slice(html.indexOf('Query tips:'))
        .replace(/<[^>]*>/g, '')
        .replaceAll('&quot;', '"');
      expect(rendered).toContain(result.queryTips);
    });

    it('keeps the openFDA tips on an openFDA endpoint', async () => {
      const { queryTips } = await describeFieldsTool.handler(
        describeFieldsTool.input.parse({ endpoint: 'drug/orangebook' }),
        ctx,
      );
      expect(queryTips).toContain('openFDA gives AND and OR no precedence');
    });
  });
});
