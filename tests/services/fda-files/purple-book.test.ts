/**
 * @fileoverview The reader of FDA's Purple Book, over rows cut from the real files:
 * which month it reads, what each cell becomes in the ways FDA has written it, and
 * the contents it refuses.
 * @module tests/services/fda-files/purple-book.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_FIELD_CATALOG } from '@/mcp-server/tools/field-catalog-files.js';
import { OpenFdaService } from '@/services/openfda/openfda-service.js';
import {
  PURPLE_BOOK_CSV,
  PURPLE_BOOK_HEADER,
  PURPLE_BOOK_SITE,
  purpleBookCsv,
  purpleBookUrl,
  SHORT_DATE_ROWS,
} from '../../fixtures/purple-book.js';
import { csv, type FileAnswer, notPosted, refused, stubFileSite } from '../../helpers/fda-files.js';

const on = (day: string) => vi.useFakeTimers({ now: new Date(day), toFake: ['Date'] });

const query = (params: { search?: string; sort?: string } = {}) =>
  new OpenFdaService({ baseUrl: 'https://api.fda.gov' }).query<Record<string, string>>(
    'drug/purplebook',
    { limit: 100, ...params },
    createMockContext(),
  );

const idsOf = (records: readonly Record<string, string>[]) =>
  records.map((record) => `${record.application_number}/${record.product_number}`);

/** The one record of a BLA, or of one of its presentations. */
const recordOf = async (application: string, product = '001') => {
  const { results } = await query({
    search: `application_number:${application} AND product_number:${product}`,
  });
  expect(results).toHaveLength(1);
  return results[0];
};

