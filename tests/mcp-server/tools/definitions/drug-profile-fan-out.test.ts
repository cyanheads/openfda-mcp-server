/**
 * @fileoverview Which name `openfda_drug_profile` searches recalls and shortages under (#193):
 * the key `resolveFanOut` settles from a label and the picked Drugs@FDA application, the typed
 * brand the recall search adds, and what the notices and an empty section then say.
 * Names, applications, and recall texts are as api.fda.gov held them on 2026-12-28, trimmed.
 * @module tests/mcp-server/tools/definitions/drug-profile-fan-out
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openfda/openfda-service.js', () => ({
  getOpenFdaService: vi.fn(),
}));

import { drugProfileTool } from '@/mcp-server/tools/definitions/drug-profile.tool.js';
import {
  EMPTY_IDENTITY,
  identityFromLabel,
  readDrugName,
  resolveFanOut,
} from '@/mcp-server/tools/drug-profile-identity.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import { textOfResult } from '../../../helpers/content.js';

type Rec = Record<string, unknown>;

/** A Drugs@FDA application whose products carry these brands, each with these ingredients. */
const application = (number: string, brands: string[], ...ingredients: string[]): Rec => ({
  application_number: number,
  products: brands.map((brand_name) => ({
    brand_name,
    marketing_status: 'Prescription',
    reference_drug: 'Yes',
    active_ingredients: ingredients.map((name) => ({ name })),
  })),
});

/** An original packager's label; `substances` is its `openfda.substance_name`. */
const label = (
  brand: string,
  generic: string | null,
  number: string,
  substances?: string[],
): Rec => ({
  set_id: `set-${brand}`,
  openfda: {
    brand_name: [brand],
    ...(generic !== null && { generic_name: [generic] }),
    application_number: [number],
    is_original_packager: [true],
    ...(substances && { substance_name: substances }),
  },
});

const OZEMPIC = application('NDA209637', ['OZEMPIC'], 'SEMAGLUTIDE');
const OZEMPIC_LABEL = label('OZEMPIC', 'ORAL SEMAGLUTIDE', 'NDA213051', ['SEMAGLUTIDE']);
const TORADOL = application('NDA019645', ['TORADOL'], 'KETOROLAC TROMETHAMINE');
const ACCUPRIL = application('NDA019885', ['ACCUPRIL'], 'QUINAPRIL HYDROCHLORIDE');
const LIPITOR = application('NDA020702', ['LIPITOR'], 'ATORVASTATIN CALCIUM');
const LIPITOR_LABEL = label('Lipitor', 'ATORVASTATIN CALCIUM', 'NDA020702');
const MS_CONTIN = application('NDA019516', ['MS CONTIN'], 'MORPHINE SULFATE');
const MS_CONTIN_LABEL = label('MS Contin', 'MORPHINE SULFATE', 'NDA019516');

