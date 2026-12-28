/**
 * @fileoverview openfda_search_drug_approvals on the two datasets read from FDA's
 * own files, with only FDA's site stubbed: the reader, the search, the page, and
 * the staged table are the real ones. Covers what a caller gets on both surfaces,
 * the limits every page states, and that no path writes to the shared records.
 * @module tests/mcp-server/tools/definitions/search-drug-approvals-fda-files.test
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchDrugApprovalsTool } from '@/mcp-server/tools/definitions/search-drug-approvals.tool.js';
import { getOpenFdaService, initOpenFdaService } from '@/services/openfda/openfda-service.js';
import { PURPLE_BOOK_SITE, purpleBookUrl } from '../../../fixtures/purple-book.js';
import { programRow, REMS_URLS, remsSite, versionRow } from '../../../fixtures/rems.js';
import { textOfResult } from '../../../helpers/content.js';
import { refused, stubFileSite } from '../../../helpers/fda-files.js';
import {
  DUCKDB_SUITE,
  installStagingCanvas,
  queryStagedRows,
  shutdownStagingCanvas,
  stagedColumns,
} from '../../../helpers/staging-canvas.js';

const TENANT = 'default';

const PURPLE_BOOK_LIMITS =
  'An exclusivity or first-licensure date missing from a record does not mean there is none: FDA has not determined one for every product. A first interchangeable exclusivity can read "Date TBD", which no date range matches. A new biosimilar can lack its reference product, so search proper_name too.';
const REMS_LIMITS =
  'A program moved to a shared system handed its requirements to the shared program, which may have ended since: search the drug again with status:current to see whether one is in force. The requirement flags are those of the newest version, whatever the status, and products lists every product ever in the program, withdrawn ones included.';

type Input = Parameters<typeof runToolContract<typeof searchDrugApprovalsTool>>[1];
interface Page {
  canvas_id?: string;
  canvas_table?: string;
  error?: { data: Record<string, unknown>; message: string };
  meta: { lastUpdated: string; limit: number; skip: number; total: number };
  notice?: string;
  page_largest_fields?: { path: string }[];
  results: Record<string, unknown>[];
  staged_rows?: number;
}

/** One call, as each surface has it. */
async function call(input: Input) {
  const result = await runToolContract(searchDrugApprovalsTool, input);
  return {
    failed: result.isError === true,
    page: result.structuredContent as unknown as Page,
    text: textOfResult(result),
  };
}

const idsOf = ({ results }: Page) =>
  results.map((r) => r.rems_id ?? `${r.application_number}/${r.product_number}`);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-28T12:00:00Z'), toFake: ['Date'] });
  // Any other request fails the test, one to api.fda.gov included.
  stubFileSite({ ...PURPLE_BOOK_SITE, ...remsSite() });
  initOpenFdaService();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('dataset: "purplebook"', () => {
  it('answers which biosimilars are interchangeable with a brand, on both surfaces', async () => {
    const { page, text } = await call({
      dataset: 'purplebook',
      search: 'ref_product_proprietary_name:"Humira" AND license_type:interchangeable',
    });
    expect(page.meta).toEqual({ total: 1, skip: 0, limit: 25, lastUpdated: '2026-11' });
    expect(page.results).toEqual([
      expect.objectContaining({
        application_number: 'BLA761058',
        product_number: '005',
        proprietary_name: 'Cyltezo',
        license_type: '351(k) Interchangeable',
        interchangeable_approval_date: '2025-05-20',
      }),
    ]);
    expect(text).toContain('### Cyltezo — BLA761058, product 005\n');
    expect(text).toContain('**License type:** 351(k) Interchangeable\n');
    expect(text).toContain('Data updated: 2026-11\n');
    expect(page.notice).toBe(PURPLE_BOOK_LIMITS);
    expect(text).toContain(`> ${PURPLE_BOOK_LIMITS}`);
  });

  it('browses the newest approval first, with the undated record last', async () => {
    const { page } = await call({ dataset: 'purplebook' });
    expect(idsOf(page).slice(0, 3)).toEqual(['BLA761501/001', 'BLA761406/005', 'BLA761376/001']);
    expect(idsOf(page).at(-1)).toBe('BLA103951/049');
  });

  it('keeps the application and product number on a fields page', async () => {
    const { page, text } = await call({
      dataset: 'purplebook',
      search: 'proprietary_name:Yesintek',
      fields: ['license_type'],
    });
    expect(page.results).toEqual([
      {
        application_number: 'BLA761406',
        product_number: '001',
        license_type: '351(k) Interchangeable',
      },
      { application_number: 'BLA761406', product_number: '005', license_type: '351(k) Biosimilar' },
    ]);
    expect(text).toContain('### application_number: BLA761406\n**Product number:** 001\n');
  });

  it('says what a zero does not show', async () => {
    const { page, text } = await call({
      dataset: 'purplebook',
      search: 'ref_product_proprietary_name:Perjeta',
    });
    expect(page.meta.total).toBe(0);
    expect(page.notice).toMatch(/^No Purple Book biologics matched the query\./);
    expect(page.notice).toContain('or proper_name for its nonproprietary name');
    expect(page.notice).toContain(PURPLE_BOOK_LIMITS);
    expect(text).toContain(`> ${page.notice}`);
  });
});