beforeEach(() => {
  on('2026-12-28T12:00:00Z');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('which month the Purple Book reader takes', () => {
  const requested = (site: ReturnType<typeof stubFileSite>) =>
    site.mock.calls.map(([url]) => String(url));

  it('starts at the current month and moves back on a 404 alone', async () => {
    const site = stubFileSite(PURPLE_BOOK_SITE);
    const { meta } = await query();
    expect(meta).toMatchObject({ lastUpdated: '2026-11', total: 19 });
    expect(requested(site)).toEqual([
      purpleBookUrl('december', 2026),
      purpleBookUrl('november', 2026),
    ]);
  });

  it('crosses a year, on the UTC day', async () => {
    on('2027-01-01T00:30:00Z');
    const site = stubFileSite({
      ...PURPLE_BOOK_SITE,
      [purpleBookUrl('january', 2027)]: notPosted,
    });
    expect((await query()).meta.lastUpdated).toBe('2026-11');
    expect(requested(site)).toEqual([
      purpleBookUrl('january', 2027),
      purpleBookUrl('december', 2026),
      purpleBookUrl('november', 2026),
    ]);
  });

  // The 31st: a month counted back from the day itself would skip the 30-day ones.
  const MONTHS = ['december', 'november', 'october', 'september', 'august', 'july', 'june'];
  const without = (...posted: [string, FileAnswer][]) => ({
    ...Object.fromEntries(MONTHS.map((month) => [purpleBookUrl(month, 2026), notPosted])),
    ...Object.fromEntries(posted.map(([month, answer]) => [purpleBookUrl(month, 2026), answer])),
  });

  it('reads the file of the sixth month back', async () => {
    on('2026-12-31T12:00:00Z');
    const site = stubFileSite(
      without(['june', csv(purpleBookCsv(SHORT_DATE_ROWS, { title: 'June 2026' }))]),
    );
    expect((await query()).meta.lastUpdated).toBe('2026-06');
    expect(requested(site)).toEqual(MONTHS.map((month) => purpleBookUrl(month, 2026)));
  });

  it('fails when none of the seven is posted', async () => {
    const site = stubFileSite(without());
    await expect(query()).rejects.toMatchObject({
      message:
        'Could not read the Purple Book file for December 2026 from www.accessdata.fda.gov: the site has not posted it, or the file for any of the 6 months before it.',
      data: { reason: 'upstream_error', recovery: { hint: expect.stringContaining('december') } },
    });
    expect(site).toHaveBeenCalledTimes(7);
  });

  it('fails on a refusal without trying an earlier month', async () => {
    const site = stubFileSite({ ...PURPLE_BOOK_SITE, [purpleBookUrl('december', 2026)]: refused });
    await expect(query()).rejects.toMatchObject({
      message: expect.stringContaining('the Purple Book file for December 2026'),
      data: { reason: 'upstream_error' },
    });
    expect(requested(site)).toEqual([purpleBookUrl('december', 2026)]);
  });

  it('reports the month the title names, not the month asked for', async () => {
    stubFileSite({
      [purpleBookUrl('december', 2026)]: csv(PURPLE_BOOK_CSV),
    });
    expect((await query()).meta.lastUpdated).toBe('2026-11');
  });

  it.each([
    ['Nov. 2026', '2026-11'],
    ['November 2026 (Updated)', '2026-11'],
    // No month to read, so the one FDA posted the file under.
    ['11/2026', '2026-12'],
    ['latest', '2026-12'],
  ])('reads a title that ends "%s"', async (title, month) => {
    stubFileSite({
      [purpleBookUrl('december', 2026)]: csv(purpleBookCsv(SHORT_DATE_ROWS, { title })),
    });
    expect((await query()).meta.lastUpdated).toBe(month);
  });
});

describe('the records of the Purple Book', () => {
  beforeEach(() => {
    stubFileSite(PURPLE_BOOK_SITE);
  });

  it('reads the full list, not the changes above it, in file order', async () => {
    const { results } = await query();
    expect(idsOf(results).slice(0, 4)).toEqual([
      'BLA125057/001',
      'BLA125057/003',
      'BLA761058/005',
      'BLA761255/001',
    ]);
    // voceryq stands among the changes alone in this cut.
    expect(idsOf(results)).not.toContain('BLA125825/001');
    expect(idsOf(results).filter((id) => id === 'BLA761501/001')).toHaveLength(1);
  });

  it('reads a full list no longer than the changes above it', async () => {
    const [first, second] = SHORT_DATE_ROWS as [string, string];
    const body = purpleBookCsv([second, first], { changes: [first, second] });
    stubFileSite({ [purpleBookUrl('december', 2026)]: csv(body) });
    expect(idsOf((await query()).results)).toEqual(['BLA125057/001', 'BLA020032/002']);
  });

  it('holds what the row holds under the cataloged fields, and leaves a blank cell out', async () => {
    stubFileSite(PURPLE_BOOK_SITE);
    expect(await recordOf('BLA761058', '005')).toEqual({
      application_number: 'BLA761058',
      product_number: '005',
      proprietary_name: 'Cyltezo',
      proper_name: 'adalimumab-adbm',
      applicant: 'Boehringer Ingelheim Pharmaceuticals, Inc.',
      license_type: '351(k) Interchangeable',
      ref_product_proprietary_name: 'Humira',
      ref_product_proper_name: 'adalimumab',
      interchangeable_approval_date: '2025-05-20',
      interchangeable_supplement_number: '31',
      strength: '40MG/0.4ML',
      dosage_form: 'Injection',
      route: 'Subcutaneous',
      product_presentation: 'Pre-Filled Syringe',
      marketing_status: 'Rx',
      licensure: 'Licensed',
      approval_date: '2024-04-30',
      submission_type: 'Supplement',
      supplement_number: '26',
      bla_number: '761058',
      license_number: '2006',
      center: 'CDER',
    });
  });

  it('carries no field the catalog lacks, and between them every one it has', async () => {
    const { results } = await query();
    const cataloged = FILE_FIELD_CATALOG['drug/purplebook'].flatMap(({ fields }) =>
      fields.map(({ path }) => path),
    );
    const carried = new Set(results.flatMap((record) => Object.keys(record)));
    // This cut has no filled reference product exclusivity date.
    expect([...carried, 'ref_product_exclusivity_expiration_date'].sort()).toEqual(
      cataloged.sort(),
    );
  });

  it.each([
    ['BLA761501', '001', { license_type: '351(k) Biosimilar', monthly_change: 'N' }],
    ['BLA761133', '001', { first_licensure_date: 'Not Eligible' }],
    ['BLA761088', '001', { first_interchangeable_exclusivity_expiration_date: 'Date TBD' }],
    ['BLA103870', '001', { proprietary_name: 'N/A', approval_date: '1924-03-13' }],
    ['BLA208157', '001', { license_number: '0140', proper_name: 'insulin human' }],
    ['BLA125057', '003', { marketing_status: 'Disc*', patent_list_provided: 'YES' }],
  ])('keeps the text FDA wrote on %s/%s', async (application, product, expected) => {
    expect(await recordOf(application, product)).toMatchObject(expected);
  });

  it.each([
    ['BLA761501', '001', 'ref_product_proprietary_name'],
    ['BLA103951', '049', 'approval_date'],
    ['BLA101062', '001', 'proprietary_name'],
    // FDA's cell holds one space.
    ['BLA125508', '001', 'ref_product_proper_name'],
    ['BLA125057', '001', 'first_licensure_date'],
  ])('leaves the blank %s/%s %s out', async (application, product, field) => {
    expect(await recordOf(application, product)).not.toHaveProperty(field);
  });
});

describe('the ways a month can write the same thing', () => {
  const july = (rows = SHORT_DATE_ROWS) =>
    stubFileSite({
      [purpleBookUrl('december', 2026)]: csv(
        purpleBookCsv(rows, { changes: [], title: 'July 2026' }),
      ),
    });

  it('restores the zeros a number lost, so a record keeps its identity', async () => {
    july();
    expect(await recordOf('BLA020032', '002')).toMatchObject({
      application_number: 'BLA020032',
      bla_number: '020032',
    });
    july([(SHORT_DATE_ROWS[0] ?? '').replace(',1889,002,', ',1889,2,')]);
    expect(await recordOf('BLA020032', '002')).toMatchObject({ product_number: '002' });
  });

  it('reads a two-digit year where one century fits', async () => {
    july();
    expect(await recordOf('BLA020032', '002')).toMatchObject({
      approval_date: '1991-07-01',
      orphan_exclusivity_expiration_date: '1998-07-02',
    });
    // An approval cannot lie ahead, and an exclusivity can.
    expect(await recordOf('BLA125057')).toMatchObject({
      approval_date: '2002-12-31',
      orphan_exclusivity_expiration_date: '2028-02-24',
    });
    // 1924 is older than any BLA numbered this way.
    expect(await recordOf('BLA761058', '005')).toMatchObject({
      approval_date: '2024-04-30',
      interchangeable_approval_date: '2025-05-20',
    });
  });

  it('keeps the text where two centuries fit, on the licenses old enough for both', async () => {
    july();
    expect(await recordOf('BLA103870')).toMatchObject({ approval_date: '13-Mar-24' });
    expect(await recordOf('BLA103909', '002')).toMatchObject({ approval_date: '28-Feb-25' });
    const { results } = await query({ sort: 'approval_date:desc' });
    expect(idsOf(results).slice(-2)).toEqual(['BLA103870/001', 'BLA103909/002']);
  });

  it.each([
    ['01-Jan-27', 'the year after the file is read', '01-Jan-27'],
    ['01-Jan-26', 'the year the file is read', '2026-01-01'],
    ['01-Jan-38', 'the first year an NDA can date from', '1938-01-01'],
    ['01-Jan-37', 'the year before it', '01-Jan-37'],
    ['30-Feb-20', 'a day that does not exist', '30-Feb-20'],
  ])('reads an approval of %s, %s', async (cell, _what, expected) => {
    july([(SHORT_DATE_ROWS[0] ?? '').replace('1-Jul-91', cell)]);
    expect(await recordOf('BLA020032', '002')).toMatchObject({ approval_date: expected });
  });

  // A year is read by the BLA number beside it, and with none either century can be meant.
  it('keeps the text of a two-digit year beside a blank BLA number', async () => {
    july([(SHORT_DATE_ROWS[3] ?? '').replace(',103870,', ',,')]);
    const { results } = await query();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ approval_date: '13-Mar-24', product_number: '001' });
    expect(results[0]).not.toHaveProperty('application_number');
  });

  it('leaves out a reference product written N/A, and keeps a name written so', async () => {
    july();
    expect(await recordOf('BLA125057')).not.toHaveProperty('ref_product_proprietary_name');
    expect(await recordOf('BLA103870')).toMatchObject({ proprietary_name: 'N/A' });
    const { results } = await query({ search: '_exists_:ref_product_proper_name' });
    expect(idsOf(results)).toEqual(['BLA761058/005']);
  });
});

