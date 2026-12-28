/**
 * @fileoverview `pathway: "udi"` on openfda_search_device_clearances (#184), and
 * the same barcodes on openfda_count_values. Runs the real tools, openFDA service,
 * and DataCanvas with only `fetch` stubbed, so what a caller receives is what
 * openFDA's answer becomes: the licensed GMDN block is on every stubbed record.
 * @module tests/mcp-server/tools/definitions/search-device-clearances-udi.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countValuesTool } from '@/mcp-server/tools/definitions/count-values.tool.js';
import { searchDeviceClearancesTool } from '@/mcp-server/tools/definitions/search-device-clearances.tool.js';
import { initOpenFdaService } from '@/services/openfda/openfda-service.js';
import { GMDN_BLOCK, LIVE_UDI, SPARSE_UDI } from '../../../fixtures/device-records.js';
import { textOfResult } from '../../../helpers/content.js';
import {
  DUCKDB_SUITE,
  describeStagedTable,
  installStagingCanvas,
  queryStaged,
  shutdownStagingCanvas,
} from '../../../helpers/staging-canvas.js';

/** `runToolContract`'s tenant, which the staged tables are read back under. */
const TENANT = 'default';
const mockFetch = vi.fn();

/** The parameters of every request sent, in order, less a key the environment may set. */
const sent = () =>
  mockFetch.mock.calls.map(([url]) => {
    const { api_key: _key, ...params } = Object.fromEntries(new URL(String(url)).searchParams);
    return params as Record<string, string | undefined>;
  });

/**
 * Answer as openFDA does: the `skip`/`limit` window of `rows` with a next link, a
 * 404 past the end, and the total of a `limit=0` request.
 */
function serve(rows: readonly Record<string, unknown>[], total = rows.length) {
  mockFetch.mockImplementation(async (url: string | URL) => {
    const query = new URL(String(url)).searchParams;
    const skip = Number(query.get('skip') ?? 0);
    const limit = Number(query.get('limit') ?? 1);
    const page = rows.slice(skip, skip + limit);
    if (rows.length === 0 || (limit > 0 && page.length === 0)) {
      return new Response(JSON.stringify({ error: { message: 'No matches found!' } }), {
        status: 404,
      });
    }
    const next = `https://api.fda.gov/device/udi.json?skip=0&search_after=${encodeURIComponent('0=1780000000000;1=abc')}`;
    return new Response(
      JSON.stringify({
        meta: { last_updated: '2026-12-01', results: { skip, limit, total } },
        results: page,
      }),
      { status: 200, headers: skip + limit < total ? { link: `<${next}>; rel="next"` } : {} },
    );
  });
}

const call = (input: Record<string, unknown>) =>
  runToolContract(searchDeviceClearancesTool, { pathway: 'udi', ...input });
type Result = Awaited<ReturnType<typeof call>>;

const structured = (result: Result) =>
  result.structuredContent as Record<string, unknown> & {
    notice?: string;
    results: Record<string, unknown>[];
  };
/** The records as a caller gets them: whole, less the licensed block. */
const withoutBlock = (rows: readonly Record<string, unknown>[]) =>
  rows.map(({ gmdn_terms: _licensed, ...row }) => row);

