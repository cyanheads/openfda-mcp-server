/**
 * @fileoverview Catalog entries for the datasets this server reads from CSV files
 * FDA publishes: the Purple Book, REMS, and the list of AI-enabled devices.
 * `field-catalog.ts` includes them, and the search in `services/fda-files` takes
 * its fields and their types from here. The keys are this server's names, not
 * openFDA endpoints.
 *
 * openFDA's index forms do not apply to a file, so one rule covers every field:
 * a value matches in any letter case, bare and `.exact` both sort, and
 * `openfda_count_values` counts none of them.
 * @module mcp-server/tools/field-catalog-files
 */

import type { FieldEntry, FieldGroup } from '@/mcp-server/tools/field-catalog.js';

/** One field of a file dataset. */
function field(path: string, type: 'boolean' | 'date' | 'string', note: string): FieldEntry {
  return { path, type, countable: 'none', sortable: 'both', caseSensitive: 'none', note };
}

/** A text field that takes one of a few values. A search for any other fails and names them. */
const oneOf = (path: string, note: string): FieldEntry => ({
  ...field(path, 'string', note),
  fewValues: true,
});

/** Each file dataset's fields, keyed by the name its search tool and logs use. */
export const FILE_FIELD_CATALOG = {
  'drug/purplebook': [
    {
      label: 'Product',
      fields: [
        field(
          'proprietary_name',
          'string',
          'Brand name (e.g. "Humira"). "N/A" on a product licensed without one',
        ),
        field(
          'proper_name',
          'string',
          'Nonproprietary name, with its suffix (e.g. "adalimumab-atto"): proper_name:adalimumab finds the reference product and every biosimilar of it',
        ),
        field('applicant', 'string', 'License holder'),
        field(
          'strength',
          'string',
          'Strength as FDA\'s file writes it (e.g. "40MG/0.8ML"). It can lack a multiplication sign: "210^6" stands for 2x10^6',
        ),
        field('dosage_form', 'string', 'Dosage form (e.g. "Injection")'),
        field(
          'route',
          'string',
          'Route of administration (e.g. "Subcutaneous", "Intravenous, Subcutaneous")',
        ),
        field(
          'product_presentation',
          'string',
          'Container or device (e.g. "Autoinjector", "Single-Dose Vial")',
        ),
      ],
    },
    {
      label: 'Biosimilarity',
      fields: [
        oneOf(
          'license_type',
          '"351(a)" (a full license, reference products included), "351(k) Biosimilar", or "351(k) Interchangeable". "351(k) Biosimilar" leaves out interchangeable products, which are biosimilars too: license_type:"351(k)" covers both. It belongs to a presentation, not a BLA: one BLA can hold interchangeable and biosimilar-only presentations',
        ),
        field(
          'ref_product_proprietary_name',
          'string',
          'Brand name of the reference product, on 351(k) records. A new biosimilar can lack it (Pebrilzo, BLA761501), so also search proper_name',
        ),
        field(
          'ref_product_proper_name',
          'string',
          'Nonproprietary name of the reference product, on 351(k) records. A new biosimilar can lack it',
        ),
        field(
          'interchangeable_approval_date',
          'date',
          'Date FDA approved the presentation as interchangeable',
        ),
        field(
          'interchangeable_supplement_number',
          'string',
          'Supplement that approved interchangeability',
        ),
      ],
    },
    {
      label: 'Status',
      fields: [
        oneOf(
          'marketing_status',
          '"Rx", "OTC", "Disc" (discontinued), or "Disc*" (discontinued for reasons other than safety, purity, and potency). marketing_status:Disc finds both; marketing_status.exact:"Disc*" finds the second alone. A revoked license can still read "Rx"',
        ),
        oneOf(
          'licensure',
          '"Licensed", "Voluntarily Revoked", or "Revoked": whether the license stands, where marketing_status says how the product is sold',
        ),
        field(
          'monthly_change',
          'string',
          'What changed in this month\'s file: "N" (new), "R" (added in this release), or "U" (updated). Absent on the rest',
        ),
      ],
    },
    {
      label: 'License',
      fields: [
        field(
          'application_number',
          'string',
          'BLA number as Drugs@FDA spells it (e.g. "BLA125057"). Only a product licensed by CDER is in Drugs@FDA',
        ),
        field('bla_number', 'string', 'BLA number as FDA\'s file has it (e.g. "125057")'),
        field(
          'product_number',
          'string',
          'Presentation within the BLA (e.g. "001"). It and application_number identify a record',
        ),
        field('approval_date', 'date', 'Date FDA approved the presentation'),
        oneOf('submission_type', '"Original" or "Supplement": what approved it'),
        field('supplement_number', 'string', 'Supplement that approved it'),
        field('license_number', 'string', "Applicant's U.S. license number"),
        oneOf(
          'center',
          'FDA center that licensed it: "CDER", or "CBER" (vaccines, blood products, cell and gene therapies), whose products are not in Drugs@FDA; those with a REMS are in the rems dataset',
        ),
      ],
    },
    {
      label: 'Exclusivity and patents',
      fields: [
        field(
          'first_licensure_date',
          'date',
          'Date of first licensure, which starts reference product exclusivity. Absent does not mean none: FDA has not made that determination for every product. A few read "Not Eligible"',
        ),
        field(
          'ref_product_exclusivity_expiration_date',
          'date',
          'Date reference product exclusivity ends. Absent does not mean no exclusivity',
        ),
        field(
          'first_interchangeable_exclusivity_expiration_date',
          'date',
          'Date first interchangeable exclusivity ends, or "Date TBD" where FDA has not set it, which no date range matches. Absent does not mean no exclusivity',
        ),
        field(
          'orphan_exclusivity_expiration_date',
          'date',
          'Date orphan drug exclusivity ends. Absent does not mean no exclusivity',
        ),
        oneOf(
          'patent_list_provided',
          '"YES" where the license holder gave FDA a patent list, absent elsewhere. The patents are not in this dataset',
        ),
      ],
    },
  ],

  'drug/rems': [
    {
      label: 'Program',
      fields: [
        field(
          'rems_name',
          'string',
          'Program name, a brand or a shared program (e.g. "Clozapine")',
        ),
        oneOf(
          'status',
          '"current", "released" (FDA ended the program), "moved to shared system", or "inactive" (every product withdrawn). A moved program\'s requirements passed to the shared program, which may have ended since: search the drug again with status:current',
        ),
        field('rems_id', 'string', "FDA's number for the program. It identifies a record"),
        field('approval_date', 'date', 'Date FDA first approved the program'),
        field('version_date', 'date', 'Date of the newest version: on a released program, its end'),
        field('shared_system', 'boolean', 'True when several applications share the program'),
        field('website', 'string', 'Program website'),
        field('goals', 'string', 'Goals in the newest version, one per line'),
      ],
    },
    {
      label:
        'Requirements in the newest version (pair with status: a program no longer in force keeps its flags)',
      fields: [
        field('medication_guide', 'boolean', 'True when a Medication Guide is part of the program'),
        field('communication_plan', 'boolean', 'True when it has a communication plan'),
        field(
          'elements_to_assure_safe_use',
          'boolean',
          'True when it has elements to assure safe use (ETASU), such as the certifications, enrollment, and training below',
        ),
        field('implementation_system', 'boolean', 'True when it has an implementation system'),
        field('prescriber_certification', 'boolean', 'True when prescribers must be certified'),
        field(
          'dispenser_certification',
          'boolean',
          'True when pharmacies and other dispensers must be certified',
        ),
        field('patient_enrollment', 'boolean', 'True when patients must enroll'),
        field('prescriber_training', 'boolean', 'True when prescribers must be trained'),
      ],
    },
    {
      label: 'Products (every product that was ever in the program, withdrawn ones included)',
      fields: [
        field('products.trade_name', 'string', 'Brand name (e.g. "Revlimid")'),
        field('products.established_name', 'string', 'Generic name (e.g. "clozapine")'),
        field(
          'products.application_number',
          'string',
          'Application number as Drugs@FDA spells it (e.g. "NDA021880", "ANDA074546")',
        ),
        oneOf('products.application_type', '"NDA", "ANDA", or "BLA"'),
        field('products.dosage_form', 'string', 'Dosage form (e.g. "tablet, film coated")'),
        field('products.added_date', 'date', 'Date the product joined the program'),
        field('products.approval_date', 'date', 'Date FDA approved the product'),
        field(
          'products.withdrawal_date',
          'date',
          'Date the product was withdrawn, absent on the rest',
        ),
        field(
          'products.label_set_id',
          'string',
          'set_id of its label, for openfda_get_drug_label (search set_id)',
        ),
      ],
    },
  ],

  'device/ai-enabled': [
    {
      label: 'Authorization',
      fields: [
        field(
          'submission_number',
          'string',
          'Number that identifies a record. A K or DEN number is k_number on pathway "510k". P130020/S005 is pma_number:"P130020" AND supplement_number:"S005" on pathway "pma"',
        ),
        field(
          'decision_date',
          'date',
          "Date of FDA's final decision. The list ends months before today, at the newest one",
        ),
        field(
          'device_name',
          'string',
          'Device name as FDA lists it. Each authorization is a record, so one device can have several. The list is not complete, so a device missing from it may still use AI',
        ),
        field(
          'company',
          'string',
          'Company, not always spelled as applicant is on pathway "510k", so join on submission_number',
        ),
        oneOf(
          'panel',
          'Lead review panel, one of 19 values as FDA writes them (e.g. "Radiology", "Cardiovascular", "Gastroenterology-Urology", and "Clinical Toxcicology", misspelled)',
        ),
        field(
          'product_code',
          'string',
          'Primary product code (e.g. "QIH"), described on pathway "classification"',
        ),
      ],
    },
  ],
} satisfies Record<string, FieldGroup[]>;

/** The name of a dataset read from a file FDA publishes. */
export type FileEndpoint = keyof typeof FILE_FIELD_CATALOG;