describe('contents the reader refuses', () => {
  const serve = (body: string) => stubFileSite({ [purpleBookUrl('december', 2026)]: csv(body) });

  it.each([
    [
      'one list where there should be two',
      PURPLE_BOOK_CSV.slice(0, PURPLE_BOOK_CSV.lastIndexOf(PURPLE_BOOK_HEADER)),
      "it holds one list of products, not the month's changes and then the full list",
    ],
    [
      'the columns FDA had until March 2026',
      PURPLE_BOOK_CSV.replaceAll('License Type', 'BLA Type'),
      'the file has no column named "License Type"',
    ],
    [
      'the full list before the changes',
      purpleBookCsv(SHORT_DATE_ROWS.slice(0, 2), { changes: SHORT_DATE_ROWS }),
      'its last list has 2 products and the one above it 5, so the last is not the full list',
    ],
    [
      'a full list cut short of the changes',
      purpleBookCsv(SHORT_DATE_ROWS.slice(0, 1), { changes: SHORT_DATE_ROWS.slice(0, 2) }),
      'its last list has 1 product and the one above it 2, so the last is not the full list',
    ],
    // Its two-digit years would be read by a number the reader does not know.
    [
      'a BLA number with its letters',
      purpleBookCsv(SHORT_DATE_ROWS.map((row) => row.replace(',103870,', ',BLA103870,'))),
      'BLA Number holds "BLA103870", which is not a number',
    ],
  ])('fails on %s', async (_what, body, problem) => {
    serve(body);
    await expect(query()).rejects.toMatchObject({
      message: `Could not read the Purple Book file for December 2026 from www.accessdata.fda.gov: ${problem}.`,
      data: { reason: 'upstream_error', host: 'www.accessdata.fda.gov' },
    });
  });
});