const [STENT = {}, PACEMAKER = {}, DRESSING = {}] = LIVE_UDI;

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset();
  initOpenFdaService();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pathway "udi" — a device by its barcode', () => {
  it('sends a scan as the stored number, and returns the whole record on both surfaces', async () => {
    serve([STENT]);

    const result = await call({ search: 'identifiers.id:(01)08717648227325(17)280328' });

    expect(result.isError).toBeFalsy();
    expect(sent()).toEqual([
      { search: '(identifiers.id:"08717648227325")', limit: '25', skip: '0' },
    ]);
    const { notice, ...page } = structured(result);
    expect(page).toEqual({
      meta: { total: 1, skip: 0, limit: 25, lastUpdated: '2026-12-01' },
      results: withoutBlock([STENT]),
      totalResults: 1,
      effectiveQuery: 'identifiers.id:"08717648227325"',
    });
    expect(notice).toBe(
      'Sent each barcode on identifiers.id as device/udi stores it: `"08717648227325"`.',
    );
    expect(textOfResult(result)).toContain(
      [
        '### XIENCE Sierra™: 1550325-12',
        '**Description:** XIENCE Sierra™ Everolimus Eluting Coronary Stent System 3.25 mm x 12 mm / Rapid-Exchange',
        '**Company:** ABBOTT VASCULAR INC. | **Catalog number:** 1550325-12',
        '**MRI safety:** MR Conditional',
        '**Distribution:** In Commercial Distribution',
        '**Sizes:**',
        '- Stent Length | 12 Millimeter',
        '- Stent Diameter | 3.25 Millimeter',
        '',
        '**Identifiers:**',
        '- 08717648227325 | Primary | GS1',
        '',
        '**Product codes:**',
        '- NIQ | Coronary drug-eluting stent',
      ].join('\n'),
    );
  });

  it('renders packages, text sizes, submissions, and storage each on the entry they belong to', async () => {
    serve([DRESSING, PACEMAKER]);

    const text = textOfResult(await call({ search: 'is_rx:true' }));

    expect(text).toContain(
      [
        '**Sizes:**',
        '- Length | 6 Inch',
        '- Device Size Text, specify | Dressing Shape Square',
        '- Length | 15 Centimeter',
        '- Device Size Text, specify',
        '',
        '**Identifiers:**',
        '- 05708932730570 | Package | GS1',
        '**Unit of use id:** 05708932730563',
        '**Quantity per package:** 24',
        '**Package status:** In Commercial Distribution',
        '**Package type:** Shipper Box',
        '- 05708932730587 | Primary | GS1',
      ].join('\n'),
    );
    expect(text).toContain(
      [
        '**Premarket submissions:**',
        '- P980035 | supplement 667',
        '- P980035 | supplement 694',
        '- P980035 | supplement 788',
      ].join('\n'),
    );
    expect(text).toContain('**High:** unit=Degrees Fahrenheit; value=131');
    expect(text).toContain('sterilization_methods=Dry Heat Sterilization, Ethylene Oxide');
  });

  it('invents nothing for a record that lacks most fields', async () => {
    serve([SPARSE_UDI, { public_device_record_key: 'only-a-key' }]);

    const text = textOfResult(await call({ search: 'is_otc:true' }));

    expect(text).toContain('### Icy Hot SmartRelief: 08045\n**Company:** CHATTEM, INC.\n');
    expect(text).toContain('### only-a-key\n');
    expect(text).not.toMatch(/N\/A|undefined|null|Sizes|Premarket/);
  });

  it('keeps the record key on a fields page, as its heading', async () => {
    serve([STENT]);

    const result = await call({
      search: 'identifiers.id:"08717648227325"',
      fields: ['device_sizes.value', 'mri_safety'],
    });

    expect(structured(result).results).toEqual([
      {
        public_device_record_key: '7ab43751-54e9-4e7e-8462-24102c950bc7',
        device_sizes: [{ value: '12' }, { value: '3.25' }],
        mri_safety: 'MR Conditional',
      },
    ]);
    expect(textOfResult(result)).toContain(
      '### public_device_record_key: 7ab43751-54e9-4e7e-8462-24102c950bc7\n',
    );
  });

  it('says two sizes can meet a type and a value, with SQL for one entry', async () => {
    serve([STENT]);

    const { notice } = structured(
      await call({ search: 'device_sizes.type:"Stent Diameter" AND device_sizes.value:"12"' }),
    );

    // End to end: a substring match on 12 would also find 112 and 12.5.
    expect(notice).toContain("d->>'type' ILIKE '%Stent%Diameter%' AND d->>'value' ILIKE '12'");
    expect(notice).toContain('device_sizes');
    expect(notice).toContain('EXISTS');
  });
});

