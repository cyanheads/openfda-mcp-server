/**
 * @fileoverview How openfda_search_drug_approvals writes a record into `content[]`:
 * one layout per dataset, chosen by the record's shape, since `format()` never sees
 * the input. Each layout leads with what tells the record apart and prints every
 * field it carries.
 * @module mcp-server/tools/drug-approval-layouts
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  codeLiteral,
  formatRemainingFields,
  humanizeField,
  listBlock,
  recordLine,
  renderValue,
} from '@/mcp-server/tools/format-utils.js';

/**
 * One record, or one entry of a list in it, as `results` carries it: whatever keys
 * and values its source sent, which the layouts below read field by field and print
 * verbatim.
 */
export const ApprovalRecord = z.record(z.string(), z.any());
export type ApprovalRecord = z.infer<typeof ApprovalRecord>;

/**
 * The lines of one record. Only a letter carries `letter_date`, only a REMS program
 * `rems_id`, and only a Purple Book presentation `bla_number`. That last one is
 * asked first of the two datasets with a top-level `product_number`, which an Orange
 * Book product has too. A Drugs@FDA application has none of the four.
 */
export function approvalRecordLines(record: ApprovalRecord): string[] {
  if (Object.hasOwn(record, 'letter_date')) return letterLines(record);
  if (Object.hasOwn(record, 'rems_id')) return remsLines(record);
  if (Object.hasOwn(record, 'bla_number')) return purpleBookLines(record);
  if (Object.hasOwn(record, 'product_number')) return orangeBookLines(record);
  return applicationLines(record);
}

/**
 * The products list: brand, ingredients, dosage form, route, and marketing status
 * lead each item, and its other fields — product number, reference-drug and
 * reference-standard flags, TE codes, and on the Orange Book the application —
 * follow. Drugs@FDA and the Orange Book name these fields alike.
 */
function productsBlock(products: readonly ApprovalRecord[]): string[] {
  return listBlock(
    'Products',
    products,
    (p) => {
      const ingredients = (p.active_ingredients ?? [])
        .map((i: Record<string, unknown>) => `${i.name} ${i.strength ?? ''}`.trim())
        .join(', ');
      return [
        p.brand_name,
        ingredients ? `(${ingredients})` : null,
        p.dosage_form,
        p.route,
        p.marketing_status,
      ];
    },
    ['brand_name', 'active_ingredients', 'dosage_form', 'route', 'marketing_status'],
  );
}

/** A Drugs@FDA application: identity, the openfda block, products, submissions, and the rest. */
function applicationLines(r: ApprovalRecord): string[] {
  const lines: string[] = [];
  const openfda = r.openfda ?? {};
  const brandName = (openfda.brand_name ?? [])[0] ?? '';
  const genericName = (openfda.generic_name ?? [])[0] ?? '';
  // openfda.* is filled on harmonized applications only; products[] names the rest.
  const productBrand = r.products?.[0]?.brand_name ?? '';
  const title = brandName || productBrand || genericName || r.application_number || 'Unknown';

  lines.push(recordLine`### ${title}`);
  lines.push(
    recordLine`**Application:** ${r.application_number ?? 'N/A'} | **Sponsor:** ${r.sponsor_name ?? 'N/A'}`,
  );
  if (brandName && genericName)
    lines.push(recordLine`**Brand:** ${brandName} | **Generic:** ${genericName}`);
  if (openfda.route) lines.push(recordLine`**Route:** ${(openfda.route as string[]).join(', ')}`);
  if (openfda.product_type)
    lines.push(recordLine`**Type:** ${(openfda.product_type as string[]).join(', ')}`);

  /**
   * Remaining openfda fields — brand_name/generic_name included, since the
   * lines above only ever show entry 0 of each — plus manufacturer_name,
   * substance_name, rxcui, nui, pharm_class, ...
   */
  lines.push(...formatRemainingFields(openfda, new Set(['route', 'product_type'])));
  lines.push(...productsBlock(r.products ?? []));
  // Each submission's class code, public notes, and application_docs[], when the page returns them, follow it.
  lines.push(
    ...listBlock(
      'Submissions',
      r.submissions ?? [],
      (s) => [
        s.submission_type,
        s.submission_number ? `#${s.submission_number}` : null,
        s.submission_status,
        s.submission_status_date,
        s.review_priority ? `(${s.review_priority})` : null,
      ],
      [
        'submission_type',
        'submission_number',
        'submission_status',
        'submission_status_date',
        'review_priority',
      ],
    ),
  );
  lines.push(
    ...formatRemainingFields(
      r,
      new Set(['openfda', 'application_number', 'sponsor_name', 'products', 'submissions']),
    ),
  );
  return lines;
}

