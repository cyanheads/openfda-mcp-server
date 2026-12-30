/**
 * @fileoverview Static catalog of searchable openFDA field paths, grouped by endpoint.
 * Used by openfda_describe_fields (proactive discovery), the empty-result/error
 * notice enrichment in search tools (reactive guidance), and the openFDA service's
 * `count` and `sort` error classification (via {@link countVerdict} and {@link sortVerdict}).
 * Also records the paths that hold arrays of objects per endpoint
 * ({@link OBJECT_ARRAY_PATHS}), which of them hold one entry per record
 * ({@link SINGLE_ENTRY_ARRAYS}), and each search-backed endpoint's tool route
 * ({@link ENDPOINT_SEARCH_ROUTES}). The datasets read from files FDA publishes
 * are in `field-catalog-files.ts`, and every lookup here covers them too.
 * @module mcp-server/tools/field-catalog
 */

import { DEVICE_CLASSES, SUBMISSION_TYPES } from '@/mcp-server/tools/device-codes.js';
import {
  ADMINISTRATION_ROUTES,
  codeList,
  DECHALLENGE_OUTCOMES,
  DOSAGE_INTERVAL_UNITS,
  DOSE_UNITS,
  DRUG_ACTIONS,
  EXPEDITED_REPORT_FLAGS,
  ONSET_AGE_UNITS,
  PATIENT_AGE_GROUPS,
  REACTION_OUTCOMES,
  RECHALLENGE_OUTCOMES,
  REPORT_TYPES,
  REPORTER_QUALIFICATIONS,
  TREATMENT_DURATION_UNITS,
} from '@/mcp-server/tools/drug-event-codes.js';
import { FILE_FIELD_CATALOG, type FileEndpoint } from '@/mcp-server/tools/field-catalog-files.js';

/** The label a catalog note quotes for one code; throws on a code the table lacks, like {@link codeList}. */
function deviceCode(codes: ReadonlyMap<string, string>, code: string): string {
  const label = codes.get(code);
  if (label === undefined) throw new Error(`No label for code ${code}`);
  return label;
}

/**
 * How openFDA aggregates a field in a `count` query, verified by probing
 * `count=<path>` and `count=<path>.exact` against the live API:
 *
 * - `bare` — the path itself counts; openFDA indexes it as a keyword, and
 *   `.exact` answers `Nothing to count`.
 * - `exact` — only `<path>.exact` counts; the bare path is analyzed text and
 *   answers a 5xx `illegal_argument_exception`.
 * - `both` — either expression counts, with the same terms.
 * - `none` — neither counts: analyzed text with no keyword subfield.
 *
 * openFDA's published `fields.yaml` cannot derive this — its `is_exact: false`
 * string fields split between `bare` and `none` — so an entry's value comes from
 * a probe, and a remapped index needs a re-probe.
 */
export type Countable = 'bare' | 'exact' | 'both' | 'none';

/**
 * How openFDA sorts on a field as a single-key `sort` (`<field>:asc|desc`),
 * verified by probing `sort=<path>:asc` and `sort=<path>.exact:asc` against
 * the live API:
 *
 * - `bare` — `<path>:asc|desc` sorts; `<path>.exact` has no mapping.
 * - `exact` — only `<path>.exact:asc|desc` sorts; the bare path is refused.
 * - `both` — either form sorts.
 * - `none` — neither form sorts as a single-key sort.
 *
 * Single-key sortability diverges from {@link Countable} on several fields
 * (e.g. `drug/event` `patient.patientweight` counts bare but sorts in neither
 * form, and `drug/label` `openfda.is_original_packager` counts both ways but
 * sorts only as `.exact`), so each entry records its own probed value.
 */
export type Sortable = 'bare' | 'exact' | 'both' | 'none';

/**
 * Which forms of a path match a value only in the letter case openFDA stores,
 * verified by searching stored values as stored, lowercase, and uppercase
 * against the live API:
 *
 * - `bare` — `<path>` does; the path has no `.exact` form.
 * - `exact` — only `<path>.exact` does; the bare path is analyzed text, which
 *   ignores case.
 * - `both` — either form does.
 * - `none` — neither does, or no stored value holds a letter.
 *
 * Neither {@link Countable} nor the field type settles it: `drug/event`
 * `patient.reaction.reactionmeddrapt.exact` counts whole phrases and still
 * ignores case. Like the count form, it needs a re-probe after a remap.
 */
export type CaseSensitive = 'bare' | 'exact' | 'both' | 'none';

/**
 * The letter case every stored value is in, read over the whole index:
 *
 * - `upper` — no stored value holds a lowercase letter.
 * - `lower` — no stored value holds an uppercase letter.
 * - `never-lower` — a few values are mixed case, and none is wholly lowercase.
 */
export type StoredCase = 'upper' | 'lower' | 'never-lower';

/** A single searchable field entry. */
export interface FieldEntry {
  /**
   * True on a {@link storesAnd} field whose records list several values each, so a
   * lowercase `and` between two names can also join them: `(metformin and glipizide)`
   * can mean reports with both drugs. The search asks for both readings.
   */
  andJoins?: true;
  /** The forms that match a value only in the letter case openFDA stores. */
  caseSensitive: CaseSensitive;
  /** How the field aggregates in openfda_count_values. */
  countable: Countable;
  /**
   * True on a field of an FDA data file that takes one of a few values, all of them held. A search for any other is
   * an error naming those: `status:active` answered with zero programs would read as "no REMS".
   */
  fewValues?: true;
  /** One-line description of what this field contains. */
  note: string;
  /** Dotted field path as used in openFDA search queries. */
  path: string;
  /** How the field sorts as a single-key `sort` expression. */
  sortable: Sortable;
  /** Letter case of the stored values. Absent when it is mixed, or when {@link storedValues} lists them. */
  storedCase?: StoredCase;
  /**
   * Stored values a differently cased input is sent as: every value the field
   * holds, or its commonest. No stored value may be a case variant of one of these.
   */
  storedValues?: readonly string[];
  /**
   * True when a value of a field whose letter case is settled can hold the word `AND`
   * (`SMITH AND NEPHEW`), so one between two words is read as part of a name, and only
   * as that unless {@link andJoins} is set.
   */
  storesAnd?: true;
  /** Data type reported by openFDA. */
  type: 'string' | 'date' | 'integer' | 'float' | 'boolean';
  /**
   * True when the field is the endpoint's primary per-record identifier — counting
   * it tallies individual records rather than returning a match total.
   */
  uniquePerRecord?: true;
}

/** A named group of related fields within an endpoint. */
export interface FieldGroup {
  fields: FieldEntry[];
  /** Human-readable group label. */
  label: string;
}

