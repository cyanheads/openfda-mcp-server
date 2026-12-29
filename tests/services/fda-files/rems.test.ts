/**
 * @fileoverview The reader of FDA's REMS programs, over rows cut from the three real
 * files with synthetic ones beside them: how the files join, which version is the
 * newest, the status that decides whether a caller is told a REMS is in force, and
 * the contents it refuses.
 * @module tests/services/fda-files/rems.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FILE_FIELD_CATALOG } from '@/mcp-server/tools/field-catalog-files.js';
import { OpenFdaService } from '@/services/openfda/openfda-service.js';
import {
  productRow,
  programRow,
  REMS_URLS,
  remsSite,
  versionFile,
  versionRow,
} from '../../fixtures/rems.js';
import { csv, refused, stubFileSite } from '../../helpers/fda-files.js';

type Added = Parameters<typeof remsSite>[0];
type Program = Record<string, unknown> & { products?: Record<string, string>[] };

const query = (params: { search?: string; sort?: string } = {}) =>
  new OpenFdaService({ baseUrl: 'https://api.fda.gov' }).query<Program>(
    'drug/rems',
    { limit: 100, ...params },
    createMockContext(),
  );

const matches = async (params: Parameters<typeof query>[0]) =>
  (await query(params)).results.map(({ rems_id }) => rems_id);

/** The record of a program, with `added` rows in the files. */
const recordOf = async (id: string, added?: Added): Promise<Program> => {
  stubFileSite(remsSite(added));
  const { results } = await query({ search: `rems_id:${id}` });
  expect(results).toHaveLength(1);
  return results[0] as Program;
};

afterEach(() => vi.unstubAllGlobals());

describe('the records of the REMS programs', () => {
  it('joins the three files, one record per program in file order', async () => {
    const site = stubFileSite(remsSite());
    const { meta, results } = await query();
    expect(results.map(({ rems_id }) => rems_id)).toEqual([
      '282',
      '2',
      '397',
      '351',
      '15',
      '410',
      '17',
      '43',
      '46',
      '64',
      '357',
    ]);
    expect(meta).toMatchObject({ total: 11, lastUpdated: '2026-06-18' });
    expect(site.mock.calls.map(([url]) => String(url)).sort()).toEqual(
      Object.values(REMS_URLS).sort(),
    );
  });

  // By VersionID the newest would be 1417, of 2023, with every requirement still on.
  it('reads the requirements of Clozapine from the version of the latest date', async () => {
    const { products, ...clozapine } = await recordOf('351');
    expect(clozapine).toEqual({
      rems_id: '351',
      rems_name: 'Clozapine',
      status: 'released',
      approval_date: '2015-09-15',
      version_date: '2025-06-13',
      shared_system: true,
      medication_guide: false,
      communication_plan: false,
      elements_to_assure_safe_use: false,
      implementation_system: false,
      prescriber_certification: false,
      dispenser_certification: false,
      patient_enrollment: false,
      prescriber_training: false,
      website: 'https://www.newclozapinerems.com/home',
    });
    expect(products?.[0]).toEqual({
      trade_name: 'Clozaril',
      established_name: 'clozapine',
      dosage_form: 'tablet',
      application_number: 'NDA019758',
      application_type: 'NDA',
      added_date: '2015-09-15',
      approval_date: '1989-09-26',
      label_set_id: '5f0c6f5f-b906-4c8f-8580-3939a476a1c1',
    });
    expect(products?.[1]).not.toHaveProperty('trade_name');
  });

  it('carries no field the catalog lacks, and between them every one it has', async () => {
    stubFileSite(remsSite());
    const { results } = await query();
    const cataloged = FILE_FIELD_CATALOG['drug/rems'].flatMap(({ fields }) =>
      fields.map(({ path }) => path),
    );
    const carried = new Set(
      results.flatMap(({ products = [], ...program }) => [
        ...Object.keys(program),
        ...products.flatMap((product) => Object.keys(product).map((key) => `products.${key}`)),
      ]),
    );
    expect([...carried].sort()).toEqual(cataloged.sort());
  });

  it('leaves products out of a program with no product rows', async () => {
    expect(await recordOf('282')).not.toHaveProperty('products');
  });

  it('keeps both rows of an application FDA lists twice in one program', async () => {
    const { products = [] } = await recordOf('17');
    expect(
      products
        .filter(({ application_number }) => application_number === 'ANDA207270')
        .map(({ added_date, withdrawal_date }) => [added_date, withdrawal_date]),
    ).toEqual([
      ['2021-06-02', '2021-06-25'],
      ['2022-01-12', '2023-11-03'],
    ]);
  });

  it.each<[string, Record<string, string>, Record<string, unknown>]>([
    ['lost zeros', { Application_Number: '`74546' }, { application_number: 'ANDA074546' }],
    ['more lost zeros', { Application_Number: '`5010' }, { application_number: 'ANDA005010' }],
    ['no backtick', { Application_Number: '074546' }, { application_number: 'ANDA074546' }],
    ['no number', { Application_Number: '' }, { application_number: undefined }],
    [
      'no number after the backtick',
      { Application_Number: '`' },
      { application_number: undefined },
    ],
    [
      'no type',
      { Application_Number: '`74546', Application_Type: '' },
      { application_number: '074546', application_type: undefined },
    ],
    [
      'a set ID with a query after it',
      { Label_Link: '2E5365FF-cb2a-4b16-b2c7-e35c6bf2de13&audience=consumer' },
      { label_set_id: '2e5365ff-cb2a-4b16-b2c7-e35c6bf2de13' },
    ],
    [
      'a PDF address for a set ID',
      { Label_Link: 'https://www.accessdata.fda.gov/drugsatfda_docs/label/2020/x.pdf' },
      { label_set_id: undefined },
    ],
    ['a date that is text', { Approval_Date: 'Pending' }, { approval_date: 'Pending' }],
  ])('reads a product with %s', async (_what, cells, expected) => {
    const { products } = await recordOf('9001', {
      programs: [programRow({ REMSID: '9001', 'Drug Name': 'Sample' })],
      products: [
        productRow({ REMSID: '9001', Application_Type: 'ANDA', Established_Name: 'x', ...cells }),
      ],
    });
    for (const [field, value] of Object.entries(expected)) {
      if (value === undefined) expect(products?.[0]).not.toHaveProperty(field);
      else expect(products?.[0]).toHaveProperty(field, value);
    }
  });
});