/**
 * An Orange Book product: brand, application, and product number in the
 * heading, its top-level fields (approval date, product number), then its
 * products, patents, and exclusivities. Nothing is filled in for a missing
 * field: the heading names only the parts the record carries.
 */
function orangeBookLines(r: ApprovalRecord): string[] {
  const product = r.products?.[0] ?? {};
  const application = [product.application_type, product.application_number]
    .filter(Boolean)
    .join(' ');
  const id = [application, r.product_number ? `product ${r.product_number}` : null]
    .filter(Boolean)
    .join(', ');
  const title = [product.brand_name, id].filter(Boolean).join(' — ') || 'Orange Book product';
  return [
    recordLine`### ${title}`,
    ...formatRemainingFields(r, new Set(['products', 'patents', 'exclusivity'])),
    ...productsBlock(r.products ?? []),
    ...listBlock(
      'Patents',
      r.patents ?? [],
      (p) => [
        p.patent_number,
        p.expiration_date ? `expires ${p.expiration_date}` : null,
        p.patent_use_code,
      ],
      ['patent_number', 'expiration_date', 'patent_use_code'],
    ),
    ...listBlock(
      'Exclusivity',
      r.exclusivity ?? [],
      (e) => [
        e.exclusivity_code,
        e.exclusivity_expiration_date ? `expires ${e.exclusivity_expiration_date}` : null,
      ],
      ['exclusivity_code', 'exclusivity_expiration_date'],
    ),
  ];
}

/** Letter fields that hold line breaks, rendered as code literals so the breaks survive. */
const LETTER_BLOCKS = ['company_address', 'text'] as const;

/**
 * A Complete Response Letter: application numbers, letter type, and date in the
 * heading, its other fields, then the company address and the letter text as
 * code literals — a fenced block when the value holds a line break — which a
 * CommonMark parse reads back exactly, line breaks included.
 */
function letterLines(r: ApprovalRecord): string[] {
  const heading = [renderValue(r.application_number), r.letter_type, r.letter_date];
  const title = heading.filter(Boolean).join(' — ') || 'Letter';
  const blocks = LETTER_BLOCKS.filter((key) => typeof r[key] === 'string' && r[key] !== '');
  return [
    recordLine`### ${title}`,
    ...formatRemainingFields(
      r,
      new Set(['application_number', 'letter_type', 'letter_date', ...blocks]),
    ),
    ...blocks.map((key) => `**${humanizeField(key)}:** ${codeLiteral(r[key])}`),
  ];
}

/**
 * A Purple Book presentation: name, application, and product number in the heading,
 * then its other fields. A product licensed without a proprietary name reads `N/A`
 * there or has none, so its proper name heads it.
 */
function purpleBookLines(r: ApprovalRecord): string[] {
  const hasBrand = r.proprietary_name !== undefined && r.proprietary_name !== 'N/A';
  const name = hasBrand ? 'proprietary_name' : 'proper_name';
  const id = [r.application_number, r.product_number ? `product ${r.product_number}` : null]
    .filter(Boolean)
    .join(', ');
  const title = [r[name], id].filter(Boolean).join(' — ');
  return [
    recordLine`### ${title}`,
    ...formatRemainingFields(r, new Set([name, 'application_number', 'product_number'])),
  ];
}

/**
 * A REMS program: name, number, and status in the heading, its dates and
 * requirement flags, its goals with their line breaks, and every product it has had.
 */
function remsLines(r: ApprovalRecord): string[] {
  const id = [`REMS ${r.rems_id}`, r.status].filter(Boolean).join(', ');
  const title = [r.rems_name, id].filter(Boolean).join(' — ');
  return [
    recordLine`### ${title}`,
    ...formatRemainingFields(r, new Set(['rems_id', 'rems_name', 'status', 'goals', 'products'])),
    ...(r.goals ? [`**Goals:** ${codeLiteral(r.goals)}`] : []),
    ...listBlock(
      'Products',
      r.products ?? [],
      (p) => [
        p.trade_name,
        p.established_name ? `(${p.established_name})` : null,
        p.dosage_form,
        p.application_type,
        p.application_number,
        p.added_date ? `added ${p.added_date}` : null,
        p.approval_date ? `approved ${p.approval_date}` : null,
        p.withdrawal_date ? `withdrawn ${p.withdrawal_date}` : null,
        p.label_set_id ? `label ${p.label_set_id}` : null,
      ],
      [
        'trade_name',
        'established_name',
        'dosage_form',
        'application_type',
        'application_number',
        'added_date',
        'approval_date',
        'withdrawal_date',
        'label_set_id',
      ],
    ),
  ];
}
