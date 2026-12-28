/**
 * @fileoverview Tool for searching FDA drug application records in one of five
 * datasets, picked by `dataset`. Three are openFDA's: Drugs@FDA applications
 * (NDAs, ANDAs, BLAs), Orange Book product records with their patents and
 * exclusivities, and Complete Response Letters. Two are read from files FDA
 * publishes: Purple Book biologics and REMS programs. A default page leaves out
 * each submission's review-document links and each letter's text (`include`
 * returns them). A submission history, or a REMS program's product list, still
 * makes record size vary widely, so a page holding a record over 24,000 bytes
 * names its largest fields.
 * @module mcp-server/tools/definitions/search-drug-approvals
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { ApprovalRecord, approvalRecordLines } from '@/mcp-server/tools/drug-approval-layouts.js';
import { formatFieldHint } from '@/mcp-server/tools/field-catalog.js';
import {
  emptyPageBody,
  projectedRecordLines,
  searchLead,
} from '@/mcp-server/tools/format-utils.js';
import { cursorInput, cursorOutputShape } from '@/mcp-server/tools/pagination-cursor.js';
import {
  CONJOINED_ARRAY_NOTICE_TOPIC,
  fieldSelection,
  fieldsDescription,
  limitAboveCapError,
  type PageKind,
  pageLimitBy,
  pageMetaWithFilesOutput,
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
  fileCanvasSchema,
  STAGING_WORKFLOW,
  stageInput,
  varcharColumns,
} from '@/services/openfda/canvas-spill.js';
import { oversizedRecordOutputShape } from '@/services/openfda/page-budget.js';
import {
  includeDescription,
  LEFT_OUT_NOTICE_TOPIC,
  omissionOutputShape,
  projectionOutputShape,
} from '@/services/openfda/record-projection.js';

/**
 * The sort a Drugs@FDA bare browse sends. A descending sort on the `submissions`
 * array orders each application by its latest submission status date,
 * supplements included — not by its original approval.
 */
const NEWEST_APPLICATION = 'submissions.submission_status_date:desc';

/**
 * Canvas table projection for Drugs@FDA application records. The analytical
 * dimensions (brand/generic/route, marketing status, submission history) live in
 * the nested openfda/products/submissions blocks, carried as JSON columns and
 * read with DuckDB json functions. All nullable.
 */
const DRUG_APPROVALS_CANVAS_SCHEMA: ColumnSchema[] = [
  ...varcharColumns(['application_number', 'sponsor_name']),
  { name: 'openfda', type: 'JSON', nullable: true },
  { name: 'products', type: 'JSON', nullable: true },
  { name: 'submissions', type: 'JSON', nullable: true },
];

/**
 * Canvas table projection for Orange Book product records — every top-level
 * field the endpoint returns, read from live records (2026-11-22). A product
 * approved before 1982 carries `approved_prior_to_1982` (true) in place of
 * `approval_date`. The application, ingredients, and TE codes sit in the
 * one-element `products` block; patents and exclusivities are lists. All
 * nullable: most records carry no patents or exclusivity.
 */
const ORANGE_BOOK_CANVAS_SCHEMA: ColumnSchema[] = [
  ...varcharColumns(['product_number', 'approval_date', 'approved_prior_to_1982']),
  { name: 'products', type: 'JSON', nullable: true },
  { name: 'patents', type: 'JSON', nullable: true },
  { name: 'exclusivity', type: 'JSON', nullable: true },
];

/**
 * Canvas table projection for Complete Response Letters — every top-level field
 * the endpoint returns, read from all 466 live letters (2026-11-22). The two
 * lists (application numbers, issuing offices) are JSON; `letter_date` stays
 * as stored, MM/DD/YYYY. All nullable: one letter carries only four fields.
 */
const LETTER_CANVAS_SCHEMA: ColumnSchema[] = [
  ...varcharColumns(['file_name', 'letter_date']),
  { name: 'application_number', type: 'JSON', nullable: true },
  ...varcharColumns([
    'letter_type',
    'letter_year',
    'approval_status',
    'company_name',
    'company_rep',
    'company_address',
    'approver_name',
    'approver_title',
  ]),
  { name: 'approver_center', type: 'JSON', nullable: true },
  { name: 'text', type: 'VARCHAR', nullable: true },
];

/**
 * What a `dataset` reads: the endpoint; the keys that tell its records apart, kept
 * on every `fields`-projected record (an Orange Book or Purple Book record is one
 * strength or presentation, and one PDF can hold several letters); the sort a bare
 * browse sends; the staged columns; the no-match line; and, for a dataset read from
 * an FDA file, the limits every page states.
 */
interface DatasetSpec {
  coverage?: (lastUpdated: string) => string;
  endpoint: PageKind;
  identityKeys: readonly string[];
  miss: string;
  newest: string;
  schema: ColumnSchema[];
}