describe('resolveFanOut', () => {
  const fanOut = (drug: string, shown: Rec | undefined, applications: Rec[]) =>
    resolveFanOut(
      readDrugName(drug),
      shown,
      shown ? identityFromLabel(shown) : EMPTY_IDENTITY,
      applications,
    );

  it.each<[drug: string, shown: Rec | undefined, applications: Rec[], key: string, why: string]>([
    ['Ozempic', OZEMPIC_LABEL, [OZEMPIC], 'SEMAGLUTIDE', 'a route'],
    [
      'Spiriva Respimat',
      label('Spiriva Respimat', 'TIOTROPIUM BROMIDE INHALATION SPRAY', 'NDA021936'),
      [application('NDA021936', ['SPIRIVA RESPIMAT'], 'TIOTROPIUM BROMIDE')],
      'TIOTROPIUM BROMIDE',
      'a dosage form',
    ],
    [
      'Astagraf XL',
      label('ASTAGRAF XL', 'TACROLIMUS EXTENDED-RELEASE CAPSULES', 'NDA204096'),
      [application('NDA204096', ['ASTAGRAF XL'], 'TACROLIMUS')],
      'TACROLIMUS',
      'a hyphenated form',
    ],
    [
      'Zithromax',
      label('Zithromax', 'AZITHROMYCIN DIHYDRATE', 'NDA050711', ['AZITHROMYCIN DIHYDRATE']),
      [application('NDA050670', ['ZITHROMAX'], 'AZITHROMYCIN')],
      'AZITHROMYCIN',
      'a hydrate the ingredient list leaves out',
    ],
    // A comma or slash the label's one substance shows to set off a form or a strength.
    [
      'Gvoke Kit',
      label('Gvoke Kit', 'GLUCAGON INJECTION, SOLUTION', 'NDA212097', ['GLUCAGON']),
      [application('NDA212097', ['GVOKE KIT', 'GVOKE HYPOPEN'], 'GLUCAGON')],
      'GLUCAGON',
      'a comma inside the form',
    ],
    [
      'Furoscix',
      label('FUROSCIX', 'FUROSEMIDE INJECTION 80 MG/ 10 ML', 'NDA209988', ['FUROSEMIDE']),
      [application('NDA209988', ['FUROSCIX'], 'FUROSEMIDE')],
      'FUROSEMIDE',
      'a slash inside the strength',
    ],
    // No current label: the brand names the application, and the application the ingredient.
    ['Toradol', undefined, [TORADOL], 'KETOROLAC TROMETHAMINE', 'no label'],
    ['toradol®', undefined, [TORADOL], 'KETOROLAC TROMETHAMINE', 'a mark openFDA refuses'],
    [
      'Dextrose 40% in plastic container',
      undefined,
      [application('NDA018561', ['DEXTROSE 40% IN PLASTIC CONTAINER'], 'DEXTROSE')],
      'DEXTROSE',
      'a brand that words its container',
    ],
    [
      'Accupril',
      label('Accupril', null, 'NDA019885'),
      [ACCUPRIL],
      'QUINAPRIL HYDROCHLORIDE',
      'a label with no generic name',
    ],
  ])('keys %j on the application’s ingredient', (drug, shown, applications, key, _why) => {
    expect(fanOut(drug, shown, applications)).toMatchObject({ key, isCombination: false });
  });

  it.each<[drug: string, shown: Rec | undefined, applications: Rec[], key: string, why: string]>([
    // The typed name comes first, whether the label or only the application shows it is one.
    ['semaglutide', OZEMPIC_LABEL, [OZEMPIC], 'semaglutide', 'a typed ingredient'],
    [
      'tacrolimus extended-release',
      label('ASTAGRAF XL', 'TACROLIMUS EXTENDED-RELEASE CAPSULES', 'NDA204096'),
      [application('NDA204096', ['ASTAGRAF XL'], 'TACROLIMUS')],
      'tacrolimus extended-release',
      'words of the generic beyond the ingredient',
    ],
    [
      'kanamycin',
      undefined,
      [application('ANDA062324', ['KANAMYCIN'], 'KANAMYCIN SULFATE')],
      'kanamycin',
      'a typed ingredient that is also a whole brand name',
    ],
    // The generic stays when the ingredient is not in it, or when it names more than one.
    ['Lipitor', LIPITOR_LABEL, [LIPITOR], 'ATORVASTATIN CALCIUM', 'the same name'],
    [
      'Lantus',
      label('Lantus', 'INSULIN GLARGINE', 'BLA021081'),
      [application('BLA021081', ['LANTUS'], 'INSULIN GLARGINE RECOMBINANT')],
      'INSULIN GLARGINE',
      'a longer ingredient name',
    ],
    [
      'Versed',
      label('Versed', 'ZINC OXIDE', 'M016'),
      [application('NDA018654', ['VERSED'], 'MIDAZOLAM HYDROCHLORIDE')],
      'ZINC OXIDE',
      "another drug's application",
    ],
    [
      'Extraneal',
      label('EXTRANEAL', 'ICODEXTRIN, SODIUM CHLORIDE, SODIUM LACTATE', 'NDA021321', [
        'ICODEXTRIN',
        'SODIUM CHLORIDE',
        'SODIUM LACTATE',
      ]),
      [application('NDA021321', ['EXTRANEAL'], 'ICODEXTRIN')],
      'ICODEXTRIN, SODIUM CHLORIDE, SODIUM LACTATE',
      'several substances, though the application lists one',
    ],
    [
      'Scarzen',
      label('Scarzen', 'TRIAMCINOLONE ACETONIDE, DIMETHICONE', 'ANDA088042'),
      [application('ANDA088042', ['SCARZEN'], 'TRIAMCINOLONE ACETONIDE')],
      'TRIAMCINOLONE ACETONIDE, DIMETHICONE',
      'a comma no substance list explains',
    ],
    [
      'Marcaine Spinal',
      label('Marcaine Spinal', 'BUPIVACAINE HYDROCHLORIDE IN DEXTROSE', 'NDA018692', [
        'BUPIVACAINE HYDROCHLORIDE',
      ]),
      [application('NDA018692', ['MARCAINE SPINAL'], 'BUPIVACAINE HYDROCHLORIDE')],
      'BUPIVACAINE HYDROCHLORIDE IN DEXTROSE',
      'a drug and its diluent',
    ],
    [
      'Suboxone',
      label('Suboxone', 'BUPRENORPHINE AND NALOXONE', 'NDA022410'),
      [application('NDA022410', ['SUBOXONE'], 'BUPRENORPHINE', 'NALOXONE')],
      'BUPRENORPHINE AND NALOXONE',
      'a combination',
    ],
    [
      'Dilantin',
      label('DILANTIN', 'EXTENDED PHENYTOIN SODIUM', 'NDA084349'),
      [
        {
          application_number: 'NDA084349',
          products: [
            { brand_name: 'DILANTIN', active_ingredients: [{ name: 'PHENYTOIN SODIUM' }] },
            { brand_name: 'DILANTIN', active_ingredients: [{ name: 'PHENYTOIN' }] },
          ],
        },
      ],
      'EXTENDED PHENYTOIN SODIUM',
      'products with different ingredients',
    ],
    // With no generic, only a whole brand name names the application.
    ['Toradol IM', undefined, [TORADOL], 'Toradol IM', 'more than the brand'],
    ['MS', undefined, [MS_CONTIN], 'MS', 'only the opening of the brand'],
    [
      'Caduet',
      undefined,
      [application('NDA021540', ['CADUET'], 'AMLODIPINE BESYLATE', 'ATORVASTATIN CALCIUM')],
      'Caduet',
      'a combination with no label',
    ],
    // One entry can hold several ingredients, or a name no recall words that way round.
    [
      'Dapagliflozin and Metformin',
      undefined,
      [application('ANDA218091', ['DAPAGLIFLOZIN AND METFORMIN'], 'DAPAGLIFLOZIN || METFORMIN')],
      'Dapagliflozin and Metformin',
      'two ingredients in one entry',
    ],
    [
      'A.P.L.',
      undefined,
      [application('NDA017055', ['A.P.L.'], 'GONADOTROPIN, CHORIONIC')],
      'A.P.L.',
      'an inverted name',
    ],
    // The application search succeeded but found nothing.
    ['Ozempic', OZEMPIC_LABEL, [], 'SEMAGLUTIDE', 'a label with one substance'],
    ['Toradol', undefined, [], 'Toradol', 'no application, no label'],
    // Found only inside a longer brand: another drug's label, whatever the application lists.
    [
      'Contin',
      MS_CONTIN_LABEL,
      [MS_CONTIN, application('NDA018999', ['THEO CONTIN'], 'THEOPHYLLINE')],
      'Contin',
      'inside brands of two drugs',
    ],
  ])('keeps the key of %j', (drug, shown, applications, key, _why) => {
    expect(fanOut(drug, shown, applications).key).toBe(key);
  });

  it('calls a key taken from the application one ingredient, whatever the brand joins', () => {
    const { isCombination, key } = fanOut('Dobutamine Hydrochloride in Dextrose 5%', undefined, [
      application(
        'NDA020255',
        ['DOBUTAMINE HYDROCHLORIDE IN DEXTROSE 5%'],
        'DOBUTAMINE HYDROCHLORIDE',
      ),
    ]);
    expect({ isCombination, key }).toEqual({
      isCombination: false,
      key: 'DOBUTAMINE HYDROCHLORIDE',
    });
  });

  it('ranks the applications as before, so the ingredient never changes which is picked', () => {
    // Ranked under SEMAGLUTIDE instead, NDA000002 would open with the key and come first.
    const first = application('NDA000001', ['OZEMPIC'], 'ORAL SEMAGLUTIDE');
    const second = application('NDA000002', ['OZEMPIC'], 'SEMAGLUTIDE');
    expect(fanOut('Ozempic', OZEMPIC_LABEL, [second, first]).picked?.number).toBe('NDA000001');
  });

  it.each<
    [drug: string, shown: Rec | undefined, applications: Rec[], searches: boolean, why: string]
  >([
    ['Lipitor', LIPITOR_LABEL, [], true, "the label's brand"],
    ['LIPITOR®', LIPITOR_LABEL, [], true, 'its case and mark aside'],
    ['Toradol', undefined, [TORADOL], true, "the application's brand"],
    [
      'Caduet',
      label('Caduet', 'AMLODIPINE BESYLATE AND ATORVASTATIN CALCIUM', 'NDA021540'),
      [],
      true,
      'a combination brand',
    ],
    [
      'MUSE',
      label('Melon Muse', 'ALCOHOL', 'M003'),
      [application('NDA020700', ['MUSE'], 'ALPROSTADIL')],
      true,
      "the application's brand beside another drug's label",
    ],
    ['MS', MS_CONTIN_LABEL, [MS_CONTIN], false, 'only the opening of a brand'],
    ['Contin', MS_CONTIN_LABEL, [MS_CONTIN], false, 'only inside a brand'],
    ['atorvastatin', LIPITOR_LABEL, [LIPITOR], false, 'an ingredient'],
    ['Toradol', undefined, [], false, 'the key itself'],
    ['lipitor', label('LIPITOR', null, 'NDA020702'), [], false, 'the key in another case'],
    [
      'Mannitol 20%',
      undefined,
      [application('NDA013684', ['MANNITOL 20%'], 'MANNITOL')],
      false,
      'a brand every match of the key already covers',
    ],
  ])('searches recalls for the brand typed as %j: %#', (drug, shown, applications, searches) => {
    expect(fanOut(drug, shown, applications).searchesBrand).toBe(searches);
  });
});