/** Per-endpoint field catalog — keyed by the full endpoint path (e.g. "drug/event"). */
const FIELD_CATALOG: Record<string, FieldGroup[]> = {
  'drug/event': [
    {
      label: 'Report metadata',
      fields: [
        {
          path: 'safetyreportid',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: 'FDA report ID',
        },
        {
          path: 'receivedate',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA received the report (YYYYMMDD)',
        },
        {
          path: 'serious',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: '1 = serious, 2 = non-serious',
        },
        {
          path: 'primarysource.reportercountry',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'never-lower',
          storesAnd: true,
          note: 'Country of the reporter',
        },
      ],
    },
    {
      label: 'Patient',
      fields: [
        {
          path: 'patient.patientsex',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: '0 = unknown, 1 = male, 2 = female',
        },
        {
          path: 'patient.patientagegroup',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Age group code: ${codeList(PATIENT_AGE_GROUPS)}`,
        },
        {
          path: 'patient.patientweight',
          type: 'float',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Weight in kg',
        },
        {
          path: 'patient.patientonsetage',
          type: 'float',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Numeric patient age at onset (unit in patient.patientonsetageunit; supports ranges such as [50 TO 60])',
        },
        {
          path: 'patient.patientonsetageunit',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Unit of patient.patientonsetage: ${codeList(ONSET_AGE_UNITS)}`,
        },
      ],
    },
    {
      label: 'Reactions',
      fields: [
        {
          path: 'patient.reaction.reactionmeddrapt',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'MedDRA preferred term for the adverse reaction',
        },
        {
          path: 'patient.reaction.reactionoutcome',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Outcome code: ${codeList(REACTION_OUTCOMES)}`,
        },
      ],
    },
    {
      label: 'Drugs',
      fields: [
        {
          path: 'patient.drug.medicinalproduct',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Drug name as reported (use .exact for phrase matching)',
        },
        {
          path: 'patient.drug.activesubstance.activesubstancename',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          andJoins: true,
          note: 'Active substance name reported for the drug (e.g. "ASPIRIN")',
        },
        {
          path: 'patient.drug.drugcharacterization',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: '1 = suspect, 2 = concomitant, 3 = interacting',
        },
        {
          path: 'patient.drug.drugindication',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Indication for use',
        },
        {
          path: 'patient.drug.drugadministrationroute',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: `Route of administration as a 3-digit code, not a name ("ORAL" matches nothing) — e.g. ${codeList(ADMINISTRATION_ROUTES, ['048', '058', '042', '061', '030', '065'])}`,
        },
        {
          path: 'patient.drug.openfda.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          andJoins: true,
          note: 'OpenFDA brand name',
        },
        {
          path: 'patient.drug.openfda.generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          andJoins: true,
          note: 'OpenFDA generic name',
        },
        {
          path: 'patient.drug.openfda.manufacturer_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'OpenFDA manufacturer',
        },
        {
          path: 'patient.drug.actiondrug',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Action taken with the drug: ${codeList(DRUG_ACTIONS)}`,
        },
        {
          path: 'patient.drug.drugadditional',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Dechallenge — did the reaction abate once the drug was stopped or reduced: ${codeList(DECHALLENGE_OUTCOMES)}; openFDA also stores 4, which FDA's field reference leaves undefined`,
        },
        {
          path: 'patient.drug.drugrecurreadministration',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Rechallenge — did the reaction recur when the drug was given again: ${codeList(RECHALLENGE_OUTCOMES)}`,
        },
        {
          path: 'patient.drug.drugtreatmentdurationunit',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Unit of patient.drug.drugtreatmentduration: ${codeList(TREATMENT_DURATION_UNITS)}`,
        },
        {
          path: 'patient.drug.drugintervaldosagedefinition',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Unit of patient.drug.drugintervaldosageunitnumb: ${codeList(DOSAGE_INTERVAL_UNITS)}; openFDA also stores 807, which FDA's field reference labels trimester like 811`,
        },
        {
          path: 'patient.drug.drugstructuredosageunit',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Unit of patient.drug.drugstructuredosagenumb: ${codeList(DOSE_UNITS)}; openFDA also stores codes 005 and above, which FDA's field reference leaves unlabelled`,
        },
        {
          path: 'patient.drug.drugcumulativedosageunit',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Unit of patient.drug.drugcumulativedosagenumb: ${codeList(DOSE_UNITS)}; openFDA also stores codes 005 and above, which FDA's field reference leaves unlabelled`,
        },
      ],
    },
    {
      label: 'Report source',
      fields: [
        {
          path: 'reporttype',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Circumstances of the report: ${codeList(REPORT_TYPES)}`,
        },
        {
          path: 'primarysource.qualification',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Who submitted the report: ${codeList(REPORTER_QUALIFICATIONS)}`,
        },
        {
          path: 'fulfillexpeditecriteria',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: `Expedited (15-day) report: ${codeList(EXPEDITED_REPORT_FLAGS)}; openFDA also stores 3, 4, and 5, which FDA's field reference leaves undefined`,
        },
        {
          path: 'occurcountry',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'ISO country code where the event occurred (e.g. "US")',
        },
      ],
    },
    {
      label: 'Seriousness',
      fields: [
        {
          path: 'seriousnessdeath',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Death outcome flag: 1 = yes, 2 = no (filter with "1", not _exists_)',
        },
        {
          path: 'seriousnesshospitalization',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Hospitalization flag: 1 = yes, 2 = no (filter with "1", not _exists_)',
        },
        {
          path: 'seriousnesslifethreatening',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Life-threatening flag: 1 = yes, 2 = no (filter with "1", not _exists_)',
        },
        {
          path: 'seriousnessdisabling',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Disability flag: 1 = yes, 2 = no (filter with "1", not _exists_)',
        },
        {
          path: 'seriousnesscongenitalanomali',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Congenital anomaly flag (FDA truncated spelling without "es"): 1 = yes, 2 = no (filter with "1", not _exists_)',
        },
        {
          path: 'seriousnessother',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Other medically important condition flag: 1 = yes, 2 = no (filter with "1", not _exists_)',
        },
      ],
    },
    {
      label: 'Additional dates',
      fields: [
        {
          path: 'receiptdate',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of most recent report update received by FDA (YYYYMMDD)',
        },
        {
          path: 'transmissiondate',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the report was transmitted (YYYYMMDD)',
        },
      ],
    },
  ],

  'drug/label': [
    {
      label: 'OpenFDA identifiers',
      fields: [
        {
          path: 'openfda.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Brand name',
        },
        {
          path: 'openfda.generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          note: 'Generic name',
        },
        {
          path: 'openfda.manufacturer_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Manufacturer',
        },
        {
          path: 'openfda.product_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Product type (e.g. "HUMAN OTC DRUG", "HUMAN PRESCRIPTION DRUG")',
        },
        {
          path: 'openfda.route',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Route of administration',
        },
        {
          path: 'openfda.application_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'NDA, ANDA, or BLA number, or an OTC monograph ID (e.g. "M020")',
        },
        {
          path: 'openfda.is_original_packager',
          type: 'boolean',
          countable: 'both',
          sortable: 'exact',
          caseSensitive: 'both',
          storedCase: 'lower',
          note: "Set true on the original packager's label (filter with openfda.is_original_packager:true); absent on repackagers' copies and on labels with an empty openfda block, never stored false",
        },
      ],
    },
    {
      label: 'Label sections',
      fields: [
        {
          path: 'indications_and_usage',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Full text of indications section',
        },
        {
          path: 'warnings',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Warnings section text',
        },
        {
          path: 'dosage_and_administration',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Dosage and administration text',
        },
        {
          path: 'contraindications',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Contraindications text',
        },
        {
          path: 'adverse_reactions',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Adverse reactions section text',
        },
        {
          path: 'active_ingredient',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Active ingredient names/strengths',
        },
        {
          path: 'spl_product_data_elements',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: "The label's own product text (product names and ingredients); search it when an openfda.* field finds nothing, since openFDA fills the openfda block only on labels it linked to a product",
        },
      ],
    },
    {
      label: 'Metadata',
      fields: [
        {
          path: 'set_id',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          uniquePerRecord: true,
          note: 'SPL set ID, one per product label; openFDA holds its current revision only',
        },
        {
          path: 'effective_time',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Label effective date (YYYYMMDD) — sort by this for most recent',
        },
      ],
    },
  ],

  'drug/enforcement': [
    {
      label: 'Recall identification',
      fields: [
        {
          path: 'recall_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: 'FDA recall number',
        },
        {
          path: 'event_id',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'FDA recall event ID (joins device/recall res_event_number)',
        },
        {
          path: 'classification',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Hazard class: "Class I", "Class II", "Class III"',
        },
        {
          path: 'status',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Recall status (e.g. Ongoing, Completed)',
        },
        {
          path: 'voluntary_mandated',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Voluntary or FDA mandated',
        },
      ],
    },
    {
      label: 'Firm and product',
      fields: [
        {
          path: 'recalling_firm',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Firm conducting the recall',
        },
        {
          path: 'product_description',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Description of recalled product',
        },
        {
          path: 'reason_for_recall',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Reason stated for the recall',
        },
        {
          path: 'code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Lot numbers and expiry dates, some with an NDC, as the firm wrote them. A recall can name only a lot range or "All lots", so no match does not clear a product. openFDA cuts the list at about 32,600 characters, sometimes mid-number, and continues it in more_code_info',
        },
        {
          path: 'more_code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Rest of a code_info list that openFDA cut, on few records. Search both for one number: code_info:"200201" OR more_code_info:"200201"',
        },
        {
          path: 'product_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Product type — always "Drugs" on this endpoint',
        },
        {
          path: 'distribution_pattern',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Geographic scope of distribution',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'report_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Report date (YYYYMMDD)',
        },
        {
          path: 'recall_initiation_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'When recall was initiated',
        },
        {
          path: 'center_classification_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA classified the recall (YYYYMMDD)',
        },
        {
          path: 'termination_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the recall was terminated (YYYYMMDD)',
        },
      ],
    },
  ],

  'drug/ndc': [
    {
      label: 'Product identification',
      fields: [
        {
          path: 'product_ndc',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Two-segment labeler-product code (e.g. "0363-0218"), not the package NDC',
        },
        {
          path: 'brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Brand name',
        },
        {
          path: 'generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Generic name',
        },
        {
          path: 'labeler_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Labeler/manufacturer name',
        },
        {
          path: 'dosage_form',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Dosage form (e.g. TABLET, CAPSULE)',
        },
        {
          path: 'route',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Route of administration',
        },
        {
          path: 'marketing_category',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Marketing category (e.g. "ANDA", "NDA", "BLA", "OTC MONOGRAPH DRUG", "NDA AUTHORIZED GENERIC", "UNAPPROVED HOMEOPATHIC")',
        },
      ],
    },
    {
      label: 'Ingredients',
      fields: [
        {
          path: 'active_ingredients.name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          andJoins: true,
          note: 'Active ingredient name',
        },
        {
          path: 'active_ingredients.strength',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Active ingredient strength',
        },
      ],
    },
    {
      label: 'OpenFDA cross-references',
      fields: [
        {
          path: 'openfda.manufacturer_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Manufacturer name',
        },
        {
          path: 'openfda.rxcui',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'RxCUI identifier',
        },
        {
          path: 'openfda.upc',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'UPC barcode',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'marketing_start_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Start date of product marketing (YYYYMMDD)',
        },
        {
          path: 'marketing_end_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'End date of product marketing, if discontinued (YYYYMMDD)',
        },
        {
          path: 'listing_expiration_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the product listing expires if not renewed (YYYYMMDD)',
        },
      ],
    },
  ],

  'drug/drugsfda': [
    {
      label: 'Application',
      fields: [
        {
          path: 'application_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: 'Application number (e.g. NDA012345, ANDA000001)',
        },
        {
          path: 'sponsor_name',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'never-lower',
          storesAnd: true,
          note: 'Sponsor/applicant name, matched as the whole value and stored uppercase with a few exceptions (sponsor_name:"PFIZER"). An all-lowercase value without a wildcard is sent uppercase, any other as written',
        },
      ],
    },
    {
      label: 'Products',
      fields: [
        {
          path: 'products.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'never-lower',
          storesAnd: true,
          note: 'Brand name of each product in the application (e.g. "ELIQUIS"), matched in any letter case; set on nearly every application, including those without an openfda block',
        },
      ],
    },
    {
      label: 'Submissions',
      fields: [
        {
          path: 'submissions.submission_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Submission type (ORIG, SUPPL)',
        },
        {
          path: 'submissions.submission_status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Submission status (AP = approved, TA = tentative approval)',
        },
        {
          path: 'submissions.submission_status_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Status date (YYYYMMDD)',
        },
        {
          path: 'submissions.submission_class_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Submission class: "TYPE 1" (new molecular entity; "TYPE 1/4" is a separate value) through "TYPE 10", or a supplement class such as "LABELING", "EFFICACY", "MANUF (CMC)"',
        },
        {
          path: 'submissions.review_priority',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Review priority: "STANDARD", "PRIORITY", "UNKNOWN", "N/A", "901 REQUIRED", or "901 ORDER"',
        },
        {
          path: 'submissions.application_docs.date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of an application document (letter, label, review) attached to a submission (YYYYMMDD). Left out of default inline pages (use include to return)',
        },
      ],
    },
    {
      label: 'Product details',
      fields: [
        {
          path: 'products.active_ingredients.name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Active ingredient name (e.g. "ACETAMINOPHEN")',
        },
        {
          path: 'products.marketing_status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'Discontinued',
            'Prescription',
            'None (Tentative Approval)',
            'Over-the-counter',
          ],
          note: 'Marketing status (e.g. "Prescription", "Discontinued", "None (Tentative Approval)")',
        },
        {
          path: 'products.te_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Therapeutic equivalence code (e.g. "AB", "AP")',
        },
        {
          path: 'products.reference_drug',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['No', 'Yes', 'TBD'],
          note: 'Reference drug flag: "Yes", "No", or "TBD"',
        },
      ],
    },
    {
      label: 'OpenFDA identifiers',
      fields: [
        {
          path: 'openfda.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          note: 'Brand name, on harmonized applications only — search products.brand_name to reach the rest',
        },
        {
          path: 'openfda.generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          note: 'Generic name',
        },
        {
          path: 'openfda.product_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Product type',
        },
        {
          path: 'openfda.route',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Route of administration',
        },
        {
          path: 'openfda.substance_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Substance name',
        },
      ],
    },
  ],

  'drug/orangebook': [
    {
      label: 'Application',
      fields: [
        {
          path: 'products.application_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Application number, six digits with no prefix (e.g. "202155", which Drugs@FDA writes NDA202155); pair it with products.application_type',
        },
        {
          path: 'products.application_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Application type: "N" (NDA) or "A" (ANDA)',
        },
        {
          path: 'products.application_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          note: 'Applicant (e.g. "BRISTOL MYERS SQUIBB")',
        },
      ],
    },
    {
      label: 'Product',
      fields: [
        {
          path: 'product_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Product number within the application (e.g. "001"); each strength is its own product record',
        },
        {
          path: 'products.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'never-lower',
          storesAnd: true,
          note: 'Brand name (e.g. "ELIQUIS")',
        },
        {
          path: 'approval_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Product approval date (YYYYMMDD)',
        },
        {
          path: 'approved_prior_to_1982',
          type: 'boolean',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Set true on a product approved before 1982, which carries no approval_date (approved_prior_to_1982:true); absent otherwise',
        },
        {
          path: 'products.marketing_status',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Marketing status (e.g. "HUMAN PRESCRIPTION DRUG", "HUMAN OTC DRUG", "DISCONTINUED")',
        },
        {
          path: 'products.dosage_form',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Dosage form (e.g. "TABLET")',
        },
        {
          path: 'products.route',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Route of administration (e.g. "ORAL")',
        },
        {
          path: 'products.therapeutic_equivalence_codes',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Therapeutic equivalence codes (e.g. "AB"), on rated products only',
        },
        {
          path: 'products.reference_listed_drug',
          type: 'boolean',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Whether the product is a reference listed drug (true or false)',
        },
        {
          path: 'products.reference_standard',
          type: 'boolean',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Whether FDA selected the product as the reference standard for ANDA bioequivalence studies (true or false)',
        },
      ],
    },
    {
      label: 'Active ingredients',
      fields: [
        {
          path: 'products.active_ingredients.name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Active ingredient name (e.g. "APIXABAN")',
        },
        {
          path: 'products.active_ingredients.strength',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Active ingredient strength, matched as the whole value (e.g. "5MG"). Some values end in a Federal Register sentence, which "5MG" misses; 5MG* finds them along with other strengths such as "5MG/ML"',
        },
      ],
    },
    {
      label: 'Patents',
      fields: [
        {
          path: 'patents.patent_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Patent number (e.g. "6967208"); a "*PED" suffix marks its pediatric exclusivity extension',
        },
        {
          path: 'patents.expiration_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Patent expiration date with extensions (YYYYMMDD)',
        },
        {
          path: 'patents.patent_use_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Method-of-use code (e.g. "U-1729")',
        },
        {
          path: 'patents.patent_submission_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA received the patent information (YYYYMMDD); not every patent entry carries one',
        },
        {
          path: 'patents.drug_substance_flag',
          type: 'boolean',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Set true when the patent claims the drug substance; absent otherwise',
        },
        {
          path: 'patents.drug_product_flag',
          type: 'boolean',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Set true when the patent claims the drug product; absent otherwise',
        },
      ],
    },
    {
      label: 'Exclusivity',
      fields: [
        {
          path: 'exclusivity.exclusivity_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Exclusivity code (e.g. "NCE", "PED", "NPP")',
        },
        {
          path: 'exclusivity.exclusivity_expiration_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Exclusivity expiration date (YYYYMMDD)',
        },
      ],
    },
  ],

  'drug/shortages': [
    {
      label: 'Drug identification',
      fields: [
        {
          path: 'generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Generic name of the drug in shortage',
        },
        {
          path: 'status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Current', 'To Be Discontinued', 'Resolved'],
          note: 'Shortage status: "Current", "To Be Discontinued", or "Resolved"',
        },
        {
          path: 'therapeutic_category',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'Anesthesia',
            'Psychiatry',
            'Pediatric',
            'Cardiovascular',
            'Analgesia/Addiction',
            'Neurology',
            'Gastroenterology',
            'Endocrinology/Metabolism',
            'Oncology',
            'Other',
            'Anti-Infective',
            'Rheumatology',
            'Hematology',
            'Pulmonary/Allergy',
            'Renal',
            'Ophthalmology',
            'Dermatology',
            'Antiviral',
            'Medical Imaging',
            'Total Parenteral Nutrition',
            'Transplant',
            'Musculoskeletal',
            'Urology',
            'Inborn Errors',
          ],
          note: 'Therapeutic category (e.g. "Oncology")',
        },
        {
          path: 'dosage_form',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Dosage form (e.g. "Injection")',
        },
        {
          path: 'company_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Manufacturer or distributor name',
        },
      ],
    },
    {
      label: 'Product details',
      fields: [
        {
          path: 'presentation',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Presentation/package description',
        },
        {
          path: 'package_ndc',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'NDC code for the package',
        },
        {
          path: 'availability',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storesAnd: true,
          storedValues: ['Available', 'Limited Availability', 'Unavailable'],
          note: 'Current availability: "Available", "Limited Availability", or "Unavailable"',
        },
        {
          path: 'update_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Reverified', 'New', 'Revised'],
          note: 'Type of the most recent update',
        },
        {
          path: 'shortage_reason',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Stated reason for the shortage (e.g. "Demand increase for the drug")',
        },
        {
          path: 'resolved_note',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Available'],
          note: 'Resolution note on resolved shortages (e.g. "Available")',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'initial_posting_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the shortage was first posted — stored MM/DD/YYYY, queried as YYYY-MM-DD (e.g. [2026-01-01 TO 2026-12-31]); a YYYYMMDD, M/D/YYYY, or YYYY-M-D date is rewritten to that form, and a year or month alone means all of it',
        },
        {
          path: 'update_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of the last update — stored MM/DD/YYYY, queried as YYYY-MM-DD (e.g. [2026-01-01 TO 2026-12-31]); a YYYYMMDD, M/D/YYYY, or YYYY-M-D date is rewritten to that form, and a year or month alone means all of it',
        },
        {
          path: 'discontinued_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the presentation was discontinued — stored MM/DD/YYYY, queried as YYYY-MM-DD (e.g. [2026-01-01 TO 2026-12-31]); a YYYYMMDD, M/D/YYYY, or YYYY-M-D date is rewritten to that form, and a year or month alone means all of it',
        },
        {
          path: 'change_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of the last change to the presentation — stored MM/DD/YYYY, queried as YYYY-MM-DD (e.g. [2026-01-01 TO 2026-12-31]); a YYYYMMDD, M/D/YYYY, or YYYY-M-D date is rewritten to that form, and a year or month alone means all of it',
        },
      ],
    },
    {
      label: 'OpenFDA cross-references',
      fields: [
        {
          path: 'openfda.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          note: 'OpenFDA brand name',
        },
        {
          path: 'openfda.product_ndc',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'OpenFDA product NDC',
        },
        {
          path: 'openfda.rxcui',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'RxCUI identifier',
        },
        {
          path: 'openfda.spl_set_id',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'lower',
          note: 'SPL set ID for label cross-linking',
        },
        {
          path: 'openfda.generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          note: 'Generic name from the drug label openFDA linked the record to (e.g. "ORAL SEMAGLUTIDE" where generic_name reads "Semaglutide Tablet"); generic_name words combinations, salts, and formulations its own way, so search a label-derived name in both: generic_name:"ORAL SEMAGLUTIDE" OR openfda.generic_name:"ORAL SEMAGLUTIDE". A record carries the openfda block only when openFDA linked it to a label, so a miss on openfda.* alone does not show the drug is absent',
        },
        {
          path: 'openfda.substance_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Active ingredient substance name on the linked label (e.g. "BUPIVACAINE HYDROCHLORIDE")',
        },
        {
          path: 'openfda.manufacturer_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Labeler on the linked label (e.g. "Hospira, Inc."); can differ from company_name',
        },
        {
          path: 'openfda.application_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'NDA, ANDA, or BLA number, or an OTC monograph ID, of the linked product (e.g. "ANDA040416"); search it in openfda_search_drug_approvals',
        },
        {
          path: 'openfda.package_ndc',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'Every package NDC on the linked label, often several; package_ndc names the presentation in shortage',
        },
        {
          path: 'openfda.spl_id',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'lower',
          note: 'SPL document ID of the linked label version; changes with each label revision, unlike openfda.spl_set_id',
        },
        {
          path: 'openfda.unii',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'UNII of each active ingredient (e.g. "SJT761GEGS"), the identifier other/substance records use',
        },
        {
          path: 'openfda.route',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Route of administration (e.g. "INTRAVENOUS", "ORAL")',
        },
        {
          path: 'openfda.product_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Product type: "HUMAN PRESCRIPTION DRUG" or "HUMAN OTC DRUG"',
        },
        {
          path: 'openfda.pharm_class_epc',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Established pharmacologic class (e.g. "Benzodiazepine [EPC]"); set only where the linked label carries class data',
        },
        {
          path: 'openfda.pharm_class_moa',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Mechanism of action class (e.g. "Cytochrome P450 3A4 Inhibitors [MoA]"); set only where the linked label carries class data',
        },
        {
          path: 'openfda.pharm_class_pe',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Physiologic effect class (e.g. "General Anesthesia [PE]"); set only where the linked label carries class data',
        },
        {
          path: 'openfda.pharm_class_cs',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Chemical structure class (e.g. "Benzodiazepines [CS]"); set only where the linked label carries class data',
        },
        {
          path: 'openfda.nui',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'NUI code of each pharmacologic class on the linked label (e.g. "N0000175694")',
        },
      ],
    },
  ],

  'food/event': [
    {
      label: 'Report',
      fields: [
        {
          path: 'report_number',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Report ID',
        },
        {
          path: 'date_created',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date report was created (YYYYMMDD)',
        },
        {
          path: 'date_started',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date event started (YYYYMMDD)',
        },
      ],
    },
    {
      label: 'Products and reactions',
      fields: [
        {
          path: 'products.name_brand',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Brand name of the product',
        },
        {
          path: 'products.industry_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Industry category name',
        },
        {
          path: 'products.industry_code',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Industry code',
        },
        {
          path: 'products.role',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Product role in the event',
        },
        {
          path: 'reactions',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          storesAnd: true,
          andJoins: true,
          note: 'Reported reactions — an array of MedDRA terms (e.g. "DIARRHOEA"), not comma-separated text',
        },
        {
          path: 'outcomes',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Medical outcomes',
        },
      ],
    },
    {
      label: 'Consumer',
      fields: [
        {
          path: 'consumer.gender',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Female', 'Male'],
          note: 'Consumer gender',
        },
        {
          path: 'consumer.age',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Consumer age as a numeric string (unit in consumer.age_unit)',
        },
        {
          path: 'consumer.age_unit',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Age unit (e.g. "year(s)")',
        },
      ],
    },
  ],

  'food/enforcement': [
    {
      label: 'Recall identification',
      fields: [
        {
          path: 'recall_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          uniquePerRecord: true,
          note: 'FDA recall number',
        },
        {
          path: 'event_id',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'FDA recall event ID (joins device/recall res_event_number)',
        },
        {
          path: 'classification',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Hazard class: "Class I", "Class II", "Class III"',
        },
        {
          path: 'status',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Recall status',
        },
        {
          path: 'voluntary_mandated',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Voluntary or FDA mandated',
        },
      ],
    },
    {
      label: 'Firm and product',
      fields: [
        {
          path: 'recalling_firm',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Firm conducting the recall',
        },
        {
          path: 'product_description',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Recalled product description',
        },
        {
          path: 'reason_for_recall',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Reason for recall',
        },
        {
          path: 'code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Lot codes, UPC numbers, and best-by dates, as the firm wrote them (a UPC can hold spaces). A recall can name only a date range or "All lots", so no match does not clear a product. openFDA cuts the list at about 32,600 characters, sometimes mid-number, and continues it in more_code_info',
        },
        {
          path: 'more_code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Rest of a code_info list that openFDA cut, on few records. Search both for one number: code_info:"200201" OR more_code_info:"200201"',
        },
        {
          path: 'distribution_pattern',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Geographic distribution scope',
        },
        {
          path: 'product_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Product type',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'report_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Report date (YYYYMMDD)',
        },
        {
          path: 'recall_initiation_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Recall initiation date',
        },
        {
          path: 'center_classification_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA classified the recall (YYYYMMDD)',
        },
        {
          path: 'termination_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the recall was terminated (YYYYMMDD)',
        },
      ],
    },
  ],

  'cosmetic/event': [
    {
      label: 'Report',
      fields: [
        {
          path: 'report_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          uniquePerRecord: true,
          note: 'Report ID, unique per report',
        },
        {
          path: 'initial_received_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA first received the report (YYYYMMDD)',
        },
        {
          path: 'latest_received_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA received the latest version of the report (YYYYMMDD)',
        },
        {
          path: 'event_date',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Event start date as free text, not a date ("08-Jul-14", "01-Apr", "2015"): search a written value (event_date:"2015"); a YYYYMMDD range matches nothing',
        },
      ],
    },
    {
      label: 'Products and reactions',
      fields: [
        {
          path: 'products.product_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Product name as reported (e.g. "J And J Baby Powder")',
        },
        {
          path: 'products.role',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Suspect', 'Concomitant'],
          note: 'Product role: "Suspect" or "Concomitant"',
        },
        {
          path: 'reactions',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Reported reactions — an array of MedDRA terms (e.g. "Ovarian Cancer")',
        },
        {
          path: 'outcomes',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Outcomes (e.g. "Death", "Hospitalization", "Other Serious or Important Medical Event")',
        },
      ],
    },
    {
      label: 'Report details',
      fields: [
        {
          path: 'report_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Pre-MoCRA', 'Expedited (15-Day)', 'Direct', 'Non-Expedited (Periodic)'],
          note: 'Report type (e.g. "Pre-MoCRA", "Expedited (15-Day)", "Direct")',
        },
        {
          path: 'report_version',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Report version (e.g. "1")',
        },
        {
          path: 'legacy_report_id',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'CAERS number of the same report, its report_number on food/event (e.g. "2023-CFS-006510"); absent on some reports',
        },
        {
          path: 'meddra_version',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'MedDRA version of the reaction terms (e.g. "28")',
        },
      ],
    },
    {
      label: 'Patient',
      fields: [
        {
          path: 'patient.gender',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Female', 'Male'],
          note: 'Patient gender: "Female" or "Male"',
        },
        {
          path: 'patient.age',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Patient age as a numeric string (unit in patient.age_unit)',
        },
        {
          path: 'patient.age_unit',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Year(s)', 'Decade(s)', 'Month(s)', 'Day(s)', 'Week(s)'],
          note: 'Age unit (e.g. "Year(s)", "Month(s)", "Decade(s)")',
        },
      ],
    },
  ],

  'device/event': [
    {
      label: 'Report',
      fields: [
        {
          path: 'report_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'MDR report number',
        },
        {
          path: 'mdr_report_key',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          uniquePerRecord: true,
          note: 'MDR database key',
        },
        {
          path: 'event_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Event type (e.g. "Malfunction", "Injury", "Death")',
        },
        {
          path: 'date_of_event',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the event occurred (YYYYMMDD)',
        },
        {
          path: 'date_received',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA received the report (YYYYMMDD)',
        },
        {
          path: 'source_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Report source (e.g. "Health Professional", "Consumer", "User facility", "Company representation", "Distributor", "Foreign")',
        },
        {
          path: 'report_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the report was submitted (YYYYMMDD)',
        },
        {
          path: 'date_facility_aware',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the user facility became aware of the event (YYYYMMDD)',
        },
        {
          path: 'date_report',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the initial reporter submitted the report (YYYYMMDD)',
        },
        {
          path: 'date_report_to_fda',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the user facility sent the report to FDA (YYYYMMDD)',
        },
        {
          path: 'date_report_to_manufacturer',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the user facility sent the report to the manufacturer (YYYYMMDD)',
        },
        {
          path: 'date_manufacturer_received',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the manufacturer received the report (YYYYMMDD)',
        },
      ],
    },
    {
      label: 'Device',
      fields: [
        {
          path: 'device.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device brand name',
        },
        {
          path: 'device.generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device generic name',
        },
        {
          path: 'device.manufacturer_d_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device manufacturer name',
        },
        {
          path: 'device.openfda.device_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['2', '3', '1', 'U', 'N', 'f'],
          note: 'FDA device class: "1", "2", "3", "U" (unclassified), "N" (not classified), or "f" (HDE)',
        },
        {
          path: 'device.device_report_product_code',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'FDA product code (3-letter) reported for the device',
        },
        {
          path: 'device.model_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device model number',
        },
      ],
    },
    {
      label: 'Patient',
      fields: [
        {
          path: 'patient.sequence_number_outcome',
          type: 'string',
          countable: 'both',
          sortable: 'both',
          caseSensitive: 'both',
          storedValues: [
            'Required Intervention',
            'Other',
            'Hospitalization',
            'Death',
            'Life Threatening',
            'Disability',
            'Congenital Anomaly',
            'Invalid Data',
            'Not Applicable',
          ],
          note: 'Patient outcome as words (e.g. "Death", "Hospitalization") or, on some reports, one letter after a space (" D", " H"), so match both: patient.sequence_number_outcome:("Death" OR " D")',
        },
        {
          path: 'patient.patient_problems',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Patient problems reported',
        },
      ],
    },
  ],

  'device/510k': [
    {
      label: 'Clearance',
      fields: [
        {
          path: 'k_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: '510(k) number (e.g. K123456)',
        },
        {
          path: 'decision_code',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Decision code (SESE = substantial equivalence)',
        },
        {
          path: 'decision_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Decision date — stored YYYY-MM-DD; query as YYYYMMDD (e.g. [20200101 TO 20201231])',
        },
        {
          path: 'clearance_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Clearance type (Traditional, Special, Abbreviated)',
        },
      ],
    },
    {
      label: 'Device and applicant',
      fields: [
        {
          path: 'applicant',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Company name submitting the 510(k)',
        },
        {
          path: 'device_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device name as submitted',
        },
        {
          path: 'product_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'FDA 3-letter product code (e.g. "DXN")',
        },
        {
          path: 'advisory_committee_description',
          type: 'string',
          countable: 'both',
          sortable: 'both',
          caseSensitive: 'both',
          storedValues: [
            'Cardiovascular',
            'Orthopedic',
            'General, Plastic Surgery',
            'General Hospital',
            'Radiology',
            'Clinical Chemistry',
            'Dental',
            'Gastroenterology, Urology',
            'Anesthesiology',
            'Microbiology',
            'Neurology',
            'Physical Medicine',
            'Ophthalmic',
            'Unknown',
            'Obstetrics/Gynecology',
            'Hematology',
            'Ear, Nose, Throat',
            'Immunology',
            'Clinical Toxicology',
            'Pathology',
            'Medical Genetics',
          ],
          note: 'Name of the advisory_committee panel, the product code\'s panel (not review_advisory_committee, the panel that reviewed the submission). Matched only as the whole value: "Cardiovascular" matches, while "Plastic Surgery" misses "General, Plastic Surgery"',
        },
        {
          path: 'openfda.device_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'OpenFDA normalized device name',
        },
      ],
    },
    {
      label: 'Submission and review',
      fields: [
        {
          path: 'date_received',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA received the 510(k) — stored YYYY-MM-DD; query as YYYYMMDD (e.g. [20260101 TO 20261231]); its gap to decision_date is the review time',
        },
        {
          path: 'decision_description',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Decision in words (e.g. "Substantially Equivalent"), search only',
        },
        {
          path: 'statement_or_summary',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: '510(k) summary or statement: "Summary", "Statement", or empty',
        },
        {
          path: 'review_advisory_committee',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Code of the panel that reviewed the submission (e.g. "CV"); can differ from advisory_committee, the product code\'s panel',
        },
        {
          path: 'advisory_committee',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Code of the product code\'s panel (e.g. "CV"), named by advisory_committee_description; any case matches. Can differ from review_advisory_committee, the panel that reviewed the submission',
        },
        {
          path: 'third_party_flag',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: '"Y" or "N"',
        },
        {
          path: 'expedited_review_flag',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: '"Y" on very few records, empty on the rest',
        },
      ],
    },
    {
      label: 'Country and classification',
      fields: [
        {
          path: 'country_code',
          type: 'string',
          countable: 'both',
          sortable: 'both',
          caseSensitive: 'both',
          storedCase: 'upper',
          note: 'Applicant country code (e.g. "US")',
        },
        {
          path: 'openfda.device_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Harmonized device class of the product code: "1", "2", "3", "U" (unclassified), or "N" (not classified)',
        },
        {
          path: 'openfda.regulation_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'CFR regulation number of the product code (e.g. "880.6250")',
        },
        {
          path: 'openfda.registration_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Registration numbers of every establishment registered under this product code — identical on every 510(k) of the code, not the applicant; a search matches every 510(k) under each product code the establishment holds, not its own submissions. Left out of default inline pages (use include to return)',
        },
        {
          path: 'openfda.fei_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'FEI numbers of every establishment registered under this product code — identical on every 510(k) of the code, not the applicant; a search matches every 510(k) under each product code the establishment holds, not its own submissions. Left out of default inline pages (use include to return)',
        },
      ],
    },
  ],

  'device/pma': [
    {
      label: 'Approval',
      fields: [
        {
          path: 'pma_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'PMA number (e.g. "P980040"). It matches the original approval and every supplement to it; supplement_number tells them apart',
        },
        {
          path: 'decision_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Decision date — stored YYYY-MM-DD; query as YYYYMMDD (e.g. [20200101 TO 20201231])',
        },
        {
          path: 'decision_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Decision code (e.g. "APPR", "OK30")',
        },
      ],
    },
    {
      label: 'Device and applicant',
      fields: [
        {
          path: 'applicant',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Applicant company name',
        },
        {
          path: 'product_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'FDA 3-letter product code (e.g. "LPB")',
        },
        {
          path: 'advisory_committee',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Advisory committee (panel) code (e.g. "CV"), named by advisory_committee_description',
        },
      ],
    },
    {
      label: 'Supplement and review',
      fields: [
        {
          path: 'supplement_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Supplement number (e.g. "S001"). Empty on an original approval, so _missing_:supplement_number matches nothing; select originals with pma_number:P* AND NOT supplement_number:S*',
        },
        {
          path: 'supplement_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Supplement type (e.g. "30-Day Notice", "Normal 180 Day Track", "Real-Time Process"); empty on an original approval, so supplement_type:"Original" matches nothing',
        },
        {
          path: 'supplement_reason',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Reason for the supplement (e.g. "Change Design/Components/Specifications/Material"), search only',
        },
        {
          path: 'date_received',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA received the submission — stored YYYY-MM-DD; query as YYYYMMDD (e.g. [20260101 TO 20261231]); its gap to decision_date is the review time',
        },
        {
          path: 'expedited_review_flag',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: '"Y" or "N"; the device/510k field of this name holds "Y" or empty instead',
        },
        {
          path: 'docket_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Federal Register docket number (e.g. "97M-0204"); empty on most records',
        },
      ],
    },
    {
      label: 'Device names and classification',
      fields: [
        {
          path: 'trade_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device trade name (e.g. "INOUE BALLOON CATHETER")',
        },
        {
          path: 'generic_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Generic device name (e.g. "Cardiac ablation percutaneous catheter")',
        },
        {
          path: 'advisory_committee_description',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Name of the advisory_committee panel (e.g. "Cardiovascular"). Any word of it matches here ("Plastic Surgery"), unlike device/510k, which matches only the whole value',
        },
        {
          path: 'openfda.device_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'OpenFDA normalized device name (e.g. "Intraocular Lens")',
        },
        {
          path: 'openfda.regulation_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'CFR regulation number of the product code (e.g. "886.3600"); empty on most records',
        },
        {
          path: 'openfda.device_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['3', '2', 'U', 'f', '1'],
          note: 'Harmonized device class of the product code: "1", "2", "3", "U" (unclassified), or "f" (HDE)',
        },
        {
          path: 'openfda.registration_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Registration numbers of every establishment registered under this product code — identical on every PMA of the code, not the applicant; a search matches every PMA under each product code the establishment holds, not its own submissions. Left out of default inline pages (use include to return)',
        },
        {
          path: 'openfda.fei_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'FEI numbers of every establishment registered under this product code — identical on every PMA of the code, not the applicant; a search matches every PMA under each product code the establishment holds, not its own submissions. Left out of default inline pages (use include to return)',
        },
      ],
    },
  ],

  'device/recall': [
    {
      label: 'Recall',
      fields: [
        {
          path: 'product_res_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          uniquePerRecord: true,
          note: 'FDA product recall number (e.g. "Z-0001-04")',
        },
        {
          path: 'res_event_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'FDA recall event number',
        },
        {
          path: 'recall_status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Terminated', 'Open, Classified', 'Completed'],
          note: 'Recall status (e.g. "Terminated", "Open, Classified", "Completed")',
        },
        {
          path: 'openfda.device_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['2', '1', '3', 'U', 'N', 'f'],
          note: 'Device class of the recalled product: "1", "2", "3", "U" (unclassified), "N" (not classified), or "f" (HDE). The recall hazard class is on device/enforcement',
        },
      ],
    },
    {
      label: 'Firm and device',
      fields: [
        {
          path: 'recalling_firm',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Firm conducting the recall',
        },
        {
          path: 'product_description',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Product description',
        },
        {
          path: 'reason_for_recall',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Reason for recall',
        },
        {
          path: 'code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Lot, serial, and expiry values and, on most recalls since 2023, device barcode numbers (UDI-DI), as the firm wrote them (code_info:"00643169782396"). A recall can write a barcode another way, or name only a lot range or "All units", so no match does not clear a device. Left out of default inline pages (use include to return)',
        },
        {
          path: 'root_cause_description',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Root cause category description',
        },
        {
          path: 'distribution_pattern',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Geographic distribution scope',
        },
        {
          path: 'product_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: '3-letter FDA device product code (e.g. "LRO")',
        },
        {
          path: 'k_numbers',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: '510(k) premarket notification numbers for the recalled device (e.g. "K020436")',
        },
        {
          path: 'pma_numbers',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'PMA premarket approval numbers for the recalled device (e.g. "P150001")',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'event_date_initiated',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the firm initiated the recall — stored YYYY-MM-DD; query as YYYYMMDD (e.g. [20240101 TO 20241231]); the default newest-first sort',
        },
        {
          path: 'event_date_posted',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA posted the recall — stored YYYY-MM-DD; query as YYYYMMDD',
        },
        {
          path: 'event_date_terminated',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA terminated the recall — stored YYYY-MM-DD; query as YYYYMMDD',
        },
        {
          path: 'event_date_created',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the recall record was created in FDA RES — stored YYYY-MM-DD; query as YYYYMMDD',
        },
      ],
    },
  ],

  'device/enforcement': [
    {
      label: 'Recall identification',
      fields: [
        {
          path: 'recall_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: 'FDA recall number',
        },
        {
          path: 'event_id',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'FDA recall event ID (joins device/recall res_event_number)',
        },
        {
          path: 'classification',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Hazard class I, II, or III',
        },
        {
          path: 'status',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Recall status',
        },
        {
          path: 'voluntary_mandated',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Voluntary or FDA mandated',
        },
      ],
    },
    {
      label: 'Firm and product',
      fields: [
        {
          path: 'recalling_firm',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Firm conducting the recall',
        },
        {
          path: 'product_description',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Product description',
        },
        {
          path: 'reason_for_recall',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Reason for recall',
        },
        {
          path: 'code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Lot, serial, and expiry values and, on most recalls since 2023, device barcode numbers (UDI-DI), as the firm wrote them (code_info:"00643169782396"). A recall can write a barcode another way, or name only a lot range or "All units", so no match does not clear a device. openFDA cuts the list at about 32,600 characters, sometimes mid-number, and continues it in more_code_info. Left out of default inline pages (use include to return)',
        },
        {
          path: 'more_code_info',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Rest of a code_info list that openFDA cut, on few records. Search both for one number: code_info:"200201" OR more_code_info:"200201". Left out of default inline pages (use include to return)',
        },
        {
          path: 'distribution_pattern',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Geographic distribution',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'report_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Report date (YYYYMMDD)',
        },
        {
          path: 'recall_initiation_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Recall initiation date',
        },
        {
          path: 'center_classification_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA classified the recall (YYYYMMDD)',
        },
        {
          path: 'termination_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the recall was terminated (YYYYMMDD)',
        },
      ],
    },
  ],

  'device/classification': [
    {
      label: 'Classification',
      fields: [
        {
          path: 'product_code',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'FDA 3-letter product code (e.g. "LWP")',
        },
        {
          path: 'device_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Classification device name',
        },
        {
          path: 'device_class',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Device class: "1", "2", "3", "U" (${deviceCode(DEVICE_CLASSES, 'U')}), "N" (${deviceCode(DEVICE_CLASSES, 'N')}), or "f" (${deviceCode(DEVICE_CLASSES, 'f')}, stored lowercase; "F" matches too)`,
        },
        {
          path: 'regulation_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'none',
          note: 'CFR regulation number (e.g. "878.4800")',
        },
        {
          path: 'submission_type_id',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: `Premarket path the code is limited to: ${[...SUBMISSION_TYPES].map(([code, label]) => `"${code}" = ${label}`).join(', ')}; also stores 6, 7, 8, and empty`,
        },
        {
          path: 'medical_specialty_description',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Review panel / medical specialty (e.g. "General, Plastic Surgery")',
        },
        {
          path: 'medical_specialty',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Two-letter code of the regulation medical specialty (e.g. "OR"), empty where regulation_number is; medical_specialty_description names it',
        },
        {
          path: 'review_panel',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Two-letter 510(k) review panel code (e.g. "CH"), as advisory_committee on 510(k) records; can differ from medical_specialty',
        },
        {
          path: 'definition',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Definition of the device type, empty on most codes',
        },
        {
          path: 'unclassified_reason',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Why a "U" (unclassified) or "N" (not classified) code has no class: "1" = pre-amendment, "3" = for export only, "4" = unknown, "6" = enforcement discretion; also stores 9 and 11; empty on classified codes',
        },
      ],
    },
    {
      label: 'Regulatory flags',
      fields: [
        {
          path: 'implant_flag',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: '"Y" if the device is an implant',
        },
        {
          path: 'life_sustain_support_flag',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: '"Y" if life-sustaining or life-supporting',
        },
        {
          path: 'gmp_exempt_flag',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: '"Y" if exempt from Good Manufacturing Practice',
        },
        {
          path: 'third_party_flag',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: '"Y" if eligible for third-party 510(k) review',
        },
        {
          path: 'summary_malfunction_reporting',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Eligible', 'Ineligible'],
          note: 'Voluntary Malfunction Summary Reporting eligibility: "Eligible" or "Ineligible"',
        },
      ],
    },
    {
      label: 'OpenFDA cross-references',
      fields: [
        {
          path: 'openfda.k_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: '510(k) numbers mapped to this product code',
        },
        {
          path: 'openfda.registration_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Registration numbers for this product code',
        },
        {
          path: 'openfda.fei_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'FDA Establishment Identifier numbers',
        },
        {
          path: 'openfda.pma_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'PMA numbers mapped to this product code (e.g. "P950037")',
        },
      ],
    },
  ],

  'device/registrationlisting': [
    {
      label: 'Establishment',
      fields: [
        {
          path: 'registration.registration_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'FDA establishment registration number',
        },
        {
          path: 'registration.fei_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'FDA Establishment Identifier (FEI)',
        },
        {
          path: 'registration.name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Registered establishment name',
        },
        {
          path: 'registration.iso_country_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'ISO country code of the establishment',
        },
        {
          path: 'establishment_type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Activity performed (e.g. "Manufacture Medical Device")',
        },
      ],
    },
    {
      label: 'Owner / operator',
      fields: [
        {
          path: 'registration.owner_operator.firm_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Owner/operator firm name',
        },
        {
          path: 'registration.owner_operator.owner_operator_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Owner/operator number',
        },
        {
          path: 'proprietary_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Proprietary/brand names listed by the establishment',
        },
      ],
    },
    {
      label: 'Listed products',
      fields: [
        {
          path: 'products.product_code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'FDA 3-letter product code of a listed device',
        },
        {
          path: 'products.openfda.device_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Normalized device name of the listed product',
        },
        {
          path: 'products.openfda.device_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['2', '1', 'U', '3', 'N', 'f'],
          note: 'Device class of the listed product: "1", "2", "3", "U" (unclassified), "N" (not classified), or "f" (HDE)',
        },
        {
          path: 'k_number',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: '510(k) number, when the listed device was cleared via 510(k)',
        },
        {
          path: 'pma_number',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'PMA number, when the listed device was approved via PMA',
        },
        {
          path: 'products.created_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the product listing was created — stored YYYY-MM-DD; query as YYYYMMDD',
        },
      ],
    },
  ],

  'device/udi': [
    {
      label: 'Device',
      fields: [
        {
          path: 'brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device brand/trade name',
        },
        {
          path: 'company_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Labeler company name',
        },
        {
          path: 'catalog_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Manufacturer catalog number, which many records leave out',
        },
        {
          path: 'version_or_model_number',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Version or model number (e.g. "W1DR01"). Can differ from catalog_number, so try both. A hyphen, space, or period in it can be written as any of the three, but not left out',
        },
        {
          path: 'device_description',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Device description from the labeler, often with its size',
        },
        {
          path: 'mri_safety',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedValues: [
            'Labeling does not contain MRI Safety Information',
            'MR Conditional',
            'MR Unsafe',
            'MR Safe',
          ],
          note: 'MRI safety on the labeling: "MR Safe", "MR Conditional", "MR Unsafe", or "Labeling does not contain MRI Safety Information", which is no finding either way and is on 90% of records',
        },
      ],
    },
    {
      label: 'Sizes',
      fields: [
        {
          path: 'device_sizes.type',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'What a size measures (e.g. "Stent Diameter", "Length"). "Device Size Text, specify" marks one written in device_sizes.text',
        },
        {
          path: 'device_sizes.value',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Size in device_sizes.unit, stored as text: [3 TO 4] also matches 30, and "12" misses 12.0. Free-text sizes are in device_sizes.text',
        },
        {
          path: 'device_sizes.unit',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'Millimeter',
            'Inch',
            'Centimeter',
            'degree',
            'French',
            'Milliliter',
            'Gauge',
            'Gram',
            'Kilogram',
            'Meter',
            'Pound',
            'Feet',
            'Micrometer',
            'Pound per Square Inch',
            'Centiliter',
            'Liter',
            'Fluid Ounce',
            'Microliter',
            'Yard',
            'Gallon',
            'Milligram',
            'KiloPascal',
            'Square inch',
            'Square centimeter',
            'Quart',
            'Atmosphere',
            'Square meter',
            'Nanometer',
            'Pint',
            'Femtometer',
            'Square millimeter',
            'millibar',
            'Microgram',
            'Decimeter',
            'Deciliter',
            'Cubic Inch',
            'Kilometer',
            'Picometer',
            'Hertz',
          ],
          note: 'Unit of the size, spelled out ("Millimeter", never "mm")',
        },
        {
          path: 'device_sizes.text',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Size written as free text, on about half of the records with sizes (e.g. "Pad Width - cm 10.5")',
        },
      ],
    },
    {
      label: 'Identifiers and classification',
      fields: [
        {
          path: 'identifiers.id',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Device identifier (DI) in the barcode: 14 digits for GS1, letters and digits for HIBCC and ICCBBA. A whole scan, or a number typed unpadded, in printed parts (0 41167 08045 0), or in lowercase, is sent as stored. Many records can share a unit-of-use number',
        },
        {
          path: 'identifiers.type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'Primary',
            'Package',
            'Unit of Use',
            'Secondary',
            'Previous',
            'Direct Marking',
          ],
          note: 'What the identifier marks: "Primary", "Package", "Unit of Use", "Secondary", "Previous", or "Direct Marking"',
        },
        {
          path: 'identifiers.issuing_agency',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'DI issuing agency (GS1, HIBCC, ICCBBA, NDC/NHRIC)',
        },
        {
          path: 'product_codes.code',
          type: 'string',
          countable: 'both',
          sortable: 'both',
          caseSensitive: 'both',
          storedCase: 'upper',
          note: 'FDA 3-letter product code',
        },
        {
          path: 'product_codes.name',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Product code device name',
        },
        {
          path: 'product_codes.openfda.device_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['2', '1', '3', 'U', 'N', 'f'],
          note: 'Device class: "1", "2", "3", "U" (unclassified), "N" (not classified), or "f" (HDE)',
        },
        {
          path: 'premarket_submissions.submission_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Submission number the labeler gave (K, P, DEN, H, BK, or N, e.g. "P980035"). On 31% of records and missing from 47% of Class III ones, so a missing number does not mean the device was never cleared',
        },
        {
          path: 'public_device_record_key',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'lower',
          uniquePerRecord: true,
          note: 'Key of the record, one per device version',
        },
        {
          path: 'gmdn_terms.name',
          type: 'string',
          countable: 'exact',
          // openFDA sorts it as .exact; the service refuses to, since next_cursor would carry the term.
          sortable: 'none',
          caseSensitive: 'exact',
          note: 'GMDN term name for the device type. Licensed, so records leave it out; it can be searched',
        },
      ],
    },
    {
      label: 'Status and flags',
      fields: [
        {
          path: 'commercial_distribution_status',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Whether the device is still sold: "In Commercial Distribution" or "Not in Commercial Distribution". The first also matches the second unless searched on .exact',
        },
        {
          path: 'record_status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Published'],
          note: 'GUDID record status: "Published" on every record, devices withdrawn from sale included',
        },
        {
          path: 'is_rx',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: '"true" if prescription use',
        },
        {
          path: 'is_otc',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: '"true" if over-the-counter',
        },
        {
          path: 'is_single_use',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: '"true" if labeled single-use',
        },
        {
          path: 'sterilization.is_sterile',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: '"true" if the device is sterile',
        },
      ],
    },
    {
      label: 'Dates',
      fields: [
        {
          path: 'publish_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the GUDID record was first published (YYYY-MM-DD; query as YYYYMMDD)',
        },
        {
          path: 'public_version_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of the current public version of the GUDID record (YYYY-MM-DD; query as YYYYMMDD)',
        },
        {
          path: 'commercial_distribution_end_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date commercial distribution ended, if discontinued (YYYY-MM-DD; query as YYYYMMDD)',
        },
        {
          path: 'identifiers.package_discontinue_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date a package identifier was discontinued (YYYY-MM-DD; query as YYYYMMDD)',
        },
      ],
    },
  ],

  'device/covid19serology': [
    {
      label: 'Test device',
      fields: [
        {
          path: 'device',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Serology test device name',
        },
        {
          path: 'manufacturer',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Test manufacturer',
        },
        {
          path: 'type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Plasma', 'Serum'],
          note: 'Sample type (e.g. "Serum", "Plasma")',
        },
        {
          path: 'lot_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Test lot number',
        },
      ],
    },
    {
      label: 'Evaluation',
      fields: [
        {
          path: 'panel',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Panel 2', 'Panel 3', 'Panel 1', 'Panel 4'],
          note: 'Evaluation panel (e.g. "Panel 1")',
        },
        {
          path: 'group',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Negative', 'Positive', 'Negatives', 'HIV+', 'Positives'],
          note: 'Sample truth group (e.g. "Positive", "Negative")',
        },
        {
          path: 'control',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Pass', 'NA'],
          note: 'Control result: "Pass" or "NA"',
        },
        {
          path: 'sample_id',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Evaluation sample identifier',
        },
        {
          path: 'days_from_symptom',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Days from symptom onset to sample collection — numeric string, or "NA" when not reported',
        },
        {
          path: 'date_performed',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the evaluation was performed — stored M/D/YYYY; query as YYYYMMDD (e.g. [20200101 TO 20201231])',
        },
      ],
    },
    {
      label: 'Results',
      fields: [
        {
          path: 'igg_result',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Negative', 'Positive', 'NA', 'Borderline'],
          note: 'IgG antibody result',
        },
        {
          path: 'igm_result',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Negative', 'NA', 'Positive', 'Indeterminate', 'Borderline', 'Retest'],
          note: 'IgM antibody result',
        },
        {
          path: 'igg_agree',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Whether the IgG result agreed with the truth panel',
        },
        {
          path: 'antibody_truth',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Negative', 'Positive'],
          note: 'Reference antibody truth for the sample',
        },
      ],
    },
  ],

  'animalandveterinary/event': [
    {
      label: 'Report',
      fields: [
        {
          path: 'unique_aer_id_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: 'Adverse event report ID',
        },
        {
          path: 'original_receive_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date report was received (YYYYMMDD)',
        },
        {
          path: 'serious_ae',
          type: 'boolean',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Whether the event was serious',
        },
        {
          path: 'primary_reporter',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Primary reporter type',
        },
        {
          path: 'type_of_information',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Type of case information',
        },
        {
          path: 'foreign_or_domestic',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Domestic'],
          note: 'Foreign or domestic report — "Domestic" on every record, so a "Foreign" filter matches nothing',
        },
        {
          path: 'onset_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the adverse event began (YYYYMMDD)',
        },
      ],
    },
    {
      label: 'Animal',
      fields: [
        {
          path: 'animal.species',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'Dog',
            'Cat',
            'Cattle',
            'Horse',
            'Human',
            'Pig',
            'Other',
            'Chicken',
            'Sheep',
            'Goat',
            'Turkey',
            'Rabbit',
          ],
          note: 'Animal species (e.g. "Dog", "Cat", "Horse")',
        },
        {
          path: 'animal.gender',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Female', 'Male', 'Unknown', 'Mixed'],
          note: 'Animal gender',
        },
        {
          path: 'animal.breed.breed_component',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Breed name',
        },
        {
          path: 'animal.reproductive_status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Neutered', 'Unknown', 'Intact', 'Mixed'],
          note: 'Reproductive status',
        },
      ],
    },
    {
      label: 'Drug',
      fields: [
        {
          path: 'drug.brand_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          storedCase: 'upper',
          note: 'Veterinary drug brand name — masked: every record carries "MSK", the FDA null flavor for withheld data, as does drug.manufacturer.name, so a brand or manufacturer filter matches nothing. Search drug.active_ingredients.name or drug.manufacturer.registration_number instead',
        },
        {
          path: 'drug.active_ingredients.name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Active ingredient name, often with the product form (e.g. "Fluralaner Chew Tablets", "Pyrantel Pamoate;Sarolaner"). Search it unsuffixed (drug.active_ingredients.name:"Fluralaner"), since .exact matches only the whole value; one ingredient spans every product that contains it, so it cannot isolate a brand',
        },
        {
          path: 'drug.manufacturer.registration_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'never-lower',
          note: 'Approval the product is marketed under: country, regulator, and application number (e.g. "USA-USFDACVM-N141426"). Only the full value matches; narrows an ingredient search to one approval',
        },
        {
          path: 'drug.route',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'Oral',
            'Subcutaneous',
            'Topical',
            'Unknown',
            'Intramuscular',
            'Intravenous',
            'Auricular (Otic)',
            'Parenteral',
            'Other',
            'Respiratory (Inhalation)',
            'Nasal',
            'Ophthalmic',
          ],
          note: 'Route of administration',
        },
        {
          path: 'drug.administered_by',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Who administered the drug',
        },
        {
          path: 'drug.first_exposure_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of first exposure to the drug (YYYYMMDD)',
        },
        {
          path: 'drug.last_exposure_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date of last exposure to the drug (YYYYMMDD)',
        },
        {
          path: 'drug.lot_expiration',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Expiration date of the administered drug lot (YYYYMMDD)',
        },
      ],
    },
    {
      label: 'Reaction and outcome',
      fields: [
        {
          path: 'reaction.veddra_term_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'VeDDRA term for the adverse reaction',
        },
        {
          path: 'outcome.medical_status',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Medical outcome: "Died", "Euthanized", "Recovered/Normal", "Recovered with Sequela", "Ongoing", or "Outcome Unknown"',
        },
      ],
    },
  ],

  'tobacco/problem': [
    {
      label: 'Report',
      fields: [
        {
          path: 'report_id',
          type: 'integer',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          uniquePerRecord: true,
          note: 'Report ID',
        },
        {
          path: 'date_submitted',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Submission date — stored MM/DD/YYYY; query as YYYYMMDD (e.g. [20230101 TO 20231231])',
        },
        {
          path: 'nonuser_affected',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['No', 'No information provided', 'Yes', 'Unknown', 'Neither'],
          note: 'Whether a non-tobacco-user was affected: "Yes", "No", "No information provided", "Unknown", or "Neither"',
        },
      ],
    },
    {
      label: 'Products',
      fields: [
        {
          path: 'tobacco_products',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Product types (e.g. "Electronic cigarette", "Cigarette")',
        },
        {
          path: 'number_tobacco_products',
          type: 'integer',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Number of tobacco products',
        },
      ],
    },
    {
      label: 'Problems',
      fields: [
        {
          path: 'reported_health_problems',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Reported health effects (e.g. "Seizure", "Chest pain")',
        },
        {
          path: 'reported_product_problems',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Product defects (e.g. "Exploded", "Overheated")',
        },
        {
          path: 'number_health_problems',
          type: 'integer',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Number of health problems',
        },
        {
          path: 'number_product_problems',
          type: 'integer',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Number of product problems',
        },
      ],
    },
  ],

  'other/substance': [
    {
      label: 'Substance identity',
      fields: [
        {
          path: 'unii',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          uniquePerRecord: true,
          note: 'FDA Unique Ingredient Identifier (UNII)',
        },
        {
          path: 'substance_class',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: [
            'chemical',
            'structurallyDiverse',
            'protein',
            'concept',
            'mixture',
            'polymer',
            'nucleicAcid',
            'specifiedSubstanceG1',
          ],
          note: 'Substance class (e.g. "chemical", "protein", "mixture")',
        },
        {
          path: 'definition_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Definition type ("PRIMARY", "ALTERNATIVE")',
        },
        {
          path: 'definition_level',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Definition completeness level (e.g. "COMPLETE")',
        },
      ],
    },
    {
      label: 'Names and codes',
      fields: [
        {
          path: 'names.name',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Substance name (systematic, brand, or common)',
        },
        {
          path: 'names.type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'lower',
          note: 'Name type code (e.g. "cn" common, "sys" systematic)',
        },
        {
          path: 'codes.code',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'External registry code value',
        },
        {
          path: 'codes.code_system',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Code system (e.g. "CAS", "FDA UNII", "ECHA")',
        },
      ],
    },
    {
      label: 'Structure',
      fields: [
        {
          path: 'structure.formula',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Molecular formula (e.g. "C20H13NO4")',
        },
        {
          path: 'structure.molecular_weight',
          type: 'string',
          countable: 'bare',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Molecular weight (numeric string)',
        },
      ],
    },
  ],

  'other/nsde': [
    {
      label: 'Package',
      fields: [
        {
          path: 'package_ndc11',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          uniquePerRecord: true,
          note: 'NDC11: 11 digits, no hyphens (e.g. "00093171201"); one row per package',
        },
        {
          path: 'package_ndc',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Hyphenated 10-digit package NDC (e.g. "0093-1712-01"); a two-segment product NDC ("63629-3292") matches every package of the product',
        },
        {
          path: 'proprietary_name',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Proprietary name, matched as the whole value in stored case ("Warfarin Sodium"; "warfarin sodium" or "Warfarin" match nothing)',
        },
        {
          path: 'dosage_form',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Dosage form (e.g. "TABLET", "TABLET, FILM COATED")',
        },
        {
          path: 'product_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          storesAnd: true,
          note: 'Product type (e.g. "HUMAN PRESCRIPTION DRUG", "HUMAN OTC DRUG")',
        },
        {
          path: 'billing_unit',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'NCPDP billing unit (e.g. "EA", "ML", "GM"), set on some packages only',
        },
      ],
    },
    {
      label: 'Marketing',
      fields: [
        {
          path: 'marketing_category',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Marketing category, matched as the whole value. One category can be stored in up to four letter cases, so match each: marketing_category:("OTC Monograph Drug" OR "OTC MONOGRAPH DRUG" OR "OTC monograph drug")',
        },
        {
          path: 'application_number_or_citation',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Application number or monograph citation (e.g. "ANDA040616", "M020", "part333A")',
        },
        {
          path: 'marketing_start_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date marketing of the package began (YYYYMMDD)',
        },
        {
          path: 'marketing_end_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Expiration date of the last lot distributed (YYYYMMDD), absent while the package is marketed and possibly in the future',
        },
        {
          path: 'inactivation_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA inactivated the listing data (YYYYMMDD)',
        },
        {
          path: 'reactivation_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date FDA reactivated listing data it had inactivated (YYYYMMDD)',
        },
      ],
    },
  ],

  'transparency/crl': [
    {
      label: 'Letter',
      fields: [
        {
          path: 'application_number',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'never-lower',
          note: 'Application number with a space (e.g. "NDA 210274", "BLA 761082"), matched only as the whole value: a wildcard reaches the prefix (NDA*), never the number past the space; a few letters spell it otherwise ("BL 125745", "NDA 217225/S-001"), which text:"217225" reaches',
        },
        {
          path: 'company_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Applicant company name',
        },
        {
          path: 'letter_date',
          type: 'date',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Date the letter was signed — stored MM/DD/YYYY; query as YYYYMMDD (e.g. [20240101 TO 20241231])',
        },
        {
          path: 'letter_type',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedCase: 'upper',
          note: 'Letter type (e.g. "COMPLETE RESPONSE", "TENTATIVE APPROVAL")',
        },
        {
          path: 'approval_status',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          storedValues: ['Approved', 'Unapproved'],
          note: 'Approval status of the application: "Approved" or "Unapproved"',
        },
        {
          path: 'letter_year',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'none',
          note: 'Year of the letter (e.g. "2024")',
        },
        {
          path: 'file_name',
          type: 'string',
          countable: 'bare',
          sortable: 'bare',
          caseSensitive: 'bare',
          note: 'Source PDF (e.g. "210274_2023_Orig1s000OtherActionLtrs.pdf"); one PDF can hold several letters',
        },
      ],
    },
    {
      label: 'Signer',
      fields: [
        {
          path: 'approver_name',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'Signing official as printed; some letters name an FDA center instead, or "(b) (4)" where the name is withheld',
        },
        {
          path: 'approver_center',
          type: 'string',
          countable: 'exact',
          sortable: 'exact',
          caseSensitive: 'exact',
          note: 'FDA center and offices that issued the letter (e.g. "Center for Drug Evaluation and Research", "Office of New Drugs")',
        },
      ],
    },
    {
      label: 'Text',
      fields: [
        {
          path: 'text',
          type: 'string',
          countable: 'none',
          sortable: 'none',
          caseSensitive: 'none',
          note: 'Full letter text, phrase-searchable (e.g. text:"bioequivalence"). Left out of default inline pages (use include to return)',
        },
      ],
    },
  ],

  ...FILE_FIELD_CATALOG,
};

/** Whether `endpoint` names a dataset read from a file FDA publishes. No request to openFDA may carry such a name. */
export function isFileEndpoint(endpoint: string): endpoint is FileEndpoint {
  return Object.hasOwn(FILE_FIELD_CATALOG, endpoint);
}

/**
 * Per-endpoint dotted paths whose value is an array of objects, read from live
 * records (2026-11-22; `drug/rems` and `device/udi` 2026-12-28). Each search clause is tested
 * against the whole record, so AND-ed clauses on fields under one of these
 * arrays can be met by different elements. A nested array is listed by its full path after its
 * parent (`submissions`, `submissions.application_docs`). `transparency/crl`
 * and `other/nsde` were read too and hold none (their arrays carry strings, or
 * the record is flat); any other endpoint absent here has not been surveyed,
 * which is not a claim that it has no such array.
 */
export const OBJECT_ARRAY_PATHS: Readonly<Record<string, readonly string[]>> = {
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
  // `gmdn_terms` is an array too: the service leaves it off every record, so no staged column holds it.
  'device/udi': [
    'identifiers',
    'product_codes',
    'premarket_submissions',
    'device_sizes',
    'storage',
    'customer_contacts',
  ],
  'drug/rems': ['products'],
};

/**
 * Arrays in {@link OBJECT_ARRAY_PATHS} that hold exactly one entry on every
 * record of their endpoint, read from every record: each of the 48,990
 * `drug/orangebook` records (2026-11-22) carries one `products` entry, while
 * its `patents` and `exclusivity` hold up to 149 and 12. Two clauses on an
 * array's own fields here cannot be met by different entries; an array listed
 * under it still can (one product, several ingredients).
 */
export const SINGLE_ENTRY_ARRAYS: Readonly<Record<string, readonly string[]>> = {
  'drug/orangebook': ['products'],
};

/**
 * Per-endpoint fields where a hyphenated or slashed word is a whole stored value
 * (`INTRA-ARTICULAR`, `0002-1433`), never one word of a longer value as in
 * `NON-CARDIAC CHEST PAIN`. Read 2026-12-28 from every stored value of a field
 * with under 1,000 of them. For the rest, a regular expression over the whole
 * index found no value with a space, or only ones no search can reach as words
 * (14 `device/event` report numbers with a space before the hyphen, which reads as
 * `NOT`, and one Orange Book route list with commas) or that hold no such word.
 *
 * Device model and catalog numbers are listed for a rule that nearly always holds:
 * of the 1,000 hyphenated ones on the most `device/event` reports, 12 and 4 have a
 * space in them. The catalog lacks some of these paths, whose `.exact` forms still
 * search.
 */
export const LONE_JOINED_WORDS: Readonly<Record<string, readonly string[]>> = {
  'drug/event': ['safetyreportid', 'primarysource.reportercountry', 'patient.drug.openfda.route'],
  'drug/label': ['openfda.route', 'set_id'],
  'drug/enforcement': ['recall_number', 'voluntary_mandated', 'openfda.route'],
  'drug/ndc': ['product_ndc', 'route'],
  'drug/drugsfda': ['submissions.review_priority', 'openfda.route'],
  'drug/orangebook': ['products.route', 'patents.patent_use_code', 'exclusivity.exclusivity_code'],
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
};

/**
 * How a search tool reaches a cataloged openFDA endpoint. Shared by
 * `openfda_count_values` (array-tie staging routes and per-record ID guidance)
 * and `openfda-service.ts` (`not_aggregatable` wrong-form recovery) so tool
 * names and selectors stay in one place. Count-only endpoints
 * (`device/registrationlisting`, `device/covid19serology`, `other/substance`)
 * are absent.
 */
export interface EndpointSearchRoute {
  /** Whether the search tool requires a non-empty `search` parameter. */
  readonly searchRequired?: true | undefined;
  /** Selector argument(s) the tool needs to target this endpoint, written `key: "value"`. */
  readonly selector?: string | undefined;
  /** MCP search tool name serving this endpoint. */
  readonly tool: string;
}

/** Single endpoint → search-tool route map for every search-backed catalog endpoint. */
export const ENDPOINT_SEARCH_ROUTES: Readonly<Record<string, EndpointSearchRoute>> = {
  'drug/event': { tool: 'openfda_search_adverse_events', selector: 'category: "drug"' },
  'drug/label': { tool: 'openfda_get_drug_label', searchRequired: true },
  'drug/enforcement': { tool: 'openfda_search_recalls', selector: 'category: "drug"' },
  'drug/ndc': { tool: 'openfda_lookup_ndc', searchRequired: true },
  'drug/drugsfda': { tool: 'openfda_search_drug_approvals' },
  'drug/orangebook': { tool: 'openfda_search_drug_approvals', selector: 'dataset: "orangebook"' },
  'drug/shortages': { tool: 'openfda_search_drug_shortages' },
  'food/event': { tool: 'openfda_search_adverse_events', selector: 'category: "food"' },
  'food/enforcement': { tool: 'openfda_search_recalls', selector: 'category: "food"' },
  'cosmetic/event': { tool: 'openfda_search_adverse_events', selector: 'category: "cosmetic"' },
  'device/event': { tool: 'openfda_search_adverse_events', selector: 'category: "device"' },
  'device/510k': { tool: 'openfda_search_device_clearances', selector: 'pathway: "510k"' },
  'device/pma': { tool: 'openfda_search_device_clearances', selector: 'pathway: "pma"' },
  'device/recall': {
    tool: 'openfda_search_recalls',
    selector: 'category: "device", endpoint: "recall"',
  },
  'device/enforcement': { tool: 'openfda_search_recalls', selector: 'category: "device"' },
  'device/classification': {
    tool: 'openfda_search_device_clearances',
    selector: 'pathway: "classification"',
  },
  'device/udi': { tool: 'openfda_search_device_clearances', selector: 'pathway: "udi"' },
  'animalandveterinary/event': { tool: 'openfda_search_animal_events' },
  'tobacco/problem': { tool: 'openfda_search_tobacco_reports' },
  'other/nsde': {
    tool: 'openfda_lookup_ndc',
    selector: 'dataset: "nsde"',
    searchRequired: true,
  },
  'transparency/crl': { tool: 'openfda_search_drug_approvals', selector: 'dataset: "crl"' },
  'drug/purplebook': {
    tool: 'openfda_search_drug_approvals',
    selector: 'dataset: "purplebook"',
  },
  'drug/rems': { tool: 'openfda_search_drug_approvals', selector: 'dataset: "rems"' },
  'device/ai-enabled': {
    tool: 'openfda_search_device_clearances',
    selector: 'pathway: "ai_enabled"',
  },
};

/** Each endpoint's entries by path, the one index every lookup below reads. */
const FIELDS_BY_PATH = new Map(
  Object.entries(FIELD_CATALOG).map(([endpoint, groups]) => [
    endpoint,
    new Map(groups.flatMap(({ fields }) => fields.map((field) => [field.path, field] as const))),
  ]),
);

/** The entry for a bare `path` on `endpoint`, or `undefined`. A `.exact` form has none of its own. */
export function catalogField(endpoint: string, path: string): FieldEntry | undefined {
  return FIELDS_BY_PATH.get(endpoint)?.get(path);
}

/** Resolve an expression (`<path>` or `<path>.exact`) against the catalog. */
function findCatalogField(
  endpoint: string,
  expression: string,
): { exact: boolean; field: FieldEntry } | undefined {
  const exact = expression.endsWith('.exact');
  const field = catalogField(endpoint, exact ? expression.slice(0, -'.exact'.length) : expression);
  return field && { exact, field };
}

/** The field groups for an endpoint, or `undefined` when it is not cataloged. */
export function getFieldGroups(endpoint: string): FieldGroup[] | undefined {
  return Object.hasOwn(FIELD_CATALOG, endpoint) ? FIELD_CATALOG[endpoint] : undefined;
}

/** Return all cataloged endpoint paths. */
export function getCatalogedEndpoints(): string[] {
  return Object.keys(FIELD_CATALOG);
}

/**
 * Whether `path` is typed as a date on `endpoint`. Only a bare path qualifies, never its `.exact` form, and an
 * unknown field or endpoint supplies no evidence that a value is a date.
 */
export function isCatalogedDatePath(endpoint: string, path: string): boolean {
  return catalogField(endpoint, path)?.type === 'date';
}

/**
 * How a search value is compared with a stored one: by `day`, word by word (`words`), or as one `value`, which can
 * stand in a list of strings. `whole` is a value no list can hold, compared from end to end, and `row` the words of
 * a bare value on an FDA data file, which stand whole and in a row.
 */
export type Comparison = 'day' | 'row' | 'value' | 'whole' | 'words';

/** Text openFDA splits into words when it indexes it, so a bare search on it matches by word. */
export const isWordIndexed = (field: FieldEntry): boolean =>
  field.type === 'string' && (field.countable === 'exact' || field.countable === 'none');

/** The {@link Comparison} on a field as a search writes it, bare or `.exact`. An uncataloged field counts as `words`, the widest. */
export function comparisonOf(endpoint: string, expression: string): Comparison {
  const field = findCatalogField(endpoint, expression)?.field;
  if (field?.type === 'date') return 'day';
  const byWord = !expression.endsWith('.exact') && (!field || isWordIndexed(field));
  if (isFileEndpoint(endpoint)) return byWord ? 'row' : 'whole';
  if (byWord) return 'words';
  // Every field of an entry on a device identifier record is one string (18,806 records, 2026-12-28).
  return endpoint === 'device/udi' ? 'whole' : 'value';
}

/**
 * Whether a field as a search writes it matches only its whole stored text, so that words side by side in a
 * `field:( … )` group are one value. A number, a date, or a flag never holds two words.
 */
export function isWholeValue(endpoint: string, expression: string): boolean {
  const comparison = comparisonOf(endpoint, expression);
  if (comparison !== 'value' && comparison !== 'whole') return false;
  const field = findCatalogField(endpoint, expression)?.field;
  return field === undefined || field.type === 'string';
}

/**
 * Whether a hyphenated or slashed word beside others in a `field:( … )` group is a value of its own: on a field
 * {@link LONE_JOINED_WORDS} lists, and on one with `storedValues`, whose values of several words are quoted before
 * this is asked.
 */
export function joinedWordStandsAlone(
  endpoint: string,
  expression: string,
  words: readonly string[] = [],
): boolean {
  if (findCatalogField(endpoint, expression)?.field.storedValues) return true;
  const path = expression.replace(/\.exact$/, '');
  // Of 142 NDC dosage forms (2026-12-29), only this value is a joined word.
  if (endpoint === 'drug/ndc' && path === 'dosage_form')
    return words.some((word) => word.toUpperCase() === 'LOTION/SHAMPOO');
  return LONE_JOINED_WORDS[endpoint]?.includes(path) ?? false;
}

/**
 * The `count` expression to pass for a field, or `null` when it has none. A
 * field that counts both ways is given bare.
 */
export function countExpression(field: FieldEntry): string | null {
  switch (field.countable) {
    case 'bare':
    case 'both':
      return field.path;
    case 'exact':
      return `${field.path}.exact`;
    case 'none':
      return null;
  }
}

/** Every expression `form` gives for a field of the endpoint, in catalog order. */
const expressionsOf = (endpoint: string, form: (field: FieldEntry) => string | null): string[] =>
  (getFieldGroups(endpoint) ?? [])
    .flatMap(({ fields }) => fields.map(form))
    .filter((expression) => expression !== null);

/** What the catalog records about a `count` expression on an endpoint. */
export type CountVerdict =
  /** The field is not cataloged for the endpoint — nothing is recorded. */
  | { kind: 'uncataloged' }
  /** The expression is a form the field was verified to count in. */
  | { kind: 'countable'; uniquePerRecord?: true }
  /** The field counts, but only as `use`. */
  | { kind: 'wrong_form'; use: string; uniquePerRecord?: true }
  /** The field counts in no form; `alternatives` are countable expressions on the endpoint. */
  | { kind: 'none'; alternatives: string[] };

/**
 * Look up a `count` expression (`<path>` or `<path>.exact`) against the
 * catalog's verified count forms for `endpoint`.
 */
export function countVerdict(endpoint: string, expression: string): CountVerdict {
  const found = findCatalogField(endpoint, expression);
  if (!found) return { kind: 'uncataloged' };
  const { exact, field } = found;
  const unique = field.uniquePerRecord ? ({ uniquePerRecord: true } as const) : {};

  switch (field.countable) {
    case 'both':
      return { kind: 'countable', ...unique };
    case 'none':
      return {
        kind: 'none',
        alternatives: expressionsOf(endpoint, countExpression),
      };
    case 'bare':
    case 'exact':
      return exact === (field.countable === 'exact')
        ? { kind: 'countable', ...unique }
        : {
            kind: 'wrong_form',
            use: field.countable === 'exact' ? `${field.path}.exact` : field.path,
            ...unique,
          };
  }
}

/**
 * Guidance for counting a cataloged primary per-record identifier, or
 * `undefined` when `expression` is not marked `uniquePerRecord`. Shared by
 * `openfda-service.ts` (`not_aggregatable` wrong-form errors, plain text) and
 * `openfda_count_values` (non-empty tally notices, `markdown: true` so
 * `_exists_:<field>` stays a code span in CommonMark).
 */
export function perRecordIdGuidance(
  endpoint: string,
  expression: string,
  options?: { markdown?: boolean | undefined; search?: string | undefined },
): string | undefined {
  const found = findCatalogField(endpoint, expression);
  if (!found?.field.uniquePerRecord) return undefined;

  const { field } = found;
  const fieldLabel = options?.markdown ? `\`${field.path}\`` : field.path;
  const route = ENDPOINT_SEARCH_ROUTES[endpoint];
  if (!route) {
    return `${fieldLabel} identifies individual ${endpoint} records rather than returning a match total, so counting it tallies individual records instead of the endpoint total.`;
  }

  const args: string[] = [];
  if (route.selector) args.push(route.selector);
  if (route.searchRequired && !options?.search) {
    args.push(
      options?.markdown ? `search: \`_exists_:${field.path}\`` : `search: "_exists_:${field.path}"`,
    );
  }
  args.push('limit: 1');
  const scope = options?.search ? ' with the same search' : '';
  const totalLabel = options?.search ? 'the total matching records' : 'the total record count';
  return `${fieldLabel} identifies individual ${endpoint} records rather than returning a match total. To get ${totalLabel}, call ${route.tool} (${args.join(', ')})${scope} and read meta.total.`;
}

/**
 * True when `expression` (bare or `.exact`) is listed in the field catalog for
 * `endpoint`, regardless of its type.
 */
export function isCatalogedField(endpoint: string, expression: string): boolean {
  return findCatalogField(endpoint, expression) !== undefined;
}

/**
 * True when `expression` (bare or `.exact`) is cataloged on `endpoint` with a
 * type other than `'date'`. Used to reject `interval` before querying openFDA
 * on known non-date fields while allowing cataloged date and uncataloged fields
 * through to the endpoint.
 */
export function isCatalogedNonDateField(endpoint: string, expression: string): boolean {
  const found = findCatalogField(endpoint, expression);
  return found !== undefined && found.field.type !== 'date';
}

/**
 * The single-key `sort` expression to pass for a field, or `null` when it has
 * none. A field that sorts both ways is given bare.
 */
export function sortExpression(field: FieldEntry): string | null {
  switch (field.sortable) {
    case 'bare':
    case 'both':
      return field.path;
    case 'exact':
      return `${field.path}.exact`;
    case 'none':
      return null;
  }
}

/**
 * The entry for `expression` (`<path>` or `<path>.exact`) when that form matches
 * a value only in the letter case openFDA stores, or `undefined` when it ignores
 * case or is not cataloged on `endpoint`.
 */
export function caseSensitiveField(endpoint: string, expression: string): FieldEntry | undefined {
  const found = findCatalogField(endpoint, expression);
  if (!found) return;
  const { caseSensitive } = found.field;
  return caseSensitive === 'both' || caseSensitive === (found.exact ? 'exact' : 'bare')
    ? found.field
    : undefined;
}

/**
 * Whether a lowercase `or` or `and` between the words of a `field:( … )` group on
 * `expression` can be part of the value. A keyword or `.exact` form is matched by
 * its whole value, so openFDA reads unquoted words side by side as one:
 * `proprietary_name:(Oxycodone And Acetaminophen)`. False where the words are
 * read one by one, and where the catalog settles the field's letter case, whose
 * `storesAnd` and `andJoins` rule on `and`.
 */
export function storesLowercaseWords(endpoint: string, expression: string): boolean {
  const isExact = expression.endsWith('.exact');
  const field = caseSensitiveField(endpoint, expression);
  if (!field) return isExact;
  if (field.storedValues) return false;
  return field.storedCase === undefined;
}

/**
 * The letter case a search value on the field must be in: `any`, `upper` or
 * `lower` when every stored value is in that case, or `as stored`. A leading
 * `.exact:` limits it to that form of the path.
 */
export function letterCase(field: FieldEntry): string {
  if (field.caseSensitive === 'none') return 'any';
  const stored =
    field.storedCase === 'upper' || field.storedCase === 'lower' ? field.storedCase : 'as stored';
  return field.caseSensitive === 'exact' ? `.exact: ${stored}` : stored;
}

/** What the catalog records about a `sort` key on an endpoint. */
export type SortVerdict =
  /** The field is not cataloged for the endpoint — nothing is recorded. */
  | { kind: 'uncataloged' }
  /** The expression is a form the field was verified to sort in. */
  | { kind: 'sortable' }
  /** The field sorts, but only as `use`. */
  | { kind: 'wrong_form'; use: string }
  /** The field sorts in no form; `alternatives` are sortable expressions on the endpoint. */
  | { kind: 'none'; alternatives: string[] };

/**
 * Look up a `sort` key (`<path>` or `<path>.exact`, without `:asc`/`:desc`)
 * against the catalog's verified sort forms for `endpoint`.
 */
export function sortVerdict(endpoint: string, expression: string): SortVerdict {
  const found = findCatalogField(endpoint, expression);
  if (!found) return { kind: 'uncataloged' };
  const { exact, field } = found;

  switch (field.sortable) {
    case 'both':
      return { kind: 'sortable' };
    case 'none':
      return {
        kind: 'none',
        alternatives: expressionsOf(endpoint, sortExpression),
      };
    case 'bare':
    case 'exact':
      return exact === (field.sortable === 'exact')
        ? { kind: 'sortable' }
        : {
            kind: 'wrong_form',
            use: field.sortable === 'exact' ? `${field.path}.exact` : field.path,
          };
  }
}

/**
 * Format a compact inline hint listing the first few searchable field paths for an endpoint.
 * Used in empty-result notice enrichment to point agents at the right field names without
 * bloating the notice with the full catalog.
 */
export function formatFieldHint(endpoint: string, maxFields = 6): string {
  const groups = getFieldGroups(endpoint);
  if (!groups || groups.length === 0) return '';

  const topFields: string[] = [];
  for (const group of groups) {
    for (const field of group.fields) {
      topFields.push(field.path);
      if (topFields.length >= maxFields) break;
    }
    if (topFields.length >= maxFields) break;
  }

  if (topFields.length === 0) return '';
  return `Key searchable fields for ${endpoint}: ${topFields.join(', ')}. Call openfda_describe_fields({ endpoint: "${endpoint}" }) for the full list.`;
}
