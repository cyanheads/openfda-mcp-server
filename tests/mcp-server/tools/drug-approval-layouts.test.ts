/**
 * @fileoverview Which layout openfda_search_drug_approvals gives a record, told by
 * its shape alone, and what the Purple Book and REMS layouts head and list. The
 * other three are pinned through the tool, in `search-drug-approvals.tool.test.ts`,
 * and every layout's field coverage in `record-parity.test.ts`.
 * @module tests/mcp-server/tools/drug-approval-layouts.test
 */

import { describe, expect, it } from 'vitest';
import { approvalRecordLines } from '@/mcp-server/tools/drug-approval-layouts.js';
import { codeLiteralsIn, renderCommonMark } from '../../helpers/commonmark.js';

const HUMIRA = {
  application_number: 'BLA125057',
  product_number: '001',
  proprietary_name: 'Humira',
  proper_name: 'adalimumab',
  bla_number: '125057',
};

describe('the layout a record takes', () => {
  it.each([
    [
      'a letter',
      { application_number: ['NDA 1'], letter_date: '01/02/2026' },
      '### NDA 1 — 01/02/2026',
    ],
    ['a REMS program', { rems_id: '1', products: [] }, '### REMS 1'],
    ['a Purple Book presentation', HUMIRA, '### Humira — BLA125057, product 001'],
    [
      'an Orange Book product',
      { product_number: '001', products: [{ brand_name: 'ELIQUIS' }] },
      '### ELIQUIS — product 001',
    ],
    ['a Drugs@FDA application', { application_number: 'NDA202155' }, '### NDA202155'],
  ])('heads %s', (_what, record, heading) => {
    expect(approvalRecordLines(record)[0]).toBe(heading);
  });
});

describe('a Purple Book presentation', () => {
  it('lists the fields its heading leaves out, once each', () => {
    expect(approvalRecordLines(HUMIRA)).toEqual([
      '### Humira — BLA125057, product 001',
      '**Proper name:** adalimumab',
      '**Bla number:** 125057',
    ]);
  });

  it('heads a product with no brand by its proper name, and still says N/A', () => {
    expect(approvalRecordLines({ ...HUMIRA, proprietary_name: 'N/A' })).toEqual([
      '### adalimumab — BLA125057, product 001',
      '**Proprietary name:** N/A',
      '**Bla number:** 125057',
    ]);
    const { proprietary_name: _, ...unnamed } = HUMIRA;
    expect(approvalRecordLines(unnamed)).toEqual([
      '### adalimumab — BLA125057, product 001',
      '**Bla number:** 125057',
    ]);
  });
});

describe('a REMS program', () => {
  it('puts name, number, and status in the heading, and says false as plainly as true', () => {
    expect(
      approvalRecordLines({
        rems_id: '351',
        rems_name: 'Clozapine',
        status: 'released',
        shared_system: true,
        dispenser_certification: false,
      }),
    ).toEqual([
      '### Clozapine — REMS 351, released',
      '**Shared system:** true',
      '**Dispenser certification:** false',
    ]);
  });

  it('names no status where the record has none', () => {
    expect(approvalRecordLines({ rems_id: '9001', rems_name: 'Sample' })).toEqual([
      '### Sample — REMS 9001',
    ]);
  });

  it('keeps the line breaks of its goals, and text that looks like markup', () => {
    const goals = 'Mitigate the risk by:\n- [eGFR] < 30 mL/min\n# not a heading';
    const text = approvalRecordLines({ rems_id: '1', goals }).join('\n');
    expect(codeLiteralsIn(renderCommonMark(text))).toContain(goals);
  });

  it('gives each product one line, the generic name in parentheses, and guesses nothing absent', () => {
    expect(
      approvalRecordLines({
        rems_id: '1',
        products: [
          {
            trade_name: 'Clozaril',
            established_name: 'clozapine',
            dosage_form: 'tablet',
            application_number: 'NDA019758',
            application_type: 'NDA',
            added_date: '2015-09-15',
            approval_date: '1989-09-26',
            withdrawal_date: '2020-11-09',
            label_set_id: '5f0c6f5f-b906-4c8f-8580-3939a476a1c1',
          },
          { established_name: 'clozapine', application_type: 'ANDA' },
        ],
      }),
    ).toEqual([
      '### REMS 1',
      '**Products:**',
      '- Clozaril | (clozapine) | tablet | NDA | NDA019758 | added 2015-09-15 | approved 1989-09-26 | withdrawn 2020-11-09 | label 5f0c6f5f-b906-4c8f-8580-3939a476a1c1',
      '- (clozapine) | ANDA',
      '',
    ]);
  });
});
