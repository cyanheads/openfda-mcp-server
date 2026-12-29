/**
 * @fileoverview Tests for the openFDA field catalog — the per-field count
 * annotation, the paths it advertises, and the count-expression lookup.
 * @module tests/mcp-server/tools/field-catalog.test
 */

import { describe, expect, it } from 'vitest';

import {
  type Countable,
  caseSensitiveField,
  countVerdict,
  ENDPOINT_SEARCH_ROUTES,
  type FieldEntry,
  formatFieldHint,
  getCatalogedEndpoints,
  getFieldGroups,
  isCatalogedNonDateField,
  isFileEndpoint,
  isWholeValue,
  joinedWordStandsAlone,
  LONE_JOINED_WORDS,
  letterCase,
  OBJECT_ARRAY_PATHS,
  perRecordIdGuidance,
  SINGLE_ENTRY_ARRAYS,
  type Sortable,
  sortExpression,
  sortVerdict,
} from '@/mcp-server/tools/field-catalog.js';

const allEntries = () =>
  getCatalogedEndpoints().flatMap((endpoint) =>
    (getFieldGroups(endpoint) ?? []).flatMap((g) => g.fields.map((field) => ({ endpoint, field }))),
  );

/** Every cataloged field of an endpoint, in catalog order. */
const fieldsOf = (endpoint: string) => (getFieldGroups(endpoint) ?? []).flatMap((g) => g.fields);

/** The cataloged entry for one path, or undefined. */
const entryAt = (endpoint: string, path: string) => fieldsOf(endpoint).find((f) => f.path === path);

