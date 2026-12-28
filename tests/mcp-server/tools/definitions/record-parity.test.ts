/**
 * @fileoverview content[] ↔ structuredContent parity for the dynamic-record
 * tools. Every `results[]` element is a `z.record(z.string(), z.any())`, so the
 * definition linter's `format-parity` sentinel walk stops at the record boundary
 * and cannot see a leaf a formatter skipped. These fixtures carry the nested
 * shapes real openFDA records have — the blocks each formatter only partially
 * summarizes — and assert every scalar leaf reaches the rendered text (#24).
 * @module tests/mcp-server/tools/definitions/record-parity.test
 */

import { createFetchMock, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { dataframeQueryTool } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { drugProfileTool } from '@/mcp-server/tools/definitions/drug-profile.tool.js';
import { getDrugLabelTool } from '@/mcp-server/tools/definitions/get-drug-label.tool.js';
import { lookupNdcTool } from '@/mcp-server/tools/definitions/lookup-ndc.tool.js';
import { searchAdverseEventsTool } from '@/mcp-server/tools/definitions/search-adverse-events.tool.js';
import { searchAnimalEventsTool } from '@/mcp-server/tools/definitions/search-animal-events.tool.js';
import { searchDeviceClearancesTool } from '@/mcp-server/tools/definitions/search-device-clearances.tool.js';
import { searchDrugApprovalsTool } from '@/mcp-server/tools/definitions/search-drug-approvals.tool.js';
import { searchDrugShortagesTool } from '@/mcp-server/tools/definitions/search-drug-shortages.tool.js';
import { searchRecallsTool } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { searchTobaccoReportsTool } from '@/mcp-server/tools/definitions/search-tobacco-reports.tool.js';
import { initOpenFdaService } from '@/services/openfda/openfda-service.js';
import {
  LIVE_CLASSIFICATION,
  LIVE_UDI,
  SPARSE_CLASSIFICATION,
  SPARSE_UDI,
} from '../../../fixtures/device-records.js';
import { FOOTNOTE_REF, LIST_IN_CELL, WARFARIN_DOSING } from '../../../fixtures/spl-tables.js';
import { codeLiteralsIn, renderCommonMark } from '../../../helpers/commonmark.js';
import { toolsWithInput } from '../../../helpers/tool-registry.js';

/** Every scalar leaf under `value`, keyed by its dotted path. */
function leaves(value: unknown, path: string, out: Array<{ path: string; value: string }>): void {
  if (value == null || value === '') return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      leaves(v, `${path}[${i}]`, out);
    });
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) leaves(v, path ? `${path}.${k}` : k, out);
    return;
  }
  out.push({ path, value: String(value) });
}

/**
 * A leaf reached `content[]` either verbatim or inside a JSON-stringified
 * container (where quotes and backslashes are escaped).
 */
function rendered(text: string, value: string): boolean {
  return text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1));
}

/**
 * A `*_table` leaf is SPL markup that `content[]` renders as a Markdown table,
 * so the check moves from the string to its text: every run between tags,
 * entity-decoded and whitespace-collapsed, must appear in the rendered text
 * once its Markdown escapes are undone (#45).
 */