describe('pathway "udi" — paging', () => {
  it('leads a browse with the newest publish date, and sends no sort beside a search', async () => {
    serve(LIVE_UDI);
    await call({});
    await call({ search: 'brand_name:"XIENCE Sierra"' });
    await call({ sort: 'public_version_date:asc' });
    expect(sent().map(({ sort }) => sort)).toEqual([
      'publish_date:desc',
      undefined,
      'public_version_date:asc',
    ]);
  });

  it('clamps a limit above 575 with the notice, and next_cursor reads on', async () => {
    const rows = Array.from({ length: 575 }, (_, i) => ({
      ...STENT,
      version_or_model_number: `${i}`,
    }));
    serve(rows, 1_200);

    const first = structured(await call({ limit: 1_000 }));

    expect(sent()[0]).toMatchObject({ limit: '575', sort: 'publish_date:desc' });
    expect(first.results).toHaveLength(575);
    expect(first.notice).toContain('limit=1000 is above the 575-record cap for device/udi');
    await call({ limit: 1_000, cursor: first.next_cursor });
    expect(sent()[1]).toMatchObject({ search_after: '0=1780000000000;1=abc', limit: '575' });
  });

  it('says a page past the end is past it, never that nothing matched', async () => {
    serve(LIVE_UDI);

    const result = await call({ search: 'is_rx:true', skip: 50 });

    expect(structured(result)).toMatchObject({ meta: { total: 3, skip: 50 }, results: [] });
    expect(structured(result).notice).toContain('3 matched');
    expect(textOfResult(result)).not.toContain('No device records found');
  });

  it('says on an empty page where else the number can be, on both surfaces', async () => {
    serve([]);

    const result = await call({ search: 'version_or_model_number:"NOPE-1"' });

    const { notice = '', results } = structured(result);
    expect(results).toEqual([]);
    expect(notice).toContain('catalog_number');
    expect(notice).toContain('31% of records');
    expect(notice).toContain('without their leading zeros');
    expect(textOfResult(result)).toContain('No device records found.');
    expect(textOfResult(result)).toContain(notice);
  });
});

describe('pathway "udi" — licensed GMDN terms never reach a caller', DUCKDB_SUITE, () => {
  /** Every value the block holds. */
  const [{ code, name, definition, code_status }] = GMDN_BLOCK as [(typeof GMDN_BLOCK)[number]];
  const LICENSED = [code, name, definition, code_status];

  beforeEach(() => {
    installStagingCanvas(TENANT);
  });

  afterEach(() => shutdownStagingCanvas(TENANT));

  const expectClean = (value: unknown) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const term of LICENSED) expect(text).not.toContain(term);
  };

  it.each([
    ['a page', {}],
    ['fields naming a term', { fields: ['gmdn_terms.name'] }],
    ['fields naming the block beside another path', { fields: ['brand_name', 'gmdn_terms'] }],
    ['include naming the block', { include: ['gmdn_terms'] }],
    ['a search on the block', { search: 'gmdn_terms.name:"catheter"' }],
    ['a sorted page with a next link', { sort: 'brand_name.exact:asc', limit: 1 }],
  ])('leaves them off %s, on both surfaces and in next_cursor', async (_name, input) => {
    serve(LIVE_UDI);

    const result = await call(input);

    expect(result.isError).toBeFalsy();
    expectClean(result.structuredContent);
    expectClean(textOfResult(result));
    expect(JSON.stringify(structured(result).results)).not.toContain('gmdn');
    const cursor = structured(result).next_cursor;
    if (cursor) expectClean(Buffer.from(String(cursor), 'base64url').toString());
  });

  it.each([
    ['fields', { fields: ['gmdn_terms.name'] }],
    ['include', { include: ['gmdn_terms.name'] }],
  ])('says a %s entry naming them is withheld, and why, on both surfaces', async (_name, input) => {
    serve([STENT]);

    const result = await call(input);

    const said = '`gmdn_terms.name` withheld: GMDN terms are licensed from The GMDN Agency';
    expect(structured(result).notice).toContain(said);
    expect(textOfResult(result)).toContain(said);
    expect(structured(result).notice).not.toMatch(/check it against|include ignored|No record in/);
  });

  it('still filters by one, sending the clause as written', async () => {
    serve([STENT]);
    await call({ search: 'gmdn_terms.code:"56284"' });
    expect(sent()[0]?.search).toBe('(gmdn_terms.code:"56284")');
  });

  it.each(['gmdn_terms.name:asc', 'gmdn_terms.code:desc'])(
    'refuses sort %s as not_sortable before any request, inline and staged',
    async (sort) => {
      serve(LIVE_UDI);
      for (const stage of [false, true]) {
        const result = await call({ sort, stage });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { data: { reason: 'not_sortable', field: sort.split(':')[0] } },
        });
        expect(textOfResult(result)).toContain('GMDN terms are licensed');
      }
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('stages every other field, each size whole, and neither a column nor a row of them', async () => {
    serve([...LIVE_UDI, SPARSE_UDI]);

    const result = await call({ stage: true, limit: 1 });

    const { canvas_id, canvas_table } = structured(result) as unknown as Record<string, string>;
    const table = await describeStagedTable(TENANT, canvas_id as string, canvas_table as string);
    const columns = Object.fromEntries((table?.columns ?? []).map((c) => [c.name, c.type]));
    expect(columns).toEqual({
      ...Object.fromEntries(UDI_VARCHAR_COLUMNS.map((column) => [column, 'VARCHAR'])),
      ...Object.fromEntries(UDI_JSON_COLUMNS.map((column) => [column, 'JSON'])),
    });
    expect(table?.row_count).toBe(4);

    const { rows } = await queryStaged(
      TENANT,
      canvas_id as string,
      `SELECT * FROM ${canvas_table} ORDER BY brand_name`,
    );
    expectClean(rows);
    const stent = rows.find((row) => row.brand_name === 'XIENCE Sierra™');
    const sizes = stent?.device_sizes;
    expect(typeof sizes === 'string' ? JSON.parse(sizes) : sizes).toEqual(STENT.device_sizes);
    expect(rows.find((row) => row.brand_name === 'Icy Hot SmartRelief')).toMatchObject({
      device_sizes: null,
      device_description: null,
    });
  });
});