describe('dataset: "rems"', () => {
  it('answers whether a drug has a REMS, on both surfaces', async () => {
    const { page, text } = await call({
      dataset: 'rems',
      search: 'products.established_name:"clozapine"',
    });
    expect(page.meta).toEqual({ total: 2, skip: 0, limit: 10, lastUpdated: '2026-06-18' });
    expect(page.results).toEqual([
      expect.objectContaining({
        rems_id: '351',
        status: 'released',
        version_date: '2025-06-13',
        dispenser_certification: false,
      }),
      expect.objectContaining({
        rems_id: '64',
        status: 'moved to shared system',
        version_date: '2015-09-14',
      }),
    ]);
    expect(text).toContain('### Clozapine — REMS 351, released\n');
    expect(text).toContain('**Dispenser certification:** false\n');
    expect(text).toContain('### Versacloz — REMS 64, moved to shared system\n');
    expect(page.notice).toBe(REMS_LIMITS);
    expect(text).toContain(`> ${REMS_LIMITS}`);
  });

  it('browses the newest version first', async () => {
    const { page } = await call({ dataset: 'rems', limit: 3 });
    expect(page.results.map((r) => r.version_date)).toEqual([
      '2026-06-18',
      '2026-05-11',
      '2026-04-27',
    ]);
  });

  it('returns a program FDA has no version of without a status, on both surfaces', async () => {
    stubFileSite(remsSite({ programs: [programRow({ REMSID: '9001', 'Drug Name': 'Sample' })] }));
    const { page, text } = await call({ dataset: 'rems', search: 'rems_name:sample' });
    expect(page.results).toEqual([{ rems_id: '9001', rems_name: 'Sample', shared_system: false }]);
    expect(text).toContain('### Sample — REMS 9001\n**Shared system:** false\n');
  });

  // Orange Book records are told apart by products.application_number. A program is not.
  it('keeps the number and name alone on a fields page, and heads it with the number', async () => {
    const kept = await call({ dataset: 'rems', search: 'rems_id:351', fields: ['status'] });
    expect(kept.page.results).toEqual([
      { rems_id: '351', rems_name: 'Clozapine', status: 'released' },
    ]);
    const listed = await call({
      dataset: 'rems',
      search: 'rems_id:64',
      fields: ['products.application_number'],
    });
    expect(listed.page.results).toEqual([
      {
        rems_id: '64',
        rems_name: 'Versacloz',
        products: [{ application_number: 'NDA203479' }],
      },
    ]);
    expect(listed.text).toContain('### rems_id: 64\n**Rems name:** Versacloz\n');
  });

  it('routes a zero to the ended programs', async () => {
    const { page } = await call({
      dataset: 'rems',
      search: 'products.established_name:clozapine AND status:current',
    });
    expect(page.meta.total).toBe(0);
    expect(page.notice).toMatch(/^No REMS programs matched the query\./);
    expect(page.notice).toContain('without status to find a program FDA has ended');
    expect(page.notice).toContain(REMS_LIMITS);
  });
});