const DATASETS = {
  drugsfda: {
    endpoint: 'drug/drugsfda',
    identityKeys: ['application_number'],
    newest: NEWEST_APPLICATION,
    schema: DRUG_APPROVALS_CANVAS_SCHEMA,
    miss: 'No drug approvals matched the query. Try broader terms, check field names — products.brand_name for a product name (openfda.* covers harmonized applications only), sponsor_name for the applicant, stored uppercase (sponsor_name:"PFIZER") — or remove filters.',
  },
  orangebook: {
    endpoint: 'drug/orangebook',
    identityKeys: ['products.application_number', 'products.application_type', 'product_number'],
    newest: 'approval_date:desc',
    schema: ORANGE_BOOK_CANVAS_SCHEMA,
    miss: 'No Orange Book products matched the query. Try broader terms, check field names — products.brand_name for a brand, products.application_number for the six-digit application number with no NDA or ANDA prefix, patents.patent_number, exclusivity.exclusivity_code — or remove filters.',
  },
  crl: {
    endpoint: 'transparency/crl',
    identityKeys: ['application_number', 'file_name', 'letter_date'],
    newest: 'letter_date:desc',
    schema: LETTER_CANVAS_SCHEMA,
    miss: 'No Complete Response Letters matched the query. Try broader terms, check field names — application_number exactly as stored, with a space ("NDA 210274"), company_name, text for a phrase in the letter body — or remove filters.',
  },
  purplebook: {
    endpoint: 'drug/purplebook',
    identityKeys: ['application_number', 'product_number'],
    newest: 'approval_date:desc',
    schema: fileCanvasSchema('drug/purplebook'),
    miss: 'No Purple Book biologics matched the query. For biosimilars of a brand, search ref_product_proprietary_name, or proper_name for its nonproprietary name; license_type:"351(k)" finds interchangeable ones too. The Purple Book holds licensed biologics only: a drug approved under an NDA or ANDA is in drugsfda.',
    coverage: () =>
      'An exclusivity or first-licensure date missing from a record does not mean there is none: FDA has not determined one for every product. A first interchangeable exclusivity can read "Date TBD", which no date range matches. A new biosimilar can lack its reference product, so search proper_name too.',
  },
  rems: {
    endpoint: 'drug/rems',
    identityKeys: ['rems_id', 'rems_name'],
    newest: 'version_date:desc',
    schema: fileCanvasSchema('drug/rems'),
    miss: 'No REMS programs matched the query. Search a drug by products.established_name (generic) or products.trade_name (brand), without status to find a program FDA has ended.',
    coverage: () =>
      'A program moved to a shared system handed its requirements to the shared program, which may have ended since: search the drug again with status:current to see whether one is in force. The requirement flags are those of the newest version, whatever the status, and products lists every product ever in the program, withdrawn ones included.',
  },
} as const satisfies Record<string, DatasetSpec>;

/**
 * Every dataset's identity keys, in the order `format()` looks for a projected
 * record's heading. A REMS record's come first, since its `fields` page can carry
 * `products.application_number` too.
 */
const HEADING_KEYS = [
  ...DATASETS.rems.identityKeys,
  'application_number',
  ...DATASETS.orangebook.identityKeys,
  'file_name',
  'letter_date',
] as const;