function tableTextRendered(text: string, markup: string): string[] {
  const displayed = text.replace(/\\([\\`*_[\]<>|~&])/g, '$1').replace(/\s+/g, ' ');
  return markup
    .split(/<[^>]+>/)
    .map((run) =>
      run
        .replace(/&#x([0-9a-f]+);/gi, (_, h: string) =>
          String.fromCodePoint(Number.parseInt(h, 16)),
        )
        .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number.parseInt(d, 10)))
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((run) => run && !displayed.includes(run));
}

const isTableLeaf = (path: string) => /^\[\d+\]\.[a-z_]+_table\[/.test(path);

const META = { total: 1, skip: 0, limit: 10, lastUpdated: '2026-07-01' };

/** One fixture per dynamic-record renderer, exercising its nested blocks. */
const CASES: Array<{ name: string; format: (r: never) => { text: string }[]; result: unknown }> = [
  {
    name: 'openfda_search_adverse_events (drug)',
    format: searchAdverseEventsTool.format as never,
    result: {
      meta: META,
      results: [
        {
          safetyreportid: 'AE-DRUG-1',
          receivedate: '20260101',
          serious: '1',
          receiptdate: '20260102',
          transmissiondateformat: 'FMT-102',
          companynumb: 'CO-NUMB-9',
          patient: {
            patientsex: '2',
            patientonsetage: '61',
            reaction: [
              {
                reactionmeddrapt: 'Nausea',
                reactionmeddraversionpt: 'VERSION-26-1',
                reactionoutcome: 'OUTCOME-6',
              },
            ],
            drug: [
              {
                medicinalproduct: 'ASPIRIN',
                drugindication: 'HEADACHE',
                drugdosagetext: 'DOSAGE-TEXT-MARKER',
                openfda: {
                  generic_name: ['GENERIC-MARKER'],
                  unii: ['UNII-MARKER'],
                  pharm_class_epc: ['EPC-MARKER'],
                },
              },
            ],
          },
        },
      ],
    },
  },
  {
    name: 'openfda_search_adverse_events (device)',
    format: searchAdverseEventsTool.format as never,
    /** device/event records also carry `patient`, so the device arm must win. */
    result: {
      meta: META,
      results: [
        {
          report_number: 'DEV-RPT-1',
          mdr_report_key: 'MDR-KEY-2',
          event_type: 'Injury',
          device: [
            {
              brand_name: 'BRAND-MARKER',
              generic_name: 'GENERIC-DEVICE-MARKER',
              manufacturer_d_name: 'MFR-MARKER',
              device_report_product_code: 'PRODCODE-MARKER',
            },
          ],
          mdr_text: [
            {
              text_type_code: 'Description of Event or Problem',
              text: 'NARRATIVE-MARKER',
              mdr_text_key: 'TEXTKEY-MARKER',
              patient_sequence_number: 'SEQ-MARKER',
            },
          ],
          patient: [{ patient_age: 'AGE-MARKER', sequence_number_outcome: ['OUTCOME-MARKER'] }],
        },
      ],
    },
  },
  {
    name: 'openfda_search_adverse_events (food)',
    format: searchAdverseEventsTool.format as never,
    result: {
      meta: META,
      results: [
        {
          report_number: 'FOOD-RPT-1',
          reactions: ['DIARRHOEA'],
          outcomes: ['Other Outcome'],
          date_created: '20260301',
          products: [
            {
              name_brand: 'BRAND-FOOD-MARKER',
              industry_name: 'INDUSTRY-MARKER',
              role: 'Suspect',
              industry_code: '99',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'openfda_search_adverse_events (cosmetic)',
    format: searchAdverseEventsTool.format as never,
    /**
     * Live cosmetic/event reports 24479493 (all 12 top-level fields) and
     * 24468792 (no patient, outcomes, or event_date).
     */
    result: {
      meta: META,
      results: [
        {
          meddra_version: '28',
          report_number: '24479493',
          outcomes: ['Other Serious or Important Medical Event'],
          patient: { age: '41', age_unit: 'Year(s)', gender: 'Female' },
          event_date: '01-Apr-21',
          legacy_report_id: '2021-CFS-004204',
          latest_received_date: '20210510',
          reactions: [
            'Burning Sensation',
            'Chapped Lips',
            'Skin Discolouration',
            'Skin Exfoliation',
            'Swelling',
          ],
          report_type: 'Direct',
          initial_received_date: '20210510',
          report_version: '1',
          products: [
            { role: 'Suspect', product_name: 'Eos Sweet Mint Lip Balm' },
            { role: 'Concomitant', product_name: 'Advil' },
            { role: 'Concomitant', product_name: 'Trazadone' },
            { role: 'Concomitant', product_name: 'Effexorer' },
            { role: 'Concomitant', product_name: 'One A Day Womens' },
          ],
        },
        {
          meddra_version: '28',
          report_number: '24468792',
          legacy_report_id: '69912',
          latest_received_date: '20040624',
          reactions: ['Hypersensitivity'],
          report_type: 'Direct',
          initial_received_date: '20040624',
          report_version: '1',
          products: [{ role: 'Suspect', product_name: 'Premier Pigments Tattoo' }],
        },
      ],
    },
  },
  {
    name: 'openfda_search_animal_events',
    format: searchAnimalEventsTool.format as never,
    result: {
      meta: META,
      results: [
        {
          unique_aer_id_number: 'VET-1',
          original_receive_date: '20260401',
          serious_ae: 'true',
          primary_reporter: 'Veterinarian',
          secondary_reporter: 'SECONDARY-MARKER',
          type_of_information: 'Safety Issue',
          foreign_or_domestic: 'Domestic',
          number_of_animals_treated: '2',
          number_of_animals_affected: '1',
          treated_for_ae: 'TREATED-MARKER',
          health_assessment_prior_to_exposure: {
            condition: 'Good',
            assessed_by: 'ASSESSOR-MARKER',
          },
          receiver: { organization: 'ORG-MARKER', city: 'CITY-MARKER', state: 'STATE-MARKER' },
          animal: {
            species: 'Dog',
            gender: 'Female',
            breed: { breed_component: 'Beagle', is_crossbred: 'CROSSBRED-MARKER' },
            age: { min: '4', unit: 'Year', qualifier: 'AGEQUAL-MARKER' },
            weight: { min: '12', unit: 'Kilogram', qualifier: 'WTQUAL-MARKER' },
            female_animal_physiological_status: 'PHYSIO-MARKER',
          },
          reaction: [{ veddra_term_name: 'Vomiting', veddra_term_code: 'VEDDRA-MARKER' }],
          drug: [
            {
              brand_name: 'DRUGBRAND-MARKER',
              route: 'Oral',
              administered_by: 'Owner',
              lot_number: 'LOT-MARKER',
              dosage_form: 'DOSAGEFORM-MARKER',
              manufacturer: { registration_number: 'REG-MARKER' },
              active_ingredients: [{ name: 'INGREDIENT-MARKER', dose: { numerator_unit: 'MG' } }],
            },
          ],
          outcome: [{ medical_status: 'Recovered', number_of_animals_affected: 'AFFECTED-MARKER' }],
        },
      ],
    },
  },
  {
    name: 'openfda_search_drug_approvals',
    format: searchDrugApprovalsTool.format as never,
    result: {
      meta: META,
      results: [
        {
          application_number: 'BLA125057',
          sponsor_name: 'SPONSOR-MARKER',
          openfda: {
            // Multi-entry: the curated line shows entry 0 only.
            brand_name: ['HUMIRA', 'SECONDBRAND-MARKER'],
            generic_name: ['adalimumab', 'SECONDGENERIC-MARKER'],
            manufacturer_name: ['MANUFACTURER-MARKER'],
            route: ['SUBCUTANEOUS'],
          },
          products: [
            {
              product_number: 'PRODNUM-MARKER',
              brand_name: 'HUMIRA',
              dosage_form: 'INJECTION',
              marketing_status: 'Prescription',
              reference_drug: 'REFDRUG-MARKER',
              active_ingredients: [{ name: 'ADALIMUMAB', strength: '40MG/0.8ML' }],
            },
          ],
          submissions: [
            {
              submission_type: 'ORIG',
              submission_number: '1',
              submission_status: 'AP',
              submission_status_date: '20021231',
              submission_class_code: 'CLASSCODE-MARKER',
              application_docs: [
                { id: 'DOCID-MARKER', url: 'https://example.test/DOCURL-MARKER', type: 'Label' },
              ],
            },
          ],
        },
      ],
    },
  },
  {
    name: 'openfda_search_drug_approvals (orangebook)',
    format: searchDrugApprovalsTool.format as never,
    /**
     * Live drug/orangebook products: ELIQUIS NDA 202155/001 with patents, their
     * pediatric extensions, and exclusivities; TRANXENE 017105/007, approved
     * before 1982, with no approval_date, patents, or exclusivity.
     */
    result: {
      meta: META,
      results: [
        {
          approval_date: '20121228',
          exclusivity: [
            { exclusivity_code: 'NPP', exclusivity_expiration_date: '20280417' },
            { exclusivity_code: 'PED', exclusivity_expiration_date: '20281017' },
          ],
          patents: [
            {
              patent_number: '6967208',
              expiration_date: '20261121',
              drug_substance_flag: true,
              drug_product_flag: true,
              patent_use_code: 'U-1729',
              patent_submission_date: '20130125',
            },
            { patent_number: '6967208*PED', expiration_date: '20270521' },
            {
              patent_number: '9326945',
              expiration_date: '20310224',
              drug_product_flag: true,
              patent_submission_date: '20160526',
            },
            { patent_number: '9326945*PED', expiration_date: '20310824' },
          ],
          product_number: '001',
          products: [
            {
              active_ingredients: [{ name: 'APIXABAN', strength: '2.5MG' }],
              brand_name: 'ELIQUIS',
              application_name: 'BRISTOL MYERS SQUIBB',
              application_type: 'N',
              application_number: '202155',
              therapeutic_equivalence_codes: ['AB'],
              reference_listed_drug: true,
              reference_standard: false,
              marketing_status: 'HUMAN PRESCRIPTION DRUG',
              application_full_name: 'BRISTOL MYERS SQUIBB CO PHARMACEUTICAL RESEARCH INSTITUTE',
              dosage_form: 'TABLET',
              route: 'ORAL',
            },
          ],
        },
        {
          approved_prior_to_1982: true,
          product_number: '007',
          products: [
            {
              active_ingredients: [{ name: 'CLORAZEPATE DIPOTASSIUM', strength: '7.5MG' }],
              brand_name: 'TRANXENE',
              application_name: 'AJENAT PHARMS',
              application_type: 'N',
              application_number: '017105',
              reference_listed_drug: true,
              reference_standard: false,
              marketing_status: 'HUMAN PRESCRIPTION DRUG',
              application_full_name: 'AJENAT PHARMACEUTICALS LLC',
              dosage_form: 'TABLET',
              route: 'ORAL',
            },
          ],
        },
      ],
    },
  },
  {
    name: 'openfda_search_drug_approvals (crl)',
    format: searchDrugApprovalsTool.format as never,
    /**
     * Live transparency/crl letters: BLA 761458, filed under two application
     * numbers, with an empty office list, a null approver title, and its text cut
     * to its first lines; and the letter that carries only four fields.
     */
    result: {
      meta: META,
      results: [
        {
          letter_date: '12/16/2025',
          approver_title: null,
          file_name: 'CRL_BLA761458_20251216.pdf',
          letter_year: '2025',
          approval_status: 'Unapproved',
          approver_name: 'Center for Drug Evaluation and Research',
          approver_center: [],
          company_rep: 'David Colton',
          company_address: '200 Cambridge Park Drive\nCambridge, Massachusetts 02140',
          company_name: 'GlaxoSmithKline LLC',
          text: 'f ¢ PN U.S. FOOD & DRUG\n“en\n\nADMINISTRATION\n\nBLA 761458/Original 2\nCOMPLETE RESPONSE',
          application_number: ['BLA 761458/Original 2', 'BLA 761458'],
          letter_type: 'COMPLETE RESPONSE',
        },
        {
          letter_date: '02/27/2026',
          approval_status: 'Unapproved',
          file_name: 'Under Review for Release',
          company_name: 'Chiesi Farmaceutici S.p.A',
        },
      ],
    },
  },
  {
    name: 'openfda_search_drug_approvals (purplebook)',
    format: searchDrugApprovalsTool.format as never,
    /** Every field the file fills, and a product licensed without a proprietary name. */
    result: {
      meta: META,
      results: [
        {
          application_number: 'BLA761088',
          product_number: '001',
          proprietary_name: 'BRAND-MARKER',
          proper_name: 'PROPER-MARKER',
          applicant: 'APPLICANT-MARKER',
          license_type: '351(k) Interchangeable',
          ref_product_proprietary_name: 'REF-BRAND-MARKER',
          ref_product_proper_name: 'REF-PROPER-MARKER',
          interchangeable_approval_date: '2026-06-29',
          interchangeable_supplement_number: 'INTER-SUPPLEMENT-35',
          strength: '100MG/10ML (10MG/ML)',
          dosage_form: 'FORM-MARKER',
          route: 'Intravenous, Subcutaneous',
          product_presentation: 'Single-Dose Vial',
          marketing_status: 'Disc*',
          licensure: 'Voluntarily Revoked',
          approval_date: '2018-11-28',
          submission_type: 'Original',
          supplement_number: 'SUPPLEMENT-7',
          bla_number: '761088',
          license_number: '1996',
          center: 'CDER',
          first_licensure_date: 'Not Eligible',
          ref_product_exclusivity_expiration_date: '2037-01-16',
          first_interchangeable_exclusivity_expiration_date: 'Date TBD',
          orphan_exclusivity_expiration_date: '2033-10-30',
          patent_list_provided: 'YES',
          monthly_change: 'MONTHLY-U',
        },
        {
          application_number: 'BLA103870',
          product_number: '014',
          proprietary_name: 'N/A',
          proper_name: 'Insects (Whole Body), Mite Dermatophagoides farinae',
          bla_number: '103870',
        },
      ],
    },
  },
  {
    name: 'openfda_search_drug_approvals (rems)',
    format: searchDrugApprovalsTool.format as never,
    /** A program with every field, and one with no version and no product. */
    result: {
      meta: META,
      results: [
        {
          rems_id: 'ID-9001',
          rems_name: 'PROGRAM-MARKER',
          status: 'moved to shared system',
          approval_date: '2015-09-15',
          version_date: '2025-06-13',
          shared_system: true,
          medication_guide: false,
          communication_plan: false,
          elements_to_assure_safe_use: true,
          implementation_system: true,
          prescriber_certification: true,
          dispenser_certification: true,
          patient_enrollment: false,
          prescriber_training: true,
          goals: 'To mitigate the risk by:\n- GOAL-ONE [eGFR] < 30 mL/min\n- GOAL-TWO',
          website: 'https://www.example.gov/rems_home',
          products: [
            {
              trade_name: 'TRADE-MARKER',
              established_name: 'ESTABLISHED-MARKER',
              dosage_form: 'tablet, film coated',
              application_number: 'NDA019758',
              application_type: 'TYPE-NDA',
              added_date: '2015-09-16',
              approval_date: '1989-09-26',
              withdrawal_date: '2024-09-17',
              label_set_id: '5f0c6f5f-b906-4c8f-8580-3939a476a1c1',
            },
            { established_name: 'SECOND-ESTABLISHED-MARKER', application_type: 'ANDA' },
          ],
        },
        { rems_id: 'ID-9002', rems_name: 'BARE-PROGRAM-MARKER' },
      ],
    },
  },
  {
    name: 'openfda_search_drug_shortages',
    format: searchDrugShortagesTool.format as never,
    result: {
      meta: META,
      results: [
        {
          generic_name: 'Carboplatin Injection',
          status: 'Current',
          availability: 'AVAILABILITY-MARKER',
          therapeutic_category: ['Oncology'],
          dosage_form: 'Injection, solution',
          presentation: 'PRESENTATION-MARKER',
          company_name: 'COMPANY-MARKER',
          contact_info: 'CONTACT-MARKER',
          initial_posting_date: '01/01/2026',
          update_date: '02/01/2026',
          update_type: 'Revised',
          shortage_reason: 'REASON-MARKER',
          openfda: {
            brand_name: ['PARAPLATIN'],
            product_ndc: ['NDC-ONE-MARKER', 'NDC-TWO-MARKER'],
            package_ndc: ['PKG-NDC-MARKER'],
            rxcui: ['RXCUI-MARKER'],
            spl_set_id: ['SPLSET-MARKER'],
            unii: ['UNII-MARKER'],
            application_number: ['APPNUM-MARKER'],
          },
        },
      ],
    },
  },
  {
    name: 'openfda_search_device_clearances (510k)',
    format: searchDeviceClearancesTool.format as never,
    result: {
      meta: META,
      results: [
        {
          k_number: 'K260001',
          device_name: 'DEVICENAME-MARKER',
          applicant: 'APPLICANT-MARKER',
          product_code: 'PRODCODE-MARKER',
          decision_description: 'Substantially Equivalent',
          decision_date: '20260201',
          advisory_committee: 'ADVCOMMITTEE-MARKER',
          advisory_committee_description: 'Cardiovascular',
          clearance_type: 'Traditional',
          statement_or_summary: 'SUMMARY-MARKER',
          openfda: { device_class: 'CLASS-MARKER', regulation_number: 'REGNUM-MARKER' },
        },
      ],
    },
  },
  {
    name: 'openfda_search_device_clearances (pma)',
    format: searchDeviceClearancesTool.format as never,
    result: {
      meta: META,
      results: [
        {
          pma_number: 'P260001',
          trade_name: 'TRADENAME-MARKER',
          generic_name: 'GENERICNAME-MARKER',
          applicant: 'APPLICANT-MARKER',
          product_code: 'PRODCODE-MARKER',
          decision_description: 'Approved',
          decision_code: 'DECISIONCODE-MARKER',
          decision_date: '20260301',
          advisory_committee: 'ADVCOMMITTEE-MARKER',
          supplement_number: 'S001',
        },
      ],
    },
  },
  {
    name: 'openfda_search_device_clearances (classification)',
    format: searchDeviceClearancesTool.format as never,
    /**
     * Live device/classification records, each class code and an empty openfda
     * block among them, plus a sparse one.
     */
    result: {
      meta: META,
      results: [...LIVE_CLASSIFICATION, SPARSE_CLASSIFICATION],
    },
  },
  {
    name: 'openfda_search_device_clearances (udi)',
    format: searchDeviceClearancesTool.format as never,
    /** Live device/udi records with every nested list, plus a sparse one. */
    result: {
      meta: META,
      results: [...LIVE_UDI, SPARSE_UDI].map(({ gmdn_terms: _licensed, ...record }) => record),
    },
  },
  {
    name: 'openfda_search_recalls',
    format: searchRecallsTool.format as never,
    result: {
      meta: META,
      results: [
        {
          recall_number: 'D-0001-2026',
          classification: 'Class II',
          recalling_firm: 'FIRM-MARKER',
          product_description: 'PRODUCT-MARKER',
          reason_for_recall: 'REASON-MARKER',
          status: 'Ongoing',
          voluntary_mandated: 'Voluntary: Firm initiated',
          distribution_pattern: 'DISTRIBUTION-MARKER',
          openfda: { brand_name: ['BRAND-MARKER'], rxcui: ['RXCUI-MARKER'] },
        },
      ],
    },
  },
  {
    name: 'openfda_search_recalls (device/recall)',
    format: searchRecallsTool.format as never,
    /** device/recall names identity and status differently from enforcement (#46). */
    result: {
      meta: META,
      results: [
        {
          cfres_id: 'CFRES-MARKER',
          product_res_number: 'Z-0032-2025',
          recall_status: 'STATUS-MARKER',
          res_event_number: 'RESEVENT-MARKER',
          recalling_firm: 'FIRM-MARKER',
          product_description: 'PRODUCT-MARKER',
          reason_for_recall: 'REASON-MARKER',
          distribution_pattern: 'DISTRIBUTION-MARKER',
          root_cause_description: 'ROOTCAUSE-MARKER',
          event_date_initiated: '2024-08-30',
          k_numbers: ['K-MARKER'],
          openfda: {
            device_name: 'DEVICENAME-MARKER',
            device_class: 'DEVICECLASS-MARKER',
            registration_number: ['REG-ONE-MARKER', 'REG-TWO-MARKER'],
          },
        },
      ],
    },
  },
  {
    name: 'openfda_search_tobacco_reports',
    format: searchTobaccoReportsTool.format as never,
    result: {
      meta: META,
      results: [
        {
          report_id: 'TOB-1',
          date_submitted: '20260501',
          nonuser_affected: 'No',
          tobacco_products: ['PRODUCT-MARKER'],
          reported_health_problems: ['HEALTH-MARKER'],
          reported_product_problems: ['No information provided'],
          number_tobacco_products: 1,
          number_health_problems: 0,
          number_product_problems: 0,
        },
      ],
    },
  },
  {
    name: 'openfda_lookup_ndc',
    format: lookupNdcTool.format as never,
    result: {
      meta: META,
      results: [
        {
          product_ndc: '0363-0218',
          brand_name: 'BRAND-MARKER',
          generic_name: 'GENERIC-MARKER',
          labeler_name: 'LABELER-MARKER',
          dosage_form: 'DOSAGEFORM-MARKER',
          route: ['ORAL'],
          marketing_category: 'CATEGORY-MARKER',
          listing_expiration_date: 'EXPIRES-MARKER',
          active_ingredients: [{ name: 'ASPIRIN', strength: '325 mg/1' }],
          packaging: [
            {
              package_ndc: 'PKGNDC-MARKER',
              description: 'DESCRIPTION-MARKER',
              marketing_start_date: 'STARTDATE-MARKER',
              sample: 'SAMPLE-MARKER',
            },
          ],
          openfda: { spl_set_id: ['SPLSET-MARKER'] },
        },
      ],
    },
  },
  {
    name: 'openfda_lookup_ndc (route without dosage_form)',
    format: lookupNdcTool.format as never,
    result: {
      meta: META,
      results: [
        {
          product_ndc: '1111-2222',
          brand_name: 'NOFORM-MARKER',
          labeler_name: 'LABELER-MARKER',
          route: ['ROUTEONLY-MARKER'],
        },
      ],
    },
  },
  {
    name: 'openfda_lookup_ndc (nsde)',
    format: lookupNdcTool.format as never,
    /** Live other/nsde package rows: the warfarin package, an ended package, and a sparse row. */
    result: {
      meta: META,
      results: [
        {
          proprietary_name: 'Warfarin Sodium',
          application_number_or_citation: 'ANDA040616',
          product_type: 'HUMAN PRESCRIPTION DRUG',
          marketing_start_date: '20151019',
          package_ndc: '0093-1712-01',
          marketing_category: 'ANDA',
          billing_unit: 'EA',
          package_ndc11: '00093171201',
          dosage_form: 'TABLET',
        },
        {
          proprietary_name: 'Pioglitazone Hydrochloride',
          marketing_end_date: '20250930',
          application_number_or_citation: 'ANDA200044',
          product_type: 'HUMAN PRESCRIPTION DRUG',
          marketing_start_date: '20170123',
          package_ndc: '63629-3292-1',
          reactivation_date: '20211229',
          inactivation_date: '20200131',
          marketing_category: 'ANDA',
          package_ndc11: '63629329201',
          dosage_form: 'TABLET',
        },
        {
          proprietary_name: 'Aesculus Hippocastanum',
          product_type: 'HUMAN OTC DRUG',
          marketing_start_date: '19830303',
          package_ndc: '0220-0085-41',
          reactivation_date: '20230712',
          inactivation_date: '20230130',
          marketing_category: 'unapproved homeopathic',
          package_ndc11: '00220008541',
          dosage_form: 'PELLET',
        },
        // Live other/nsde BLA cell-therapy row carrying package_ndc without package_ndc11 (#126).
        {
          proprietary_name: 'Ducord',
          application_number_or_citation: 'BLA125407',
          product_type: 'LICENSED MINIMALLY MANIPULATED CELLS',
          marketing_start_date: '20120524',
          package_ndc: 'W1582-S1333-02',
          marketing_category: 'BLA',
          dosage_form: 'SOLUTION',
        },
      ],
    },
  },
  {
    name: 'openfda_get_drug_label',
    format: getDrugLabelTool.format as never,
    result: {
      meta: META,
      kind: 'full',
      results: [
        {
          set_id: 'SETID-MARKER',
          // Distinct from set_id: a value that is a substring of another leaf
          // passes the containment check on that other leaf's rendering.
          id: 'DOCUMENTID-MARKER',
          effective_time: '20260601',
          version: '3',
          openfda: {
            // Multi-entry: the header line shows entry 0 only.
            brand_name: ['BRAND-MARKER', 'SECONDBRAND-MARKER'],
            generic_name: ['GENERIC-MARKER', 'SECONDGENERIC-MARKER'],
            manufacturer_name: ['MFR-MARKER', 'SECONDMFR-MARKER'],
            substance_name: ['SUBSTANCE-MARKER'],
          },
          boxed_warning: [`BOXED-MARKER ${'x'.repeat(1500)}`],
          spl_product_data_elements: ['SPLDATA-MARKER'],
          // Markup-like prose rides as a code literal; only *_table keys render as tables.
          inactive_ingredient: ['Inactive Ingredients <paragraph>WATER-MARKER <E050800>'],
          dosage_and_administration_table: [WARFARIN_DOSING],
          drug_interactions_table: [FOOTNOTE_REF, LIST_IN_CELL],
        },
      ],
    },
  },
  {
    name: 'openfda_dataframe_query',
    format: dataframeQueryTool.format as never,
    result: {
      rows: [
        { classification: 'Class I', n: 12, openfda: { brand_name: ['NESTED-MARKER'] } },
        { classification: 'Class II', n: 3, extra_column: 'LATEROW-MARKER' },
      ],
      row_count: 2,
      truncated: false,
      canvas_id: 'cv_parity',
    },
  },
];

/**
 * A `fields`-projected record on every search tool (#66). Projection strips the
 * keys each curated renderer routes on (`patient`, `device`, `product_res_number`)
 * and leaves arrays holding `{}` for elements that carried none of the requested
 * paths, so every leaf must still reach `content[]` through the projected-record
 * renderer.
 */
const PROJECTED_CASES: typeof CASES = (
  [
    ['openfda_search_adverse_events', searchAdverseEventsTool.format, 'safetyreportid'],
    ['openfda_search_recalls', searchRecallsTool.format, 'product_res_number'],
    ['openfda_search_drug_approvals', searchDrugApprovalsTool.format, 'application_number'],
    ['openfda_search_device_clearances', searchDeviceClearancesTool.format, 'pma_number'],
    ['openfda_search_animal_events', searchAnimalEventsTool.format, 'unique_aer_id_number'],
    ['openfda_search_drug_shortages', searchDrugShortagesTool.format, 'package_ndc'],
    ['openfda_search_tobacco_reports', searchTobaccoReportsTool.format, 'report_id'],
    ['openfda_lookup_ndc', lookupNdcTool.format, 'product_ndc'],
  ] as const
).map(([name, format, idKey]) => ({
  name: `${name} (fields-projected)`,
  format: format as never,
  result: {
    meta: META,
    projected_fields: ['receivedate', 'patient.drug.medicinalproduct', 'patient.reaction'],
    results: [
      {
        [idKey]: `${idKey.toUpperCase()}-MARKER`,
        supplement_number: 'S-SUPPLEMENT-MARKER',
        receivedate: 'DATE-MARKER',
        patient: {
          drug: [{ medicinalproduct: 'PRODUCT-MARKER' }, {}],
          reaction: [{ reactionmeddrapt: 'REACTION-MARKER', reactionoutcome: 'OUTCOME-MARKER' }],
        },
      },
      // A record that carried none of the requested paths, and no identity key.
      {},
    ],
  },
}));

it('PROJECTED_CASES has a case for exactly the tools that take fields (#116)', () => {
  expect(PROJECTED_CASES.map((c) => c.name.replace(/ \(fields-projected\)$/, '')).sort()).toEqual(
    toolsWithInput('fields'),
  );
});

describe.each([...CASES, ...PROJECTED_CASES].map((c) => [c.name, c] as const))(
  '%s — every structured leaf reaches content[]',
  (_name, testCase) => {
    it('renders every scalar leaf of the record', () => {
      const text = testCase
        .format(testCase.result as never)
        .map((b) => b.text)
        .join('\n');

      const found: Array<{ path: string; value: string }> = [];
      const payload = testCase.result as { results?: unknown; rows?: unknown };
      leaves(payload.results ?? payload.rows, '', found);

      const missing = found.flatMap((leaf) =>
        isTableLeaf(leaf.path)
          ? tableTextRendered(text, leaf.value).map((run) => `${leaf.path} text=${run}`)
          : rendered(text, leaf.value)
            ? []
            : [`${leaf.path}=${leaf.value}`],
      );
      expect(missing).toEqual([]);
    });
  },
);

describe.each(PROJECTED_CASES.map((c) => [c.name, c] as const))(
  '%s — no placeholder for a projected-away field (#66)',
  (_name, testCase) => {
    const render = (result: unknown) =>
      testCase
        .format(result as never)
        .map((b) => b.text)
        .join('\n');
    const placeholder = /\bN\/A\b|\bUnknown\b|Unclassified/;

    it('renders each record under its identity heading with no placeholder text', () => {
      const text = render(testCase.result);
      expect(text).toMatch(/^### [a-z_]+: [A-Z_]+-MARKER$/m);
      expect(text).toMatch(/^### Record$/m);
      expect(text).not.toMatch(placeholder);

      // Control: the curated renderer fills the same records with placeholders.
      const { projected_fields: _, ...unmarked } = testCase.result as Record<string, unknown>;
      expect(render(unmarked)).toMatch(placeholder);
    });
  },
);

/** `value` with every string leaf passed through `rewrite`, keyed by its dotted path. */
function mapStrings(
  value: unknown,
  rewrite: (s: string, path: string) => string,
  path = '',
): unknown {
  if (typeof value === 'string') return rewrite(value, path);
  if (Array.isArray(value)) return value.map((v, i) => mapStrings(v, rewrite, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, mapStrings(v, rewrite, path ? `${path}.${k}` : k)]),
    );
  }
  return value;
}

/**
 * `openfda_get_drug_label` renders every label section as a Markdown table or a
 * code literal, fenced when it holds a line break, so its breaks are kept by
 * design and only the leaves its header lines carry are rewritten there; the
 * literals are pinned in `get-drug-label.tool.test.ts`.
 */
const LABEL_HEADER_LEAF = /^\[\d+\]\.(?:openfda|set_id|effective_time)\b/;

/**
 * Leaves that render as code literals, fenced when they hold a line break, so their
 * breaks are kept by design: a Complete Response Letter's address and text, and a
 * REMS program's goals. The fences are pinned in `search-drug-approvals.tool.test.ts`
 * and `drug-approval-layouts.test.ts`.
 */
const BLOCK_LEAF = new Map([
  ['openfda_search_drug_approvals (crl)', /^\[\d+\]\.(?:company_address|text)$/],
  ['openfda_search_drug_approvals (rems)', /^\[\d+\]\.goals$/],
]);

/**
 * Render a case with each rewritable string leaf of its records rewritten. An
 * empty string stays as it is: like {@link leaves}, the renderers read it as no
 * value, and rewriting it would add the line a present value gets.
 */
function renderRewritten(
  testCase: (typeof CASES)[number],
  rewrite: (s: string) => string,
): string[] {
  const result = testCase.result as Record<string, unknown>;
  const key = 'rows' in result ? 'rows' : 'results';
  const label = testCase.name === 'openfda_get_drug_label';
  const block = BLOCK_LEAF.get(testCase.name);
  const rewritten = mapStrings(result[key], (s, path) =>
    s === '' || (label && !LABEL_HEADER_LEAF.test(path)) || block?.test(path) ? s : rewrite(s),
  );
  return testCase
    .format({ ...result, [key]: rewritten } as never)
    .map((b) => b.text)
    .join('\n')
    .split('\n');
}

/** The text a line's block content opens with, past one list marker or its indent. */
const blockStart = (line: string) => line.replace(/^- /, '').trimStart();

describe('literal values inside record Markdown (#137)', () => {
  it.each([
    ['device', 'code_info', '*+M405M163I*', false],
    ['food', 'product_description', '***PRODUCE OF MEXICO***JAMMIN PEPPERS***', false],
    ['drug', 'product_description', '3MG/ML **5ML**', false],
    ['drug', 'product_description', '3MG/ML **5ML**', true],
  ] as const)(
    'preserves %s %s %j on both surfaces (projected=%s)',
    async (category, key, text, projected) => {
      const record = { [key]: text };
      const http = createFetchMock([
        {
          match: () => true,
          respond: () => Response.json({ meta: { results: META }, results: [record] }),
        },
      ]);
      initOpenFdaService();
      http.install();
      try {
        const result = await runToolContract(searchRecallsTool, {
          category,
          ...(category === 'device' ? { endpoint: 'recall', search: 'code_info:"M405M163I"' } : {}),
          ...(projected ? { fields: [key] } : {}),
        });
        expect(result.structuredContent).toMatchObject({ results: [record] });
        const blocks = result.content.filter((b) => b.type === 'text').map((b) => b.text);
        expect(blocks.join('\n')).toContain(text);
        expect(blocks.flatMap((block) => codeLiteralsIn(renderCommonMark(block)))).toContain(text);
      } finally {
        http.restore();
      }
    },
  );

  it.each([...CASES.filter((c) => 'results' in (c.result as object)), ...PROJECTED_CASES])(
    '$name preserves each occurrence, including repeated leaves in titles and summaries',
    (testCase) => {
      let i = 0;
      const raw = renderRewritten(testCase, () => `**item${++i}**`).join('\n');
      const sentinels = /\*\*item\d+\*\*/g;
      const expected = raw.match(sentinels);
      expect(expected).not.toBeNull();
      expect(renderCommonMark(raw).match(sentinels)).toEqual(expected);
    },
  );

  it('keeps the drug profile’s authored labels, lists and caller literals', () => {
    const blocks = drugProfileTool.format!({
      meta: { drug: '*drug*', resolvedVia: 'label', fanOutKey: 'drug' },
      identity: {
        brand_names: ['*one', 'two*'],
        generic_name: null,
        manufacturer: '*maker*',
        product_ndc: null,
        application_number: null,
        is_original_packager: null,
        rxcui: null,
        spl_set_id: null,
      },
      label: {
        effective_time: '*effective*',
        indications: '**pain**',
        warnings: null,
        dosage: null,
      },
      adverse_events: {
        total: 1,
        seriousCount: 0,
        topReactions: [{ term: '*rash*', count: 1 }],
        last_updated: '*events*',
      },
      recalls: [
        {
          recall_number: '*id*',
          reason: '*reason*',
          status: null,
          classification: null,
          recalling_firm: null,
          product: '*product*',
          date: null,
        },
      ],
      recalls_total: 1,
      approval: {
        applicationNumber: null,
        sponsor: '*firm*',
        marketingStatus: null,
        approvalDate: null,
        reviewPriority: null,
        submissionClass: null,
        brandNames: [],
        candidates: 1,
      },
      shortage: {
        status: null,
        availability: null,
        product: '*product*',
        generic_name: '*listed*',
        company: null,
        presentation: null,
        initial_posting_date: '*posted*',
        update_date: '*updated*',
        namesInput: true,
        total: 1,
        statusCounts: [{ status: '*status*', count: 1 }],
      },
      degraded: [],
    });
    const html = blocks.map((b) => (b.type === 'text' ? renderCommonMark(b.text) : '')).join('');
    expect(html).toContain('<h1>Drug profile: <code>*drug*</code></h1>');
    expect(html).toContain('<strong>Manufacturer:</strong>');
    expect(html).toContain('<li><code>*rash*</code>: 1</li>');
    for (const value of [
      '*one',
      'two*',
      '*maker*',
      '*effective*',
      '**pain**',
      '*events*',
      '*id*',
      '*reason*',
      '*firm*',
      '*product*',
      '*listed*',
      '*posted*',
      '*updated*',
      '*status*',
    ]) {
      expect(html).toContain(value);
    }
  });
});

it('keeps ordinary record text and separators copyable', () => {
  const lines = renderRewritten(
    CASES.find((c) => c.name === 'openfda_search_recalls')!,
    () => 'recall_number p<0.05 AT&T CARBIDOPA\\LEVODOPA',
  );
  expect(lines).toContain('Product: recall_number p<0.05 AT&T CARBIDOPA\\LEVODOPA');
  expect(lines).toContain(
    'Status: recall_number p<0.05 AT&T CARBIDOPA\\LEVODOPA | recall_number p<0.05 AT&T CARBIDOPA\\LEVODOPA',
  );
});

/**
 * #67 — upstream text cannot change the block structure `content[]` builds around
 * it. Every string leaf of every fixture is rewritten to carry a line break or to
 * open with a block marker, and the rendering must keep the clean rendering's
 * lines: no extra line, and no line opening the block the payload carries.
 *
 * The sweep checks which escaper each rendering slot routes through, so a few
 * markers stand for the rest: each is left alone by `singleLine` and by the table
 * cell escaper, and caught only by `lineContent`, whose every marker form is
 * tabled in `format-utils.test.ts`. Projected records share one renderer, so one
 * projected case stands for all of them.
 */
describe.each([...CASES, PROJECTED_CASES[0]!].map((c) => [c.name, c] as const))(
  '%s — upstream text cannot open a block (#67)',
  (_name, testCase) => {
    const clean = renderRewritten(testCase, (s) => s);

    it('adds no line when every value carries line breaks', () => {
      const lines = renderRewritten(testCase, (s) => `${s}\n### forged\r\n- forged\r> forged`);
      expect(lines).toHaveLength(clean.length);
      expect(lines.filter((line) => /^(?:### |- |> )forged/.test(blockStart(line)))).toEqual([]);
    });

    it.each(['# forged ', '> forged ', '1. forged '])(
      'opens no block when every value starts with %j',
      (marker) => {
        const lines = renderRewritten(testCase, (s) => `${marker}${s}`);
        expect(lines).toHaveLength(clean.length);
        expect(lines.filter((line) => blockStart(line).startsWith(marker))).toEqual([]);
      },
    );

    it.each(['---', '==='])('opens no block when every value is %j', (value) => {
      const count = (lines: string[]) => lines.filter((line) => blockStart(line) === value);
      const lines = renderRewritten(testCase, () => value);
      expect(lines).toHaveLength(clean.length);
      expect(count(lines)).toEqual(count(clean));
    });
  },
);

describe('openfda_get_drug_label — *_table leaves render as tables, not markup (#45)', () => {
  it('carries no SPL tag or character reference from a table leaf into content[]', () => {
    const labelCase = CASES.find((c) => c.name === 'openfda_get_drug_label');
    const text = (labelCase?.format(labelCase.result as never) ?? []).map((b) => b.text).join('\n');
    expect(text).toContain('| VKORC1 | CYP2C9 |');
    expect(text).not.toMatch(/<table|<\/td>|styleCode|&#x2020;|&#xB0;/);
    // The prose leaf keeps its literal markup-like text.
    expect(text).toContain('Inactive Ingredients <paragraph>WATER-MARKER <E050800>');
  });
});