describe.each([
  ['purplebook', 'drug/purplebook', PURPLE_BOOK_LIMITS, 19],
  ['rems', 'drug/rems', REMS_LIMITS, 11],
] as const)('dataset: %j, the shared page', (dataset, endpoint, limits, total) => {
  it.each(['sponsor_name', 'openfda.brand_name', 'products.brand_name'])(
    'names the fields it has to a caller who searches %s',
    async (field) => {
      const { failed, page, text } = await call({ dataset, search: `${field}:"Humira"` });
      expect(failed).toBe(true);
      expect(page.error?.data).toMatchObject({ reason: 'query_error' });
      expect(page.error?.message).toContain(
        `${endpoint} has no field "${field}" to search. Its fields: `,
      );
      expect(page.error?.message).toContain(
        dataset === 'rems' ? 'products.trade_name' : 'proprietary_name',
      );
      expect(text).toContain(page.error?.message);
    },
  );

  it('refuses a sort key it lacks', async () => {
    const { failed, page } = await call({ dataset, sort: 'sponsor_name:asc' });
    expect(failed).toBe(true);
    expect(page.error?.data).toMatchObject({ reason: 'not_sortable' });
  });

  it('states its limits on a page past the end', async () => {
    const { page, text } = await call({ dataset, skip: 500 });
    expect(page).toMatchObject({ meta: { total, skip: 500 }, results: [] });
    expect(page.notice).toBe(
      `No records at skip=500: ${total} matched, so the offset is past the end of the result set. Lower skip to read them. ${limits}`,
    );
    expect(text).toContain(`${total} matched, but skip=500 is past the end of the result set`);
  });

  it('answers a skip past the ceiling openFDA has as a page past the end', async () => {
    const { failed, page } = await call({ dataset, skip: 30_000 });
    expect(failed).toBe(false);
    expect(page.results).toEqual([]);
    expect(page.notice).toMatch(new RegExp(`^No records at skip=30000: ${total} matched`));
  });

  it('clamps a limit above its cap', async () => {
    const { page } = await call({ dataset, limit: 5000 });
    expect(page.meta.limit).toBe(1000);
    expect(page.notice).toContain(`limit=5000 is above the 1000-record cap for ${endpoint}`);
  });

  it('says an include it has no use for was ignored', async () => {
    const { page } = await call({ dataset, include: ['text'], limit: 1 });
    expect(page.notice).toContain(
      `include ignored \`text\`: ${endpoint} leaves no path out of its records by default.`,
    );
  });

  it('never credits openFDA with the answer', async () => {
    const pages = await Promise.all([
      call({ dataset, limit: 2 }),
      call({ dataset, search: 'approval_date:[20990101 TO *]' }),
      call({ dataset, fields: ['approval_date'] }),
      call({ dataset, search: 'nosuchfield:x' }),
    ]);
    for (const { page, text } of pages)
      expect(`${JSON.stringify(page)}${text}`).not.toMatch(/openfda\b/i);
  });
});

describe('a file FDA does not serve', () => {
  it.each([
    [
      'purplebook',
      { [purpleBookUrl('december', 2026)]: refused },
      'the Purple Book file for December 2026',
      purpleBookUrl('december', 2026),
    ],
    ['rems', remsSite({}, { versions: refused }), 'the REMS version file', REMS_URLS.versions],
  ] as const)('fails %s by name, with where to look', async (dataset, site, file, url) => {
    stubFileSite(site);
    const { failed, page, text } = await call({ dataset });
    expect(failed).toBe(true);
    expect(page.error?.message).toContain(`Could not read ${file} from www.accessdata.fda.gov`);
    expect(page.error?.data).toMatchObject({ reason: 'upstream_error', retryable: true });
    expect(text).toContain(`open ${url} to see whether FDA still serves ${file}`);
    expect(text).not.toContain('api.fda.gov');
  });
});

