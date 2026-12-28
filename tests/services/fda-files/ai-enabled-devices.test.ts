/**
 * @fileoverview The reader of FDA's list of AI-enabled devices, over rows cut from
 * the real file: what each cell becomes, what the list says it covers, and how a
 * search reaches a name with a dot, an accent, or a repaired trademark sign.
 * @module tests/services/fda-files/ai-enabled-devices.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_FIELD_CATALOG } from '@/mcp-server/tools/field-catalog-files.js';
import { OpenFdaService } from '@/services/openfda/openfda-service.js';
import { AI_DEVICE_CSV, AI_DEVICE_URL, aiDeviceCsv } from '../../fixtures/ai-enabled-devices.js';
import { csv, stubFileSite } from '../../helpers/fda-files.js';

const serve = (body: string) => stubFileSite({ [AI_DEVICE_URL]: csv(body) });

const query = (params: { search?: string; sort?: string; limit?: number } = {}) =>
  new OpenFdaService({ baseUrl: 'https://api.fda.gov' }).query<Record<string, string>>(
    'device/ai-enabled',
    { limit: 100, ...params },
    createMockContext(),
  );

const matches = async (search: string) =>
  (await query({ search })).results.map((record) => record.submission_number);

beforeEach(() => {
  serve(AI_DEVICE_CSV);
});
afterEach(() => vi.unstubAllGlobals());

describe('the records of the AI-enabled device list', () => {
  it('holds one record per row in file order, under the cataloged fields', async () => {
    const { meta, results } = await query();
    expect(meta.total).toBe(16);
    expect(results[0]).toEqual({
      submission_number: 'K254302',
      decision_date: '2026-09-30',
      device_name: 'ECG Analysis Software (AiTiALVSD)',
      company: 'Medical AI Co., Ltd.',
      panel: 'Cardiovascular',
      product_code: 'QYE',
    });
    const cataloged = FILE_FIELD_CATALOG['device/ai-enabled'].flatMap(({ fields }) =>
      fields.map(({ path }) => path),
    );
    expect(Object.keys(results[0] ?? {}).sort()).toEqual(cataloged.sort());
  });

  it.each([
    ['K261729', { device_name: 'EnSite™ X EP System' }],
    ['K233253', { device_name: 'eCARTv5 Clinical Deterioration Suite (“eCART”)' }],
    ['K223552', { device_name: expect.stringMatching(/^Brainlab Elements – Trajectory/) }],
    ['DEN230027', { company: 'Ankon Technologies co., ltd' }],
    ['K253270', { device_name: 'Contour ProtégéAI+' }],
    ['K173839', { panel: 'Clinical Toxcicology' }],
  ])('reads the punctuation and whitespace of %s', async (submission, expected) => {
    const { results } = await query({ search: `submission_number:${submission}` });
    expect(results).toEqual([expect.objectContaining(expected)]);
  });

  it('returns no control character', async () => {
    const { results } = await query();
    const values = results.flatMap((record) => Object.values(record));
    expect(values.filter((value) => /\p{Cc}/u.test(value))).toEqual([]);
  });

  it('covers decisions through the newest date, wherever its row stands', async () => {
    serve(
      aiDeviceCsv([
        '01/05/2026,K000001,One,Maker,Radiology,QIH',
        '11/30/2026,K000002,Two,Maker,Radiology,QIH',
        'Pending,K000003,Three,Maker,Radiology,QIH',
        ',K000004,Four,Maker,Radiology,QIH',
      ]),
    );
    const { meta, results } = await query();
    expect(meta.lastUpdated).toBe('2026-11-30');
    expect(results.map((record) => record.decision_date)).toEqual([
      '2026-01-05',
      '2026-11-30',
      'Pending',
      undefined,
    ]);
  });

  it('fails a file whose rows hold no date to cover', async () => {
    serve(aiDeviceCsv(['Pending,K000003,Three,Maker,Radiology,QIH']));
    await expect(query()).rejects.toMatchObject({
      message:
        'Could not read the list of AI-enabled devices from www.fda.gov: no record has a decision date.',
      data: { reason: 'upstream_error', host: 'www.fda.gov' },
    });
  });
});

describe('a search of the AI-enabled device list', () => {
  it.each([
    [
      'the example of the tool',
      'panel:"Cardiovascular" AND decision_date:[20260101 TO 20261231]',
      ['K254302', 'K261729', 'DEN250057'],
    ],
    ['a word of a dotted name', 'company:viz', ['K250354', 'DEN170073']],
    ['a whole dotted name', 'company:"Viz.ai"', ['K250354']],
    ['a dotted device name', 'device_name:syngo', ['K260055']],
    ['a name without its accents', 'device_name:"Contour ProtegeAI"', ['K253270']],
    ['a name without its trademark sign', 'device_name:"EnSite X"', ['K261729']],
    ['a PMA number with its supplement', 'submission_number:P130020/S005', ['P130020/S005']],
    ['a PMA number alone', 'submission_number:P130020', ['P130020/S005']],
    ['a kind of number', 'submission_number:DEN*', ['DEN250057', 'DEN230027', 'DEN170073']],
    ['a device listed twice', 'device_name.exact:"briefcase"', ['K230020', 'K222692']],
    ['a panel as FDA misspells it', 'panel:"Clinical Toxcicology"', ['K173839']],
  ])('finds %s', async (_what, search, expected) => {
    expect(await matches(search)).toEqual(expected);
  });

  it('names the panels when asked for one in the 510(k) spelling', async () => {
    await expect(query({ search: 'panel:"General, Plastic Surgery"' })).rejects.toMatchObject({
      message: expect.stringMatching(
        /^No record has "General, Plastic Surgery" in panel\. Its values: .*"Radiology"/,
      ),
      data: { reason: 'query_error' },
    });
  });

  it('names its own fields when asked for one of the 510(k) fields', async () => {
    await expect(query({ search: 'applicant:siemens' })).rejects.toMatchObject({
      message:
        'device/ai-enabled has no field "applicant" to search. Its fields: submission_number, decision_date, device_name, company, panel, product_code.',
      data: { reason: 'query_error' },
    });
  });
});