describe('a search of the Purple Book', () => {
  beforeEach(() => {
    stubFileSite(PURPLE_BOOK_SITE);
  });

  it.each([
    [
      'interchangeable biosimilars of a brand',
      'ref_product_proprietary_name:"Humira" AND license_type:"351(k) Interchangeable"',
      ['BLA761058/005'],
    ],
    [
      'biosimilars that are not interchangeable',
      'ref_product_proprietary_name:humira AND license_type:biosimilar',
      ['BLA761255/001'],
    ],
    [
      'both under one phrase',
      'ref_product_proprietary_name:HUMIRA AND license_type:"351(k)"',
      ['BLA761058/005', 'BLA761255/001'],
    ],
    [
      'the presentation of a BLA that is not interchangeable',
      'proprietary_name:Yesintek AND license_type:biosimilar',
      ['BLA761406/005'],
    ],
    [
      'a biosimilar FDA lists without its reference',
      'license_type:"351(k)" AND _missing_:ref_product_proprietary_name',
      ['BLA761501/001'],
    ],
    ['Disc* alone', 'marketing_status.exact:"Disc*"', ['BLA125057/003']],
    [
      'a revoked license still marked Rx',
      'licensure:Revoked AND marketing_status:Rx',
      ['BLA103061/001'],
    ],
    ['a strength by its whole number', 'strength:8ML', ['BLA020032/002']],
    ['a thousands comma', 'strength:"10,000BAU/ML"', ['BLA103061/001', 'BLA101379/001']],
    ['a name without its possessive', 'applicant:Reddy', ['BLA761376/001']],
    ['a text in a date field', 'first_licensure_date:"Not Eligible"', ['BLA761133/001']],
  ])('finds %s', async (_what, search, expected) => {
    expect(idsOf((await query({ search })).results)).toEqual(expected);
  });

  it.each([
    ['license_type:"351k"', '351k', 'license_type'],
    ['marketing_status:discontinued', 'discontinued', 'marketing_status'],
    ['licensure:active', 'active', 'licensure'],
    ['patent_list_provided:no', 'no', 'patent_list_provided'],
  ])('answers %s with the values the field has, not with zero', async (search, value, field) => {
    await expect(query({ search: `proprietary_name:Humira AND ${search}` })).rejects.toMatchObject({
      message: expect.stringContaining(`No record has "${value}" in ${field}. Its values: "`),
      data: { reason: 'query_error' },
    });
  });

  it('answers zero for a kind of change this month has none of', async () => {
    expect((await query({ search: 'monthly_change:R' })).meta.total).toBe(0);
  });

  it('names the three exclusivity dates to a caller who asks for the column FDA never fills', async () => {
    await expect(
      query({ search: 'exclusivity_expiration_date:[20260101 TO *]' }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /^drug\/purplebook has no field "exclusivity_expiration_date" to search\. Its fields: .*ref_product_exclusivity_expiration_date, first_interchangeable_exclusivity_expiration_date, orphan_exclusivity_expiration_date/,
      ),
      data: { reason: 'query_error' },
    });
  });
});