describe('a staged file dataset', DUCKDB_SUITE, () => {
  beforeEach(() => installStagingCanvas(TENANT));
  afterEach(() => shutdownStagingCanvas(TENANT));

  it('stages every presentation, dates and texts as FDA has them', async () => {
    const { page, text } = await call({ dataset: 'purplebook', limit: 1, stage: true });
    expect(page.staged_rows).toBe(19);
    expect(page.notice).toContain(PURPLE_BOOK_LIMITS);
    expect(text).toContain(PURPLE_BOOK_LIMITS);
    const rows = await queryStagedRows(
      TENANT,
      page.canvas_id ?? '',
      `SELECT license_type, count(*)::INT AS n, count(first_licensure_date)::INT AS dated FROM ${page.canvas_table} GROUP BY license_type ORDER BY license_type`,
    );
    expect(rows).toEqual([
      { license_type: '351(a)', n: 12, dated: 1 },
      { license_type: '351(k) Biosimilar', n: 4, dated: 0 },
      { license_type: '351(k) Interchangeable', n: 3, dated: 0 },
    ]);
  });

  it('stages REMS flags as booleans and products as JSON', async () => {
    const { page } = await call({ dataset: 'rems', limit: 1, stage: true });
    expect(page.staged_rows).toBe(11);
    const types = new Map(
      (await stagedColumns(TENANT, page.canvas_id ?? '', page.canvas_table ?? '')).map(
        ({ name, type }) => [name, type],
      ),
    );
    expect(types.get('dispenser_certification')).toBe('BOOLEAN');
    expect(types.get('shared_system')).toBe('BOOLEAN');
    expect(types.get('products')).toBe('JSON');
    expect(types.get('version_date')).toBe('VARCHAR');
    const rows = await queryStagedRows(
      TENANT,
      page.canvas_id ?? '',
      `SELECT rems_name FROM ${page.canvas_table} WHERE status = 'current' AND dispenser_certification ORDER BY rems_name`,
    );
    expect(rows.map((row) => row.rems_name)).toEqual([
      'Adasuve',
      'Alvimopan Shared System REMS',
      'Lenalidomide',
    ]);
  });

  it('tells a caller who compares a REMS flag with text that the flag is no text', async () => {
    const { page } = await call({ dataset: 'rems', limit: 1, stage: true });
    await expect(
      queryStagedRows(
        TENANT,
        page.canvas_id ?? '',
        `SELECT rems_id FROM ${page.canvas_table} WHERE dispenser_certification = 'certified'`,
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Could not convert string 'certified' to BOOL"),
      data: {
        reason: 'invalid_query',
        recovery: { hint: expect.stringContaining('REMS flags are BOOLEAN') },
      },
    });
  });

  it('gives SQL that finds the program where one product meets both clauses', async () => {
    const search =
      'products.application_number:NDA021260 AND products.withdrawal_date:[20200101 TO *]';
    const { page } = await call({ dataset: 'rems', search, stage: true });
    // Avinza left the Opioid Analgesic REMS in 2015, another of its products in 2021.
    expect(idsOf(page)).toEqual(['17']);
    expect(page.notice).toContain('can be met by different `products` entries');
    expect(page.notice).not.toMatch(/openfda\b/i);
    const sql = /`(SELECT \* FROM .+?)`(?=\.|$)/s.exec(page.notice ?? '')?.[1];
    expect(sql).toBeDefined();
    expect(await queryStagedRows(TENANT, page.canvas_id ?? '', sql ?? '')).toEqual([]);

    const later = await call({
      dataset: 'rems',
      search: 'products.application_number:ANDA207270 AND products.withdrawal_date:[20200101 TO *]',
      stage: true,
    });
    const laterSql = /`(SELECT \* FROM .+?)`(?=\.|$)/s.exec(later.page.notice ?? '')?.[1];
    const found = await queryStagedRows(TENANT, later.page.canvas_id ?? '', laterSql ?? '');
    expect(found.map((row) => row.rems_id)).toEqual(['17']);
  });

  it.each([
    // The product added that day is an ANDA, and other products of the program are NDAs.
    ['products.application_type:NDA AND products.added_date:20210602', []],
    ['products.application_type:ANDA AND products.added_date:20210602', ['17']],
    ['products.application_type.exact:nda AND products.added_date:20210602', []],
    ['products.application_number:*207270 AND products.dosage_form:tablet', ['17']],
    ['products.dosage_form:"capsule extended release" AND products.application_type:NDA', ['17']],
    ['products.established_name:morphine* AND products.dosage_form.exact:cap*release', ['17']],
  ])('compares whole words in the SQL for %s', async (search, programs) => {
    const { page } = await call({ dataset: 'rems', search, stage: true });
    expect(idsOf(page)).toContain('17');
    const sql = /`(SELECT \* FROM .+?)`(?=\.|$)/s.exec(page.notice ?? '')?.[1];
    const found = await queryStagedRows(TENANT, page.canvas_id ?? '', sql ?? '');
    expect(found.map((row) => row.rems_id)).toEqual(programs);
  });

  /** Freeze a value through every level, so a write to it throws. */
  const freeze = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  };

  it.each(['purplebook', 'rems'] as const)(
    'writes to none of the %s records the calls share',
    async (dataset) => {
      const { results } = await getOpenFdaService().query(
        `drug/${dataset}`,
        { limit: 1000 },
        createMockContext(),
      );
      results.forEach(freeze);
      const calls: Input[] = [
        { dataset },
        { dataset, limit: 1000, sort: 'approval_date:asc' },
        { dataset, fields: ['approval_date', 'products.trade_name'] },
        { dataset, include: ['text'] },
        { dataset, stage: true },
        { dataset, stage: true, fields: ['approval_date'], skip: 2 },
      ];
      for (const input of calls) expect((await call(input)).failed).toBe(false);
    },
  );
});

it('names products as what fills an oversized REMS record', async () => {
  const products = Array.from(
    { length: 200 },
    (_, i) =>
      `"9001","Big","${i}","sample hydrochloride","","tablet, film coated, extended release","ANDA","\`${74_000 + i}","01/02/2020","01/02/2020","","",""`,
  );
  stubFileSite(
    remsSite({
      programs: [programRow({ REMSID: '9001', 'Drug Name': 'Big' })],
      versions: [
        versionRow({
          REMSID: '9001',
          VersionID: '1',
          Version_Date: '01/02/2020',
        }),
      ],
      products,
    }),
  );
  const { page, text } = await call({ dataset: 'rems', search: 'rems_id:9001' });
  expect(page.page_largest_fields?.[0]?.path).toBe('products');
  expect(text).toContain('Its largest field is products');
  expect(text).toContain(
    '- (sample hydrochloride) | tablet, film coated, extended release | ANDA | ANDA074199',
  );
});