describe('the goals of a program', () => {
  it('puts each paragraph and list item on a line, and keeps a < that opens no tag', async () => {
    expect((await recordOf('43')).goals).toBe(
      [
        'The goal of the Prolia REMS is to mitigate the risk of severe hypocalcemia in patients with advanced chronic kidney disease (CKD), including dialysis-dependent patients, associated with Prolia.',
        'Objective 1: Inform healthcare providers on:',
        '- Risk of severe hypocalcemia with advanced chronic kidney disease (estimated glomerular filtration rate [eGFR] < 30 ml/min/1.73 m2)',
        '- Need to assess for presence of chronic kidney disease-mineral bone disorder (CKD-MBD) before initiating Prolia in patients with advanced chronic kidney disease',
      ].join('\n'),
    );
  });

  it.each([
    ['<ol><li><p>Inform patients</p></li><li></li></ol>', '- Inform patients'],
    ['Inform\r\n patients<br>and\tprescribers', 'Inform patients\nand prescribers'],
    ['ANC &lt; 500 &amp; falling', 'ANC < 500 & falling'],
    ['<p></p>', undefined],
    ['', undefined],
  ])('reads %j as %j', async (html, expected) => {
    const { goals } = await recordOf('9001', {
      programs: [programRow({ REMSID: '9001' })],
      versions: [
        versionRow({
          REMSID: '9001',
          VersionID: '1',
          Version_Date: '01/01/2020',
          REMS_Goals: html,
        }),
      ],
    });
    expect(goals).toBe(expected);
  });
});