/** Every top-level field `device/udi` returns but `gmdn_terms`, read over 18,806 records (2026-12-28). */
const UDI_VARCHAR_COLUMNS = [
  'public_device_record_key',
  'brand_name',
  'version_or_model_number',
  'catalog_number',
  'company_name',
  'labeler_duns_number',
  'device_description',
  'mri_safety',
  'commercial_distribution_status',
  'commercial_distribution_end_date',
  'record_status',
  'device_count_in_base_package',
  'is_rx',
  'is_otc',
  'is_single_use',
  'is_kit',
  'is_combination_product',
  'is_hct_p',
  'is_pm_exempt',
  'is_direct_marking_exempt',
  'is_labeled_as_nrl',
  'is_labeled_as_no_nrl',
  'has_lot_or_batch_number',
  'has_serial_number',
  'has_manufacturing_date',
  'has_expiration_date',
  'has_donation_id_number',
  'publish_date',
  'public_version_date',
  'public_version_number',
  'public_version_status',
];
const UDI_JSON_COLUMNS = [
  'identifiers',
  'device_sizes',
  'product_codes',
  'premarket_submissions',
  'sterilization',
  'storage',
  'customer_contacts',
];

describe('barcodes on openfda_count_values', () => {
  const count = (input: { endpoint: 'device/recall' | 'device/udi'; search: string }) =>
    runToolContract(countValuesTool, { count: 'product_codes.code', ...input });

  beforeEach(() => {
    mockFetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            meta: { last_updated: '2026-12-01' },
            results: [{ term: 'NIQ', count: 1 }],
          }),
          { status: 200 },
        ),
    );
  });

  it('counts the device a scan names, and says what it sent', async () => {
    const result = await count({
      endpoint: 'device/udi',
      search: 'identifiers.id:+B614AB20001/$$+722C00129/16D20220126C',
    });
    expect(sent()[0]?.search).toBe('(identifiers.id:"B614AB20001")');
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'Sent each barcode on identifiers.id as device/udi stores it: `"B614AB20001"`.',
    );
  });

  it.each([
    ['device/udi', 'catalog_number:"(01)08717648227325"'],
    ['device/recall', 'code_info:"(01)08717648227325"'],
  ] as const)('sends %s %s as typed', async (endpoint, search) => {
    await count({ endpoint, search });
    expect(sent()[0]?.search).toBe(`(${search})`);
  });
});