describe('field catalog', () => {
  // #49 — the annotation is the only source of countability a caller gets; an
  // entry without one would silently fall back to the hedged two-direction hint.
  it('annotates every entry with a verified count form', () => {
    const entries = allEntries();
    expect(entries.length).toBeGreaterThan(200);

    const missing = entries.filter(
      ({ field }) => !['bare', 'exact', 'both', 'none'].includes(field.countable),
    );
    expect(missing.map(({ endpoint, field }) => `${endpoint} ${field.path}`)).toEqual([]);
  });

  // #117 — single-key sortability diverges from countability on 15+ fields, so
  // every catalog entry carries its own live-verified sort form.
  it('annotates every entry with a verified sort form (#117)', () => {
    const entries = allEntries();
    expect(entries.length).toBeGreaterThan(300);

    const missing = entries.filter(
      ({ field }) => !['bare', 'exact', 'both', 'none'].includes(field.sortable),
    );
    expect(missing.map(({ endpoint, field }) => `${endpoint} ${field.path}`)).toEqual([]);
  });

  /**
   * #156 — which form of a path matches only as stored, and in what case the
   * values are stored, come from a probe like the count and sort forms do. An
   * entry without a ruling would send a value openFDA cannot match, unnamed.
   */
  describe('letter case (#156)', () => {
    it('annotates every entry with the forms that match only as stored', () => {
      const missing = allEntries().filter(
        ({ field }) => !['bare', 'exact', 'both', 'none'].includes(field.caseSensitive),
      );
      expect(missing.map(({ endpoint, field }) => `${endpoint} ${field.path}`)).toEqual([]);
    });

    it('records a stored case or a value list, never both, and only where case matters', () => {
      const wrong = allEntries().filter(({ field }) => {
        const { caseSensitive, storedCase, storedValues } = field;
        if (caseSensitive === 'none') return storedCase !== undefined || storedValues !== undefined;
        return storedCase !== undefined && storedValues !== undefined;
      });
      expect(wrong.map(({ endpoint, field }) => `${endpoint} ${field.path}`)).toEqual([]);
    });

    it('lists no value twice in different letter cases, which would leave no one spelling to send', () => {
      const lists = allEntries().flatMap(({ endpoint, field }) =>
        field.storedValues
          ? [{ name: `${endpoint} ${field.path}`, values: field.storedValues }]
          : [],
      );
      expect(lists).toHaveLength(40);
      for (const { name, values } of lists) {
        expect(values.length, name).toBeGreaterThan(0);
        expect(new Set(values.map((value) => value.toLowerCase())).size, name).toBe(values.length);
      }
    });

    /**
     * Probed 2026-12-21: each stored value searched as stored, lowercase, and
     * uppercase, with a regular expression over the whole index for "no stored
     * value holds a lowercase letter".
     */
    it.each<[string, string, Partial<FieldEntry>]>([
      ['drug/drugsfda', 'application_number', { caseSensitive: 'bare', storedCase: 'upper' }],
      ['drug/drugsfda', 'sponsor_name', { caseSensitive: 'bare', storedCase: 'never-lower' }],
      ['device/510k', 'product_code', { caseSensitive: 'bare', storedCase: 'upper' }],
      ['device/510k', 'country_code', { caseSensitive: 'both', storedCase: 'upper' }],
      ['device/recall', 'k_numbers', { caseSensitive: 'bare', storedCase: 'upper' }],
      ['device/udi', 'is_rx', { caseSensitive: 'bare', storedCase: 'lower' }],
      [
        'drug/shortages',
        'status',
        { caseSensitive: 'bare', storedValues: ['Current', 'To Be Discontinued', 'Resolved'] },
      ],
      [
        'food/event',
        'consumer.gender',
        { caseSensitive: 'bare', storedValues: ['Female', 'Male'] },
      ],
      ['drug/shortages', 'generic_name', { caseSensitive: 'exact' }],
      ['drug/drugsfda', 'openfda.brand_name', { caseSensitive: 'exact', storedCase: 'upper' }],
      // The one `.exact` form that ignores case.
      ['drug/event', 'patient.reaction.reactionmeddrapt', { caseSensitive: 'none' }],
      ['device/classification', 'device_class', { caseSensitive: 'none' }],
    ])('rules %s %s as %j', (endpoint, path, ruling) => {
      const entry = entryAt(endpoint, path);
      expect({
        caseSensitive: entry?.caseSensitive,
        ...(entry?.storedCase ? { storedCase: entry.storedCase } : {}),
        ...(entry?.storedValues ? { storedValues: entry.storedValues } : {}),
      }).toEqual(ruling);
    });

    // Each holds a lowercase or mixed-case value a rewrite would turn into another record's.
    it.each([
      ['device/recall', 'product_code'],
      ['device/recall', 'pma_numbers'],
      ['device/pma', 'docket_number'],
      ['device/udi', 'identifiers.id'],
      ['drug/label', 'set_id'],
      ['other/nsde', 'package_ndc11'],
      ['other/nsde', 'marketing_category'],
      ['other/substance', 'codes.code_system'],
    ])('gives %s %s no spelling to rewrite a value to', (endpoint, path) => {
      const entry = entryAt(endpoint, path);
      expect(entry?.caseSensitive).toBe('bare');
      expect(entry?.storedCase).toBeUndefined();
      expect(entry?.storedValues).toBeUndefined();
    });

    // A field with no settled case is left as typed, so what its values hold is not recorded.
    it('records that a value can hold AND only where the letter case is settled', () => {
      const holding = allEntries().filter(({ field }) => field.storesAnd);
      expect(holding.filter(({ field }) => !field.storedCase && !field.storedValues)).toEqual([]);
      expect(entryAt('drug/drugsfda', 'sponsor_name')?.storesAnd).toBe(true); // SMITH AND NEPHEW
      expect(entryAt('drug/drugsfda', 'openfda.generic_name')?.storesAnd).toBe(true);
      expect(entryAt('drug/drugsfda', 'openfda.route')?.storesAnd).toBeUndefined();
      expect(entryAt('device/510k', 'product_code')?.storesAnd).toBeUndefined();
    });

    /*
     * #178 — probed 2026-12-28. On these five, common values share a record with
     * another (11 to 14 of the pairs tried) and none of the pairs is stored as one
     * name. The words a `field:( … )` search joins go out in uppercase, so each has
     * to store only that.
     */
    it('reads and as joining two values on the five fields that list several per record', () => {
      const joining = getCatalogedEndpoints().flatMap((endpoint) =>
        (getFieldGroups(endpoint) ?? [])
          .flatMap((group) => group.fields)
          .filter((field) => field.andJoins)
          .map((field) => {
            expect(field, field.path).toMatchObject({ storedCase: 'upper', storesAnd: true });
            return `${endpoint} ${field.path}`;
          }),
      );
      expect(joining.toSorted()).toEqual([
        'drug/event patient.drug.activesubstance.activesubstancename',
        'drug/event patient.drug.openfda.brand_name',
        'drug/event patient.drug.openfda.generic_name',
        'drug/ndc active_ingredients.name',
        'food/event reactions',
      ]);
    });

    /*
     * #187 — read 2026-12-28: every stored value of a field with under 1,000, and a
     * regular expression over the whole index for the rest. On these a list with a
     * hyphenated word in it answers today (`openfda.route.exact:(ORAL "INTRA-ARTICULAR")`,
     * 46,697 labels) and one value of the same words never does.
     */
    it('lists the fields whose hyphenated and slashed values stand alone', () => {
      expect(LONE_JOINED_WORDS).toEqual({
        'drug/event': [
          'safetyreportid',
          'primarysource.reportercountry',
          'patient.drug.openfda.route',
        ],
        'drug/label': ['openfda.route', 'set_id'],
        'drug/enforcement': ['recall_number', 'voluntary_mandated', 'openfda.route'],
        'drug/ndc': ['product_ndc', 'dosage_form', 'route'],
        'drug/drugsfda': ['submissions.review_priority', 'openfda.route'],
        'drug/orangebook': [
          'products.route',
          'patents.patent_use_code',
          'exclusivity.exclusivity_code',
        ],
        'drug/shortages': [
          'package_ndc',
          'openfda.route',
          'openfda.product_ndc',
          'openfda.package_ndc',
          'openfda.spl_id',
          'openfda.spl_set_id',
        ],
        'food/enforcement': ['recall_number', 'voluntary_mandated'],
        'cosmetic/event': ['legacy_report_id', 'event_date'],
        'device/event': [
          'report_number',
          'device.device_report_product_code',
          'device.model_number',
          'device.catalog_number',
          'device.openfda.medical_specialty_description',
        ],
        'device/510k': ['clearance_type', 'openfda.medical_specialty_description'],
        'device/pma': [
          'docket_number',
          'advisory_committee_description',
          'openfda.medical_specialty_description',
        ],
        'device/recall': [
          'product_res_number',
          'product_code',
          'pma_numbers',
          'openfda.medical_specialty_description',
        ],
        'device/enforcement': ['recall_number', 'voluntary_mandated'],
        'device/classification': ['medical_specialty_description'],
        'device/registrationlisting': ['products.openfda.medical_specialty_description'],
        'device/udi': [
          'identifiers.id',
          'identifiers.issuing_agency',
          'public_device_record_key',
          'catalog_number',
          'product_codes.openfda.medical_specialty_description',
        ],
        'animalandveterinary/event': ['unique_aer_id_number', 'outcome.medical_status'],
      });
      for (const [endpoint, paths] of Object.entries(LONE_JOINED_WORDS)) {
        for (const path of paths) {
          const entry = entryAt(endpoint, path);
          // The harmonized block stores the same words on every endpoint, cataloged or not.
          const isUncataloged = /openfda\.(?:route|medical_specialty_description)$/.test(path);
          if (!entry && (isUncataloged || path === 'device.catalog_number')) continue;
          expect(entry?.type, `${endpoint} ${path}`).toBe('string');
          // A field with listed values needs no entry here.
          expect(entry?.storedValues, `${endpoint} ${path}`).toBeUndefined();
        }
      }
    });

    it.each([
      ['a listed field', 'drug/ndc', 'product_ndc', true, true],
      ['its .exact form', 'drug/label', 'openfda.route.exact', true, true],
      ['one the catalog lacks', 'drug/enforcement', 'openfda.route.exact', true, true],
      ['a field with listed values', 'drug/shortages', 'therapeutic_category', true, true],
      ['a keyword field', 'drug/drugsfda', 'sponsor_name', true, false],
      ['an .exact form', 'drug/enforcement', 'recalling_firm.exact', true, false],
      ['an .exact form the catalog lacks', 'drug/label', 'some.path.exact', true, false],
      ['a field of a device record', 'device/udi', 'brand_name.exact', true, false],
      ['a field of an FDA data file', 'drug/purplebook', 'proper_name.exact', true, false],
      ['text', 'drug/enforcement', 'recalling_firm', false, false],
      ['text of an FDA data file', 'drug/purplebook', 'proper_name', false, false],
      ['a path the catalog lacks', 'drug/label', 'some.path', false, false],
      ['a date', 'drug/enforcement', 'report_date', false, false],
      ['a number', 'drug/event', 'patient.patientonsetage', false, false],
      ['a flag', 'drug/label', 'openfda.is_original_packager', false, false],
    ])('rules on %s: %s %s', (_what, endpoint, expression, isWhole, standsAlone) => {
      expect(isWholeValue(endpoint, expression)).toBe(isWhole);
      expect(joinedWordStandsAlone(endpoint, expression)).toBe(standsAlone);
    });

    it('finds the entry by the form that matches only as stored', () => {
      const found = (endpoint: string, expression: string) =>
        caseSensitiveField(endpoint, expression)?.path;
      expect(found('drug/shortages', 'status')).toBe('status');
      expect(found('drug/shortages', 'status.exact')).toBeUndefined();
      expect(found('drug/shortages', 'generic_name')).toBeUndefined();
      expect(found('drug/shortages', 'generic_name.exact')).toBe('generic_name');
      expect(found('device/510k', 'country_code')).toBe('country_code');
      expect(found('device/510k', 'country_code.exact')).toBe('country_code');
      expect(found('drug/event', 'patient.reaction.reactionmeddrapt.exact')).toBeUndefined();
      expect(found('drug/shortages', 'package_ndc')).toBeUndefined();
      expect(found('other/unknown', 'status')).toBeUndefined();
      expect(found('drug/shortages', '__proto__')).toBeUndefined();
    });

    it.each([
      ['device/510k', 'decision_date', 'any'],
      ['device/510k', 'product_code', 'upper'],
      ['device/510k', 'country_code', 'upper'],
      ['device/udi', 'is_rx', 'lower'],
      ['drug/shortages', 'status', 'as stored'],
      ['drug/drugsfda', 'sponsor_name', 'as stored'],
      ['device/recall', 'product_code', 'as stored'],
      ['drug/drugsfda', 'openfda.brand_name', '.exact: upper'],
      ['drug/shortages', 'openfda.spl_id', '.exact: lower'],
      ['drug/shortages', 'generic_name', '.exact: as stored'],
    ])('words %s %s as %j', (endpoint, path, expected) => {
      expect(letterCase(entryAt(endpoint, path) as FieldEntry)).toBe(expected);
    });
  });

  /**
   * #184 — the fields a device lookup reads. Forms and letter case probed live
   * 2026-12-28; each limit is one a caller would otherwise read as an answer.
   */
  describe('device/udi (#184)', () => {
    it.each<[string, Countable, Sortable, string, string[]]>([
      ['mri_safety', 'exact', 'exact', '.exact: as stored', ['"MR Conditional"', 'no finding']],
      ['device_description', 'exact', 'exact', '.exact: as stored', []],
      ['device_sizes.type', 'exact', 'exact', '.exact: as stored', ['"Stent Diameter"']],
      [
        'device_sizes.value',
        'bare',
        'bare',
        'as stored',
        ['[3 TO 4] also matches 30', '"12" misses 12.0', 'device_sizes.text'],
      ],
      ['device_sizes.unit', 'bare', 'bare', 'as stored', ['"Millimeter"', 'never "mm"']],
      ['device_sizes.text', 'none', 'none', 'any', ['half of the records with sizes']],
      ['identifiers.type', 'bare', 'bare', 'as stored', ['"Unit of Use"', '"Direct Marking"']],
      ['identifiers.id', 'bare', 'bare', 'as stored', ['14 digits', 'scan', 'unit-of-use']],
      [
        'premarket_submissions.submission_number',
        'bare',
        'bare',
        'upper',
        ['31% of records', 'does not mean the device was never cleared'],
      ],
      ['public_device_record_key', 'bare', 'bare', 'lower', []],
      ['version_or_model_number', 'exact', 'exact', '.exact: as stored', ['catalog_number']],
      [
        'commercial_distribution_status',
        'exact',
        'exact',
        '.exact: as stored',
        ['still sold', 'also matches', '.exact'],
      ],
      ['record_status', 'bare', 'bare', 'as stored', ['withdrawn', 'every record']],
    ])(
      '%s counts %s, sorts %s, matches %s, and notes %j',
      (path, countable, sortable, letters, fragments) => {
        const entry = entryAt('device/udi', path) as FieldEntry;
        expect(entry).toMatchObject({ countable, sortable });
        expect(letterCase(entry)).toBe(letters);
        for (const fragment of fragments) expect(entry.note).toContain(fragment);
      },
    );

    it('sorts the licensed GMDN name in no form, and says records leave it out', () => {
      const verdict = sortVerdict('device/udi', 'gmdn_terms.name.exact');
      expect(verdict.kind).toBe('none');
      expect(countVerdict('device/udi', 'gmdn_terms.name.exact')).toEqual({ kind: 'countable' });
      expect(entryAt('device/udi', 'gmdn_terms.name')?.note).toContain('Licensed');
    });
  });

  /**
   * #162 — the recall lists of lot, serial, and barcode numbers. Both count and
   * sort forms are refused bare and as .exact on every endpoint (2026-12-21), and
   * device/recall has no more_code_info on any record.
   */
  describe('recall code lists (#162)', () => {
    it.each([
      ['device/recall', 'code_info', ['lot, serial', 'UDI-DI', 'does not clear', 'include']],
      [
        'device/enforcement',
        'code_info',
        ['lot, serial', 'UDI-DI', 'does not clear', 'more_code_info', 'include'],
      ],
      ['drug/enforcement', 'code_info', ['lot numbers', 'does not clear', 'more_code_info']],
      ['food/enforcement', 'code_info', ['UPC', 'does not clear', 'more_code_info']],
      ['device/enforcement', 'more_code_info', ['code_info:', 'include']],
      ['drug/enforcement', 'more_code_info', ['code_info:']],
      ['food/enforcement', 'more_code_info', ['code_info:']],
    ])(
      '%s %s neither counts nor sorts, matches in any case, and notes %j',
      (endpoint, path, fragments) => {
        const entry = entryAt(endpoint, path);
        expect(entry).toMatchObject({
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
        });
        for (const fragment of fragments) {
          expect(entry?.note.toLowerCase()).toContain(fragment.toLowerCase());
        }
      },
    );

    it('lists no more_code_info on device/recall, and says include only where a page leaves the list out', () => {
      expect(entryAt('device/recall', 'more_code_info')).toBeUndefined();
      for (const endpoint of ['drug/enforcement', 'food/enforcement']) {
        expect(entryAt(endpoint, 'code_info')?.note).not.toContain('include');
      }
    });

    it('keeps the six fields the enforcement empty-result hints name', () => {
      for (const endpoint of ['drug/enforcement', 'food/enforcement', 'device/enforcement']) {
        expect(formatFieldHint(endpoint)).toContain(
          `${endpoint}: recall_number, event_id, classification, status, voluntary_mandated, recalling_firm.`,
        );
      }
    });
  });

  it('never repeats a path within an endpoint', () => {
    for (const endpoint of getCatalogedEndpoints()) {
      const paths = (getFieldGroups(endpoint) ?? []).flatMap((g) => g.fields.map((f) => f.path));
      expect(new Set(paths).size, endpoint).toBe(paths.length);
    }
  });

  // #49 — these paths exist in no record (`_exists_:<path>` answers 404), so a
  // search on them silently matches nothing. The catalog carries the real paths.
  it.each([
    ['device/recall', 'recall_number', 'product_res_number'],
    ['device/recall', 'event_id', 'res_event_number'],
    ['device/recall', 'status', 'recall_status'],
    ['device/recall', 'classification', 'openfda.device_class'],
    ['device/event', 'device.device_class', 'device.openfda.device_class'],
    ['device/event', 'device.product_code', 'device.device_report_product_code'],
    ['food/event', 'consumer.age.age', 'consumer.age'],
    ['food/event', 'consumer.age.age_unit', 'consumer.age_unit'],
  ])('%s advertises %s under its real path %s', (endpoint, absent, real) => {
    const paths = (getFieldGroups(endpoint) ?? []).flatMap((g) => g.fields.map((f) => f.path));
    expect(paths).not.toContain(absent);
    expect(paths).toContain(real);
  });

  // #62 — a note states what openFDA stores and accepts: coded fields list their
  // code meanings, and example values return results on a live search (probed
  // 2026-10-12). `format()` writes notes into a Markdown table cell.
  describe('field notes (#62)', () => {
    const fieldOf = (endpoint: string, path: string) => {
      const field = (getFieldGroups(endpoint) ?? [])
        .flatMap((g) => g.fields)
        .find((f) => f.path === path);
      if (!field) throw new Error(`${endpoint} ${path} is not cataloged`);
      return field;
    };

    it('never puts a pipe in a note, which would split the describe_fields table cell', () => {
      const piped = allEntries().filter(({ field }) => field.note.includes('|'));
      expect(piped.map(({ endpoint, field }) => `${endpoint} ${field.path}`)).toEqual([]);
    });

    /**
     * drug/shortages dates read an 8-digit value as epoch milliseconds, so the
     * shortage search and count tools rewrite a calendar date to YYYY-MM-DD (#102).
     */
    const SHORTAGE_DATE_FORMS = [
      'stored MM/DD/YYYY',
      'queried as YYYY-MM-DD',
      '[2026-01-01 TO 2026-12-31]',
      'a YYYYMMDD, M/D/YYYY, or YYYY-M-D date is rewritten to that form',
      'a year or month alone means all of it',
    ];
    const HARMONIZED_DEVICE_CLASS = ['"U"', '"N"', '"f" (HDE)'];

    it.each<[string, string, string[]]>([
      [
        'drug/event',
        'patient.reaction.reactionoutcome',
        [
          '1 = recovered/resolved',
          '2 = recovering/resolving',
          '3 = not recovered/not resolved',
          '4 = recovered/resolved with sequelae',
          '5 = fatal',
          '6 = unknown',
        ],
      ],
      ['drug/shortages', 'initial_posting_date', SHORTAGE_DATE_FORMS],
      ['drug/shortages', 'update_date', SHORTAGE_DATE_FORMS],
      ['drug/shortages', 'discontinued_date', SHORTAGE_DATE_FORMS],
      ['drug/shortages', 'change_date', SHORTAGE_DATE_FORMS],
      ['drug/event', 'patient.patientsex', ['0 = unknown', '1 = male', '2 = female']],
      [
        'drug/event',
        'patient.patientagegroup',
        ['1 = neonate', '2 = infant', '3 = child', '4 = adolescent', '5 = adult', '6 = elderly'],
      ],
      [
        'drug/event',
        'patient.drug.drugadministrationroute',
        ['3-digit', '"ORAL" matches nothing', '048 = oral', '058 = subcutaneous', '065 = unknown'],
      ],
      ['drug/label', 'openfda.product_type', ['"HUMAN OTC DRUG"', '"HUMAN PRESCRIPTION DRUG"']],
      ['drug/label', 'openfda.application_number', ['BLA', '"M020"']],
      ['drug/enforcement', 'product_type', ['always "Drugs"']],
      ['drug/ndc', 'product_ndc', ['"0363-0218"', 'not the package NDC']],
      ['drug/ndc', 'marketing_category', ['"OTC MONOGRAPH DRUG"', '"NDA AUTHORIZED GENERIC"']],
      ['drug/drugsfda', 'submissions.review_priority', ['"UNKNOWN"', '"901 REQUIRED"']],
      ['drug/shortages', 'status', ['"Current"', '"To Be Discontinued"', '"Resolved"']],
      ['drug/shortages', 'availability', ['"Available"', '"Limited Availability"']],
      ['food/event', 'reactions', ['array of MedDRA terms']],
      ['device/event', 'source_type', ['"Health Professional"', '"Consumer"']],
      ['device/event', 'device.openfda.device_class', HARMONIZED_DEVICE_CLASS],
      ['device/recall', 'openfda.device_class', HARMONIZED_DEVICE_CLASS],
      ['device/registrationlisting', 'products.openfda.device_class', HARMONIZED_DEVICE_CLASS],
      ['device/udi', 'product_codes.openfda.device_class', HARMONIZED_DEVICE_CLASS],
      // #96 — records store HDE as a lowercase "f"; a search matches either case.
      ['device/classification', 'device_class', ['"U"', '"N"', '"f" (HDE, stored lowercase']],
      [
        'device/classification',
        'submission_type_id',
        ['"1" = 510(k)', '"2" = PMA', '"3" = contact ODE', '"4" = 510(k) exempt', '6, 7, 8'],
      ],
      [
        'device/classification',
        'unclassified_reason',
        ['"1" = pre-amendment', '"6" = enforcement discretion', '9 and 11'],
      ],
      ['device/udi', 'identifiers.issuing_agency', ['NDC/NHRIC']],
      ['device/510k', 'decision_date', ['stored YYYY-MM-DD', 'query as YYYYMMDD']],
      ['device/pma', 'decision_date', ['stored YYYY-MM-DD', 'query as YYYYMMDD']],
      /**
       * #132 — on device/510k the panel name is a keyword: "Plastic Surgery"
       * answers 404 (probed 2026-12-11).
       */
      [
        'device/510k',
        'advisory_committee_description',
        [
          'Name of the advisory_committee panel',
          'not review_advisory_committee, the panel that reviewed the submission',
          'only as the whole value',
          '"Cardiovascular" matches',
          '"Plastic Surgery" misses "General, Plastic Surgery"',
        ],
      ],
      ['device/510k', 'product_code', ['"DXN"']],
      ['device/pma', 'pma_number', ['"P980040"']],
      ['device/pma', 'product_code', ['"LPB"']],
      ['device/pma', 'decision_code', ['"APPR"', '"OK30"']],
      ['device/pma', 'advisory_committee', ['"CV"', 'advisory_committee_description']],
      // #156 — every quoted value returned records on 2026-12-21.
      ['tobacco/problem', 'reported_product_problems', ['"Exploded"', '"Overheated"']],
      ['other/substance', 'codes.code_system', ['"CAS"', '"FDA UNII"', '"ECHA"']],
      ['device/covid19serology', 'control', ['"Pass"', '"NA"']],
      // One category is stored in up to four letter cases, so no one spelling finds it all.
      [
        'other/nsde',
        'marketing_category',
        ['up to four letter cases', '"OTC Monograph Drug" OR "OTC MONOGRAPH DRUG"'],
      ],
      // `"Death"` 225,238 reports and `" D"` 11,100, most of them received since 2021.
      ['device/event', 'patient.sequence_number_outcome', ['("Death" OR " D")']],
      // `"5MG"` 1,635 products; `5MG*` 2,072, 74 of them with the appended sentence.
      [
        'drug/orangebook',
        'products.active_ingredients.strength',
        ['"5MG" misses', '5MG* finds them', '"5MG/ML"'],
      ],
      ['tobacco/problem', 'date_submitted', ['stored MM/DD/YYYY', 'query as YYYYMMDD']],
      ['tobacco/problem', 'nonuser_affected', ['"No information provided"', '"Neither"']],
      ['device/covid19serology', 'date_performed', ['stored M/D/YYYY', 'query as YYYYMMDD']],
      ['animalandveterinary/event', 'outcome.medical_status', ['"Died"', '"Outcome Unknown"']],
      ['animalandveterinary/event', 'foreign_or_domestic', ['"Domestic"', 'matches nothing']],
    ])('%s %s names %j', (endpoint, path, fragments) => {
      const { note } = fieldOf(endpoint, path);
      for (const fragment of fragments) expect(note).toContain(fragment);
    });

    it.each<[string, string, string]>([
      ['drug/shortages', 'initial_posting_date', 'never YYYYMMDD'],
      ['drug/shortages', 'update_date', 'never YYYYMMDD'],
      ['drug/event', 'patient.reaction.reactionoutcome', '4 = fatal'],
      ['drug/enforcement', 'product_type', 'Biologics'],
      ['drug/ndc', 'product_ndc', '10-digit'],
      ['device/event', 'source_type', '"Manufacturer"'],
      ['animalandveterinary/event', 'outcome.medical_status', '"Death"'],
      // #156 — these answered 404.
      ['tobacco/problem', 'reported_product_problems', 'Exploding'],
      ['other/substance', 'codes.code_system', '"EC"'],
      ['device/covid19serology', 'control', 'Fail'],
      // #132 — the field names the product code's panel, not the reviewing one.
      ['device/510k', 'advisory_committee_description', 'Review panel'],
      ['device/pma', 'advisory_committee', 'Review advisory committee'],
    ])(
      '%s %s no longer states the wrong meaning or zero-result example %s',
      (endpoint, path, stale) => {
        expect(fieldOf(endpoint, path).note).not.toContain(stale);
      },
    );

    // #72 — the coded drug/event notes read their labels from the shared code
    // tables, so they carry FDA's field-reference wording, glosses included.
    it.each<[string, string]>([
      [
        'patient.reaction.reactionoutcome',
        '4 = recovered/resolved with sequelae (consequent health issues)',
      ],
      ['patient.drug.drugadministrationroute', '042 = intravenous (not otherwise specified)'],
    ])('drug/event %s carries the field-reference label %j', (path, fragment) => {
      expect(fieldOf('drug/event', path).note).toContain(fragment);
    });

    // #90 fold-in — the coded drug/event fields format() labels are cataloged
    // with notes built from the same code tables, each count form probed live
    // (2026-11-10: the unit fields answer 5xx bare and "Nothing to count" .exact).
    describe('drug/event coded fields (#90)', () => {
      it.each<[string, Countable, string[]]>([
        [
          'patient.patientonsetageunit',
          'none',
          ['patient.patientonsetage', '800 = decade', '802 = month', '805 = hour'],
        ],
        ['patient.drug.actiondrug', 'bare', ['1 = drug withdrawn', '6 = not applicable']],
        ['patient.drug.drugadditional', 'bare', ['1 = yes', '3 = does not apply', 'also stores 4']],
        ['patient.drug.drugrecurreadministration', 'bare', ['1 = yes', '3 = unknown']],
        ['patient.drug.drugtreatmentdurationunit', 'none', ['801 = year', '806 = minute']],
        [
          'patient.drug.drugintervaldosagedefinition',
          'bare',
          ['804 = day', '810 = cyclical', '813 = total', '807'],
        ],
        [
          'patient.drug.drugstructuredosageunit',
          'none',
          ['004 = µg (micrograms)', '005 and above'],
        ],
        [
          'patient.drug.drugcumulativedosageunit',
          'none',
          ['003 = mg (milligrams)', '005 and above'],
        ],
        ['reporttype', 'bare', ['1 = spontaneous', '4 = not available to sender (unknown)']],
        [
          'primarysource.qualification',
          'bare',
          ['1 = physician', '5 = consumer or non-health professional'],
        ],
        ['fulfillexpeditecriteria', 'bare', ['1 = yes', '2 = no', 'also stores 3, 4, and 5']],
      ])('catalogs %s, counted %s, with its code meanings', (path, countable, fragments) => {
        const field = fieldOf('drug/event', path);
        expect(field.countable).toBe(countable);
        for (const fragment of fragments) expect(field.note).toContain(fragment);
      });

      it('keeps the six fields the empty-result hint names', () => {
        expect(formatFieldHint('drug/event')).toContain(
          'drug/event: safetyreportid, receivedate, serious, primarysource.reportercountry, patient.patientsex, patient.patientagegroup.',
        );
      });
    });

    // #80 — openFDA serves one current record per SPL set; no set_id reaches an earlier revision.
    it('drug/label set_id says openFDA holds only the current revision', () => {
      const { note } = fieldOf('drug/label', 'set_id');
      expect(note).toContain('current revision only');
      expect(note).not.toContain('stable across revisions');
    });

    it('types the covid19serology performed date as a date', () => {
      expect(fieldOf('device/covid19serology', 'date_performed').type).toBe('date');
    });
  });

  // #65 — openFDA masks every veterinary brand and manufacturer name as `MSK`;
  // an ingredient search on the analyzed field and the approval number are the
  // routes that work.
  describe('animalandveterinary/event drug notes (#65)', () => {
    const animalField = (path: string) =>
      (getFieldGroups('animalandveterinary/event') ?? [])
        .flatMap((g) => g.fields)
        .find((f) => f.path === path);

    it('says every brand_name carries MSK', () => {
      const note = animalField('drug.brand_name')?.note ?? '';
      expect(note).toContain('"MSK"');
      expect(note).toMatch(/every record/);
      expect(note).toContain('drug.manufacturer.name');
    });

    it('steers ingredient search to the unsuffixed field', () => {
      const field = animalField('drug.active_ingredients.name');
      expect(field?.note).toMatch(/search .*unsuffixed/i);
      expect(field?.countable).toBe('exact');
    });

    it('catalogs the manufacturer registration number, counted bare', () => {
      const field = animalField('drug.manufacturer.registration_number');
      expect(field).toMatchObject({ type: 'string', countable: 'bare' });
      expect(field?.note).toContain('"USA-USFDACVM-N141426"');
      expect(
        countVerdict('animalandveterinary/event', 'drug.manufacturer.registration_number'),
      ).toEqual({
        kind: 'countable',
      });
    });
  });

  // #89 — openFDA fills openfda.* on harmonized Drugs@FDA applications only;
  // products.brand_name is on nearly every one. The bare path is analyzed text:
  // `count=products.brand_name` answers illegal_argument_exception, `.exact` counts.
  describe('drug/drugsfda products.brand_name (#89)', () => {
    it('says sponsor_name is stored uppercase with exceptions, and which value is sent that way', () => {
      const field = (getFieldGroups('drug/drugsfda') ?? [])
        .flatMap((g) => g.fields)
        .find((f) => f.path === 'sponsor_name');
      expect(field?.note).toContain('stored uppercase with a few exceptions');
      expect(field?.note).toContain('all-lowercase value without a wildcard is sent uppercase');
    });

    it('catalogs products.brand_name, counted as .exact', () => {
      const field = (getFieldGroups('drug/drugsfda') ?? [])
        .flatMap((g) => g.fields)
        .find((f) => f.path === 'products.brand_name');
      expect(field).toMatchObject({ type: 'string', countable: 'exact' });
      expect(countVerdict('drug/drugsfda', 'products.brand_name')).toEqual({
        kind: 'wrong_form',
        use: 'products.brand_name.exact',
      });
    });

    it('sits among the six fields the empty-result hint names', () => {
      expect(formatFieldHint('drug/drugsfda')).toMatch(
        /^Key searchable fields for drug\/drugsfda: (?:[\w.]+, ){0,5}products\.brand_name[,.]/,
      );
    });
  });

  /**
   * A field a notice recommends or a tool sorts on by default is one
   * openfda_describe_fields lists: the label no-match notice names
   * `spl_product_data_elements` (#89), and a bare device recall browse sorts on
   * `event_date_initiated` (#88). Count forms probed live 2026-11-10.
   */
  describe('fields a notice or default sort names', () => {
    it('catalogs drug/label spl_product_data_elements, which counts in neither form', () => {
      for (const expression of ['spl_product_data_elements', 'spl_product_data_elements.exact']) {
        expect(countVerdict('drug/label', expression).kind).toBe('none');
      }
    });

    it('catalogs device/recall event_date_initiated as a date counted bare', () => {
      expect(countVerdict('device/recall', 'event_date_initiated')).toEqual({ kind: 'countable' });
      expect(countVerdict('device/recall', 'event_date_initiated.exact')).toEqual({
        kind: 'wrong_form',
        use: 'event_date_initiated',
      });
      const field = (getFieldGroups('device/recall') ?? [])
        .flatMap((g) => g.fields)
        .find((f) => f.path === 'event_date_initiated');
      expect(field?.type).toBe('date');
    });

    it('leaves the label and device recall empty-result hints unchanged', () => {
      expect(formatFieldHint('drug/label')).toContain(
        'drug/label: openfda.brand_name, openfda.generic_name, openfda.manufacturer_name, openfda.product_type, openfda.route, openfda.application_number.',
      );
      expect(formatFieldHint('device/recall')).toContain(
        'device/recall: product_res_number, res_event_number, recall_status, openfda.device_class, recalling_firm, product_description.',
      );
    });
  });

  /**
   * Entries this batch adds to an existing endpoint, each count form probed live
   * 2026-11-22: `bare` answered 200 bare and `Nothing to count` with .exact,
   * `none` a 5xx bare and `Nothing to count` with .exact, `both` 200 either way.
   */
  describe('fields added to existing endpoints', () => {
    it.each<[string, string, FieldEntry['type'], Countable]>([
      // #96
      ['device/classification', 'submission_type_id', 'string', 'none'],
      ['device/classification', 'summary_malfunction_reporting', 'string', 'bare'],
      ['device/classification', 'openfda.pma_number', 'string', 'bare'],
      ['device/classification', 'review_panel', 'string', 'none'],
      ['device/classification', 'medical_specialty', 'string', 'none'],
      ['device/classification', 'definition', 'string', 'none'],
      ['device/classification', 'unclassified_reason', 'string', 'none'],
      // #100
      ['drug/drugsfda', 'submissions.submission_class_code', 'string', 'bare'],
      // #102 — both bucket by YYYYMMDD date when counted bare.
      ['drug/shortages', 'discontinued_date', 'date', 'bare'],
      ['drug/shortages', 'change_date', 'date', 'bare'],
      // #107 — tallies as 1 bare and "true" with .exact; no label stores false.
      ['drug/label', 'openfda.is_original_packager', 'boolean', 'both'],
      // Tallies as 1 bare (5,873 products, probed 2026-11-22); .exact has nothing to count.
      ['drug/orangebook', 'approved_prior_to_1982', 'boolean', 'bare'],
    ])('%s catalogs %s as a %s counted %s', (endpoint, path, type, countable) => {
      expect(entryAt(endpoint, path)).toMatchObject({ type, countable });
    });

    it('drug/orangebook approved_prior_to_1982 counts bare and says it stands in for approval_date', () => {
      expect(countVerdict('drug/orangebook', 'approved_prior_to_1982.exact')).toEqual({
        kind: 'wrong_form',
        use: 'approved_prior_to_1982',
      });
      const note = entryAt('drug/orangebook', 'approved_prior_to_1982')?.note ?? '';
      expect(note).toContain('approved before 1982');
      expect(note).toContain('no approval_date');
      expect(note).toContain('approved_prior_to_1982:true');
    });

    it('drug/label openfda.is_original_packager counts either way and names its filter', () => {
      const path = 'openfda.is_original_packager';
      for (const expression of [path, `${path}.exact`]) {
        expect(countVerdict('drug/label', expression), expression).toEqual({ kind: 'countable' });
      }
      const note = entryAt('drug/label', path)?.note ?? '';
      expect(note).toContain('openfda.is_original_packager:true');
      expect(note).toContain('never stored false');
    });

    // #100 — the new-molecular-entity code, which a prefix reading would conflate with "TYPE 1/4".
    it('drug/drugsfda submissions.submission_class_code counts bare and names the NME code', () => {
      expect(countVerdict('drug/drugsfda', 'submissions.submission_class_code')).toEqual({
        kind: 'countable',
      });
      expect(countVerdict('drug/drugsfda', 'submissions.submission_class_code.exact')).toEqual({
        kind: 'wrong_form',
        use: 'submissions.submission_class_code',
      });
      const note = entryAt('drug/drugsfda', 'submissions.submission_class_code')?.note ?? '';
      expect(note).toContain('"TYPE 1" (new molecular entity');
      expect(note).toContain('"TYPE 1/4" is a separate value');
    });

    it('keeps the empty-result hint on device/classification led by its search keys', () => {
      expect(formatFieldHint('device/classification')).toContain(
        'device/classification: product_code, device_name, device_class, regulation_number, submission_type_id, medical_specialty_description.',
      );
    });
  });

  /**
   * Endpoints this batch catalogs, each field's count form probed live
   * 2026-11-22 (dates bucket by YYYYMMDD bare; booleans tally as 1 and 0).
   */
  describe('endpoints added for openfda_count_values and openfda_describe_fields', () => {
    const countForms = (endpoint: string) =>
      Object.fromEntries(fieldsOf(endpoint).map((f) => [f.path, f.countable]));
    /** The note an endpoint's entry for a path carries, or '' when uncataloged. */
    const noteOn = (endpoint: string) => (path: string) => entryAt(endpoint, path)?.note ?? '';

    // #93
    it('catalogs drug/orangebook with its probed count forms', () => {
      expect(countForms('drug/orangebook')).toEqual({
        'products.application_number': 'bare',
        'products.application_type': 'bare',
        'products.application_name': 'exact',
        product_number: 'bare',
        'products.brand_name': 'exact',
        approval_date: 'bare',
        approved_prior_to_1982: 'bare',
        'products.marketing_status': 'exact',
        'products.dosage_form': 'exact',
        'products.route': 'exact',
        'products.therapeutic_equivalence_codes': 'bare',
        'products.reference_listed_drug': 'bare',
        'products.reference_standard': 'bare',
        'products.active_ingredients.name': 'exact',
        'products.active_ingredients.strength': 'bare',
        'patents.patent_number': 'bare',
        'patents.expiration_date': 'bare',
        'patents.patent_use_code': 'bare',
        'patents.patent_submission_date': 'bare',
        'patents.drug_substance_flag': 'bare',
        'patents.drug_product_flag': 'bare',
        'exclusivity.exclusivity_code': 'bare',
        'exclusivity.exclusivity_expiration_date': 'bare',
      });
    });

    it('notes the Orange Book application-number form and the pediatric patent suffix', () => {
      const note = noteOn('drug/orangebook');
      expect(note('products.application_number')).toContain('six digits with no prefix');
      expect(note('products.application_number')).toContain('products.application_type');
      expect(note('products.application_type')).toContain('"N" (NDA) or "A" (ANDA)');
      expect(note('patents.patent_number')).toContain('"*PED"');
      expect(countVerdict('drug/orangebook', 'products.brand_name')).toEqual({
        kind: 'wrong_form',
        use: 'products.brand_name.exact',
      });
    });

    // #93
    it('catalogs transparency/crl with its probed count forms', () => {
      expect(countForms('transparency/crl')).toEqual({
        application_number: 'bare',
        company_name: 'exact',
        letter_date: 'bare',
        letter_type: 'bare',
        approval_status: 'bare',
        letter_year: 'bare',
        file_name: 'bare',
        approver_name: 'exact',
        approver_center: 'exact',
        text: 'none',
      });
    });

    it('notes the CRL application-number spelling, letter-date form, and status values', () => {
      const note = noteOn('transparency/crl');
      expect(note('application_number')).toContain('"NDA 210274"');
      expect(note('application_number')).toContain('text:"217225"');
      expect(note('letter_date')).toContain('stored MM/DD/YYYY; query as YYYYMMDD');
      expect(note('approval_status')).toContain('"Approved" or "Unapproved"');
      const verdict = countVerdict('transparency/crl', 'text');
      expect(verdict.kind).toBe('none');
      if (verdict.kind === 'none') expect(verdict.alternatives).toContain('company_name.exact');
    });

    // #94 — every field counts bare except package_ndc.
    it('catalogs other/nsde with its probed count forms', () => {
      expect(countForms('other/nsde')).toEqual({
        package_ndc11: 'bare',
        package_ndc: 'none',
        proprietary_name: 'bare',
        dosage_form: 'bare',
        product_type: 'bare',
        billing_unit: 'bare',
        marketing_category: 'bare',
        application_number_or_citation: 'bare',
        marketing_start_date: 'bare',
        marketing_end_date: 'bare',
        inactivation_date: 'bare',
        reactivation_date: 'bare',
      });
    });

    it('notes the spelling each NSDE identifier field matches', () => {
      const note = noteOn('other/nsde');
      expect(note('package_ndc11')).toContain('11 digits, no hyphens');
      expect(note('package_ndc')).toContain('Hyphenated 10-digit');
      expect(note('package_ndc')).toContain('every package of the product');
      expect(note('proprietary_name')).toContain('stored case');
      expect(formatFieldHint('other/nsde')).toContain(
        'other/nsde: package_ndc11, package_ndc, proprietary_name,',
      );
    });

    // #95 — .exact on the product name, reactions, and outcomes; bare on the rest.
    it('catalogs cosmetic/event with its probed count forms', () => {
      expect(countForms('cosmetic/event')).toEqual({
        report_number: 'bare',
        initial_received_date: 'bare',
        latest_received_date: 'bare',
        event_date: 'bare',
        'products.product_name': 'exact',
        'products.role': 'bare',
        reactions: 'exact',
        outcomes: 'exact',
        report_type: 'bare',
        report_version: 'bare',
        legacy_report_id: 'bare',
        meddra_version: 'bare',
        'patient.gender': 'bare',
        'patient.age': 'bare',
        'patient.age_unit': 'bare',
      });
    });

    it('notes the free-text event_date, the food/event link, and the gender values', () => {
      const note = noteOn('cosmetic/event');
      expect(entryAt('cosmetic/event', 'event_date')?.type).toBe('string');
      expect(note('event_date')).toContain('free text, not a date');
      expect(note('event_date')).toContain('a YYYYMMDD range matches nothing');
      expect(note('legacy_report_id')).toContain('its report_number on food/event');
      expect(note('patient.gender')).toContain('"Female" or "Male"');
      expect(formatFieldHint('cosmetic/event')).toContain(
        'cosmetic/event: report_number, initial_received_date, latest_received_date, event_date, products.product_name, products.role.',
      );
    });
  });

  /**
   * #100 — arrays of objects, where AND-ed clauses on two of an array's fields can
   * be met by different elements. Each path was read as an array of objects on a
   * live record (2026-11-22).
   */
  describe('OBJECT_ARRAY_PATHS (#100)', () => {
    /** Arrays no cataloged field sits under, each with the leaf keys live records carry. */
    const UNCATALOGED_PARENTS = new Map([
      [
        'drug/drugsfda submissions.submission_property_type',
        'live leaf code; the catalog lists no submission property field',
      ],
      [
        'device/event mdr_text',
        'live leaves text, text_type_code, mdr_text_key, patient_sequence_number; uncataloged',
      ],
      [
        'drug/ndc packaging',
        'live leaves package_ndc, description, marketing_start_date, sample; uncataloged',
      ],
      ['device/udi storage', 'live leaves type, high, low, special_conditions; uncataloged'],
      ['device/udi customer_contacts', 'live leaves phone, email, ext; uncataloged'],
    ]);
    const tablePairs = () =>
      Object.entries(OBJECT_ARRAY_PATHS).flatMap(([endpoint, paths]) =>
        paths.map((path) => ({ endpoint, path })),
      );
    /** The cataloged paths of an endpoint that sit under `path`. */
    const fieldsUnder = (endpoint: string, path: string) =>
      fieldsOf(endpoint)
        .map((f) => f.path)
        .filter((field) => field.startsWith(`${path}.`));

    /**
     * Also read on live records: 466 transparency/crl letters, whose only arrays
     * (`application_number`, `approver_center`) hold strings, and 100 other/nsde
     * rows, which are flat. Both stay out of the table.
     */
    it('lists the arrays of the six #100 endpoints, Orange Book, cosmetic reports, UDI, and REMS', () => {
      expect(OBJECT_ARRAY_PATHS).toEqual({
        'drug/drugsfda': [
          'submissions',
          'submissions.application_docs',
          'submissions.submission_property_type',
          'products',
          'products.active_ingredients',
        ],
        'drug/event': ['patient.drug', 'patient.reaction'],
        'device/event': ['device', 'patient', 'mdr_text'],
        'food/event': ['products'],
        'animalandveterinary/event': ['drug', 'drug.active_ingredients', 'reaction', 'outcome'],
        'drug/ndc': ['active_ingredients', 'packaging'],
        'drug/orangebook': ['products', 'products.active_ingredients', 'patents', 'exclusivity'],
        'cosmetic/event': ['products'],
        'device/udi': [
          'identifiers',
          'product_codes',
          'premarket_submissions',
          'device_sizes',
          'storage',
          'customer_contacts',
        ],
        'drug/rems': ['products'],
      });
      expect(OBJECT_ARRAY_PATHS['transparency/crl']).toBeUndefined();
      expect(OBJECT_ARRAY_PATHS['other/nsde']).toBeUndefined();
    });

    it('keys only cataloged endpoints', () => {
      const cataloged = getCatalogedEndpoints();
      for (const endpoint of Object.keys(OBJECT_ARRAY_PATHS)) {
        expect(cataloged).toContain(endpoint);
      }
    });

    it('lists a nested array by its full path, after the array that holds it', () => {
      for (const paths of Object.values(OBJECT_ARRAY_PATHS)) {
        expect(new Set(paths).size).toBe(paths.length);
        for (const [i, path] of paths.entries()) {
          for (const [j, outer] of paths.entries()) {
            if (path.startsWith(`${outer}.`)) expect(j).toBeLessThan(i);
          }
        }
      }
    });

    it.each([
      ['drug/drugsfda', 'submissions.application_docs', 'submissions'],
      ['drug/drugsfda', 'submissions.submission_property_type', 'submissions'],
      ['drug/drugsfda', 'products.active_ingredients', 'products'],
      ['animalandveterinary/event', 'drug.active_ingredients', 'drug'],
      ['drug/orangebook', 'products.active_ingredients', 'products'],
    ])('%s lists %s after %s, the array that holds it', (endpoint, nested, holder) => {
      const paths = OBJECT_ARRAY_PATHS[endpoint] ?? [];
      expect(paths).toContain(holder);
      expect(paths.indexOf(holder)).toBeLessThan(paths.indexOf(nested));
    });

    it('names a prefix of a cataloged field, or records why the catalog lists none under it', () => {
      const unexplained = tablePairs().filter(
        ({ endpoint, path }) =>
          fieldsUnder(endpoint, path).length === 0 &&
          !UNCATALOGED_PARENTS.has(`${endpoint} ${path}`),
      );
      expect(unexplained).toEqual([]);
    });

    it.each([
      ['drug/orangebook', 'products', 'products.application_number'],
      ['drug/orangebook', 'products.active_ingredients', 'products.active_ingredients.name'],
      ['drug/orangebook', 'patents', 'patents.patent_number'],
      ['drug/orangebook', 'exclusivity', 'exclusivity.exclusivity_code'],
      ['cosmetic/event', 'products', 'products.product_name'],
    ])('%s %s holds the cataloged %s, so it needs no recorded reason', (endpoint, path, field) => {
      expect(fieldsUnder(endpoint, path)).toContain(field);
      expect(UNCATALOGED_PARENTS.has(`${endpoint} ${path}`)).toBe(false);
    });

    it('keeps a recorded reason only for a listed path the catalog still lists nothing under', () => {
      const listed = new Set(tablePairs().map(({ endpoint, path }) => `${endpoint} ${path}`));
      for (const key of UNCATALOGED_PARENTS.keys()) {
        expect(listed).toContain(key);
        const [endpoint = '', path = ''] = key.split(' ');
        expect(fieldsUnder(endpoint, path), key).toEqual([]);
      }
    });
  });

  /**
   * Arrays holding one entry on every record, where two clauses on the array's
   * own fields cannot be met by different entries. A walk of all 48,990
   * drug/orangebook records (2026-11-22) found one `products` entry on each;
   * its `patents` and `exclusivity` hold up to 149 and 12.
   */
  describe('SINGLE_ENTRY_ARRAYS', () => {
    it('marks the Orange Book products block alone', () => {
      expect(SINGLE_ENTRY_ARRAYS).toEqual({ 'drug/orangebook': ['products'] });
    });

    it('marks only arrays its endpoint lists', () => {
      for (const [endpoint, paths] of Object.entries(SINGLE_ENTRY_ARRAYS)) {
        for (const path of paths) expect(OBJECT_ARRAY_PATHS[endpoint], endpoint).toContain(path);
      }
    });
  });

  describe('countVerdict', () => {
    it('accepts the recorded expression', () => {
      expect(countVerdict('drug/enforcement', 'classification.exact')).toEqual({
        kind: 'countable',
      });
      expect(countVerdict('drug/ndc', 'product_ndc')).toEqual({ kind: 'countable' });
    });

    it('accepts either form of a field that counts both ways', () => {
      expect(countVerdict('device/udi', 'product_codes.code')).toEqual({ kind: 'countable' });
      expect(countVerdict('device/udi', 'product_codes.code.exact')).toEqual({
        kind: 'countable',
      });
    });

    it('names the recorded expression for the other form', () => {
      expect(countVerdict('drug/enforcement', 'classification')).toEqual({
        kind: 'wrong_form',
        use: 'classification.exact',
      });
      expect(countVerdict('drug/ndc', 'product_ndc.exact')).toEqual({
        kind: 'wrong_form',
        use: 'product_ndc',
      });
    });

    it('reports a field with no countable form and lists countable alternatives', () => {
      for (const expression of ['device_class', 'device_class.exact']) {
        const verdict = countVerdict('device/classification', expression);
        expect(verdict.kind).toBe('none');
        if (verdict.kind !== 'none') return;
        expect(verdict.alternatives).toContain('medical_specialty_description.exact');
        expect(verdict.alternatives).not.toContain('device_class');
        expect(verdict.alternatives).not.toContain('device_class.exact');
      }
    });

    /**
     * #96 — `submission_type_id` answers a 5xx bare and `Nothing to count` with
     * .exact (probed 2026-11-22). Uncataloged, each failure's hint offered the
     * other form; cataloged `none`, both forms fail without one.
     */
    it('reports device/classification submission_type_id as counting in no form', () => {
      for (const expression of ['submission_type_id', 'submission_type_id.exact']) {
        const verdict = countVerdict('device/classification', expression);
        expect(verdict.kind, expression).toBe('none');
        if (verdict.kind !== 'none') return;
        expect(verdict.alternatives).not.toContain('submission_type_id');
        expect(verdict.alternatives).not.toContain('submission_type_id.exact');
      }
    });

    it('treats an expression outside the catalog as uncataloged', () => {
      expect(countVerdict('drug/enforcement', 'openfda.generic_name.exact')).toEqual({
        kind: 'uncataloged',
      });
      expect(countVerdict('drug/enforcement', 'classification.exact.exact')).toEqual({
        kind: 'uncataloged',
      });
    });
  });

  // #117 — sortExpression and sortVerdict mirror countExpression and countVerdict,
  // using each field's live-verified single-key sortability.
  describe('sortExpression and sortVerdict (#117)', () => {
    it('formats sortExpression for bare, both, exact, and none', () => {
      const sample = (path: string, sortable: Sortable): FieldEntry => ({
        path,
        type: 'string',
        countable: 'bare',
        sortable,
        caseSensitive: 'none',
        note: 'sample',
      });
      expect(sortExpression(sample('receivedate', 'bare'))).toBe('receivedate');
      expect(sortExpression(sample('product_codes.code', 'both'))).toBe('product_codes.code');
      expect(sortExpression(sample('brand_name', 'exact'))).toBe('brand_name.exact');
      expect(sortExpression(sample('patient.patientweight', 'none'))).toBeNull();
    });

    it('records exactly the 20 openFDA fields whose single-key sortability diverges from countability', () => {
      const divergent: Array<[string, string, Countable, Sortable]> = [
        ['drug/event', 'patient.patientweight', 'bare', 'none'],
        ['drug/event', 'patient.patientonsetage', 'bare', 'none'],
        ['drug/event', 'patient.drug.actiondrug', 'bare', 'none'],
        ['drug/event', 'patient.drug.drugadditional', 'bare', 'none'],
        ['drug/label', 'openfda.is_original_packager', 'both', 'exact'],
        ['drug/enforcement', 'event_id', 'bare', 'none'],
        ['food/enforcement', 'event_id', 'bare', 'none'],
        ['device/enforcement', 'event_id', 'bare', 'none'],
        ['drug/orangebook', 'approved_prior_to_1982', 'bare', 'none'],
        ['drug/orangebook', 'products.reference_listed_drug', 'bare', 'none'],
        ['drug/orangebook', 'products.reference_standard', 'bare', 'none'],
        ['drug/orangebook', 'patents.drug_substance_flag', 'bare', 'none'],
        ['drug/orangebook', 'patents.drug_product_flag', 'bare', 'none'],
        ['device/udi', 'is_rx', 'bare', 'none'],
        ['device/udi', 'is_otc', 'bare', 'none'],
        ['device/udi', 'is_single_use', 'bare', 'none'],
        ['device/udi', 'sterilization.is_sterile', 'bare', 'none'],
        // openFDA sorts it as .exact; the service refuses to (#184).
        ['device/udi', 'gmdn_terms.name', 'exact', 'none'],
        ['animalandveterinary/event', 'serious_ae', 'bare', 'none'],
        ['other/substance', 'structure.molecular_weight', 'bare', 'none'],
      ];
      for (const [endpoint, path, countable, sortable] of divergent) {
        expect(entryAt(endpoint, path), `${endpoint} ${path}`).toMatchObject({
          countable,
          sortable,
        });
      }
      const cataloged = allEntries()
        .filter(
          ({ endpoint, field }) => !isFileEndpoint(endpoint) && field.countable !== field.sortable,
        )
        .map(({ endpoint, field }) => `${endpoint} ${field.path}`)
        .sort();
      expect(cataloged).toEqual(divergent.map(([endpoint, path]) => `${endpoint} ${path}`).sort());
    });

    it('accepts the recorded sort expression', () => {
      expect(sortVerdict('drug/enforcement', 'classification.exact')).toEqual({ kind: 'sortable' });
      expect(sortVerdict('drug/event', 'receivedate')).toEqual({ kind: 'sortable' });
      expect(sortVerdict('device/udi', 'product_codes.code')).toEqual({ kind: 'sortable' });
      expect(sortVerdict('device/udi', 'product_codes.code.exact')).toEqual({ kind: 'sortable' });
    });

    it('names the recorded sort expression for the wrong form', () => {
      expect(sortVerdict('drug/ndc', 'brand_name')).toEqual({
        kind: 'wrong_form',
        use: 'brand_name.exact',
      });
      expect(sortVerdict('drug/label', 'openfda.is_original_packager')).toEqual({
        kind: 'wrong_form',
        use: 'openfda.is_original_packager.exact',
      });
      expect(sortVerdict('drug/event', 'receivedate.exact')).toEqual({
        kind: 'wrong_form',
        use: 'receivedate',
      });
    });

    it('reports a field with no sortable form and lists sortable alternatives', () => {
      for (const expression of ['patient.patientweight', 'patient.patientweight.exact']) {
        const verdict = sortVerdict('drug/event', expression);
        expect(verdict.kind, expression).toBe('none');
        if (verdict.kind !== 'none') return;
        expect(verdict.alternatives).toContain('receivedate');
        expect(verdict.alternatives).toContain('safetyreportid.exact');
        expect(verdict.alternatives).not.toContain('patient.patientweight');
        expect(verdict.alternatives).not.toContain('patient.patientweight.exact');
        expect(verdict.alternatives).not.toContain('patient.patientonsetage');
      }
    });

    it('treats an expression outside the catalog as uncataloged', () => {
      expect(sortVerdict('drug/enforcement', 'openfda.generic_name.exact')).toEqual({
        kind: 'uncataloged',
      });
      expect(sortVerdict('drug/enforcement', 'classification.exact.exact')).toEqual({
        kind: 'uncataloged',
      });
    });
  });

  // #129 + 4-flag fold-in — cross-endpoint join keys, workflow filters, and the
  // six E2B seriousness flags, each probed live on 2026-12-06.
  describe('cross-endpoint join keys and workflow filters (#129)', () => {
    it.each<[string, string, FieldEntry['type'], Countable, Sortable]>([
      ['device/recall', 'k_numbers', 'string', 'bare', 'bare'],
      ['device/recall', 'pma_numbers', 'string', 'bare', 'bare'],
      ['device/recall', 'product_code', 'string', 'bare', 'bare'],
      ['device/recall', 'event_date_posted', 'date', 'bare', 'bare'],
      ['device/recall', 'event_date_terminated', 'date', 'bare', 'bare'],
      ['device/recall', 'distribution_pattern', 'string', 'none', 'none'],
      ['drug/enforcement', 'event_id', 'string', 'bare', 'none'],
      ['drug/enforcement', 'center_classification_date', 'date', 'bare', 'bare'],
      ['drug/enforcement', 'termination_date', 'date', 'bare', 'bare'],
      ['food/enforcement', 'event_id', 'string', 'bare', 'none'],
      ['food/enforcement', 'center_classification_date', 'date', 'bare', 'bare'],
      ['food/enforcement', 'termination_date', 'date', 'bare', 'bare'],
      ['device/enforcement', 'event_id', 'string', 'bare', 'none'],
      ['device/enforcement', 'center_classification_date', 'date', 'bare', 'bare'],
      ['device/enforcement', 'termination_date', 'date', 'bare', 'bare'],
      ['drug/shortages', 'shortage_reason', 'string', 'exact', 'exact'],
      ['drug/shortages', 'resolved_note', 'string', 'bare', 'bare'],
      ['drug/drugsfda', 'products.active_ingredients.name', 'string', 'exact', 'exact'],
      ['drug/drugsfda', 'products.marketing_status', 'string', 'bare', 'bare'],
      ['drug/drugsfda', 'products.te_code', 'string', 'bare', 'bare'],
      ['drug/drugsfda', 'products.reference_drug', 'string', 'bare', 'bare'],
      ['drug/event', 'seriousnessdeath', 'string', 'bare', 'bare'],
      ['drug/event', 'seriousnesshospitalization', 'string', 'bare', 'bare'],
      ['drug/event', 'seriousnesslifethreatening', 'string', 'bare', 'bare'],
      ['drug/event', 'seriousnessdisabling', 'string', 'bare', 'bare'],
      ['drug/event', 'seriousnesscongenitalanomali', 'string', 'bare', 'bare'],
      ['drug/event', 'seriousnessother', 'string', 'bare', 'bare'],
      ['drug/event', 'patient.patientonsetage', 'float', 'bare', 'none'],
      [
        'drug/event',
        'patient.drug.activesubstance.activesubstancename',
        'string',
        'exact',
        'exact',
      ],
      ['drug/event', 'occurcountry', 'string', 'exact', 'exact'],
    ])(
      '%s catalogs %s as %s (count: %s, sort: %s)',
      (endpoint, path, type, countable, sortable) => {
        expect(entryAt(endpoint, path)).toMatchObject({ type, countable, sortable });
      },
    );

    it('documents TA = tentative approval beside AP = approved on drug/drugsfda', () => {
      const note = entryAt('drug/drugsfda', 'submissions.submission_status')?.note ?? '';
      expect(note).toContain('AP = approved');
      expect(note).toContain('TA = tentative approval');
    });

    it('verifies countVerdict on drug/event patient.patientonsetage', () => {
      expect(countVerdict('drug/event', 'patient.patientonsetage')).toEqual({ kind: 'countable' });
      expect(countVerdict('drug/event', 'patient.patientonsetage.exact')).toEqual({
        kind: 'wrong_form',
        use: 'patient.patientonsetage',
      });
      expect(sortVerdict('drug/event', 'patient.patientonsetage').kind).toBe('none');
    });

    it('notes 1 = yes, 2 = no (not _exists_) on every drug/event seriousness flag', () => {
      for (const path of [
        'seriousnessdeath',
        'seriousnesshospitalization',
        'seriousnesslifethreatening',
        'seriousnessdisabling',
        'seriousnesscongenitalanomali',
        'seriousnessother',
      ]) {
        const note = entryAt('drug/event', path)?.note ?? '';
        expect(note, path).toContain('1 = yes, 2 = no');
        expect(note, path).toContain('_exists_');
      }
    });

    it('preserves the six-field formatFieldHint order for drug/event, device/recall, and drug/drugsfda', () => {
      expect(formatFieldHint('drug/event')).toContain(
        'drug/event: safetyreportid, receivedate, serious, primarysource.reportercountry, patient.patientsex, patient.patientagegroup.',
      );
      expect(formatFieldHint('device/recall')).toContain(
        'device/recall: product_res_number, res_event_number, recall_status, openfda.device_class, recalling_firm, product_description.',
      );
      expect(formatFieldHint('drug/drugsfda')).toContain(
        'drug/drugsfda: application_number, sponsor_name, products.brand_name, submissions.submission_type, submissions.submission_status, submissions.submission_status_date.',
      );
    });
  });

  // #132 + #136 — device/510k and device/pma, which openfda_search_device_clearances reads.
  describe('device/510k and device/pma (#132, #136)', () => {
    it('keeps the six fields the 510(k) and PMA empty-result hints name', () => {
      expect(formatFieldHint('device/510k')).toContain(
        'device/510k: k_number, decision_code, decision_date, clearance_type, applicant, device_name.',
      );
      expect(formatFieldHint('device/pma')).toContain(
        'device/pma: pma_number, decision_date, decision_code, applicant, product_code, advisory_committee.',
      );
    });

    /**
     * #136 — each count form probed as count=<f> and count=<f>.exact, each sort
     * form as a single-key sort=<form>:desc whose top record carried the maximum
     * value (2026-12-11). None diverges between count and sort.
     */
    it.each<[string, string, FieldEntry['type'], Countable, Sortable]>([
      ['device/510k', 'date_received', 'date', 'bare', 'bare'],
      ['device/510k', 'decision_description', 'string', 'none', 'none'],
      ['device/510k', 'statement_or_summary', 'string', 'exact', 'exact'],
      ['device/510k', 'review_advisory_committee', 'string', 'bare', 'bare'],
      ['device/510k', 'advisory_committee', 'string', 'exact', 'exact'],
      ['device/510k', 'third_party_flag', 'string', 'bare', 'bare'],
      ['device/510k', 'expedited_review_flag', 'string', 'exact', 'exact'],
      ['device/510k', 'country_code', 'string', 'both', 'both'],
      ['device/510k', 'openfda.device_class', 'string', 'bare', 'bare'],
      ['device/510k', 'openfda.regulation_number', 'string', 'exact', 'exact'],
      ['device/pma', 'supplement_number', 'string', 'bare', 'bare'],
      ['device/pma', 'supplement_type', 'string', 'exact', 'exact'],
      ['device/pma', 'supplement_reason', 'string', 'none', 'none'],
      ['device/pma', 'date_received', 'date', 'bare', 'bare'],
      ['device/pma', 'expedited_review_flag', 'string', 'bare', 'bare'],
      ['device/pma', 'docket_number', 'string', 'bare', 'bare'],
      ['device/pma', 'trade_name', 'string', 'exact', 'exact'],
      ['device/pma', 'generic_name', 'string', 'exact', 'exact'],
      ['device/pma', 'advisory_committee_description', 'string', 'exact', 'exact'],
      ['device/pma', 'openfda.device_name', 'string', 'exact', 'exact'],
      ['device/pma', 'openfda.regulation_number', 'string', 'exact', 'exact'],
      ['device/pma', 'openfda.device_class', 'string', 'bare', 'bare'],
    ])(
      '%s catalogs %s as %s (count: %s, sort: %s)',
      (endpoint, path, type, countable, sortable) => {
        expect(entryAt(endpoint, path)).toMatchObject({ type, countable, sortable });
      },
    );

    it.each<[string, string, string[]]>([
      [
        'device/510k',
        'date_received',
        [
          'stored YYYY-MM-DD',
          'query as YYYYMMDD',
          '[20260101 TO 20261231]',
          'decision_date is the review time',
        ],
      ],
      ['device/510k', 'decision_description', ['"Substantially Equivalent"', 'search only']],
      ['device/510k', 'statement_or_summary', ['"Summary"', '"Statement"', 'or empty']],
      [
        'device/510k',
        'review_advisory_committee',
        ['panel that reviewed the submission', '"CV"', 'can differ from advisory_committee'],
      ],
      [
        'device/510k',
        'advisory_committee',
        [
          "product code's panel",
          'named by advisory_committee_description',
          'any case matches',
          'review_advisory_committee',
        ],
      ],
      ['device/510k', 'third_party_flag', ['"Y" or "N"']],
      ['device/510k', 'expedited_review_flag', ['"Y" on very few records', 'empty on the rest']],
      ['device/510k', 'country_code', ['"US"']],
      [
        'device/510k',
        'openfda.device_class',
        ['"1"', '"2"', '"3"', '"U" (unclassified)', '"N" (not classified)'],
      ],
      ['device/510k', 'openfda.regulation_number', ['CFR regulation', '"880.6250"']],
      [
        'device/pma',
        'pma_number',
        ['the original approval and every supplement to it', 'supplement_number tells them apart'],
      ],
      [
        'device/pma',
        'supplement_number',
        [
          '"S001"',
          'Empty on an original approval',
          '_missing_:supplement_number matches nothing',
          'pma_number:P* AND NOT supplement_number:S*',
        ],
      ],
      [
        'device/pma',
        'supplement_type',
        ['"30-Day Notice"', '"Normal 180 Day Track"', 'supplement_type:"Original" matches nothing'],
      ],
      ['device/pma', 'supplement_reason', ['search only']],
      ['device/pma', 'date_received', ['stored YYYY-MM-DD', 'query as YYYYMMDD']],
      ['device/pma', 'expedited_review_flag', ['"Y" or "N"', 'device/510k']],
      [
        'device/pma',
        'docket_number',
        ['Federal Register docket', '"97M-0204"', 'empty on most records'],
      ],
      [
        'device/pma',
        'advisory_committee_description',
        [
          'Name of the advisory_committee panel',
          '"Cardiovascular"',
          'Any word of it matches here',
          'unlike device/510k',
        ],
      ],
      ['device/pma', 'openfda.device_name', ['"Intraocular Lens"']],
      [
        'device/pma',
        'openfda.regulation_number',
        ['CFR regulation', '"886.3600"', 'empty on most records'],
      ],
      [
        'device/pma',
        'openfda.device_class',
        ['"1"', '"2"', '"3"', '"U" (unclassified)', '"f" (HDE)'],
      ],
    ])('%s %s notes %j', (endpoint, path, fragments) => {
      const note = entryAt(endpoint, path)?.note ?? '';
      for (const fragment of fragments) expect(note).toContain(fragment);
    });

    it('answers the count and sort forms callers used to discover by a failed call', () => {
      expect(countVerdict('device/510k', 'advisory_committee')).toEqual({
        kind: 'wrong_form',
        use: 'advisory_committee.exact',
      });
      expect(countVerdict('device/510k', 'review_advisory_committee.exact')).toEqual({
        kind: 'wrong_form',
        use: 'review_advisory_committee',
      });
      const none = countVerdict('device/510k', 'decision_description');
      expect(none.kind).toBe('none');
      if (none.kind !== 'none') return;
      expect(none.alternatives).toContain('advisory_committee.exact');
      expect(none.alternatives).not.toContain('decision_description');
      expect(none.alternatives).not.toContain('decision_description.exact');

      expect(sortVerdict('device/pma', 'supplement_type')).toEqual({
        kind: 'wrong_form',
        use: 'supplement_type.exact',
      });
      expect(sortVerdict('device/pma', 'supplement_reason').kind).toBe('none');
    });
  });

  // #119 — primary per-record identifiers and the shared endpoint → search-tool route map.
  describe('primary per-record identifiers and ENDPOINT_SEARCH_ROUTES (#119)', () => {
    const PRIMARY_IDS: ReadonlyArray<readonly [string, string, Countable, string | undefined]> = [
      ['drug/event', 'safetyreportid', 'exact', 'openfda_search_adverse_events'],
      ['drug/label', 'set_id', 'bare', 'openfda_get_drug_label'],
      ['drug/enforcement', 'recall_number', 'exact', 'openfda_search_recalls'],
      ['drug/drugsfda', 'application_number', 'bare', 'openfda_search_drug_approvals'],
      ['food/enforcement', 'recall_number', 'exact', 'openfda_search_recalls'],
      ['cosmetic/event', 'report_number', 'bare', 'openfda_search_adverse_events'],
      ['device/event', 'mdr_report_key', 'exact', 'openfda_search_adverse_events'],
      ['device/510k', 'k_number', 'exact', 'openfda_search_device_clearances'],
      ['device/recall', 'product_res_number', 'exact', 'openfda_search_recalls'],
      ['device/enforcement', 'recall_number', 'exact', 'openfda_search_recalls'],
      ['animalandveterinary/event', 'unique_aer_id_number', 'bare', 'openfda_search_animal_events'],
      ['tobacco/problem', 'report_id', 'bare', 'openfda_search_tobacco_reports'],
      ['other/nsde', 'package_ndc11', 'bare', 'openfda_lookup_ndc'],
      ['device/udi', 'public_device_record_key', 'bare', 'openfda_search_device_clearances'],
      ['other/substance', 'unii', 'bare', undefined],
    ];

    const REPEATING_IDS: ReadonlyArray<readonly [string, string]> = [
      ['device/event', 'report_number'],
      ['drug/ndc', 'product_ndc'],
      ['drug/orangebook', 'products.application_number'],
      ['drug/shortages', 'package_ndc'],
      ['device/pma', 'pma_number'],
      ['device/recall', 'res_event_number'],
      ['device/registrationlisting', 'registration.registration_number'],
      ['device/udi', 'identifiers.id'],
      ['device/covid19serology', 'sample_id'],
      ['transparency/crl', 'application_number'],
      ['transparency/crl', 'file_name'],
      ['cosmetic/event', 'legacy_report_id'],
    ];

    it('marks exactly the 15 live-verified primary per-record identifiers', () => {
      const marked = allEntries()
        .filter(({ field }) => field.uniquePerRecord)
        .map(({ endpoint, field }) => `${endpoint} ${field.path}`)
        .sort();
      const expected = PRIMARY_IDS.map(([ep, path]) => `${ep} ${path}`).sort();
      expect(marked).toEqual(expected);
    });

    it('keys ENDPOINT_SEARCH_ROUTES only to cataloged endpoints, covers OBJECT_ARRAY_PATHS, and flags searchRequired', () => {
      const cataloged = getCatalogedEndpoints();
      for (const endpoint of Object.keys(ENDPOINT_SEARCH_ROUTES)) {
        expect(cataloged).toContain(endpoint);
      }
      for (const endpoint of Object.keys(OBJECT_ARRAY_PATHS)) {
        expect(ENDPOINT_SEARCH_ROUTES[endpoint], endpoint).toBeDefined();
      }
      expect(ENDPOINT_SEARCH_ROUTES['other/substance']).toBeUndefined();
      expect(ENDPOINT_SEARCH_ROUTES['device/registrationlisting']).toBeUndefined();
      expect(ENDPOINT_SEARCH_ROUTES['device/udi']).toEqual({
        tool: 'openfda_search_device_clearances',
        selector: 'pathway: "udi"',
      });
      expect(ENDPOINT_SEARCH_ROUTES['device/covid19serology']).toBeUndefined();

      const searchRequired = Object.entries(ENDPOINT_SEARCH_ROUTES)
        .filter(([, route]) => route.searchRequired)
        .map(([endpoint]) => endpoint)
        .sort();
      expect(searchRequired).toEqual(['drug/label', 'drug/ndc', 'other/nsde']);
    });

    it.each(PRIMARY_IDS)(
      'carries uniquePerRecord on countVerdict and builds guidance for %s %s',
      (endpoint, path, countable, tool) => {
        const goodExpr = countable === 'exact' ? `${path}.exact` : path;
        const badExpr = countable === 'exact' ? path : `${path}.exact`;
        expect(countVerdict(endpoint, goodExpr)).toEqual({
          kind: 'countable',
          uniquePerRecord: true,
        });
        expect(countVerdict(endpoint, badExpr)).toEqual({
          kind: 'wrong_form',
          use: goodExpr,
          uniquePerRecord: true,
        });

        for (const expr of [goodExpr, badExpr]) {
          const unscoped = perRecordIdGuidance(endpoint, expr);
          const scoped = perRecordIdGuidance(endpoint, expr, { search: 'x:"y"', markdown: true });
          expect(unscoped).toContain(`identifies individual ${endpoint} records`);
          expect(scoped).toContain(`identifies individual ${endpoint} records`);
          if (tool) {
            expect(unscoped).toContain(tool);
            expect(unscoped).toContain('limit: 1');
            expect(unscoped).toContain('meta.total');
            expect(scoped).toContain(tool);
            expect(scoped).toContain('with the same search');
            expect(scoped).not.toContain('_exists_');
          } else {
            expect(unscoped).not.toMatch(/openfda_(search|get|lookup)/);
            expect(scoped).not.toMatch(/openfda_(search|get|lookup)/);
          }
        }
      },
    );

    it.each([
      ['drug/label', 'set_id', 'openfda_get_drug_label'],
      ['other/nsde', 'package_ndc11', 'openfda_lookup_ndc'],
    ] as const)(
      'suggests _exists_:%s on %s when search is omitted (backticked in markdown)',
      (endpoint, path, tool) => {
        const plain = perRecordIdGuidance(endpoint, path);
        const md = perRecordIdGuidance(endpoint, path, { markdown: true });
        expect(plain).toContain(tool);
        expect(plain).toContain(`search: "_exists_:${path}"`);
        expect(md).toContain(tool);
        expect(md).toContain(`search: \`_exists_:${path}\``);
      },
    );

    it.each(REPEATING_IDS)('emits no per-record ID guidance for repeating ID %s %s', (ep, path) => {
      expect(entryAt(ep, path)?.uniquePerRecord).toBeUndefined();
      expect(perRecordIdGuidance(ep, path)).toBeUndefined();
      expect(perRecordIdGuidance(ep, `${path}.exact`)).toBeUndefined();
    });
  });

  /**
   * drug/shortages harmonized openfda leaves — every leaf the feed's linked
   * records carry, each count form probed as count=<f> and count=<f>.exact, each
   * sort form as a single-key sort=<form>:desc (2026-12-11). None diverges
   * between count and sort.
   */
  describe('drug/shortages openfda cross-references', () => {
    it('keeps the six fields the shortage empty-result hint names', () => {
      expect(formatFieldHint('drug/shortages')).toContain(
        'drug/shortages: generic_name, status, therapeutic_category, dosage_form, company_name, presentation.',
      );
    });

    it('appends the openfda leaves to the OpenFDA cross-references group', () => {
      const group = getFieldGroups('drug/shortages')?.find(
        (g) => g.label === 'OpenFDA cross-references',
      );
      expect(group?.fields.map((f) => f.path)).toEqual([
        'openfda.brand_name',
        'openfda.product_ndc',
        'openfda.rxcui',
        'openfda.spl_set_id',
        'openfda.generic_name',
        'openfda.substance_name',
        'openfda.manufacturer_name',
        'openfda.application_number',
        'openfda.package_ndc',
        'openfda.spl_id',
        'openfda.unii',
        'openfda.route',
        'openfda.product_type',
        'openfda.pharm_class_epc',
        'openfda.pharm_class_moa',
        'openfda.pharm_class_pe',
        'openfda.pharm_class_cs',
        'openfda.nui',
      ]);
    });

    it.each<[string, FieldEntry['type'], Countable, Sortable, string[]]>([
      ['openfda.brand_name', 'string', 'exact', 'exact', ['brand name']],
      ['openfda.product_ndc', 'string', 'exact', 'exact', ['product NDC']],
      ['openfda.rxcui', 'string', 'exact', 'exact', ['RxCUI']],
      ['openfda.spl_set_id', 'string', 'exact', 'exact', ['SPL set ID']],
      [
        'openfda.generic_name',
        'string',
        'exact',
        'exact',
        [
          '"ORAL SEMAGLUTIDE"',
          '"Semaglutide Tablet"',
          'combinations, salts, and formulations its own way',
          'generic_name:"ORAL SEMAGLUTIDE" OR openfda.generic_name:"ORAL SEMAGLUTIDE"',
          'openfda block only when openFDA linked it to a label',
          'a miss on openfda.* alone does not show the drug is absent',
        ],
      ],
      ['openfda.substance_name', 'string', 'exact', 'exact', ['Active ingredient']],
      [
        'openfda.manufacturer_name',
        'string',
        'exact',
        'exact',
        ['Labeler', 'can differ from company_name'],
      ],
      [
        'openfda.application_number',
        'string',
        'exact',
        'exact',
        ['NDA, ANDA, or BLA', 'openfda_search_drug_approvals'],
      ],
      [
        'openfda.package_ndc',
        'string',
        'exact',
        'exact',
        ['package_ndc names the presentation in shortage'],
      ],
      ['openfda.spl_id', 'string', 'exact', 'exact', ['unlike openfda.spl_set_id']],
      ['openfda.unii', 'string', 'exact', 'exact', ['UNII', 'other/substance']],
      ['openfda.route', 'string', 'exact', 'exact', ['"INTRAVENOUS"', '"ORAL"']],
      [
        'openfda.product_type',
        'string',
        'exact',
        'exact',
        ['"HUMAN PRESCRIPTION DRUG"', '"HUMAN OTC DRUG"'],
      ],
      [
        'openfda.pharm_class_epc',
        'string',
        'exact',
        'exact',
        ['Established pharmacologic class', '[EPC]'],
      ],
      ['openfda.pharm_class_moa', 'string', 'exact', 'exact', ['Mechanism of action', '[MoA]']],
      ['openfda.pharm_class_pe', 'string', 'exact', 'exact', ['Physiologic effect', '[PE]']],
      ['openfda.pharm_class_cs', 'string', 'exact', 'exact', ['Chemical structure', '[CS]']],
      ['openfda.nui', 'string', 'exact', 'exact', ['NUI']],
    ])('catalogs %s as %s (count: %s, sort: %s)', (path, type, countable, sortable, fragments) => {
      const entry = entryAt('drug/shortages', path);
      expect(entry).toMatchObject({ type, countable, sortable });
      for (const fragment of fragments) expect(entry?.note, path).toContain(fragment);

      expect(countVerdict('drug/shortages', `${path}.exact`)).toEqual({ kind: 'countable' });
      expect(countVerdict('drug/shortages', path)).toEqual({
        kind: 'wrong_form',
        use: `${path}.exact`,
      });
      expect(sortVerdict('drug/shortages', `${path}.exact`)).toEqual({ kind: 'sortable' });
      expect(sortVerdict('drug/shortages', path)).toEqual({
        kind: 'wrong_form',
        use: `${path}.exact`,
      });
    });

    it('keeps table delimiters and HTML out of every drug/shortages note', () => {
      for (const field of fieldsOf('drug/shortages')) {
        expect(field.note, field.path).not.toMatch(/[|<>]/);
      }
    });
  });

  // #122 — empty-response date-field check for interval rollups.
  describe('isCatalogedNonDateField (#122)', () => {
    it.each([
      ['drug/event', 'serious'],
      ['drug/event', 'patient.reaction.reactionmeddrapt.exact'],
      ['cosmetic/event', 'event_date'],
      ['device/event', 'event_type.exact'],
    ])('returns true for cataloged non-date field %s %s', (endpoint, expression) => {
      expect(isCatalogedNonDateField(endpoint, expression)).toBe(true);
    });

    it('returns false for every cataloged date field', () => {
      const dateEntries = allEntries().filter(({ field }) => field.type === 'date');
      expect(dateEntries.length).toBeGreaterThanOrEqual(18);
      for (const { endpoint, field } of dateEntries) {
        expect(isCatalogedNonDateField(endpoint, field.path), `${endpoint} ${field.path}`).toBe(
          false,
        );
      }
    });

    it('returns false for uncataloged fields and uncataloged endpoints', () => {
      expect(isCatalogedNonDateField('drug/event', 'custom_date_field')).toBe(false);
      expect(isCatalogedNonDateField('unknown/endpoint', 'serious')).toBe(false);
    });
  });

  // #145 — all 22 previously uncataloged date fields across 8 endpoints.
  describe('additional date fields (#145)', () => {
    const ADDED_DATES = [
      ['drug/event', 'receiptdate'],
      ['drug/event', 'transmissiondate'],
      ['drug/ndc', 'marketing_start_date'],
      ['drug/ndc', 'marketing_end_date'],
      ['drug/ndc', 'listing_expiration_date'],
      ['drug/drugsfda', 'submissions.application_docs.date'],
      ['device/event', 'report_date'],
      ['device/event', 'date_facility_aware'],
      ['device/event', 'date_report'],
      ['device/event', 'date_report_to_fda'],
      ['device/event', 'date_report_to_manufacturer'],
      ['device/event', 'date_manufacturer_received'],
      ['device/recall', 'event_date_created'],
      ['device/registrationlisting', 'products.created_date'],
      ['device/udi', 'publish_date'],
      ['device/udi', 'public_version_date'],
      ['device/udi', 'commercial_distribution_end_date'],
      ['device/udi', 'identifiers.package_discontinue_date'],
      ['animalandveterinary/event', 'onset_date'],
      ['animalandveterinary/event', 'drug.first_exposure_date'],
      ['animalandveterinary/event', 'drug.last_exposure_date'],
      ['animalandveterinary/event', 'drug.lot_expiration'],
    ] as const;

    it.each(ADDED_DATES)('%s catalogs %s as a bare-countable, bare-sortable date', (ep, path) => {
      expect(entryAt(ep, path)).toMatchObject({
        type: 'date',
        countable: 'bare',
        sortable: 'bare',
      });
    });
  });

  // #149 — product-code registrant lists on device/510k and device/pma.
  describe('device/510k and device/pma registrant lists (#149)', () => {
    it.each([
      ['device/510k', 'openfda.registration_number'],
      ['device/510k', 'openfda.fei_number'],
      ['device/pma', 'openfda.registration_number'],
      ['device/pma', 'openfda.fei_number'],
    ] as const)('%s catalogs %s with the product-code caveat', (ep, path) => {
      const entry = entryAt(ep, path);
      expect(entry).toMatchObject({ type: 'string', countable: 'bare', sortable: 'bare' });
      expect(entry?.note).toContain('product code');
      expect(entry?.note).toContain('not the applicant');
      expect(entry?.note).toContain('not its own submissions');
      expect(entry?.note).toContain('include');
    });
  });

  // #181, #182, #183 — datasets read from files FDA publishes.
  describe('file datasets (#181, #182, #183)', () => {
    const pathsOf = (endpoint: string, type: FieldEntry['type']) =>
      fieldsOf(endpoint)
        .filter((field) => field.type === type)
        .map(({ path }) => path)
        .sort();

    it('lists the Purple Book fields, the unused exclusivity column left out', () => {
      expect(fieldsOf('drug/purplebook')).toHaveLength(28);
      expect(pathsOf('drug/purplebook', 'date')).toEqual([
        'approval_date',
        'first_interchangeable_exclusivity_expiration_date',
        'first_licensure_date',
        'interchangeable_approval_date',
        'orphan_exclusivity_expiration_date',
        'ref_product_exclusivity_expiration_date',
      ]);
      expect(pathsOf('drug/purplebook', 'string')).toEqual([
        'applicant',
        'application_number',
        'bla_number',
        'center',
        'dosage_form',
        'interchangeable_supplement_number',
        'license_number',
        'license_type',
        'licensure',
        'marketing_status',
        'monthly_change',
        'patent_list_provided',
        'product_number',
        'product_presentation',
        'proper_name',
        'proprietary_name',
        'ref_product_proper_name',
        'ref_product_proprietary_name',
        'route',
        'strength',
        'submission_type',
        'supplement_number',
      ]);
    });

    it('lists the REMS fields, the products under their list', () => {
      expect(fieldsOf('drug/rems')).toHaveLength(25);
      expect(pathsOf('drug/rems', 'date')).toEqual([
        'approval_date',
        'products.added_date',
        'products.approval_date',
        'products.withdrawal_date',
        'version_date',
      ]);
      expect(pathsOf('drug/rems', 'boolean')).toEqual([
        'communication_plan',
        'dispenser_certification',
        'elements_to_assure_safe_use',
        'implementation_system',
        'medication_guide',
        'patient_enrollment',
        'prescriber_certification',
        'prescriber_training',
        'shared_system',
      ]);
      expect(pathsOf('drug/rems', 'string')).toEqual([
        'goals',
        'products.application_number',
        'products.application_type',
        'products.dosage_form',
        'products.established_name',
        'products.label_set_id',
        'products.trade_name',
        'rems_id',
        'rems_name',
        'status',
        'website',
      ]);
    });

    it('lists the AI-enabled device fields', () => {
      expect(fieldsOf('device/ai-enabled').map(({ path, type }) => `${path} ${type}`)).toEqual([
        'submission_number string',
        'decision_date date',
        'device_name string',
        'company string',
        'panel string',
        'product_code string',
      ]);
    });

    it('gives every field one rule: no count, either sort form, any letter case', () => {
      const entries = allEntries().filter(({ endpoint }) => isFileEndpoint(endpoint));
      expect(entries).toHaveLength(59);
      for (const { endpoint, field } of entries) {
        const name = `${endpoint} ${field.path}`;
        expect(countVerdict(endpoint, field.path).kind, name).toBe('none');
        expect(sortExpression(field), name).toBe(field.path);
        expect(sortVerdict(endpoint, `${field.path}.exact`), name).toEqual({ kind: 'sortable' });
        expect(letterCase(field), name).toBe('any');
      }
    });

    it('routes each to its search tool, and marks no other endpoint as a file', () => {
      expect(getCatalogedEndpoints().filter(isFileEndpoint)).toEqual([
        'drug/purplebook',
        'drug/rems',
        'device/ai-enabled',
      ]);
      expect(ENDPOINT_SEARCH_ROUTES['drug/purplebook']).toEqual({
        tool: 'openfda_search_drug_approvals',
        selector: 'dataset: "purplebook"',
      });
      expect(ENDPOINT_SEARCH_ROUTES['drug/rems']).toEqual({
        tool: 'openfda_search_drug_approvals',
        selector: 'dataset: "rems"',
      });
      expect(ENDPOINT_SEARCH_ROUTES['device/ai-enabled']).toEqual({
        tool: 'openfda_search_device_clearances',
        selector: 'pathway: "ai_enabled"',
      });
    });
  });
});