describe('the status of a program', () => {
  const version = (VersionID: string, Version_Date: string, flags: Record<string, string> = {}) =>
    versionRow({ REMSID: '9001', VersionID, Version_Date, ...flags });
  const program = (Inactive_Flag: string, versions: string[]) =>
    recordOf('9001', { programs: [programRow({ REMSID: '9001', Inactive_Flag })], versions });

  const RELEASED = { Released_Flag: '1' };
  const MOVED = { Moved_to_Shared_System_Flag: '1' };
  const CURRENT = { Current_Approved_Flag: '1' };
  const DAY = '01/01/2020';

  it.each<[string, string, string[], string | undefined]>([
    ['inactive over a current version', 'Inactive', [version('1', DAY, CURRENT)], 'inactive'],
    ['inactive with no version', 'Inactive', [], 'inactive'],
    [
      'released over moved and current',
      'Active',
      [version('1', DAY, { ...RELEASED, ...MOVED, ...CURRENT })],
      'released',
    ],
    [
      'moved over current',
      'Active',
      [version('1', DAY, { ...MOVED, ...CURRENT })],
      'moved to shared system',
    ],
    ['current', 'Active', [version('1', DAY, CURRENT)], 'current'],
    ['no flag set', 'Active', [version('1', DAY)], undefined],
    ['no version', 'Active', [], undefined],
    ['a blank activity flag', '', [version('1', DAY, CURRENT)], undefined],
    [
      'a blank released flag ahead of current',
      'Active',
      [version('1', DAY, { Released_Flag: '', ...CURRENT })],
      undefined,
    ],
    [
      'a blank moved flag ahead of current',
      'Active',
      [version('1', DAY, { Moved_to_Shared_System_Flag: '', ...CURRENT })],
      undefined,
    ],
    [
      'a blank moved flag after released',
      'Active',
      [version('1', DAY, { Moved_to_Shared_System_Flag: '', ...RELEASED })],
      'released',
    ],
    [
      'a current version after a released one',
      'Active',
      [version('2', '01/02/2020', CURRENT), version('1', DAY, RELEASED)],
      'current',
    ],
    [
      'a released version after a moved one, as Adempas has',
      'Active',
      [version('1', '01/02/2020', RELEASED), version('2', DAY, MOVED)],
      'released',
    ],
    [
      'a current flag on an older version alone',
      'Active',
      [version('2', DAY, CURRENT), version('1', '01/02/2020')],
      undefined,
    ],
    [
      'two versions of one day, the higher number listed last',
      'Active',
      [version('999', DAY, CURRENT), version('1000', DAY, RELEASED)],
      'released',
    ],
    [
      'two versions of one day, the higher number listed first',
      'Active',
      [version('1000', DAY, RELEASED), version('999', DAY, CURRENT)],
      'released',
    ],
    [
      'an undated version beside a dated one',
      'Active',
      [version('9', '', RELEASED), version('1', DAY, CURRENT)],
      'current',
    ],
    [
      'a version numbered in another way, on a day of its own',
      'Active',
      [version('v2', '01/02/2020', RELEASED), version('1', DAY, CURRENT)],
      'released',
    ],
    ['an undated version alone', 'Active', [version('9', '', CURRENT)], 'current'],
  ])('is right for %s', async (_what, inactiveFlag, versions, expected) => {
    expect((await program(inactiveFlag, versions)).status).toBe(expected);
  });

  it('tells a caller nothing it cannot know of a program with no version', async () => {
    expect(await program('Active', [])).toEqual({ rems_id: '9001', shared_system: false });
  });

  it('gives an undated program its flags and no dates', async () => {
    const undated = await program('Active', [version('1', '', CURRENT)]);
    expect(undated).toMatchObject({ status: 'current', dispenser_certification: false });
    expect(undated).not.toHaveProperty('version_date');
    expect(undated).not.toHaveProperty('approval_date');
  });

  it('drops a requirement the newest version removed, and leaves out one it left blank', async () => {
    const record = await program('Active', [
      version('1', DAY, {
        ...CURRENT,
        Prescriber_Certification_Flag: '1',
        Dispenser_Certification_Flag: '1',
      }),
      version('2', '03/01/2021', {
        ...CURRENT,
        Dispenser_Certification_Flag: '1',
        Patient_Enrollment_Flag: '',
      }),
    ]);
    expect(record).toMatchObject({
      status: 'current',
      approval_date: '2020-01-01',
      version_date: '2021-03-01',
      prescriber_certification: false,
      dispenser_certification: true,
    });
    expect(record).not.toHaveProperty('patient_enrollment');
  });

  it('agrees with FDA on the programs of the cut', async () => {
    stubFileSite(remsSite());
    const { results } = await query();
    expect(Object.fromEntries(results.map((r) => [r.rems_name, r.status]))).toEqual({
      Abstral: 'moved to shared system',
      Adasuve: 'current',
      'Alvimopan Shared System REMS': 'current',
      Clozapine: 'released',
      // Its version 1512 has no date and no flag.
      Entereg: 'moved to shared system',
      Lenalidomide: 'current',
      'Opioid Analgesic REMS': 'current',
      Prolia: 'current',
      Revlimid: 'moved to shared system',
      Versacloz: 'moved to shared system',
      Zinbryta: 'inactive',
    });
  });
});