describe('openfda_drug_profile recall and shortage searches', () => {
  const mockQuery = vi.fn();
  beforeEach(() => {
    mockQuery.mockReset();
    vi.mocked(getOpenFdaService).mockReturnValue({ query: mockQuery } as never);
  });

  const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const CLAUSE = /([\w.]+):"((?:[^"\\]|\\.)*)"/g;
  const page = (results: Rec[], limit = results.length) => ({
    meta: { total: results.length, skip: 0, limit, lastUpdated: '2026-12-28' },
    results: results.slice(0, limit),
  });

  /** The records an `OR` of `field:"phrase"` clauses matches, as openFDA matches a phrase. */
  const matching = (records: Rec[], search: string) => {
    expect(search.replace(CLAUSE, '')).toMatch(/^(?: OR )*$/);
    const clauses = [...search.matchAll(CLAUSE)];
    return records.filter((record) =>
      clauses.some(([, field, phrase]) => {
        const block = field?.startsWith('openfda.') ? (record.openfda as Rec | undefined) : record;
        const value = block?.[field?.replace('openfda.', '') ?? ''];
        return [value]
          .flat()
          .some((text) =>
            ` ${words(String(text ?? '')).join(' ')} `.includes(
              ` ${words(phrase ?? '').join(' ')} `,
            ),
          );
      }),
    );
  };

  interface Upstream {
    /** Drugs@FDA matches of the typed name, or the failure of that search. */
    applications?: Rec[] | Error;
    labels?: Rec[];
    recalls?: Rec[];
    shortages?: Rec[];
  }

  const profile = async (drug: string, upstream: Upstream) => {
    mockQuery.mockImplementation(
      async (endpoint: string, params: { search: string; limit?: number }) => {
        const { limit, search } = params;
        if (endpoint === 'drug/enforcement') {
          return page(matching(upstream.recalls ?? [], search), limit);
        }
        if (endpoint === 'drug/shortages') {
          return page(matching(upstream.shortages ?? [], search), limit);
        }
        if (endpoint === 'drug/label') {
          return page(search.startsWith('openfda.application') ? [] : (upstream.labels ?? []));
        }
        if (endpoint === 'drug/drugsfda' && search.includes('application_number:NDA*')) {
          if (upstream.applications instanceof Error) throw upstream.applications;
          return page(upstream.applications ?? []);
        }
        return page([]);
      },
    );
    const result = await runToolContract(drugProfileTool, { drug });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      degraded: { section: string }[];
      meta: { fanOutKey: string; shortageKey?: string };
      approval: { applicationNumber: string } | null;
      notice?: string;
      recalls: { recall_number: string | null }[];
      recalls_total: number | null;
      shortage: { generic_name: string; namesInput: boolean; total: number } | null;
    };
    const searchOf = (endpoint: string) =>
      mockQuery.mock.calls.find(([name]) => name === endpoint)?.[1].search as string;
    const text = textOfResult(result);
    if (structured.notice) expect(text).toContain(structured.notice);
    return {
      ...structured,
      numbers: structured.recalls.map((recall) => recall.recall_number),
      recallSearch: searchOf('drug/enforcement'),
      shortageSearch: searchOf('drug/shortages'),
      text,
    };
  };

  const recall = (recall_number: string, product_description: string): Rec => ({
    recall_number,
    product_description,
  });
  const OZEMPIC_RECALL = recall(
    'D-0617-2021',
    'OZEMPIC (semaglutide) injection, 2 mg/1.5 mL (1.34 mg/mL) Prefilled pen, 1 pen, Sample.',
  );
  const COMPOUNDED = recall('D-0140-2027', 'SEMAGLUTIDE/L-CARNITINE 5/50MG/ML (1ML MDV)');
  const TORADOL_RECALL = recall('D-0461-2016', 'Toradol 60mg/mL Injection, Rx, Western Drug Inc.');
  const KETOROLAC_RECALL = recall('D-0001-2020', 'Ketorolac Tromethamine Injection, USP, 30 mg/mL');
  const ACCUPRIL_RECALL = recall('D-0873-2022', 'Accupril (Quinapril HCl Tablets) 20 mg');
  const QUINAPRIL_RECALL = recall('D-0002-2020', 'Quinapril Hydrochloride Tablets, 20 mg');
  const POINTER = 'for recalls naming it specifically, call openfda_search_recalls';

  const tums = label('Tums Antacid Chewy Bites', 'CALCIUM CARBONATE 750 MG', 'M001', [
    'CALCIUM CARBONATE',
  ]);

  it('keeps the full label generic for the fallback application search', async () => {
    const result = await profile('Tums Antacid Chewy Bites', { labels: [tums] });
    const approvals = mockQuery.mock.calls.filter(([endpoint]) => endpoint === 'drug/drugsfda');
    expect(approvals).toHaveLength(2);
    expect(approvals[1]?.[1].search).toBe(
      'openfda.generic_name:"CALCIUM CARBONATE 750 MG" OR products.active_ingredients.name:"CALCIUM CARBONATE 750 MG"',
    );
    expect(result.shortageSearch).toBe(
      'generic_name:"CALCIUM CARBONATE 750 MG" OR openfda.generic_name:"CALCIUM CARBONATE 750 MG"',
    );
  });

  it.each([
    ['Tums Antacid Chewy Bites®', tums, 'CALCIUM CARBONATE', 'CALCIUM CARBONATE 750 MG'],
    [
      'BAYER Aspirin Extra Strength Caplets',
      label('BAYER Aspirin Extra Strength Caplets', 'BAYER ASPIRIN EXTRA STRENGTH', 'M013', [
        'ASPIRIN',
      ]),
      'ASPIRIN',
      'BAYER ASPIRIN EXTRA STRENGTH',
    ],
    [
      'Cortizone 10 Bug Bite Relief',
      label('Cortizone 10 Bug Bite Relief', '1% HYDROCORTISONE', 'M017', ['HYDROCORTISONE']),
      'HYDROCORTISONE',
      '1% HYDROCORTISONE',
    ],
  ] as const)(
    'widens only recalls for %s after an empty application search',
    async (drug, shown, ingredient, generic) => {
      const result = await profile(drug, {
        labels: [shown],
        recalls: [recall('D-1', ingredient)],
        shortages: [{ generic_name: ingredient }],
      });
      expect(result.meta).toMatchObject({ fanOutKey: ingredient, shortageKey: generic });
      expect(result.numbers).toEqual(['D-1']);
      expect(result.shortage).toBeNull();
      expect(result.approval).toBeNull();
      expect(result.notice).toContain('other forms');
      expect(result.text).toContain(`shortage key: \`${generic}\``);
      expect(result.text).toContain(`nor \`${generic}\` in openfda.generic_name`);
    },
  );

  it.each([
    ['Inside', 'Product Inside', 'HYDROCORTISONE 1%', ['HYDROCORTISONE'], 'Inside'],
    ['Salt', 'Salt', 'LIDOCAINE PATCH', ['LIDOCAINE HCL'], 'LIDOCAINE PATCH'],
    ['Mix', 'Mix', 'A AND B', ['A'], 'A AND B'],
    ['Pair', 'Pair', 'A, B', ['A', 'B'], 'A, B'],
    ['A', 'Product', 'A HYDRATE', ['A HYDRATE'], 'A'],
  ] as const)('keeps the original key for %s', async (drug, brand, generic, substances, key) => {
    const result = await profile(drug, {
      labels: [label(brand, generic, 'M001', [...substances])],
    });
    expect(result.meta.fanOutKey).toBe(key);
    expect(result.meta.shortageKey).toBeUndefined();
  });

  it.each([
    ['Primatene Mist', 'EPINEPHRINE INHALATION', 'EPINEPHRINE'],
    ['Lidoderm', 'LIDOCAINE PATCH 5%', 'LIDOCAINE'],
  ])('keeps injection shortages off %s', async (drug, generic, ingredient) => {
    const result = await profile(drug, {
      labels: [label(drug, generic, 'NDA1')],
      applications: [application('NDA1', [drug], ingredient)],
      shortages: [{ generic_name: `${ingredient} Injection` }],
    });
    expect(result.shortage).toBeNull();
    expect(result.degraded).toEqual([]);
    expect(result.meta.shortageKey).toBe(generic);
    expect(result.text).toContain(`No drug/shortages record matches \`${generic}\``);
    expect(result.notice).toContain('other forms');
  });

  it('counts and describes shortages against the longer key even beyond the first page', async () => {
    const result = await profile('Tums Antacid Chewy Bites', {
      labels: [tums],
      shortages: [
        { generic_name: 'Calcium Carbonate Tablet' },
        ...Array.from({ length: 101 }, () => ({
          generic_name: 'Calcium Carbonate 750 MG and Vitamin D Tablet',
          dosage_form: 'Tablet',
          status: 'Current',
        })),
      ],
    });
    expect(result.shortage).toMatchObject({
      total: 101,
      statusCounts: [{ status: 'Current', count: 100 }],
      namesInput: false,
    });
    expect(result.notice).toContain(
      'None of the newest 100 matching shortage records is listed under `CALCIUM CARBONATE 750 MG` alone',
    );
    expect(result.text).toContain('the record above matched `CALCIUM CARBONATE 750 MG`');
  });

  const numbered = (brand_name: string, name: string, strength?: string) => ({
    brand_name,
    active_ingredients: [{ name, strength }],
  });
  const patches = {
    application_number: 'NDA019813',
    products: [
      numbered('DURAGESIC-37', 'FENTANYL', '37.5MCG/HR'),
      numbered('DURAGESIC-100', 'FENTANYL', '100MCG/HR **Federal Register determination'),
    ],
  };
  it.each(['Duragesic', 'Duragesic®', 'Duragesic 37', 'DURAGESIC-100'])(
    'recognizes the strengths of %s',
    async (drug) => {
      const result = await profile(drug, {
        applications: [patches],
        recalls: [
          recall('D-0245-2025', 'Fentanyl Transdermal System CII'),
          recall('D-2', 'Duragesic 37'),
        ],
        shortages: [{ generic_name: 'Fentanyl Citrate Injection' }],
      });
      expect(result.meta.fanOutKey).toBe('FENTANYL');
      expect(result.approval?.applicationNumber).toBe('NDA019813');
      expect(result.shortage).toBeNull();
      expect(result.meta.shortageKey).toBe(drug.replaceAll('®', ''));
      expect(result.numbers).toEqual(
        drug === 'DURAGESIC-100' ? ['D-0245-2025'] : ['D-0245-2025', 'D-2'],
      );
      expect(result.text).toContain('D-0245-2025');
      expect(result.notice).toContain('other forms');
    },
  );

  it.each([
    ['Sodium Fluoride F', 'SODIUM FLUORIDE F-18', 'SODIUM FLUORIDE F-18', '10-200mCi/ML'],
    ['Catapres-TTS', 'CATAPRES-TTS-1', 'CLONIDINE', '0.1MG/24HR'],
    ['Pack', 'PACK-28', 'ACTIVE', '1MG'],
    ['Unknown', 'UNKNOWN-100', 'ACTIVE', undefined],
    ['Other', 'OTHER-1', 'ACTIVE', '10MG'],
  ])('does not treat %s as a strength family', async (drug, brand, ingredient, strength) => {
    const result = await profile(drug, {
      applications: [{ products: [numbered(brand, ingredient, strength)] }],
    });
    expect(result.meta.fanOutKey).toBe(drug);
    expect(result.meta.shortageKey).toBeUndefined();
  });

  it("finds a brand's recalls by its ingredient, on both surfaces", async () => {
    const result = await profile('Ozempic', {
      labels: [OZEMPIC_LABEL],
      applications: [OZEMPIC],
      recalls: [COMPOUNDED, OZEMPIC_RECALL, KETOROLAC_RECALL],
      shortages: [{ generic_name: 'Semaglutide Injection', status: 'Resolved' }],
    });

    expect(result.meta.fanOutKey).toBe('SEMAGLUTIDE');
    expect(result.recallSearch).toBe(
      'openfda.generic_name:"SEMAGLUTIDE" OR product_description:"SEMAGLUTIDE" OR product_description:"Ozempic"',
    );
    // Keep the generic that selected this label even when a listed recall names the brand.
    expect(result.shortageSearch).toBe(
      'generic_name:"ORAL SEMAGLUTIDE" OR openfda.generic_name:"ORAL SEMAGLUTIDE"',
    );
    expect(result.recalls_total).toBe(2);
    expect(result.numbers).toEqual(['D-0140-2027', 'D-0617-2021']);
    expect(result.shortage).toBeNull();
    expect(result.notice).toContain('ORAL SEMAGLUTIDE');
    expect(result.notice ?? '').not.toContain('Recalls were searched');
    expect(result.text).toContain('fan-out key: `SEMAGLUTIDE`');
    expect(result.text).toContain('## Recalls (2 of 2)');
    expect(result.text).toContain('D-0617-2021');
  });

  it('finds the recalls and shortage of a brand with no current label', async () => {
    const result = await profile('Toradol', {
      applications: [TORADOL],
      recalls: [KETOROLAC_RECALL, TORADOL_RECALL],
      shortages: [{ generic_name: 'Ketorolac Tromethamine Injection', status: 'Current' }],
    });

    expect(result.meta.fanOutKey).toBe('KETOROLAC TROMETHAMINE');
    expect(result.numbers).toEqual(['D-0001-2020', 'D-0461-2016']);
    // The record matched the ingredient, and does not name the brand.
    expect(result.shortage).toMatchObject({
      generic_name: 'Ketorolac Tromethamine Injection',
      namesInput: false,
    });
    expect(result.text).toContain('No shortage record names `Toradol` itself');
  });

  it('keeps a recall that names only the brand', async () => {
    const result = await profile('Accupril', {
      applications: [ACCUPRIL],
      recalls: [ACCUPRIL_RECALL, QUINAPRIL_RECALL],
    });

    expect(result.meta.fanOutKey).toBe('QUINAPRIL HYDROCHLORIDE');
    expect(result.numbers).toEqual(['D-0873-2022', 'D-0002-2020']);
  });

  it('never searches recalls for a name that only opens a brand', async () => {
    const result = await profile('MS', {
      labels: [MS_CONTIN_LABEL],
      applications: [MS_CONTIN],
      // A Mississippi address.
      recalls: [recall('D-1083-2020', 'Rocuronium 10 mg/mL, PharMEDium, Cleveland, MS.')],
    });

    expect(result.recallSearch).toBe(
      'openfda.generic_name:"MORPHINE SULFATE" OR product_description:"MORPHINE SULFATE"',
    );
    expect(result.recalls_total).toBe(0);
  });

  it('escapes the brand it adds', async () => {
    const { recallSearch } = await profile('Odd "brand"\\', {
      labels: [label('Odd "brand"\\', 'ODDITY', 'NDA000001')],
    });
    expect(recallSearch).toBe(
      'openfda.generic_name:"ODDITY" OR product_description:"ODDITY" OR product_description:"Odd \\"brand\\"\\\\"',
    );
  });

  describe('when the approval search fails', () => {
    const failed = serviceUnavailable('openFDA upstream error', { reason: 'upstream_error' });

    it('keeps the generic a label resolved, and still searches the brand on it', async () => {
      const result = await profile('Ozempic', {
        labels: [OZEMPIC_LABEL],
        applications: failed,
        recalls: [OZEMPIC_RECALL, COMPOUNDED],
      });
      expect(result.meta.fanOutKey).toBe('ORAL SEMAGLUTIDE');
      expect(result.numbers).toEqual(['D-0617-2021']);
      expect(result.degraded.map((d) => d.section)).toEqual(['approval']);
    });

    it('keeps the typed name when no label resolved one', async () => {
      const result = await profile('Toradol', {
        applications: failed,
        recalls: [KETOROLAC_RECALL, TORADOL_RECALL],
      });
      expect(result.meta.fanOutKey).toBe('Toradol');
      expect(result.recallSearch).toBe(
        'openfda.generic_name:"Toradol" OR product_description:"Toradol"',
      );
      expect(result.numbers).toEqual(['D-0461-2016']);
    });
  });

  describe('the recall notice', () => {
    const lipitor = (recalls: Rec[]) =>
      profile('Lipitor', { labels: [LIPITOR_LABEL], applications: [LIPITOR], recalls });
    const generic = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        recall(`D-000${i}-2026`, 'Atorvastatin Calcium Tablets, 40 mg'),
      );

    it('says every match is listed and none names the brand', async () => {
      const { notice } = await lipitor(generic(5));
      expect(notice).toBe(
        'Recalls were searched under fan-out key `ATORVASTATIN CALCIUM` and brand `Lipitor`, and none of the listed products names `Lipitor`.',
      );
    });

    it('points to the rest when more match than are listed', async () => {
      const { notice, recalls_total } = await lipitor(generic(6));
      expect(recalls_total).toBe(6);
      expect(notice).toBe(
        'Recalls were searched under fan-out key `ATORVASTATIN CALCIUM` and brand `Lipitor`, and none of the listed products names `Lipitor`; for recalls naming it specifically, call openfda_search_recalls with category: "drug" and search `product_description:"Lipitor"`.',
      );
    });

    it('says nothing when a listed recall names the brand past the text shown', async () => {
      const { notice, recalls_total } = await lipitor([
        recall('D-0003-2026', `${'Assorted tablets, '.repeat(20)}Lipitor 40 mg`),
      ]);
      expect(recalls_total).toBe(1);
      expect(notice).toBeUndefined();
    });

    it('reads the brand by whole words, as the search does', async () => {
      const spaced = await profile('Tylenol-Codeine', {
        labels: [label('Tylenol-Codeine', 'ACETAMINOPHEN AND CODEINE PHOSPHATE', 'ANDA085055')],
        recalls: [recall('D-0004-2026', 'Tylenol Codeine No. 3 tablets')],
      });
      expect(spaced.recalls_total).toBe(1);
      expect(spaced.notice).toBeUndefined();

      const partOfWord = await profile('MS', {
        labels: [MS_CONTIN_LABEL],
        applications: [MS_CONTIN],
        recalls: [recall('D-0005-2026', 'Morphine Sulfate Injection, prefilled systems')],
      });
      expect(partOfWord.recalls_total).toBe(1);
      expect(partOfWord.notice).toContain(
        'Recalls were searched under fan-out key `MORPHINE SULFATE` and none of the listed products names `MS`;',
      );
      expect(partOfWord.notice).toContain(POINTER);
    });
  });

  it('says recalls took the brand too when another drug’s label is shown', async () => {
    const { notice, recallSearch } = await profile('MUSE', {
      labels: [label('Melon Muse', 'ALCOHOL', 'M003')],
      applications: [application('NDA020700', ['MUSE'], 'ALPROSTADIL')],
    });
    expect(recallSearch).toBe(
      'openfda.generic_name:"ALPROSTADIL" OR product_description:"ALPROSTADIL" OR product_description:"MUSE"',
    );
    expect(notice).toContain(
      'recalls and shortage were searched under `ALPROSTADIL`, recalls under `MUSE` too.',
    );
  });

  it('names everything an empty recall search covered', async () => {
    const { recalls_total, text } = await profile('Lipitor', {
      labels: [LIPITOR_LABEL],
      applications: [LIPITOR],
    });
    expect(recalls_total).toBe(0);
    expect(text).toContain(
      'No drug/enforcement report matches the fan-out key in openfda.generic_name or product_description, or the input in product_description when it is a whole brand name on the resolved record or picked application, or the base of a confirmed strength series.',
    );
  });
});