/** Exported tool definition for searching drug approvals. */
export const searchDrugApprovalsTool = tool('openfda_search_drug_approvals', {
  description: `Search FDA drug application records: Drugs@FDA approvals (NDAs, ANDAs, BLAs) with sponsor and full submission history by default, or with dataset the Orange Book's patents and exclusivities, FDA's Complete Response Letters, the Purple Book (which biosimilars a biologic has, and which are interchangeable), or REMS programs (whether a drug has a REMS now, and what it requires). Default pages leave out review-document links and letter text; include returns them. Pair with openfda_get_drug_label to read the approved label, or openfda_count_values to aggregate by sponsor_name, product_type, or route.${STAGING_WORKFLOW}`,
  annotations: { readOnlyHint: true },
  inputAliases: SEARCH_ALIASES,

  input: z.object({
    dataset: z
      .enum(['drugsfda', 'orangebook', 'crl', 'purplebook', 'rems'])
      .default('drugsfda')
      .describe(
        'drugsfda: Drugs@FDA applications, each with its sponsor, products, and submission history. orangebook: Orange Book product records, one per strength, with patents[], exclusivity[], and therapeutic equivalence codes. crl: Complete Response Letters FDA issued on drug and biologic applications, searchable by their full text. purplebook: licensed biologics, vaccines and gene therapies included, one record per presentation, with biosimilar or interchangeable status, reference product, and exclusivity dates. rems: REMS safety programs, ended ones included, with status, requirements, and products[].',
      ),
    search: optionalSearchInput('openfda_search_drug_approvals').describe(
      `Search query, e.g. products.brand_name:"eliquis" (any letter case; openfda.* fields are filled only on harmonized applications, so openfda.brand_name misses the rest), sponsor_name:"PFIZER" (the whole name, stored uppercase; "Pfizer" returns no matches); on orangebook products.brand_name:"ELIQUIS", patents.expiration_date:[20270101 TO 20271231]; on crl application_number:"NDA 210274", text:"bioequivalence"; on purplebook ref_product_proprietary_name:"Humira" AND license_type:interchangeable (license_type:"351(k)" finds every biosimilar); on rems products.trade_name:"Tysabri", status:current. Each clause is tested against the whole record, so AND-ed clauses on one array's fields can be met by different entries (an ORIG submission and a PRIORITY one); to require one entry, stage the search and filter per entry in openfda_dataframe_query. Each dataset spells an application number its own way: a letter's "NDA 210274" is Drugs@FDA's NDA210274, the form purplebook and rems use, and the Orange Book's products.application_number:"210274" with products.application_type:"N" ("A" for an ANDA); a letter matches only its whole stored spelling (no wildcard reaches the number past the space). Omit to browse newest first. ${SEARCH_SYNTAX_NOTE}`,
    ),
    sort: sortExpression()
      .optional()
      .describe(
        sortDescription({
          newest: `${NEWEST_APPLICATION} (an application's latest submission status date, supplements included, not its approval date; ${DATASETS.orangebook.newest} on orangebook and purplebook, ${DATASETS.crl.newest} on crl, ${DATASETS.rems.newest} on rems)`,
        }),
      ),
    limit: pageLimitBy(
      'dataset',
      [
        ['drugsfda', DATASETS.drugsfda.endpoint],
        ['orangebook', DATASETS.orangebook.endpoint],
        ['crl', DATASETS.crl.endpoint],
        ['purplebook', DATASETS.purplebook.endpoint],
        ['rems', DATASETS.rems.endpoint],
      ],
      "Records per page. A Drugs@FDA record carries its application's whole submission history, so a long-running application is an order of magnitude larger than a recent one; a letter returned with its text is over 20 times larger than one without.",
    ),
    skip: skipInput,
    cursor: cursorInput,
    fields: fieldSelection()
      .optional()
      .describe(
        fieldsDescription(HEADING_KEYS, ['sponsor_name', 'submissions.submission_status_date']),
      ),
    include: fieldSelection()
      .optional()
      .describe(
        includeDescription([
          ['drugsfda', DATASETS.drugsfda.endpoint],
          ['crl', DATASETS.crl.endpoint],
        ]),
      ),
    stage: stageInput,
    canvas_id: canvasIdInput,
  }),

  output: z.object({
    meta: pageMetaWithFilesOutput,
    results: z
      .array(ApprovalRecord)
      .describe(
        'Records of the selected dataset. Drug application records — application_number, sponsor_name, openfda block on harmonized applications only (brand_name, generic_name, route, product_type, substance_name), products[] (brand_name, active_ingredients, dosage_form, marketing_status), submissions[] (submission_type, submission_status, submission_status_date, review_priority). Orange Book products — product_number, approval_date (approved_prior_to_1982 on older products), products[] (application_type, application_number, brand_name, active_ingredients, therapeutic_equivalence_codes, reference_listed_drug), patents[] (patent_number, expiration_date, patent_use_code), exclusivity[] (exclusivity_code, exclusivity_expiration_date). Letters — application_number[], letter_date (MM/DD/YYYY), letter_type, approval_status, company_name, company_address, approver_name, file_name, and the text default pages leave out. Purple Book presentations — application_number, product_number, proprietary_name, proper_name, license_type, ref_product_proprietary_name, product_presentation, marketing_status, licensure, interchangeable_approval_date, and exclusivity dates. REMS programs — rems_id, rems_name, status, version_date, a true or false field per requirement, goals, and products[] (trade_name, established_name, application_number, withdrawal_date).',
      ),
    ...cursorOutputShape,
    ...oversizedRecordOutputShape,
    ...projectionOutputShape,
    ...omissionOutputShape,
    ...canvasOutputShape,
  }),

  enrichment: {
    totalResults: z.number().describe('Total matching records in the selected dataset'),
    effectiveQuery: z
      .string()
      .optional()
      .describe('Search filter applied to the selected dataset, as run'),
    notice: searchNoticeField([
      LEFT_OUT_NOTICE_TOPIC,
      CONJOINED_ARRAY_NOTICE_TOPIC,
      'limits of purplebook and rems',
    ]),
  },

  errors: [limitAboveCapError, ...searchPageErrors],

  handler(input, ctx) {
    const dataset: DatasetSpec = DATASETS[input.dataset];
    const { coverage, endpoint, identityKeys, miss, newest, schema } = dataset;
    return runSearchPage(input, ctx, {
      coverage,
      endpoint,
      identityKeys,
      newest,
      schema,
      noMatch: () => `${miss} ${formatFieldHint(endpoint)}`,
      completed: 'Drug approval search completed',
      logFields: (search) => ({ dataset: input.dataset, search }),
    });
  },

  format: (result) => {
    const lines = searchLead(result);
    if (result.results.length === 0) {
      lines.push(emptyPageBody(result, 'No drug records found.'));
      return [{ type: 'text' as const, text: lines.join('\n') }];
    }

    for (const r of result.results) {
      lines.push(
        ...(result.projected_fields
          ? projectedRecordLines(r, HEADING_KEYS)
          : approvalRecordLines(r)),
        '',
      );
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