describe('contents the REMS reader refuses', () => {
  const sample = [programRow({ REMSID: '9001' })];
  const flagged = (flags: Record<string, string>) => [
    versionRow({ REMSID: '9001', VersionID: '1', Version_Date: '01/01/2020', ...flags }),
  ];
  const numbered = (cells: Record<string, string>) => [
    productRow({
      REMSID: '9001',
      Application_Type: 'NDA',
      Application_Number: '`021880',
      ...cells,
    }),
  ];

  it.each<[string, Added, string, string]>([
    [
      'a status flag in other words',
      { programs: sample, versions: flagged({ Released_Flag: 'N' }) },
      'the REMS version file',
      'Released_Flag holds "N", which is neither yes nor no',
    ],
    [
      'a requirement in other words',
      { programs: sample, versions: flagged({ Patient_Enrollment_Flag: 'maybe' }) },
      'the REMS version file',
      'Patient_Enrollment_Flag holds "maybe", which is neither yes nor no',
    ],
    [
      'an activity flag in other words',
      { programs: [programRow({ REMSID: '9001', Inactive_Flag: 'Retired' })] },
      'the REMS program file',
      'Inactive_Flag holds "Retired", which is neither Active nor Inactive',
    ],
    [
      'a version of a program not listed',
      { versions: flagged({ Current_Approved_Flag: '1' }) },
      'the REMS version file',
      'it has rows for REMS 9001, which the REMS program file does not list',
    ],
    [
      'a product of a program not listed',
      { products: [productRow({ REMSID: '9001', Established_Name: 'x' })] },
      'the REMS product file',
      'it has rows for REMS 9001, which the REMS program file does not list',
    ],
    // Listed in file order, the older version would come last.
    [
      'two versions of one day, one not numbered',
      {
        programs: sample,
        versions: [
          ...flagged({ VersionID: 'v2', Released_Flag: '1' }),
          ...flagged({ Current_Approved_Flag: '1' }),
        ],
      },
      'the REMS version file',
      'VersionID holds "v2", which is not a number',
    ],
    [
      'two versions of one day, one with no number',
      {
        programs: sample,
        versions: [...flagged({ Current_Approved_Flag: '1' }), ...flagged({ VersionID: '' })],
      },
      'the REMS version file',
      'VersionID holds "", which is not a number',
    ],
    // As the Orange Book writes it, which would turn NDA021880 into N021880.
    [
      'an application type in other letters',
      { programs: sample, products: numbered({ Application_Type: 'N' }) },
      'the REMS product file',
      'Application_Type holds "N", which is not NDA, ANDA, or BLA',
    ],
    [
      'an application number with its type',
      { programs: sample, products: numbered({ Application_Number: 'NDA021880' }) },
      'the REMS product file',
      'Application_Number holds "NDA021880", which is not a number',
    ],
  ])('fails on %s', async (_what, added, file, problem) => {
    stubFileSite(remsSite(added));
    await expect(query()).rejects.toMatchObject({
      message: `Could not read ${file} from www.accessdata.fda.gov: ${problem}.`,
      data: { reason: 'upstream_error', file },
    });
  });

  // Read as undated, the newest version of Clozapine would give way to one of 2023, which still requires certified pharmacies.
  it.each([
    '13-Jun-25',
    '06/13/25',
    '06/13/2025 00:00',
    '2025-06-13T00:00:00',
    '13/06/2025',
    '02/30/2025',
    '0000-00-00',
    'June 2025',
    '45821',
    'TBD',
  ])('fails on a version date of %s, on the newest version or an older one', async (written) => {
    for (const date of ['06/13/2025', '09/15/2015']) {
      const dated = `"Clozapine","${date === '06/13/2025' ? '1204' : '840'}","${date}"`;
      const response = await (remsSite()[REMS_URLS.versions] as () => Response)();
      const body = (await response.text()).replace(dated, dated.replace(date, written));
      expect(body).toContain(`"${written}"`);
      stubFileSite(remsSite({}, { versions: csv(body) }));
      await expect(query()).rejects.toMatchObject({
        message: `Could not read the REMS version file from www.accessdata.fda.gov: Version_Date holds "${written}", which is not a date.`,
        data: { reason: 'upstream_error', file: 'the REMS version file' },
      });
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['programs', 'the REMS program file', 'csvAllRems'],
    ['versions', 'the REMS version file', 'csvModification'],
    ['products', 'the REMS product file', 'csvRemsProduct'],
  ])('names the file of %s when it alone is refused', async (key, file, event) => {
    stubFileSite(remsSite({}, { [key]: refused }));
    await expect(query()).rejects.toMatchObject({
      message: `Could not read ${file} from www.accessdata.fda.gov: the site refused the request with a redirect (HTTP 302).`,
      data: { reason: 'upstream_error', recovery: { hint: expect.stringContaining(event) } },
    });
  });

  it('fails a version file with no date to cover', async () => {
    const undated = versionFile([versionRow({ REMSID: '2', VersionID: '1' })]);
    stubFileSite(remsSite({}, { versions: csv(undated) }));
    await expect(query()).rejects.toMatchObject({
      message:
        'Could not read the REMS version file from www.accessdata.fda.gov: no version has a date.',
      data: { reason: 'upstream_error' },
    });
  });
});

describe('a search of the REMS programs', () => {
  it.each([
    ['a drug by its generic name', 'products.established_name:"clozapine"', ['351', '64']],
    [
      'the program in force for a drug that moved',
      'products.trade_name:revlimid AND status:current',
      ['410'],
    ],
    ['programs that moved', 'status:moved', ['282', '15', '46', '64']],
    [
      'programs in force with certified pharmacies',
      'status:current AND dispenser_certification:TRUE',
      ['2', '397', '410'],
    ],
    ['a number that lost a zero', 'products.application_number:"NDA021775"', ['397', '15']],
    ['a number in one program', 'products.application_number:"NDA005010"', ['17']],
    ['a phrase of the goals', 'goals:"severe hypocalcemia"', ['43']],
    ['no markup', 'goals:li', []],
    ['programs with no product', '_missing_:products', ['282']],
    [
      'a set ID in capitals',
      'products.label_set_id:"5F0C6F5F-B906-4C8F-8580-3939A476A1C1"',
      ['351'],
    ],
  ])('finds %s', async (_what, search, expected) => {
    stubFileSite(remsSite());
    expect(await matches({ search })).toEqual(expected);
  });

  it('sorts by the newest version, a program with none last', async () => {
    stubFileSite(remsSite({ programs: [programRow({ REMSID: '9001' })] }));
    const sorted = await matches({ sort: 'version_date:desc' });
    expect(sorted.slice(0, 3)).toEqual(['17', '2', '410']);
    expect(sorted.at(-1)).toBe('9001');
  });

  // "Active" is FDA's own word for a program in force, in a column this dataset does not carry.
  it.each([
    ['status:active', 'No record has "active" in status. '],
    ['status:(active OR current)', 'No record has "active" in status. '],
    ['NOT status:ended', 'No record has "ended" in status. '],
    ['status.exact:moved', 'No record has "moved" in status. '],
    ['products.application_type:generic', 'No record has "generic" in products.application_type. '],
  ])('names the values of a field with a few to a caller who asks %s', async (search, opening) => {
    stubFileSite(remsSite());
    const error = await query({ search }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ data: { reason: 'query_error' } });
    expect((error as Error).message).toMatch(new RegExp(`^${RegExp.escape(opening)}Its values: "`));
  });

  it.each(['1', 'yes'])('names true and false to a caller who asks for %s', async (value) => {
    stubFileSite(remsSite());
    await expect(query({ search: `dispenser_certification:${value}` })).rejects.toMatchObject({
      message: `dispenser_certification is true or false, and the search has "${value}".`,
      data: { reason: 'query_error' },
    });
  });
});
