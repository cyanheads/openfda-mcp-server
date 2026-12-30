import {
  forbidden,
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  timeout,
  unauthorized,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/openfda/openfda-service.js', () => ({
  getOpenFdaService: vi.fn(),
}));

import { drugProfileTool } from '@/mcp-server/tools/definitions/drug-profile.tool.js';
import { fanOutKeyFor, readDrugName } from '@/mcp-server/tools/drug-profile-identity.js';
import {
  isIngredientAlone,
  nameMatch,
  originalApproval,
  pickApplication,
  supplementAfterLabel,
} from '@/mcp-server/tools/drug-profile-sections.js';
import { findSearchDelimiterFault } from '@/mcp-server/tools/search-expression.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';
import { codeLiteralsIn, renderCommonMark } from '../../../helpers/commonmark.js';
import { textOf, textOfResult } from '../../../helpers/content.js';
import { linearTiming } from '../../../helpers/cpu-timing.js';

const mockQuery = vi.fn();

const meta = (over: Record<string, unknown> = {}) => ({
  total: 0,
  skip: 0,
  limit: 10,
  lastUpdated: '2026-01-01',
  ...over,
});

/**
 * A fully-populated upstream, keyed by endpoint + count expression. The
 * `drug/event` match total (2007) deliberately exceeds the sum of the `serious`
 * buckets (2000): seven reports carry no `serious` value, as real ones do.
 */
function fullUpstream(endpoint: string, params: { count?: string; limit?: number }) {
  if (endpoint === 'drug/label') {
    return {
      meta: meta({ total: 1 }),
      results: [
        {
          set_id: 'spl-abc-123',
          openfda: {
            brand_name: ['Glucophage', 'Glucophage XR'],
            generic_name: ['metformin hydrochloride'],
            product_ndc: ['0087-6060'],
            rxcui: ['860975'],
            spl_set_id: ['spl-abc-123'],
          },
          indications_and_usage: ['Adjunct to diet to improve glycemic control.'],
          warnings: ['Risk of lactic acidosis.'],
          dosage_and_administration: ['Start 500 mg twice daily.'],
        },
      ],
    };
  }
  if (endpoint === 'drug/event' && params.count?.startsWith('patient.reaction')) {
    return {
      meta: meta(),
      results: [
        { term: 'NAUSEA', count: 1200 },
        { term: 'DIARRHOEA', count: 900 },
      ],
    };
  }
  if (endpoint === 'drug/event' && params.count === 'serious') {
    return {
      meta: meta(),
      results: [
        { term: '1', count: 500 },
        { term: '2', count: 1500 },
      ],
    };
  }
  if (endpoint === 'drug/event' && params.count === undefined && params.limit === 0) {
    return { meta: meta({ total: 2007, limit: 0 }), results: [] };
  }
  if (endpoint === 'drug/enforcement') {
    return {
      meta: meta({ total: 1 }),
      results: [
        {
          classification: 'Class II',
          reason_for_recall: 'Failed dissolution specification.',
          recalling_firm: 'Acme Pharma',
          recall_initiation_date: '20240110',
          report_date: '20240115',
        },
      ],
    };
  }
  if (endpoint === 'drug/drugsfda') {
    return {
      meta: meta({ total: 1 }),
      results: [
        {
          application_number: 'NDA020357',
          sponsor_name: 'Bristol Myers Squibb',
          products: [{ marketing_status: 'Prescription' }],
          submissions: [{ submission_status: 'AP' }],
        },
      ],
    };
  }
  if (endpoint === 'drug/shortages') {
    return {
      meta: meta({ total: 1 }),
      results: [{ status: 'Current', availability: 'Limited supply through Q3.' }],
    };
  }
  return { meta: meta(), results: [] };
}

/*
 * #85 fixtures — records as api.fda.gov returned them on 2026-11-10, trimmed to
 * the fields the profile reads. Drugs@FDA rows are `[application_number,
 * sponsor_name, products]`, each product `[brand_name, marketing_status,
 * reference_drug, active ingredient names]`.
 */
type ProductRow = [brand: string, status: string, reference: string, ingredients: string[]];
type ApplicationRow = [applicationNumber: string, sponsor: string, products: ProductRow[]];

/** Drugs@FDA application records from compact rows. */
const applications = (rows: ApplicationRow[]) =>
  rows.map(([application_number, sponsor_name, products]) => ({
    application_number,
    sponsor_name,
    products: products.map(([brand_name, marketing_status, reference_drug, ingredients]) => ({
      brand_name,
      marketing_status,
      reference_drug,
      active_ingredients: ingredients.map((name) => ({ name })),
    })),
  }));

/** A drug/label record carrying the openfda fields identity reads. */
const labelRecord = (o: {
  set: string;
  generic: string;
  brand: string;
  manufacturer: string;
  ndc: string;
  application: string;
  original: boolean;
  /** `effective_time`, `YYYYMMDD`. */
  effective?: string;
}) => ({
  set_id: o.set,
  ...(o.effective && { effective_time: o.effective }),
  openfda: {
    generic_name: [o.generic],
    brand_name: [o.brand],
    manufacturer_name: [o.manufacturer],
    product_ndc: [o.ndc],
    application_number: [o.application],
    spl_set_id: [o.set],
    // openFDA sets the flag `[true]` on an original packager's label and omits it otherwise.
    ...(o.original ? { is_original_packager: [true] } : {}),
  },
  indications_and_usage: [`Indications from the ${o.manufacturer} label.`],
});

const LABELS = {
  westminsterMetformin: labelRecord({
    set: '07b4ee2a',
    generic: 'METFORMIN HYDROCHLORIDE',
    brand: 'METFORMIN HYDROCHLORIDE',
    manufacturer: 'Westminster Pharmaceuticals, LLC',
    ndc: '69367-412',
    application: 'ANDA203832',
    original: true,
  }),
  zituvimet: labelRecord({
    set: '0098dec4',
    generic: 'SITAGLIPTIN AND METFORMIN HYDROCHLORIDE',
    brand: 'ZITUVIMET',
    manufacturer: 'Zydus Lifesciences Limited',
    ndc: '70771-1859',
    application: 'NDA216743',
    original: true,
  }),
  asMedicationMetformin: labelRecord({
    set: '011de1a5',
    generic: 'METFORMIN HYDROCHLORIDE',
    brand: 'Metformin Hydrochloride',
    manufacturer: 'A-S Medication Solutions',
    ndc: '50090-7011',
    application: 'ANDA090564',
    original: false,
  }),
  idacio: labelRecord({
    set: '08dbaffe',
    generic: 'ADALIMUMAB-AACF',
    brand: 'IDACIO',
    manufacturer: 'Fresenius Kabi USA, LLC',
    ndc: '65219-558',
    application: 'BLA761255',
    original: true,
  }),
  cyltezo: labelRecord({
    set: '115ea79b',
    generic: 'ADALIMUMAB-ADBM',
    brand: 'Cyltezo',
    manufacturer: 'Boehringer Ingelheim Pharmaceuticals, Inc.',
    ndc: '0597-0370',
    application: 'BLA761058',
    original: true,
  }),
  humiraCordavis: labelRecord({
    set: '4977567e',
    generic: 'ADALIMUMAB',
    brand: 'Humira',
    manufacturer: 'Cordavis Limited',
    ndc: '83457-124',
    application: 'BLA125057',
    original: true,
  }),
  humiraAbbvie: labelRecord({
    set: '608d4f0d',
    generic: 'ADALIMUMAB',
    brand: 'Humira',
    manufacturer: 'AbbVie Inc.',
    ndc: '0074-0124',
    application: 'BLA125057',
    original: true,
  }),
  lipitorViatris: labelRecord({
    set: 'a60cc18b',
    generic: 'ATORVASTATIN CALCIUM',
    brand: 'Lipitor',
    manufacturer: 'Viatris Specialty LLC',
    ndc: '58151-155',
    application: 'NDA020702',
    original: true,
  }),
  apixabanIndoco: labelRecord({
    set: '095a08ac',
    generic: 'APIXABAN',
    brand: 'apixaban',
    manufacturer: 'Indoco Remedies Limited',
    ndc: '14445-149',
    application: 'ANDA209898',
    original: true,
  }),
  eliquisAphena: labelRecord({
    set: '1523ab32',
    generic: 'APIXABAN',
    brand: 'ELIQUIS',
    manufacturer: 'Aphena Pharma Solutions - Tennessee, LLC',
    ndc: '71610-811',
    application: 'NDA202155',
    original: false,
  }),
};

/** Drugs@FDA matches of the selection search per input, trimmed to the contenders. */
const APPLICATION_ROWS = {
  metformin: [
    [
      'NDA021202',
      'EMD SERONO INC',
      [['GLUCOPHAGE XR', 'Discontinued', 'Yes', ['METFORMIN HYDROCHLORIDE']]],
    ],
    [
      'NDA205879',
      'JANSSEN PHARMS',
      [['INVOKAMET XR', 'Prescription', 'Yes', ['CANAGLIFLOZIN', 'METFORMIN HYDROCHLORIDE']]],
    ],
    [
      'NDA021574',
      'ANDRX LABS LLC',
      [['FORTAMET', 'Discontinued', 'Yes', ['METFORMIN HYDROCHLORIDE']]],
    ],
    ['NDA021591', 'RANBAXY', [['RIOMET', 'Discontinued', 'Yes', ['METFORMIN HYDROCHLORIDE']]]],
    [
      'NDA020357',
      'EMD SERONO INC',
      [['GLUCOPHAGE', 'Discontinued', 'Yes', ['METFORMIN HYDROCHLORIDE']]],
    ],
    [
      'NDA022044',
      'MSD SUB MERCK',
      [['JANUMET', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN PHOSPHATE']]],
    ],
  ],
  adalimumab: [
    ['BLA761255', 'FRESENIUS KABI USA', [['IDACIO', 'Prescription', 'No', ['ADALIMUMAB-AACF']]]],
    ['BLA761299', 'ALVOTECH USA INC', [['SIMLANDI', 'Prescription', 'No', ['ADALIMUMAB-RYVK']]]],
    ['BLA125057', 'ABBVIE INC', [['HUMIRA', 'Prescription', 'No', ['ADALIMUMAB']]]],
    ['BLA761024', 'AMGEN INC', [['AMJEVITA', 'Prescription', 'No', ['ADALIMUMAB-ATTO']]]],
    ['BLA761071', 'SANDOZ INC', [['HYRIMOZ', 'Prescription', 'No', ['ADALIMUMAB-ADAZ']]]],
  ],
  humira: [['BLA125057', 'ABBVIE INC', [['HUMIRA', 'Prescription', 'No', ['ADALIMUMAB']]]]],
  atorvastatin: [
    [
      'NDA021540',
      'PHARMACIA',
      [['CADUET', 'Prescription', 'Yes', ['AMLODIPINE BESYLATE', 'ATORVASTATIN CALCIUM']]],
    ],
    [
      'NDA200153',
      'ORGANON',
      [['LIPTRUZET', 'Discontinued', 'Yes', ['ATORVASTATIN CALCIUM', 'EZETIMIBE']]],
    ],
    ['NDA213260', 'CMP DEV LLC', [['ATORVALIQ', 'Prescription', 'Yes', ['ATORVASTATIN CALCIUM']]]],
    ['NDA020702', 'UPJOHN', [['LIPITOR', 'Prescription', 'Yes', ['ATORVASTATIN CALCIUM']]]],
  ],
  lipitor: [
    ['NDA020702', 'UPJOHN', [['LIPITOR', 'Prescription', 'Yes', ['ATORVASTATIN CALCIUM']]]],
  ],
  apixaban: [
    ['NDA221024', 'AZURITY', [['ABANTA', 'None (Tentative Approval)', 'No', ['APIXABAN']]]],
    ['NDA202155', 'BRISTOL MYERS SQUIBB', [['ELIQUIS', 'Prescription', 'Yes', ['APIXABAN']]]],
    [
      'NDA220073',
      'BRISTOL',
      [
        ['ELIQUIS', 'Prescription', 'No', ['APIXABAN']],
        ['ELIQUIS SPRINKLE', 'Prescription', 'Yes', ['APIXABAN']],
      ],
    ],
    ['NDA220446', 'LUPIN', [['APIXABAN', 'Prescription', 'No', ['APIXABAN']]]],
  ],
  eliquis: [
    ['NDA202155', 'BRISTOL MYERS SQUIBB', [['ELIQUIS', 'Prescription', 'Yes', ['APIXABAN']]]],
    [
      'NDA220073',
      'BRISTOL',
      [
        ['ELIQUIS', 'Prescription', 'No', ['APIXABAN']],
        ['ELIQUIS SPRINKLE', 'Prescription', 'Yes', ['APIXABAN']],
      ],
    ],
  ],
  insulinGlargine: [
    ['BLA210605', 'MYLAN PHARMS INC', [['SEMGLEE', 'Prescription', 'No', ['INSULIN GLARGINE']]]],
    [
      'BLA761412',
      'SUNSHINE LAKE PHARMA CO LTD',
      [['LANGLARA', 'Prescription', 'No', ['INSULIN GLARGINE-ALDY']]],
    ],
    [
      'BLA208673',
      'SANOFI-AVENTIS US',
      [['SOLIQUA 100/33', 'Prescription', 'No', ['INSULIN GLARGINE', 'LIXISENATIDE']]],
    ],
    ['BLA205692', 'ELI LILLY AND CO', [['BASAGLAR', 'Prescription', 'No', ['INSULIN GLARGINE']]]],
    [
      'BLA021081',
      'SANOFI AVENTIS US',
      [
        ['LANTUS', 'Prescription', 'No', ['INSULIN GLARGINE RECOMBINANT']],
        ['LANTUS SOLOSTAR', 'Prescription', 'No', ['INSULIN GLARGINE RECOMBINANT']],
      ],
    ],
    [
      'BLA761201',
      'MYLAN PHARMS INC',
      [['SEMGLEE', 'Prescription', 'No', ['INSULIN GLARGINE-YFGN']]],
    ],
  ],
  trastuzumab: [
    [
      'BLA761346',
      'ACCORD BIOPHARMA INC.',
      [['HERCESSI', 'Prescription', 'No', ['TRASTUZUMAB-STRF']]],
    ],
    ['BLA125427', 'GENENTECH', [['KADCYLA', 'Prescription', 'No', ['ADO-TRASTUZUMAB EMTANSINE']]]],
    ['BLA761091', 'CELLTRION INC', [['HERZUMA', 'Prescription', 'No', ['TRASTUZUMAB-PKRB']]]],
    [
      'BLA761106',
      'GENENTECH INC',
      [['HERCEPTIN HYLECTA', 'Prescription', 'No', ['TRASTUZUMAB AND HYALURONIDASE-OYSK']]],
    ],
    ['BLA103792', 'GENENTECH', [['HERCEPTIN', 'Prescription', 'No', ['TRASTUZUMAB']]]],
  ],
  warfarin: [
    [
      'NDA011771',
      'PHARM RES ASSOC',
      [
        ['ATHROMBIN', 'Discontinued', 'No', ['WARFARIN SODIUM']],
        ['ATHROMBIN-K', 'Discontinued', 'No', ['WARFARIN POTASSIUM']],
      ],
    ],
    [
      'NDA009218',
      'BRISTOL MYERS SQUIBB',
      [
        ['COUMADIN', 'Discontinued', 'No', ['WARFARIN SODIUM']],
        ['COUMADIN', 'Discontinued', 'Yes', ['WARFARIN SODIUM']],
      ],
    ],
    ['NDA017020', 'ABBOTT', [['PANWARFIN', 'Discontinued', 'No', ['WARFARIN SODIUM']]]],
  ],
  ibuprofen: [
    [
      'NDA019012',
      'KENVUE BRANDS',
      [
        ['MOTRIN IB', 'Over-the-counter', 'Yes', ['IBUPROFEN']],
        ['NUPRIN', 'Discontinued', 'No', ['IBUPROFEN']],
      ],
    ],
    [
      'NDA019771',
      'HALEON US HOLDINGS',
      [
        [
          'ADVIL COLD AND SINUS',
          'Over-the-counter',
          'Yes',
          ['IBUPROFEN', 'PSEUDOEPHEDRINE HYDROCHLORIDE'],
        ],
      ],
    ],
    ['NDA022348', 'APOTEX', [['CALDOLOR', 'Prescription', 'Yes', ['IBUPROFEN']]]],
    ['NDA017463', 'MCNEIL CONSUMER', [['MOTRIN', 'Discontinued', 'Yes', ['IBUPROFEN']]]],
    ['NDA018989', 'HALEON US HOLDINGS', [['ADVIL', 'Over-the-counter', 'Yes', ['IBUPROFEN']]]],
    [
      'NDA201803',
      'HALEON US HOLDINGS',
      [['ADVIL', 'Over-the-counter', 'Yes', ['IBUPROFEN SODIUM']]],
    ],
  ],
  sitagliptinAndMetformin: [
    [
      'ANDA216644',
      'ANNORA PHARMA PRIVATE LIMITED',
      [
        [
          'SITAGLIPTIN AND METFORMIN HYDROCHLORIDE',
          'None (Tentative Approval)',
          'No',
          ['SITAGLIPTIN, METFORMIN HYDROCHLORIDE'],
        ],
      ],
    ],
    [
      'ANDA202426',
      'APOTEX',
      [
        [
          'SITAGLIPTIN AND METFORMIN HYDROCHLORIDE',
          'Prescription',
          'No',
          ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN PHOSPHATE'],
        ],
      ],
    ],
    [
      'NDA216743',
      'ZYDUS LIFESCIENCES',
      [['ZITUVIMET', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN']]],
    ],
    [
      'NDA202270',
      'MSD SUB MERCK',
      [['JANUMET XR', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN PHOSPHATE']]],
    ],
    [
      'NDA022044',
      'MSD SUB MERCK',
      [['JANUMET', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN PHOSPHATE']]],
    ],
  ],
  jantoven: [
    ['ANDA040416', 'UPSHER SMITH LABS', [['JANTOVEN', 'Prescription', 'No', ['WARFARIN SODIUM']]]],
  ],
  troglitazone: [
    ['NDA020720', 'PFIZER PHARMS', [['REZULIN', 'Discontinued', 'No', ['TROGLITAZONE']]]],
    ['NDA020719', 'SANKYO', [['PRELAY', 'Discontinued', 'No', ['TROGLITAZONE']]]],
  ],
  cortrophin: [
    [
      'NDA009854',
      'ANI PHARMS',
      [['CORTROPHIN-ZINC', 'Discontinued', 'No', ['CORTICOTROPIN-ZINC HYDROXIDE']]],
    ],
    [
      'NDA008975',
      'ANI PHARMS',
      [
        ['PURIFIED CORTROPHIN GEL', 'Discontinued', 'No', ['CORTICOTROPIN']],
        ['PURIFIED CORTROPHIN GEL', 'Prescription', 'Yes', ['CORTICOTROPIN']],
      ],
    ],
  ],
  orthoTri: [
    [
      'NDA021241',
      'JANSSEN PHARMS',
      [['ORTHO TRI-CYCLEN LO', 'Discontinued', 'Yes', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']]],
    ],
    [
      'NDA019697',
      'JANSSEN PHARMS',
      [
        ['ORTHO TRI-CYCLEN', 'Discontinued', 'Yes', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']],
        ['ORTHO TRI-CYCLEN', 'Discontinued', 'No', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']],
      ],
    ],
    [
      'NDA021690',
      'ORTHO MCNEIL PHARM',
      [
        ['ORTHO TRI-CYCLEN 28', 'Prescription', 'No', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']],
        ['ORTHO TRI-CYCLEN 21', 'Prescription', 'No', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']],
      ],
    ],
  ],
  loestrin: [
    [
      'NDA021871',
      'TEVA BRANDED PHARM',
      [['LOESTRIN 24 FE', 'Discontinued', 'Yes', ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE']]],
    ],
    [
      'NDA017875',
      'TEVA BRANDED PHARM',
      [
        [
          'LOESTRIN 21 1.5/30',
          'Discontinued',
          'Yes',
          ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
        ],
      ],
    ],
    [
      'NDA017876',
      'TEVA BRANDED PHARM',
      [['LOESTRIN 21 1/20', 'Discontinued', 'Yes', ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE']]],
    ],
    [
      'NDA017354',
      'TEVA BRANDED PHARM',
      [['LOESTRIN FE 1/20', 'Discontinued', 'Yes', ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE']]],
    ],
    [
      'NDA022501',
      'APIL',
      [['LO LOESTRIN FE', 'Prescription', 'Yes', ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE']]],
    ],
    [
      'NDA017355',
      'TEVA BRANDED PHARM',
      [
        [
          'LOESTRIN FE 1.5/30',
          'Discontinued',
          'Yes',
          ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
        ],
      ],
    ],
  ],
  ogestrel: [
    [
      'ANDA075288',
      'DR REDDYS LABS SA',
      [
        ['LOW-OGESTREL-21', 'Discontinued', 'No', ['ETHINYL ESTRADIOL', 'NORGESTREL']],
        ['LOW-OGESTREL-28', 'Prescription', 'No', ['ETHINYL ESTRADIOL', 'NORGESTREL']],
      ],
    ],
    [
      'ANDA075406',
      'WATSON LABS',
      [
        ['OGESTREL 0.5/50-21', 'Discontinued', 'No', ['ETHINYL ESTRADIOL', 'NORGESTREL']],
        ['OGESTREL 0.5/50-28', 'Discontinued', 'No', ['ETHINYL ESTRADIOL', 'NORGESTREL']],
      ],
    ],
  ],
  // #179 — from here down, as returned on 2026-12-28.
  methotrexate: [
    [
      'NDA020079',
      'EPIC PHARMA LLC',
      [
        [
          'METHOTREXATE SODIUM',
          'Discontinued',
          'No',
          [
            'CALCIUM CHLORIDE',
            'DEXTROSE',
            'GLUTATHIONE DISULFIDE',
            'MAGNESIUM CHLORIDE',
            'POTASSIUM CHLORIDE',
            'SODIUM BICARBONATE',
            'SODIUM CHLORIDE',
            'SODIUM PHOSPHATE',
          ],
        ],
      ],
    ],
    [
      'NDA008085',
      'STRIDES PHARMA INTL',
      [['METHOTREXATE SODIUM', 'Discontinued', 'Yes', ['METHOTREXATE SODIUM']]],
    ],
    [
      'NDA011719',
      'HOSPIRA',
      [
        ['METHOTREXATE PRESERVATIVE FREE', 'Discontinued', 'Yes', ['METHOTREXATE SODIUM']],
        ['METHOTREXATE SODIUM', 'Prescription', 'Yes', ['METHOTREXATE SODIUM']],
      ],
    ],
    ['NDA208400', 'AZURITY', [['XATMEP', 'Prescription', 'Yes', ['METHOTREXATE SODIUM']]]],
    ['NDA214121', 'ACCORD HLTHCARE', [['METHOTREXATE', 'Discontinued', 'Yes', ['METHOTREXATE']]]],
  ],
  fluocinonide: [
    ['NDA021758', 'BAUSCH', [['VANOS', 'Discontinued', 'Yes', ['FLUOCINONIDE']]]],
    [
      'NDA016908',
      'ALVOGEN',
      [
        ['LIDEX', 'Discontinued', 'Yes', ['FLUOCINONIDE']],
        ['LIDEX-E', 'Discontinued', 'Yes', ['FLUOCINONIDE']],
      ],
    ],
    [
      'ANDA210539',
      'GLENMARK PHARMS LTD',
      [['FLUOCINONIDE ACETONIDE', 'Discontinued', 'No', ['FLUOCINOLONE ACETONIDE']]],
    ],
  ],
  dolutegravirSodium: [
    [
      'NDA204790',
      'VIIV HLTHCARE',
      [
        ['TIVICAY', 'Discontinued', 'Yes', ['DOLUTEGRAVIR SODIUM']],
        ['TIVICAY', 'Prescription', 'Yes', ['DOLUTEGRAVIR SODIUM']],
      ],
    ],
    [
      'NDA211994',
      'VIIV HLTHCARE',
      [['DOVATO', 'Prescription', 'Yes', ['DOLUTEGRAVIR SODIUM', 'LAMIVUDINE']]],
    ],
    [
      'ANDA210811',
      'CIPLA LIMITED',
      [
        [
          'DOLUTEGRAVIR SODIUM AND ABACAVIR SULFATE AND LAMIVUDINE',
          'None (Tentative Approval)',
          'No',
          ['ABACAVIR || DOLUTEGRAVIR || LAMIVUDINE'],
        ],
      ],
    ],
  ],
  netarsudilMesylate: [
    [
      'NDA208254',
      'ALCON LABS INC',
      [['RHOPRESSA', 'Prescription', 'Yes', ['NETARSUDIL MESYLATE']]],
    ],
    [
      'ANDA216855',
      'GLAND PHARMA LTD',
      [['NETARSUDIL MESYLATE', 'Prescription', 'No', ['NETARSUDIL']]],
    ],
  ],
  fenofibricAcid: [
    [
      'ANDA200264',
      'IMPAX LABS INC',
      [['FENOFIBRIC ACID', 'Prescription', 'No', ['CHOLINE FENOFIBRATE']]],
    ],
    ['NDA022418', 'ROSEMONT', [['FIBRICOR', 'Discontinued', 'Yes', ['FENOFIBRIC ACID']]]],
  ],
  isovue: [
    [
      'NDA220583',
      'BRACCO',
      [
        ['ISOVUE READI', 'Prescription', 'No', ['IOPAMIDOL']],
        ['ISOVUE READI', 'Prescription', 'Yes', ['IOPAMIDOL']],
      ],
    ],
    [
      'NDA018735',
      'BRACCO',
      [
        ['ISOVUE-250', 'Prescription', 'Yes', ['IOPAMIDOL']],
        ['ISOVUE-128', 'Discontinued', 'No', ['IOPAMIDOL']],
        ['ISOVUE-M 200', 'Prescription', 'Yes', ['IOPAMIDOL']],
      ],
    ],
    ['NDA020327', 'BRACCO', [['ISOVUE-370', 'Prescription', 'Yes', ['IOPAMIDOL']]]],
  ],
  naphcon: [
    [
      'NDA020226',
      'ALCON',
      [
        [
          'NAPHCON-A',
          'Over-the-counter',
          'Yes',
          ['NAPHAZOLINE HYDROCHLORIDE', 'PHENIRAMINE MALEATE'],
        ],
      ],
    ],
    [
      'ANDA080229',
      'ALCON',
      [['NAPHCON FORTE', 'Discontinued', 'Yes', ['NAPHAZOLINE HYDROCHLORIDE']]],
    ],
  ],
  inderide: [
    [
      'NDA019059',
      'WYETH AYERST',
      [
        [
          'INDERIDE LA 160/50',
          'Discontinued',
          'No',
          ['HYDROCHLOROTHIAZIDE', 'PROPRANOLOL HYDROCHLORIDE'],
        ],
      ],
    ],
    [
      'NDA018031',
      'WYETH PHARMS INC',
      [
        [
          'INDERIDE-40/25',
          'Discontinued',
          'Yes',
          ['HYDROCHLOROTHIAZIDE', 'PROPRANOLOL HYDROCHLORIDE'],
        ],
      ],
    ],
  ],
} satisfies Record<string, ApplicationRow[]>;

/*
 * #106 fixtures — Drugs@FDA `submissions[]` in the order api.fda.gov returned them
 * on 2026-11-22, trimmed to the fields the approval reads (Eliquis and Savaysa to
 * their originals beside a few supplements). Rows are `[type, number, status, date,
 * review priority, class code, class description]`; an `undefined` is a field the
 * record leaves out.
 */
type SubmissionRow = [
  type: string,
  number?: string | undefined,
  status?: string | undefined,
  date?: string | undefined,
  priority?: string | undefined,
  classCode?: string | undefined,
  classDescription?: string | undefined,
];
const SUBMISSION_KEYS = [
  'submission_type',
  'submission_number',
  'submission_status',
  'submission_status_date',
  'review_priority',
  'submission_class_code',
  'submission_class_code_description',
] as const;

/** Drugs@FDA submission records from compact rows, omitting each `undefined` field. */
const submissions = (rows: SubmissionRow[]) =>
  rows.map((row) =>
    Object.fromEntries(
      SUBMISSION_KEYS.flatMap((key, i) => (row[i] === undefined ? [] : [[key, row[i]]])),
    ),
  );

const NME = 'Type 1 - New Molecular Entity';
const SUBMISSION_ROWS = {
  /** NDA202155 ELIQUIS: one original, fifth in the array. */
  eliquis: [
    ['SUPPL', '20', 'AP', '20180628', 'STANDARD', 'LABELING', 'Labeling'],
    ['SUPPL', '39', 'AP', '20250417', 'PRIORITY', 'EFFICACY', 'Efficacy'],
    ['ORIG', '1', 'AP', '20121228', 'PRIORITY', 'TYPE 1', NME],
    ['SUPPL', '1', 'AP', '20130716', 'PRIORITY', 'MANUF (CMC)', 'Manufacturing (CMC)'],
  ],
  /** NDA206316 SAVAYSA: two originals approved the same day. */
  savaysa: [
    ['SUPPL', '19', 'AP', '20231018', 'STANDARD', 'EFFICACY', 'Efficacy'],
    ['ORIG', '1', 'AP', '20150108', 'STANDARD', 'TYPE 1', NME],
    ['SUPPL', '1', 'AP', '20150824', 'STANDARD', 'MANUF (CMC)', 'Manufacturing (CMC)'],
    ['ORIG', '2', 'AP', '20150108', 'STANDARD', 'EFFICACY', 'Efficacy'],
  ],
  /** BLA761298 PAVBLU: ORIG-2 listed before the earlier ORIG-1; neither carries a description. */
  pavblu: [
    ['ORIG', '2', 'AP', '20261022', 'STANDARD', 'UNKNOWN'],
    ['SUPPL', '5', 'AP', '20260428', 'N/A', 'BIOEQUIV', 'Bioequivalence'],
    ['ORIG', '1', 'AP', '20240823', 'STANDARD', 'UNKNOWN'],
  ],
  /** NDA221024 ABANTA: a tentative approval only. */
  abanta: [['ORIG', '1', 'TA', '20260629', 'STANDARD', 'TYPE 3', 'Type 3 - New Dosage Form']],
  /** NDA020559 TRITEC: the record starts at a supplement. */
  tritec: [['SUPPL', '2', 'AP', '19980323', 'STANDARD', 'EFFICACY', 'Efficacy']],
  /** NDA215256 WEGOVY on 2026-12-21, trimmed: the latest labeling supplement sits mid-array. */
  wegovy: [
    ['SUPPL', '26', 'AP', '20251014', 'STANDARD', 'LABELING', 'Labeling'],
    ['SUPPL', '24', 'AP', '20250815', 'PRIORITY', 'EFFICACY', 'Efficacy'],
    ['SUPPL', '51', 'AP', '20261218', 'STANDARD', 'LABELING', 'Labeling'],
    ['SUPPL', '29', 'AP', '20260319', 'STANDARD', 'EFFICACY', 'Efficacy'],
    ['SUPPL', '31', 'AP', '20260505', 'STANDARD', 'MANUF (CMC)', 'Manufacturing (CMC)'],
    ['SUPPL', '15', 'AP', '20241127', 'STANDARD', 'EFFICACY', 'Efficacy'],
  ],
} satisfies Record<string, SubmissionRow[]>;

/** A drug/shortages record, one presentation. */
const shortageRecord = (o: {
  generic: string;
  form: string;
  status: string;
  company: string;
  presentation: string;
  brand: string;
  updated: string;
  /** `initial_posting_date`, `MM/DD/YYYY`. */
  posted?: string;
}) => ({
  ...(o.posted && { initial_posting_date: o.posted }),
  generic_name: o.generic,
  dosage_form: o.form,
  status: o.status,
  company_name: o.company,
  presentation: o.presentation,
  update_date: o.updated,
  openfda: { brand_name: [o.brand] },
});

const hyrimoz = (presentation: string) =>
  shortageRecord({
    generic: 'Adalimumab-adaz Injection',
    form: 'Injection',
    status: 'To Be Discontinued',
    company: 'Sandoz Inc.',
    presentation,
    brand: 'HYRIMOZ',
    updated: '01/13/2026',
  });
const ADALIMUMAB_SHORTAGES = [
  hyrimoz('Hyrimoz, Injection, 80 mg/.8 mL (NDC 61314-454-36)'),
  hyrimoz('Hyrimoz, Injection, 40 mg/.4 mL (NDC 61314-473-64)'),
  hyrimoz('Hyrimoz, Injection, Kit (NDC 61314-531-64)'),
  hyrimoz('Hyrimoz, Injection, 80 mg/.8 mL (NDC 61314-454-68)'),
  hyrimoz('Hyrimoz, Injection, Kit (NDC 61314-517-36)'),
  shortageRecord({
    generic: 'Adalimumab-ryvk Kit',
    form: 'Kit',
    status: 'To Be Discontinued',
    company: 'Teva Pharmaceuticals USA, Inc.',
    presentation: 'Simlandi, Kit, Kit (NDC 51759-523-21)',
    brand: 'SIMLANDI',
    updated: '11/13/2025',
  }),
];
const mylanMetformin = (strength: string, ndc: string) =>
  shortageRecord({
    generic: 'Metformin Hydrochloride Tablet, Extended Release',
    // The feed's own value: the form's first word only, on this product.
    form: 'Tablet',
    status: 'To Be Discontinued',
    company: 'Mylan Pharmaceuticals Inc., a Viatris Company',
    presentation: `Metformin Hydrochloride, Tablet, Extended Release, ${strength} (NDC ${ndc})`,
    brand: 'METFORMIN HYDROCHLORIDE',
    updated: '10/22/2026',
  });
const METFORMIN_SHORTAGES = [
  mylanMetformin('1000 mg', '0378-6001-91'),
  mylanMetformin('500 mg', '0378-6002-91'),
];

/** What each profile sub-query answers, keyed by the search that identifies it. */
interface ProfileUpstream {
  /** The Drugs@FDA fallback for the fan-out key. */
  fallback?: { results: unknown[]; total?: number };
  /** The original-packager label search for the name. */
  flagged?: unknown[];
  ndc?: unknown[];
  /** The original-packager label search for the picked application; an Error fails it. */
  ownLabel?: unknown[] | Error;
  /** The Drugs@FDA selection for the name. */
  selection?: { results: unknown[]; total?: number };
  shortage?: { results: unknown[]; total?: number };
  /** The label search without the original-packager filter. */
  unrestricted?: unknown[];
}

/** A `query` stub answering each profile sub-query from `upstream`; events and recalls from `fullUpstream`. */
function serveProfile(upstream: ProfileUpstream) {
  const page = (results: unknown[] = [], total = results.length) => ({
    meta: meta({ total }),
    results,
  });
  return async (endpoint: string, params: { search?: string; count?: string; limit?: number }) => {
    const search = params.search ?? '';
    if (endpoint === 'drug/label') {
      if (search.startsWith('openfda.application_number:')) {
        if (upstream.ownLabel instanceof Error) throw upstream.ownLabel;
        return page(upstream.ownLabel);
      }
      return page(
        search.includes('openfda.is_original_packager:true')
          ? upstream.flagged
          : upstream.unrestricted,
      );
    }
    if (endpoint === 'drug/ndc') return page(upstream.ndc);
    if (endpoint === 'drug/drugsfda') {
      const answer = search.includes('application_number:NDA*')
        ? upstream.selection
        : upstream.fallback;
      return page(answer?.results, answer?.total);
    }
    if (endpoint === 'drug/shortages') {
      return page(upstream.shortage?.results, upstream.shortage?.total);
    }
    return fullUpstream(endpoint, params);
  };
}

/** The profile's composed searches for a typed name, as the handler sends them. */
const flaggedLabelSearch = (term: string) =>
  `(openfda.generic_name:"${term}" OR openfda.brand_name:"${term}") AND openfda.is_original_packager:true`;
const selectionSearch = (term: string) =>
  `((openfda.generic_name:"${term}" OR products.active_ingredients.name:"${term}") AND (application_number:NDA* OR application_number:BLA*)) OR (products.brand_name:"${term}" AND NOT products.active_ingredients.name:"${term}")`;
const ownLabelSearch = (application: string) =>
  `openfda.application_number:"${application}" AND openfda.is_original_packager:true`;

describe('openfda_drug_profile', () => {
  let ctx: ReturnType<typeof createMockContext<typeof drugProfileTool.errors>>;

  beforeEach(() => {
    mockQuery.mockReset();
    vi.mocked(getOpenFdaService).mockReturnValue({ query: mockQuery } as never);
    ctx = createMockContext({ errors: drugProfileTool.errors });
  });

  it('resolves identity via drug/label and merges all sections', async () => {
    mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
      fullUpstream(endpoint, params),
    );

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'metformin' }),
      ctx,
    );

    expect(result.meta.resolvedVia).toBe('label');
    // The typed ingredient is a word of the resolved generic, so it is the key (#82).
    expect(result.meta.fanOutKey).toBe('metformin');
    expect(result.identity.generic_name).toBe('metformin hydrochloride');
    expect(result.identity.brand_names).toContain('Glucophage');
    expect(result.identity.rxcui).toBe('860975');
    expect(result.identity.spl_set_id).toBe('spl-abc-123');
    expect(result.label?.indications).toContain('glycemic');
    // The match total, not the serious-bucket sum (2000): reports with no
    // seriousness recorded count toward total only (#63).
    expect(result.adverse_events?.total).toBe(2007);
    expect(result.adverse_events?.seriousCount).toBe(500);
    expect(result.adverse_events?.topReactions[0]).toEqual({ term: 'NAUSEA', count: 1200 });
    const text = textOf(drugProfileTool.format!(result));
    expect(text).toContain('**Total reports:** 2007 | **Serious count:** 500');
    expect(result.recalls).toHaveLength(1);
    expect(result.recalls[0]!.classification).toBe('Class II');
    expect(result.recalls[0]!.date).toBe('20240110');
    expect(result.approval?.applicationNumber).toBe('NDA020357');
    expect(result.approval?.marketingStatus).toBe('Prescription');
    expect(result.shortage?.status).toBe('Current');

    const enrichment = getEnrichment(ctx);
    expect(enrichment.sectionsFound).toBe(5);
    expect(enrichment.notice).toBeUndefined();
  });

  it('keys recalls and shortage off the resolved generic, approval and the free-text AE field off the user term', async () => {
    mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
      fullUpstream(endpoint, params),
    );

    await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'Glucophage' }), ctx);

    const calls = mockQuery.mock.calls;
    const searchesOf = (name: string) =>
      calls.filter(([endpoint]) => endpoint === name).map(([, params]) => params.search);
    // Recalls take the typed brand too, since some descriptions name only it (#193).
    expect(searchesOf('drug/enforcement')).toEqual([
      'openfda.generic_name:"metformin hydrochloride" OR product_description:"metformin hydrochloride" OR product_description:"Glucophage"',
    ]);
    expect(searchesOf('drug/shortages')).toEqual([
      'generic_name:"metformin hydrochloride" OR openfda.generic_name:"metformin hydrochloride"',
    ]);
    // The approval selection ranks the typed name's own matches, a brand's included (#85).
    expect(
      calls.filter(([endpoint]) => endpoint === 'drug/drugsfda').map(([, params]) => params.search),
    ).toEqual([selectionSearch('Glucophage')]);

    const events = calls.filter(([endpoint]) => endpoint === 'drug/event');
    expect(events).toHaveLength(3);
    expect(drugProfileTool.output.shape.adverse_events.description).toContain(
      'input term in patient.drug.medicinalproduct',
    );
    for (const [, params] of events) {
      expect(params.search).toBe('patient.drug.medicinalproduct:"Glucophage"');
    }
    // The total is a records search for the same match, asking for no records.
    expect(events.map(([, params]) => params)).toContainEqual({
      search: 'patient.drug.medicinalproduct:"Glucophage"',
      limit: 0,
    });

    // The profile's own sorts stay in the lowercase form openFDA honours (#64).
    const sortOf = (endpoint: string) => calls.find(([e]) => e === endpoint)?.[1]?.sort;
    expect(sortOf('drug/enforcement')).toBe('report_date:desc');
    expect(sortOf('drug/shortages')).toBe('update_date:desc');
  });

  it('is best-effort: a failing sub-query nulls its section without failing the call', async () => {
    mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) => {
      if (endpoint === 'drug/enforcement') throw new Error('boom');
      return fullUpstream(endpoint, params);
    });

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'metformin' }),
      ctx,
    );

    expect(result.recalls).toEqual([]);
    expect(result.label).not.toBeNull();
    expect(result.adverse_events).not.toBeNull();
    expect(getEnrichment(ctx).notice).toContain('unknown, not empty: recalls (unexpected_error)');
    expect(getEnrichment(ctx).notice).not.toMatch(/retry/i);
  });

  it('falls back to drug/ndc when no label matches', async () => {
    mockQuery.mockImplementation(async (endpoint: string) => {
      if (endpoint === 'drug/ndc') {
        return {
          meta: meta({ total: 1 }),
          results: [
            {
              brand_name: 'Tylenol',
              generic_name: 'acetaminophen',
              product_ndc: '50580-449',
              openfda: { rxcui: ['198440'] },
            },
          ],
        };
      }
      return { meta: meta(), results: [] };
    });

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'Tylenol' }),
      ctx,
    );

    expect(result.meta.resolvedVia).toBe('ndc');
    expect(result.meta.fanOutKey).toBe('acetaminophen');
    expect(result.identity.generic_name).toBe('acetaminophen');
    expect(result.identity.product_ndc).toBe('50580-449');
    expect(result.identity.rxcui).toBe('198440');
    expect(result.label).toBeNull();
  });

  it('sets a notice when the drug cannot be resolved at all', async () => {
    mockQuery.mockResolvedValue({ meta: meta(), results: [] });

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'notadrug' }),
      ctx,
    );

    expect(result.meta.resolvedVia).toBe('none');
    expect(result.meta.fanOutKey).toBe('notadrug');
    expect(result.identity.generic_name).toBeNull();
    expect(result.identity.brand_names).toEqual([]);
    expect(getEnrichment(ctx).sectionsFound).toBe(0);
    expect(getEnrichment(ctx).notice).toMatch(/could not resolve/i);
  });

  // #81 — the caller's drug name rides in the notice as a code literal.
  it('quotes the unresolved drug name as a code literal on both surfaces', async () => {
    mockQuery.mockResolvedValue({ meta: meta(), results: [] });
    const drug = '*not*a_drug_`x`';

    const result = await runToolContract(drugProfileTool, { drug });
    const notice = String((result.structuredContent as { notice?: string }).notice);
    expect(notice).toBe(
      `Could not resolve \`\` ${drug} \`\` to an FDA drug. Check the spelling, try the generic name, or query openfda_get_drug_label / openfda_lookup_ndc directly.`,
    );
    const html = renderCommonMark(textOf(result.content, result.content.length - 1));
    expect(codeLiteralsIn(html)).toEqual([drug]);
    expect(html).not.toMatch(/<em>/);
  });

  /*
   * The heading echoes the caller's drug name and the resolution line its typed
   * term (the fan-out key after #82), so both ride as code literals: a CommonMark
   * read of the profile block gives back the exact string `structuredContent`
   * carries, with no emphasis made of its `*` and `_`. One case per side of
   * codeLiteral's branch: a span inside the heading and the line, and a fence on
   * the lines after the heading — where a line of the name that reads as a
   * heading stays text inside the fence (#67). The key is the name as searched,
   * its line break and `#` read as one space (#98), so it stays a span.
   */
  it.each([
    ['*x*_y_', '*x*_y_', '<h1>Drug profile: <code>*x*_y_</code></h1>'],
    ['*x*\n# _y_', '*x* _y_', '<h1>Drug profile:</h1>'],
  ])('renders the caller drug name %j as a code literal in format()', async (drug, key, h1) => {
    mockQuery.mockResolvedValue({ meta: meta(), results: [] });

    const result = await runToolContract(drugProfileTool, { drug });
    const structured = result.structuredContent as { meta: { drug: string; fanOutKey: string } };
    expect(structured.meta).toMatchObject({ drug, fanOutKey: key });

    const html = renderCommonMark(textOf(result.content, 0));
    expect(html).toContain(h1);
    expect(html.match(/<h\d>/g)).toHaveLength(7);
    expect(codeLiteralsIn(html)).toEqual([drug, key]);
    expect(html.match(/<em>[\s\S]*?<\/em>/g)).toEqual(['<em>Resolved via: none</em>']);
  });

  it('renders every section header in format(), even when sections are null', () => {
    const content = drugProfileTool.format!({
      meta: { drug: 'mystery', resolvedVia: 'none', fanOutKey: 'mystery' },
      identity: {
        brand_names: [],
        generic_name: null,
        product_ndc: null,
        manufacturer: null,
        application_number: null,
        is_original_packager: null,
        rxcui: null,
        spl_set_id: null,
      },
      label: null,
      adverse_events: null,
      recalls: [],
      recalls_total: 0,
      approval: null,
      shortage: null,
      degraded: [],
    });

    const text = textOf(content);
    for (const header of [
      '## Identity',
      '## Label',
      '## Adverse events',
      '## Recalls',
      '## Approval',
      '## Shortage',
    ]) {
      expect(text).toContain(header);
    }
    expect(text).toContain('# Drug profile: `mystery`');
    expect(text).toContain('_Resolved via: none_ · fan-out key: `mystery`');
  });

  /**
   * A null section reads as unknown when its sub-query failed, and as absent only
   * when the search succeeded and matched nothing (#86).
   */
  describe.each([
    ['label', 'Unknown — the label search failed upstream (see Degraded).', 'No label on file.'],
    [
      'adverse_events',
      'Unknown — the adverse-event search failed upstream (see Degraded).',
      'No adverse-event data.',
    ],
    [
      'shortage',
      'Unknown — the shortage search failed upstream (see Degraded).',
      'No drug/shortages record matches the fan-out key in generic_name or openfda.generic_name. Records naming the drug another way are not covered; openfda_search_drug_shortages searches any field.',
    ],
  ] as const)('format() for a null %s section', (section, unknownLine, absentLine) => {
    const nullProfile = (degraded: Array<{ section: string; reason: string; message: string }>) =>
      drugProfileTool.format!({
        meta: { drug: 'metformin', resolvedVia: 'none', fanOutKey: 'metformin' },
        identity: {
          brand_names: [],
          generic_name: null,
          product_ndc: null,
          manufacturer: null,
          application_number: null,
          is_original_packager: null,
          rxcui: null,
          spl_set_id: null,
        },
        label: null,
        adverse_events: null,
        recalls: [],
        recalls_total: 0,
        approval: null,
        shortage: null,
        degraded,
      } as Parameters<NonNullable<typeof drugProfileTool.format>>[0]);

    it('reads as unknown when the section is degraded', () => {
      const text = textOf(
        nullProfile([{ section, reason: 'upstream_error', message: 'gateway timeout' }]),
      );
      expect(text).toContain(unknownLine);
      expect(text).not.toContain(absentLine);
    });

    it('reads as absent when the search succeeded and matched nothing', () => {
      const text = textOf(nullProfile([]));
      expect(text).toContain(absentLine);
      expect(text).not.toContain(unknownLine);
    });
  });

  // Issue #19 — Rx labels carry safety text in boxed_warning / warnings_and_cautions,
  // not the OTC-monograph `warnings` field. The label.warnings mapping falls back
  // through those sections so major Rx drugs stop returning warnings: null.
  const labelOnly = (rec: Record<string, unknown>) => async (endpoint: string) =>
    endpoint === 'drug/label'
      ? { meta: meta({ total: 1 }), results: [rec] }
      : { meta: meta(), results: [] };

  it('populates label.warnings from boxed_warning, which wins over other sections (#19)', async () => {
    mockQuery.mockImplementation(
      labelOnly({
        set_id: 'spl-metformin',
        openfda: { generic_name: ['metformin hydrochloride'], brand_name: ['Glucophage'] },
        indications_and_usage: ['Improve glycemic control.'],
        boxed_warning: ['WARNING: LACTIC ACIDOSIS. Postmarketing cases reported.'],
        warnings_and_cautions: ['Monitor renal function.'],
        warnings: ['Generic OTC warning text.'],
        dosage_and_administration: ['Start 500 mg twice daily.'],
      }),
    );

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'metformin' }),
      ctx,
    );

    expect(result.label?.warnings).toContain('LACTIC ACIDOSIS');
    expect(result.label?.warnings).not.toContain('OTC warning');
    expect(result.label?.indications).toContain('glycemic');
    expect(result.label?.dosage).toContain('500 mg');
  });

  it('falls back to warnings_and_cautions when the label has no boxed_warning (#19)', async () => {
    mockQuery.mockImplementation(
      labelOnly({
        openfda: { generic_name: ['adalimumab'], brand_name: ['Humira'] },
        warnings_and_cautions: ['Serious infections leading to hospitalization.'],
        // no boxed_warning, no `warnings`
      }),
    );

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'Humira' }),
      ctx,
    );

    expect(result.label?.warnings).toContain('Serious infections');
  });

  it('still surfaces the OTC-monograph warnings section when it is all the label has (#19)', async () => {
    mockQuery.mockImplementation(
      labelOnly({
        openfda: { generic_name: ['ibuprofen'], brand_name: ['Advil'] },
        warnings: ['Stomach bleeding warning.'],
        // no boxed_warning, no warnings_and_cautions (OTC monograph shape)
      }),
    );

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'ibuprofen' }),
      ctx,
    );

    expect(result.label?.warnings).toContain('Stomach bleeding');
  });

  it('leaves warnings null when the label carries no warning section at all (#19)', async () => {
    mockQuery.mockImplementation(
      labelOnly({
        openfda: { generic_name: ['placebo'], brand_name: ['Placebo'] },
        indications_and_usage: ['No active ingredient.'],
      }),
    );

    const result = await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: 'placebo' }),
      ctx,
    );

    expect(result.label?.warnings).toBeNull();
    expect(result.label?.indications).toContain('No active');
  });

  // Issue #25 — the schema guards the raw input, but a name made only of delimiter
  // characters survived it and keyed every sub-query off content openFDA cannot
  // match: an unrelated record set returned as a "profile".
  describe('blank fan-out key (#25)', () => {
    it('rejects a drug name with no searchable character, without any upstream request', async () => {
      const failCtx = createMockContext({ errors: drugProfileTool.errors });

      const err = (await Promise.resolve(drugProfileTool.handler({ drug: '"""' }, failCtx)).catch(
        (e: unknown) => e,
      )) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'blank_drug_name' });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('falls back to the input term when the resolved identity yields a blank key', async () => {
      mockQuery.mockImplementation(async (endpoint: string) =>
        endpoint === 'drug/label'
          ? { meta: meta({ total: 1 }), results: [{ openfda: { generic_name: ['"'] } }] }
          : { meta: meta(), results: [] },
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.meta.fanOutKey).toBe('metformin');
      // Recalls, shortage, and both Drugs@FDA searches: the name's selection
      // matched nothing, so the key's fallback ran beside them (#85).
      const structured = mockQuery.mock.calls.filter(([endpoint]) =>
        ['drug/enforcement', 'drug/drugsfda', 'drug/shortages'].includes(endpoint),
      );
      expect(structured).toHaveLength(4);
      for (const [, params] of structured) {
        expect(params.search).toContain('"metformin"');
      }
    });
  });

  /**
   * Issue #42 — the caller's `drug` term is interpolated into seven quoted Lucene
   * phrases. Stripping only `"` left a term ending in `\\` escaping the phrase's own
   * closing quote, so the composed query no longer meant what the tool intended.
   *
   * Both live-verified against api.fda.gov. The two-clause identity resolve was the
   * silent case: `openfda.generic_name:"aspirin\\" OR openfda.brand_name:"aspirin\\"`
   * answers HTTP 200 with total 27101 against 743 for the intended query, because the
   * escaped quote pulls ` OR openfda.brand_name:` inside the phrase and the remainder
   * re-parses as a bare term. The five single-clause sub-queries instead left a phrase
   * open and failed as `token_mgr_error`. Escaping both `\\` and `"` keeps every
   * composed query well-formed with the ` OR ` boundary intact — proven upstream by an
   * escaped no-match first clause leaving the second clause's own total unchanged.
   */
  describe('term escaping in composed queries (#42)', () => {
    /** Every search string the handler sent, across all sub-queries. */
    const sentSearches = () =>
      mockQuery.mock.calls.map(([, params]) => (params as { search: string }).search);

    beforeEach(() => {
      mockQuery.mockResolvedValue({ meta: meta(), results: [] });
    });

    /** The identity searches — the original-packager one, then the unrestricted one (#85). */
    const labelResolves = () =>
      mockQuery.mock.calls
        .filter(([endpoint]) => endpoint === 'drug/label')
        .map(([, params]) => (params as { search: string }).search);

    it('escapes a trailing backslash so the OR boundary is not re-parsed', async () => {
      await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'aspirin\\' }), ctx);

      // The escaped form: the phrase closes on its own quote, so ` OR ` stays an operator.
      const escaped = 'openfda.generic_name:"aspirin\\\\" OR openfda.brand_name:"aspirin\\\\"';
      expect(labelResolves()).toEqual([
        `(${escaped}) AND openfda.is_original_packager:true`,
        escaped,
      ]);
      // The pre-fix composition, which openFDA answered 200 with unrelated records.
      expect(labelResolves()).not.toContain(
        'openfda.generic_name:"aspirin\\" OR openfda.brand_name:"aspirin\\"',
      );
    });

    it('escapes embedded quotes instead of dropping them from the term', async () => {
      await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Tylenol "Extra Strength"' }),
        ctx,
      );

      const escaped =
        'openfda.generic_name:"Tylenol \\"Extra Strength\\"" OR openfda.brand_name:"Tylenol \\"Extra Strength\\""';
      expect(labelResolves()).toEqual([
        `(${escaped}) AND openfda.is_original_packager:true`,
        escaped,
      ]);
    });

    it('leaves every composed query with balanced, escape-aware delimiters', async () => {
      await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'aspirin\\' }), ctx);

      const searches = sentSearches();
      expect(searches.length).toBeGreaterThan(1);
      for (const search of searches) {
        expect(findSearchDelimiterFault(search)).toBeUndefined();
      }
    });

    it('escapes the resolved fan-out key on the structured sub-queries', async () => {
      // Brand input, so the key is the resolved generic rather than the typed term (#82).
      mockQuery.mockImplementation(async (endpoint: string) =>
        endpoint === 'drug/label'
          ? {
              meta: meta({ total: 1 }),
              results: [{ openfda: { generic_name: ['odd\\name'], brand_name: ['Oddbrand'] } }],
            }
          : { meta: meta(), results: [] },
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Oddbrand' }),
        ctx,
      );

      // fanOutKey is reported unescaped — escaping is a query-encoding concern.
      expect(result.meta.fanOutKey).toBe('odd\\name');
      const structured = mockQuery.mock.calls
        .filter(([endpoint]) =>
          ['drug/enforcement', 'drug/drugsfda', 'drug/shortages'].includes(endpoint as string),
        )
        .map(([, params]) => (params as { search: string }).search);
      // The approval selection searches the typed name; recalls, shortage, and the
      // approval fallback the selection's empty match sent search the key (#85).
      expect(structured).toHaveLength(4);
      const keyed = structured.filter((search) => search !== selectionSearch('Oddbrand'));
      expect(keyed).toHaveLength(3);
      for (const search of keyed) expect(search).toContain('odd\\\\name');
      for (const search of structured) expect(findSearchDelimiterFault(search)).toBeUndefined();
    });

    it('keeps a plain term byte-identical to the pre-escape composition', async () => {
      await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'metformin' }), ctx);

      expect(sentSearches()).toContain(
        'openfda.generic_name:"metformin" OR openfda.brand_name:"metformin"',
      );
    });
  });

  /**
   * Issue #98 — openFDA answers HTTP 400 to a search holding `! # $ ; ? ^ ` | ~`, a
   * tab or line break, or any character outside printable ASCII, inside a quoted
   * phrase and after a backslash alike, so one such character in the name failed
   * every section. A name with no letter or digit left every phrase wordless, and a
   * wordless phrase drops out of an AND: `*` profiled an unrelated drug. The name is
   * read once, each run of those characters and whitespace as one space — the word
   * break openFDA's analyzer already makes at punctuation.
   */
  describe('drug names openFDA cannot search (#98)', () => {
    /** Every `[endpoint, search]` the handler sent, in call order. */
    const sent = () =>
      mockQuery.mock.calls.map(([endpoint, params]) => [
        endpoint,
        (params as { search: string }).search,
      ]);

    /** What openFDA's search gate refuses, as measured upstream. */
    const REFUSED = /[!#$;?^`|~]|[^\x20-\x7e]/u;

    /** Every search sent passes openFDA's gate. */
    const expectSearchable = () => {
      expect(sent().length).toBeGreaterThan(0);
      for (const [, search] of sent()) expect(search).not.toMatch(REFUSED);
    };

    /** Every search a profile that resolves nothing sends for the phrase `body`, in call order. */
    const unresolvedProfile = (body: string) => [
      ['drug/label', flaggedLabelSearch(body)],
      ['drug/drugsfda', selectionSearch(body)],
      ['drug/label', `openfda.generic_name:"${body}" OR openfda.brand_name:"${body}"`],
      ['drug/ndc', `generic_name:"${body}" OR brand_name:"${body}"`],
      ['drug/event', `patient.drug.medicinalproduct:"${body}"`],
      ['drug/event', `patient.drug.medicinalproduct:"${body}"`],
      ['drug/event', `patient.drug.medicinalproduct:"${body}"`],
      ['drug/enforcement', `openfda.generic_name:"${body}" OR product_description:"${body}"`],
      ['drug/shortages', `generic_name:"${body}" OR openfda.generic_name:"${body}"`],
      [
        'drug/drugsfda',
        `openfda.generic_name:"${body}" OR products.active_ingredients.name:"${body}"`,
      ],
    ];

    beforeEach(() => {
      mockQuery.mockResolvedValue({ meta: meta(), results: [] });
    });

    it.each([
      'acetaminophen codeine',
      'Zyrtec-D',
      "Children's Motrin",
      'Aspirin & Caffeine',
      // `*` is no wildcard inside a phrase: openFDA drops it like other punctuation.
      'acet*',
    ])('sends %j as it always did', async (drug) => {
      const result = await drugProfileTool.handler(drugProfileTool.input.parse({ drug }), ctx);

      expect(sent()).toEqual(unresolvedProfile(drug));
      expect(result.meta).toEqual({ drug, resolvedVia: 'none', fanOutKey: drug });
    });

    it.each([
      ['acetaminophen; codeine', 'acetaminophen codeine'],
      ['Ozempic®', 'Ozempic'],
      ['Eliquis™ 5 mg', 'Eliquis 5 mg'],
      [`Tylenol 500${String.fromCodePoint(0xa0)}mg`, 'Tylenol 500 mg'],
      ['insulin\tglargine', 'insulin glargine'],
      ['insulin\r\nglargine', 'insulin glargine'],
      ['insulin  glargine', 'insulin glargine'],
      ['; Ozempic ;', 'Ozempic'],
      ['zz`q`*x*', 'zz q *x*'],
      // openFDA stores these names unaccented (NEORAL), so the accent is dropped, never a word break.
      ['Néoral', 'Neoral'],
      ['café', 'cafe'],
      [`Ne${String.fromCodePoint(0x301)}oral`, 'Neoral'],
    ])('searches %j as %j, echoing the name as typed', async (drug, searched) => {
      const result = await drugProfileTool.handler(drugProfileTool.input.parse({ drug }), ctx);

      expect(sent()).toEqual(unresolvedProfile(searched));
      expect(result.meta).toEqual({ drug, resolvedVia: 'none', fanOutKey: searched });
    });

    it('reads the refused characters before escaping, so the quotes beside them stay escaped', async () => {
      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Tylenol; "Extra"' }),
        ctx,
      );

      expect(sent()).toEqual(unresolvedProfile('Tylenol \\"Extra\\"'));
      expect(result.meta.fanOutKey).toBe('Tylenol "Extra"');
    });

    it.each([
      '*',
      '-',
      '_',
      '®',
      '"""',
      '.',
      '&',
      '***',
      ';;',
      '®\t™',
      // Combining marks alone fold to nothing.
      String.fromCodePoint(0x301),
      ` ${String.fromCodePoint(0x301, 0x308)} `,
    ])('raises blank_drug_name for %j without any upstream request', async (drug) => {
      const err = (await Promise.resolve(
        drugProfileTool.handler(drugProfileTool.input.parse({ drug }), ctx),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'blank_drug_name' });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('reports blank_drug_name and its recovery on both surfaces', async () => {
      const result = await runToolContract(drugProfileTool, { drug: '®' });
      const { error } = result.structuredContent as {
        error: {
          code: number;
          message: string;
          data?: { reason?: string; recovery?: { hint?: string } };
        };
      };
      const message =
        '"®" has no ASCII letter or digit to search for, so it cannot be resolved to an FDA drug.';
      const hint =
        'Supply a brand or generic drug name with at least one searchable character, for example "metformin".';

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(message);
      expect(error.data?.reason).toBe('blank_drug_name');
      expect(error.data?.recovery?.hint).toBe(hint);
      const text = textOf(result.content);
      expect(text).toContain(message);
      expect(text).toContain(hint);
      expect(text).toContain('blank_drug_name');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('ranks labels on the name as searched, so the exact brand wins', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [
            { openfda: { brand_name: ['Wegovy'], generic_name: ['semaglutide'] } },
            { openfda: { brand_name: ['Ozempic'], generic_name: ['semaglutide injection'] } },
          ],
        }),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Ozempic®' }),
        ctx,
      );

      expect(result.identity.brand_names).toEqual(['Ozempic']);
      expect(result.meta.fanOutKey).toBe('semaglutide injection');
    });

    it('reads a fan-out key from the resolved label the same way', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [
            {
              openfda: {
                generic_name: ['ACETAMINOPHEN; CODEINE PHOSPHATE'],
                brand_name: ['Tylenol-Codeine'],
              },
            },
          ],
        }),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Tylenol-Codeine' }),
        ctx,
      );

      const key = 'ACETAMINOPHEN CODEINE PHOSPHATE';
      expect(result.meta.fanOutKey).toBe(key);
      // The record's own value is reported as openFDA sent it.
      expect(result.identity.generic_name).toBe('ACETAMINOPHEN; CODEINE PHOSPHATE');
      expect(sent()).toEqual([
        ['drug/label', flaggedLabelSearch('Tylenol-Codeine')],
        ['drug/drugsfda', selectionSearch('Tylenol-Codeine')],
        ['drug/event', 'patient.drug.medicinalproduct:"Tylenol-Codeine"'],
        ['drug/event', 'patient.drug.medicinalproduct:"Tylenol-Codeine"'],
        ['drug/event', 'patient.drug.medicinalproduct:"Tylenol-Codeine"'],
        [
          'drug/enforcement',
          `openfda.generic_name:"${key}" OR product_description:"${key}" OR product_description:"Tylenol-Codeine"`,
        ],
        ['drug/shortages', `generic_name:"${key}" OR openfda.generic_name:"${key}"`],
        [
          'drug/drugsfda',
          `openfda.generic_name:"${key}" OR products.active_ingredients.name:"${key}"`,
        ],
      ]);
    });

    it('reads a fan-out key from a drug/ndc record the same way', async () => {
      mockQuery.mockImplementation(
        serveProfile({ ndc: [{ generic_name: 'SEMAGLUTIDE®', brand_name: 'Ozempic' }] }),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Ozempic' }),
        ctx,
      );

      expect(result.meta).toEqual({
        drug: 'Ozempic',
        resolvedVia: 'ndc',
        fanOutKey: 'SEMAGLUTIDE',
      });
      expect(sent().slice(-3)).toEqual([
        [
          'drug/enforcement',
          'openfda.generic_name:"SEMAGLUTIDE" OR product_description:"SEMAGLUTIDE" OR product_description:"Ozempic"',
        ],
        ['drug/shortages', 'generic_name:"SEMAGLUTIDE" OR openfda.generic_name:"SEMAGLUTIDE"'],
        [
          'drug/drugsfda',
          'openfda.generic_name:"SEMAGLUTIDE" OR products.active_ingredients.name:"SEMAGLUTIDE"',
        ],
      ]);
      expectSearchable();
    });

    it('keeps every search searchable when the key from a record holds a line break', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [
            {
              openfda: {
                generic_name: ['METFORMIN\nHYDROCHLORIDE'],
                brand_name: ['Glucophage'],
                application_number: ['ANDA090000'],
                is_original_packager: [true],
              },
            },
          ],
          selection: {
            results: [
              {
                application_number: 'NDA020357',
                products: [
                  {
                    brand_name: 'GLUCOPHAGE',
                    active_ingredients: [{ name: 'METFORMIN HYDROCHLORIDE' }],
                  },
                ],
              },
            ],
          },
        }),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Glucophage' }),
        ctx,
      );

      expect(result.meta.fanOutKey).toBe('METFORMIN HYDROCHLORIDE');
      // The picked application's own label is looked up beside the fan-out (#85).
      expect(sent()).toContainEqual(['drug/label', ownLabelSearch('NDA020357')]);
      expect(sent()).toContainEqual([
        'drug/enforcement',
        'openfda.generic_name:"METFORMIN HYDROCHLORIDE" OR product_description:"METFORMIN HYDROCHLORIDE" OR product_description:"Glucophage"',
      ]);
      expect(sent()).toContainEqual([
        'drug/shortages',
        'generic_name:"METFORMIN HYDROCHLORIDE" OR openfda.generic_name:"METFORMIN HYDROCHLORIDE"',
      ]);
      expectSearchable();
    });
  });

  /** The search each structured sub-query (recalls, approval, shortage) sent. */
  const structuredSearches = () =>
    Object.fromEntries(
      mockQuery.mock.calls
        .filter(([endpoint]) =>
          ['drug/enforcement', 'drug/drugsfda', 'drug/shortages'].includes(endpoint as string),
        )
        .map(([endpoint, params]) => [endpoint, (params as { search: string }).search]),
    ) as Record<'drug/enforcement' | 'drug/drugsfda' | 'drug/shortages', string>;

  /**
   * Issue #82 — the structured sub-queries keyed on one label's `openfda.generic_name`,
   * which can be a single product's string (`ADALIMUMAB-AACF`, `METFORMIN ER 500 MG`).
   * When the typed term is words of that generic, the caller typed the ingredient and
   * it is the key; brand input keeps keying on the resolved generic (#10).
   */
  describe('fan-out key follows a typed ingredient (#82)', () => {
    const labelWith = (generic: string, brand: string) => async (endpoint: string) =>
      endpoint === 'drug/label'
        ? {
            meta: meta({ total: 1 }),
            results: [{ openfda: { generic_name: [generic], brand_name: [brand] } }],
          }
        : { meta: meta(), results: [] };

    it('keys on the typed term when it is a word of a product-specific generic', async () => {
      mockQuery.mockImplementation(labelWith('ADALIMUMAB-AACF', 'IDACIO'));

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'adalimumab' }),
        ctx,
      );

      expect(result.meta.fanOutKey).toBe('adalimumab');
      // Identity still reports the label it resolved; only the key changes.
      expect(result.identity.generic_name).toBe('ADALIMUMAB-AACF');
      const searches = Object.values(structuredSearches());
      expect(searches).toHaveLength(3);
      for (const search of searches) {
        expect(search).toContain('"adalimumab"');
        expect(search).not.toContain('AACF');
      }
    });

    it.each(['METFORMIN HCL', 'METFORMIN ER 500 MG', 'METFORMIN HYDROCHLORIDE'])(
      'keys metformin on the typed term whichever label resolves (%s)',
      async (generic) => {
        mockQuery.mockImplementation(labelWith(generic, 'Metformin'));

        const result = await drugProfileTool.handler(
          drugProfileTool.input.parse({ drug: 'metformin' }),
          ctx,
        );

        expect(result.meta.fanOutKey).toBe('metformin');
        expect(structuredSearches()['drug/shortages']).toBe(
          'generic_name:"metformin" OR openfda.generic_name:"metformin"',
        );
      },
    );

    it('keeps the resolved generic when the term is not whole words of it', async () => {
      mockQuery.mockImplementation(labelWith('METFORMIN HCL', 'Metform'));

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'Metform' }),
        ctx,
      );

      expect(result.meta.fanOutKey).toBe('METFORMIN HCL');
    });

    it('applies the same rule to an identity resolved through drug/ndc', async () => {
      mockQuery.mockImplementation(async (endpoint: string) =>
        endpoint === 'drug/ndc'
          ? {
              meta: meta({ total: 1 }),
              results: [{ brand_name: 'Tylenol', generic_name: 'ACETAMINOPHEN 500 MG' }],
            }
          : { meta: meta(), results: [] },
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'acetaminophen' }),
        ctx,
      );

      expect(result.meta.resolvedVia).toBe('ndc');
      expect(result.meta.fanOutKey).toBe('acetaminophen');
      expect(structuredSearches()['drug/shortages']).toBe(
        'generic_name:"acetaminophen" OR openfda.generic_name:"acetaminophen"',
      );
    });
  });

  /**
   * Issue #79 — `drug/enforcement` and `drug/drugsfda` fill `openfda.generic_name`
   * only for records openFDA could harmonize, so each sub-query also searches the
   * record's own field for the key, and the recall section reports its match total.
   */
  describe('recall and approval searches reach unharmonized records (#79)', () => {
    it('composes each structured search with its own-field clause', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        fullUpstream(endpoint, params),
      );

      await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'metformin' }), ctx);

      expect(structuredSearches()).toEqual({
        'drug/enforcement': 'openfda.generic_name:"metformin" OR product_description:"metformin"',
        // The approval selection: an NDA or BLA by either ingredient field, or any
        // application by brand (#85). The key's own-field fallback is pinned with #85.
        'drug/drugsfda': selectionSearch('metformin'),
        /*
         * drug/shortages's own generic_name words combinations, salts, and formulations
         * its own way, so the search also reads the label's harmonized name (#131).
         */
        'drug/shortages': 'generic_name:"metformin" OR openfda.generic_name:"metformin"',
      });
      const enforcement = mockQuery.mock.calls.find(([e]) => e === 'drug/enforcement')?.[1];
      expect(enforcement).toMatchObject({ sort: 'report_date:desc', limit: 5 });
    });

    it('costs 8 upstream requests resolved by label and 10 when no original-packager label matches', async () => {
      // The label carries no original-packager flag, so the picked application's
      // own label is looked up beside the fan-out (#85).
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        fullUpstream(endpoint, params),
      );
      await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'metformin' }), ctx);
      expect(mockQuery).toHaveBeenCalledTimes(8);

      // Nothing matches: the unrestricted label and drug/ndc, then the approval fallback.
      mockQuery.mockReset();
      mockQuery.mockResolvedValue({ meta: meta(), results: [] });
      await drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'metformin' }), ctx);
      expect(mockQuery).toHaveBeenCalledTimes(10);
    });

    /** Upstream with the recall search answering `results` out of `total` matches. */
    const withRecalls =
      (results: unknown[], total: number) => async (endpoint: string, params: { count?: string }) =>
        endpoint === 'drug/enforcement'
          ? { meta: meta({ total }), results }
          : fullUpstream(endpoint, params);
    const RECALL = {
      classification: 'Class II',
      reason_for_recall: 'Failed dissolution specification.',
      recalling_firm: 'Acme Pharma',
      report_date: '20240115',
    };

    it('reports the recall match total beside the newest five, on both surfaces', async () => {
      mockQuery.mockImplementation(
        withRecalls(
          Array.from({ length: 5 }, () => RECALL),
          91,
        ),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        recalls: unknown[];
        recalls_total: number | null;
      };
      expect(structured.recalls).toHaveLength(5);
      expect(structured.recalls_total).toBe(91);
      expect(textOf(result.content)).toContain('## Recalls (5 of 91)');
    });

    it('names the searched fields when no recall report matches', async () => {
      mockQuery.mockImplementation(withRecalls([], 0));

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as { recalls_total: number | null };
      expect(structured.recalls_total).toBe(0);
      const text = textOf(result.content);
      expect(text).toContain('## Recalls (0 of 0)');
      expect(text).toContain('openfda.generic_name or product_description');
      expect(text).not.toContain('No recalls on record.');
    });

    it('reports the recall total as unknown, never 0, when the recall search fails', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) => {
        if (endpoint === 'drug/enforcement') {
          throw serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          });
        }
        return fullUpstream(endpoint, params);
      });

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as {
        recalls_total: number | null;
        degraded: Array<{ section: string }>;
      };
      expect(structured.recalls_total).toBeNull();
      expect(structured.degraded.map((d) => d.section)).toEqual(['recalls']);
      const text = textOf(result.content);
      expect(text).toContain('## Recalls (unknown)');
      expect(text).not.toContain('openfda.generic_name or product_description');
    });

    it('names the searched fields when no Drugs@FDA application matches', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        endpoint === 'drug/drugsfda'
          ? { meta: meta(), results: [] }
          : fullUpstream(endpoint, params),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect((result.structuredContent as { approval: unknown }).approval).toBeNull();
      const text = textOf(result.content);
      expect(text).toContain('openfda.generic_name or products.active_ingredients.name');
      expect(text).not.toContain('No Drugs@FDA approval found.');
    });

    it('says the approval is unknown, not unmatched, when its search fails', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) => {
        if (endpoint === 'drug/drugsfda') {
          throw serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          });
        }
        return fullUpstream(endpoint, params);
      });

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const text = textOf(result.content);
      expect(text).toMatch(/## Approval\nUnknown/);
      expect(text).not.toContain('products.active_ingredients.name');
    });

    /** Drugs@FDA application shapes as api.fda.gov returns them (metformin, 2026-10-26). */
    const app = (
      application_number: string,
      products: Array<{ brand_name: string; ingredients: string[] }>,
      openfda?: { generic_name: string[]; brand_name: string[] },
    ) => ({
      application_number,
      sponsor_name: `Sponsor of ${application_number}`,
      products: products.map((p) => ({
        brand_name: p.brand_name,
        marketing_status: 'Prescription',
        active_ingredients: p.ingredients.map((name) => ({ name, strength: '500MG' })),
      })),
      ...(openfda ? { openfda } : {}),
    });

    it('ranks applications on their own products, with or without an openfda block', async () => {
      const apps = [
        // Unharmonized combination ranked first by relevance.
        app('ANDA211466', [
          {
            brand_name: 'DAPAGLIFLOZIN AND METFORMIN HYDROCHLORIDE',
            ingredients: ['DAPAGLIFLOZIN', 'METFORMIN HYDROCHLORIDE'],
          },
        ]),
        app(
          'ANDA205981',
          [
            {
              brand_name: 'SAXAGLIPTIN AND METFORMIN HYDROCHLORIDE',
              ingredients: ['METFORMIN HYDROCHLORIDE', 'SAXAGLIPTIN HYDROCHLORIDE'],
            },
          ],
          {
            generic_name: ['SAXAGLIPTIN AND METFORMIN'],
            brand_name: ['SAXAGLIPTIN AND METFORMIN'],
          },
        ),
        // The single-ingredient application, unharmonized.
        app('ANDA076869', [
          { brand_name: 'METFORMIN HYDROCHLORIDE', ingredients: ['METFORMIN HYDROCHLORIDE'] },
        ]),
      ];
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        endpoint === 'drug/drugsfda'
          ? { meta: meta({ total: 214 }), results: apps }
          : fullUpstream(endpoint, params),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.approval).toEqual({
        applicationNumber: 'ANDA076869',
        sponsor: 'Sponsor of ANDA076869',
        marketingStatus: 'Prescription',
        approvalDate: null,
        reviewPriority: null,
        submissionClass: null,
        brandNames: ['METFORMIN HYDROCHLORIDE'],
        candidates: 214,
      });
    });

    it('prefers a harmonized single-ingredient application over an unharmonized combination', async () => {
      const apps = [
        app('ANDA211466', [
          {
            brand_name: 'DAPAGLIFLOZIN AND METFORMIN HYDROCHLORIDE',
            ingredients: ['DAPAGLIFLOZIN', 'METFORMIN HYDROCHLORIDE'],
          },
        ]),
        app('NDA020357', [{ brand_name: 'GLUCOPHAGE', ingredients: ['METFORMIN HYDROCHLORIDE'] }], {
          generic_name: ['METFORMIN HYDROCHLORIDE'],
          brand_name: ['GLUCOPHAGE'],
        }),
      ];
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        endpoint === 'drug/drugsfda'
          ? { meta: meta({ total: 214 }), results: apps }
          : fullUpstream(endpoint, params),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.approval?.applicationNumber).toBe('NDA020357');
    });

    it('finds an approval for a drug no label or NDC resolves (troglitazone)', async () => {
      const discontinued = (n: string, brand: string) => ({
        ...app(n, [{ brand_name: brand, ingredients: ['TROGLITAZONE'] }]),
        products: [
          {
            brand_name: brand,
            marketing_status: 'Discontinued',
            active_ingredients: [{ name: 'TROGLITAZONE', strength: '200MG' }],
          },
        ],
      });
      mockQuery.mockImplementation(async (endpoint: string) =>
        endpoint === 'drug/drugsfda'
          ? {
              meta: meta({ total: 2 }),
              results: [discontinued('NDA020720', 'REZULIN'), discontinued('NDA020719', 'PRELAY')],
            }
          : { meta: meta(), results: [] },
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'troglitazone' }),
        ctx,
      );

      expect(result.meta.resolvedVia).toBe('none');
      expect(structuredSearches()['drug/drugsfda']).toBe(selectionSearch('troglitazone'));
      // Equal on every tier, so the lower application number wins (#85).
      expect(result.approval).toMatchObject({
        applicationNumber: 'NDA020719',
        marketingStatus: 'Discontinued',
      });
    });
  });

  /**
   * Issue #131 — a shortage record's own `generic_name` words combinations, salts, and
   * formulations its own way (`… Dextroamphetamine Sulfate Tablet`, `Semaglutide
   * Tablet`), so a brand's key — its label's `openfda.generic_name` — matched none of the
   * records the feed lists for it. The search reads both fields. Shortage records are
   * api.fda.gov's of 2026-12-09, trimmed to the fields the profile reads.
   */
  describe('shortage search reads the harmonized generic name too (#131)', () => {
    /** Letter and digit runs, lowercased: the words openFDA's analyzer makes of a phrase. */
    const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    /** True when `value` holds `phrase`'s words consecutively, as a quoted phrase matches. */
    const holdsPhrase = (value: string, phrase: string) => {
      const [have, want] = [words(value), words(phrase)];
      return have.some((_, i) => want.length > 0 && want.every((w, j) => have[i + j] === w));
    };
    /** Every string at a dotted path of a record, through arrays. */
    const valuesAt = (rec: unknown, path: string) =>
      path
        .split('.')
        .reduce<unknown[]>(
          (nodes, key) =>
            nodes.flatMap((node) => {
              const next = (node as Record<string, unknown> | undefined)?.[key];
              return Array.isArray(next) ? next : next === undefined ? [] : [next];
            }),
          [rec],
        )
        .filter((value): value is string => typeof value === 'string');
    const CLAUSE = /([\w.]+):"((?:[^"\\]|\\.)*)"/g;

    /**
     * The profile's stub, with drug/shortages answered from `feed` as openFDA answers
     * `field:"phrase"` clauses joined by ` OR `: every record a clause matches, in the
     * order listed (newest first). A search of any other shape fails the test.
     */
    const serveWithFeed = (upstream: ProfileUpstream, feed: Record<string, unknown>[]) => {
      const serve = serveProfile(upstream);
      return async (
        endpoint: string,
        params: { search?: string; count?: string; limit?: number },
      ) => {
        if (endpoint !== 'drug/shortages') return serve(endpoint, params);
        const search = params.search ?? '';
        expect(search.replace(CLAUSE, '')).toMatch(/^(?: OR )*$/);
        const clauses = [...search.matchAll(CLAUSE)].map(
          ([, field, phrase]) =>
            [field as string, (phrase as string).replace(/\\(.)/g, '$1')] as const,
        );
        const results = feed.filter((rec) =>
          clauses.some(([field, phrase]) =>
            valuesAt(rec, field).some((value) => holdsPhrase(value, phrase)),
          ),
        );
        return { meta: meta({ total: results.length }), results };
      };
    };

    /** A drug/shortages record and, when openFDA linked a label to it, that label's names. */
    const feedRecord = (o: {
      generic: string;
      status: string;
      company: string;
      presentation: string;
      updated: string;
      availability?: string;
      linked?: { generic: string; brand: string };
    }) => ({
      generic_name: o.generic,
      status: o.status,
      company_name: o.company,
      presentation: o.presentation,
      update_date: o.updated,
      ...(o.availability && { availability: o.availability }),
      ...(o.linked && {
        openfda: { generic_name: [o.linked.generic], brand_name: [o.linked.brand] },
      }),
    });

    const MIXED_SALTS =
      'DEXTROAMPHETAMINE SACCHARATE, AMPHETAMINE ASPARTATE, DEXTROAMPHETAMINE SULFATE, AND AMPHETAMINE SULFATE';
    /** The feed's own name for every mixed-amphetamine-salts tablet. */
    const MIXED_SALTS_TABLET =
      'Amphetamine Aspartate Monohydrate, Amphetamine Sulfate, Dextroamphetamine Saccharate, Dextroamphetamine Sulfate Tablet';
    const SUNRISE_MIXED_SALTS = feedRecord({
      generic: MIXED_SALTS_TABLET,
      status: 'Current',
      company: 'Sunrise Pharmaceutical, Inc.',
      presentation:
        'Amphetamine Aspartate Monohydrate, Amphetamine Sulfate, Dextroamphetamine Saccharate, Dextroamphetamine Sulfate, Tablet, 5 mg; 5 mg; 5 mg; 5 mg (NDC 11534-195-01)',
      updated: '12/02/2026',
      availability: 'Available',
      linked: {
        generic:
          'DEXTROAMPHETAMINE SACCHARATE, AMPHETAMINE ASPARTATE, DEXTROAMPHETAMINE SULFATE AND AMPHETAMINE SULFATE',
        brand:
          'DEXTROAMPHETAMINE SACCHARATE, AMPHETAMINE ASPARTATE, DEXTROAMPHETAMINE SULFATE AND AMPHETAMINE SULFATE',
      },
    });
    const TEVA_ADDERALL = feedRecord({
      generic: MIXED_SALTS_TABLET,
      status: 'Current',
      company: 'Teva Pharmaceuticals USA, Inc.',
      presentation: 'Adderall, Tablet, 2.5 mg; 2.5 mg; 2.5 mg; 2.5 mg (NDC 57844-110-01)',
      updated: '12/01/2026',
      availability: 'Available',
      linked: { generic: MIXED_SALTS, brand: 'ADDERALL' },
    });
    const RYBELSUS = feedRecord({
      generic: 'Semaglutide Tablet',
      status: 'To Be Discontinued',
      company: 'Novo Nordisk, Inc.',
      presentation: 'Rybelsus, Tablet, 3 mg (NDC 0169-4303-30)',
      updated: '06/04/2026',
      linked: { generic: 'ORAL SEMAGLUTIDE', brand: 'RYBELSUS' },
    });
    /** Premixed in 0.9% sodium chloride: only its linked name holds the diluent. */
    const EUGIA_DEXMEDETOMIDINE = feedRecord({
      generic: 'Dexmedetomidine Hydrochloride Injection',
      status: 'Current',
      company: 'Eugia US LLC',
      presentation: 'Dexmedetomidine Hydrochloride, Injection, 4 ug/1 mL (NDC 55150-296-10)',
      updated: '12/03/2026',
      availability: 'Available',
      linked: {
        generic: 'DEXMEDETOMIDINE HYDROCHLORIDE IN 0.9% SODIUM CHLORIDE',
        brand: 'DEXMEDETOMIDINE HYDROCHLORIDE',
      },
    });
    /** No label linked: only its own name holds the ingredient. */
    const DIANEAL = feedRecord({
      generic:
        'Calcium Chloride; Dextrose; Magnesium Chloride; Sodium Chloride; Sodium Lactate Intraperitoneal Injection, Solution',
      status: 'To Be Discontinued',
      company: 'Vantive US Healthcare LLC',
      presentation:
        'DIANEAL PD-2 with Dextrose, Intraperitoneal Injection, Solution, 25.7 mg/100 mL; 4.25 g/100 mL; 5.08 mg/100 mL; 538 mg/100 mL; 448 mg/100 mL (NDC 0941-0429-52)',
      updated: '08/03/2026',
    });

    it("Adderall: shows the brand's own record, which only openfda.generic_name matches", async () => {
      mockQuery.mockImplementation(
        serveWithFeed(
          {
            flagged: [
              labelRecord({
                set: 'f22635fe',
                generic: MIXED_SALTS,
                brand: 'Adderall',
                manufacturer: 'Teva Pharmaceuticals USA, Inc.',
                ndc: '57844-110',
                application: 'ANDA040422',
                original: true,
              }),
            ],
          },
          [SUNRISE_MIXED_SALTS, TEVA_ADDERALL, RYBELSUS],
        ),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Adderall' });

      const structured = result.structuredContent as {
        meta: { fanOutKey: string };
        shortage: Record<string, unknown> | null;
      };
      expect(structured.meta.fanOutKey).toBe(MIXED_SALTS);
      // Sunrise's record is newer, but Teva's names the brand.
      expect(structured.shortage).toEqual({
        status: 'Current',
        availability: 'Available',
        product: 'ADDERALL',
        generic_name: MIXED_SALTS_TABLET,
        company: 'Teva Pharmaceuticals USA, Inc.',
        presentation: 'Adderall, Tablet, 2.5 mg; 2.5 mg; 2.5 mg; 2.5 mg (NDC 57844-110-01)',
        initial_posting_date: null,
        // The shown record's own date, not the newest match's.
        update_date: '12/01/2026',
        namesInput: true,
        total: 2,
        statusCounts: [{ status: 'Current', count: 2 }],
      });
      expect(mockQuery.mock.calls.find(([e]) => e === 'drug/shortages')?.[1]).toEqual({
        search: `generic_name:"${MIXED_SALTS}" OR openfda.generic_name:"${MIXED_SALTS}"`,
        sort: 'update_date:desc',
        limit: 100,
      });
      const text = textOf(result.content);
      expect(text).toContain('**Product:** ADDERALL | **Company:** Teva Pharmaceuticals USA, Inc.');
      expect(text).toContain('**Records:** 2 — by status: Current 2');
      expect(text).not.toContain('No shortage record names');
    });

    it('sodium chloride: counts a record either field matches, a premix in the diluent included', async () => {
      mockQuery.mockImplementation(
        serveWithFeed({}, [EUGIA_DEXMEDETOMIDINE, DIANEAL, SUNRISE_MIXED_SALTS]),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'sodium chloride' });

      // The premix is the newest match; no precision filter drops it.
      expect((result.structuredContent as { shortage: unknown }).shortage).toEqual({
        status: 'Current',
        availability: 'Available',
        product: 'DEXMEDETOMIDINE HYDROCHLORIDE',
        generic_name: 'Dexmedetomidine Hydrochloride Injection',
        company: 'Eugia US LLC',
        presentation: 'Dexmedetomidine Hydrochloride, Injection, 4 ug/1 mL (NDC 55150-296-10)',
        initial_posting_date: null,
        update_date: '12/03/2026',
        namesInput: true,
        total: 2,
        statusCounts: [
          { status: 'Current', count: 1 },
          { status: 'To Be Discontinued', count: 1 },
        ],
      });
      expect(textOf(result.content)).toContain(
        '**Records:** 2 — by status: Current 1, To Be Discontinued 1',
      );
    });

    it('names both searched fields when no record matches, on both surfaces', async () => {
      mockQuery.mockImplementation(serveWithFeed({}, [RYBELSUS, DIANEAL]));

      const result = await runToolContract(drugProfileTool, {
        drug: 'lidocaine and epinephrine',
      });

      const structured = result.structuredContent as { shortage: unknown; degraded: unknown[] };
      expect(structured.shortage).toBeNull();
      expect(structured.degraded).toEqual([]);
      const text = textOf(result.content);
      expect(text).toContain(
        '## Shortage\nNo drug/shortages record matches the fan-out key in generic_name or openfda.generic_name. Records naming the drug another way are not covered; openfda_search_drug_shortages searches any field.',
      );
      expect(text).not.toContain('Not currently listed');
    });

    it('describes the shortage match in both fields, and a null section as no match', () => {
      const { shortage, degraded } = drugProfileTool.output.shape;
      expect(shortage.description).toContain('generic_name or openfda.generic_name');
      expect(shortage.description).not.toContain('none on record');
      expect(shortage.unwrap().shape.total.description).toContain(
        'generic_name or openfda.generic_name',
      );
      expect(degraded.description).not.toContain('genuinely has no FDA record');
    });
  });

  /*
   * #106 — the approval carries its original submission's date, review priority, and
   * class, and each recall row its recall number and status, all read from records
   * the profile already fetches. The pick is tabled at `originalApproval`; these
   * prove the wiring on both surfaces.
   */
  describe('original approval and recall identifiers (#106)', () => {
    type Structured = {
      approval: Record<string, unknown> | null;
      recalls: Array<Record<string, unknown>>;
    };
    /** Drug enforcement records as api.fda.gov returned them on 2026-11-22, trimmed. */
    const ELIQUIS_RECALL = {
      recall_number: 'D-0959-2017',
      status: 'Terminated',
      classification: 'Class I',
      recalling_firm: 'Bristol-myers Squibb Company',
      recall_initiation_date: '20170605',
      report_date: '20170719',
      reason_for_recall:
        'Labeling: Label Mix-up: One bottle of Eliquis 5 mg tablet was found to contain lower-strength Eliquis 2.5 mg tablets only instead of the labeled 5 mg tablets.',
    };
    /** The one drug enforcement report whose recall_number is an empty string. */
    const UNNUMBERED_RECALL = {
      recall_number: '',
      status: 'Ongoing',
      classification: 'Not Yet Classified',
      recalling_firm: 'Premium Health Care LLC',
      recall_initiation_date: '20260508',
      report_date: '20261111',
      reason_for_recall:
        'Microbial Contamination of Sterile Products: Out of specifications results were obtained for bacterial endotoxin.',
    };
    /** The Eliquis profile's upstream, NDA202155 with its submissions, the recall search answering `recalls`. */
    const eliquis = (recalls: unknown[]) => {
      const serve = serveProfile({
        flagged: [],
        unrestricted: [LABELS.eliquisAphena],
        ndc: [{ brand_name: 'Eliquis', generic_name: 'apixaban', product_ndc: '0003-0893' }],
        ownLabel: [],
        selection: {
          results: applications(APPLICATION_ROWS.eliquis).map((app) =>
            app.application_number === 'NDA202155'
              ? { ...app, submissions: submissions(SUBMISSION_ROWS.eliquis) }
              : app,
          ),
          total: 2,
        },
      });
      return async (
        endpoint: string,
        params: { search?: string; count?: string; limit?: number },
      ) =>
        endpoint === 'drug/enforcement'
          ? { meta: meta({ total: recalls.length }), results: recalls }
          : serve(endpoint, params);
    };
    const linesOf = (content: Parameters<typeof textOf>[0]) => textOf(content).split('\n');

    it('keeps the approval and recall fields the profile already returned', async () => {
      mockQuery.mockImplementation(
        eliquis([ELIQUIS_RECALL, { classification: 'Class II', report_date: '20160101' }]),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Eliquis' });

      const structured = result.structuredContent as Structured;
      expect(structured.approval).toMatchObject({
        applicationNumber: 'NDA202155',
        sponsor: 'BRISTOL MYERS SQUIBB',
        marketingStatus: 'Prescription',
        brandNames: ['ELIQUIS'],
        candidates: 2,
      });
      expect(structured.recalls[0]).toMatchObject({
        classification: 'Class I',
        reason: ELIQUIS_RECALL.reason_for_recall,
        recalling_firm: 'Bristol-myers Squibb Company',
        date: '20170605',
      });
      // A report with no initiation date is dated by its report date; omitted fields stay null.
      expect(structured.recalls[1]).toMatchObject({
        classification: 'Class II',
        reason: null,
        recalling_firm: null,
        date: '20160101',
      });
      const lines = linesOf(result.content);
      expect(lines).toContain(
        '**Application number:** NDA202155 | **Sponsor:** BRISTOL MYERS SQUIBB | **Marketing status:** Prescription',
      );
      expect(lines).toContain('**Brand names:** ELIQUIS');
      expect(lines).toContain(`  **Reason:** ${ELIQUIS_RECALL.reason_for_recall}`);
    });

    it('carries the original approval and the recall number and status, on both surfaces', async () => {
      mockQuery.mockImplementation(eliquis([ELIQUIS_RECALL]));

      const result = await runToolContract(drugProfileTool, { drug: 'Eliquis' });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Structured;
      expect(structured.approval).toEqual({
        applicationNumber: 'NDA202155',
        sponsor: 'BRISTOL MYERS SQUIBB',
        marketingStatus: 'Prescription',
        approvalDate: '20121228',
        reviewPriority: 'PRIORITY',
        submissionClass: 'Type 1 - New Molecular Entity',
        brandNames: ['ELIQUIS'],
        candidates: 2,
      });
      expect(structured.recalls).toEqual([
        {
          recall_number: 'D-0959-2017',
          status: 'Terminated',
          classification: 'Class I',
          reason: ELIQUIS_RECALL.reason_for_recall,
          recalling_firm: 'Bristol-myers Squibb Company',
          product: null,
          date: '20170605',
        },
      ]);
      // Read from records already in hand: the profile's request count is unchanged.
      expect(mockQuery).toHaveBeenCalledTimes(10);

      const lines = linesOf(result.content);
      expect(lines).toContain(
        '**Approval date:** 20121228 | **Review priority:** PRIORITY | **Submission class:** Type 1 - New Molecular Entity',
      );
      expect(lines).toContain(
        '- **Recall number:** D-0959-2017 · **Status:** Terminated · **Classification:** Class I · **Recalling firm:** Bristol-myers Squibb Company · **Date:** 20170605',
      );
    });

    it('emits product description, truncates >300 chars, nulls absent product, and adds conditional recall notice (#146)', async () => {
      const longProduct = 'P'.repeat(350);
      const ozempicRecalls = [
        {
          recall_number: 'D-0140-2027',
          status: 'Ongoing',
          classification: 'Class II',
          recalling_firm: 'Victory Medical Center Pharmacy',
          product_description: 'SEMAGLUTIDE/L-CARNITINE 5/50MG/ML (1ML MDV)',
          recall_initiation_date: '20261110',
          reason_for_recall: 'CGMP deviations',
        },
        {
          recall_number: 'D-0141-2027',
          status: 'Ongoing',
          classification: 'Class II',
          recalling_firm: 'Long Desc Firm',
          product_description: longProduct,
          recall_initiation_date: '20261109',
          reason_for_recall: 'Long product test',
        },
        {
          recall_number: 'D-0142-2027',
          status: 'Ongoing',
          classification: 'Class II',
          recalling_firm: 'Missing Product Firm',
          recall_initiation_date: '20261108',
          reason_for_recall: 'Missing product test',
        },
      ];
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
        if (endpoint === 'drug/label') {
          return {
            meta: meta({ total: 1 }),
            results: [
              {
                openfda: {
                  brand_name: ['OZEMPIC'],
                  generic_name: ['SEMAGLUTIDE'],
                  is_original_packager: [true],
                  application_number: ['NDA209637'],
                },
              },
            ],
          };
        }
        if (endpoint === 'drug/enforcement') {
          return { meta: meta({ total: 60 }), results: ozempicRecalls };
        }
        return fullUpstream(endpoint, params as never);
      });

      const brandResult = await runToolContract(drugProfileTool, { drug: 'Ozempic' });
      const brandStructured = brandResult.structuredContent as Structured & { notice?: string };
      expect(brandStructured.recalls[0]?.product).toBe(
        'SEMAGLUTIDE/L-CARNITINE 5/50MG/ML (1ML MDV)',
      );
      expect(brandStructured.recalls[1]?.product).toBe(`${'P'.repeat(300)}...`);
      expect(brandStructured.recalls[2]?.product).toBeNull();
      expect(brandStructured.notice).toContain('openfda_search_recalls');
      expect(brandStructured.notice).toContain('product_description:"Ozempic"');
      const brandText = textOf(brandResult.content);
      expect(brandText).toContain('  **Product:** SEMAGLUTIDE/L-CARNITINE 5/50MG/ML (1ML MDV)');
      expect(brandText).toContain('  **Product:** n/a');
      expect(textOfResult(brandResult)).toContain('product_description:"Ozempic"');

      // When the typed name matches the fan-out key (generic name), no recall notice is raised.
      const genericResult = await runToolContract(drugProfileTool, { drug: 'semaglutide' });
      const genericNotice = (genericResult.structuredContent as { notice?: string }).notice ?? '';
      expect(genericNotice).not.toContain('product_description:');

      // When at least one listed product already names the brand (case-insensitive), no recall notice is raised.
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
        if (endpoint === 'drug/label') {
          return {
            meta: meta({ total: 1 }),
            results: [
              {
                openfda: {
                  brand_name: ['OZEMPIC'],
                  generic_name: ['SEMAGLUTIDE'],
                  is_original_packager: [true],
                  application_number: ['NDA209637'],
                },
              },
            ],
          };
        }
        if (endpoint === 'drug/enforcement') {
          return {
            meta: meta({ total: 1 }),
            results: [
              {
                recall_number: 'D-0617-2021',
                status: 'Terminated',
                classification: 'Class II',
                recalling_firm: 'Novo Nordisk Inc.',
                product_description: 'Ozempic (semaglutide) injection 2 mg/1.5 mL',
                recall_initiation_date: '20210401',
                reason_for_recall: 'Labeling',
              },
            ],
          };
        }
        return fullUpstream(endpoint, params as never);
      });
      const matchedBrandResult = await runToolContract(drugProfileTool, { drug: 'Ozempic' });
      const matchedBrandNotice =
        (matchedBrandResult.structuredContent as { notice?: string }).notice ?? '';
      expect(matchedBrandNotice).not.toContain('product_description:');
    });

    it('reads an empty recall_number as null, on both surfaces', async () => {
      mockQuery.mockImplementation(eliquis([UNNUMBERED_RECALL]));

      const result = await runToolContract(drugProfileTool, { drug: 'Eliquis' });

      const structured = result.structuredContent as Structured;
      expect(structured.recalls[0]).toMatchObject({ recall_number: null, status: 'Ongoing' });
      expect(linesOf(result.content)).toContain(
        '- **Recall number:** n/a · **Status:** Ongoing · **Classification:** Not Yet Classified · **Recalling firm:** Premium Health Care LLC · **Date:** 20260508',
      );
    });

    it('answers null for every new field when the records carry none, through the production parse', async () => {
      // fullUpstream's application has no typed submission and its recall no number or status.
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        fullUpstream(endpoint, params),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Structured;
      expect(structured.approval).toMatchObject({
        applicationNumber: 'NDA020357',
        approvalDate: null,
        reviewPriority: null,
        submissionClass: null,
      });
      expect(structured.recalls[0]).toMatchObject({ recall_number: null, status: null });
      const lines = linesOf(result.content);
      expect(lines).toContain(
        '**Approval date:** n/a | **Review priority:** n/a | **Submission class:** n/a',
      );
      expect(lines).toContain(
        '- **Recall number:** n/a · **Status:** n/a · **Classification:** Class II · **Recalling firm:** Acme Pharma · **Date:** 20240110',
      );
    });

    it('renders no approval-date line when no application matches', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        endpoint === 'drug/drugsfda'
          ? { meta: meta(), results: [] }
          : fullUpstream(endpoint, params),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect((result.structuredContent as Structured).approval).toBeNull();
      expect(textOf(result.content)).not.toContain('**Approval date:**');
    });
  });

  describe('shortage brand selection (#138)', () => {
    const profile = (drug: string, results: unknown[], total = results.length) => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [{ openfda: { generic_name: ['ingredient'], brand_name: [drug] } }],
          shortage: { results, total },
        }),
      );
      return runToolContract(drugProfileTool, { drug });
    };

    it('keeps the first exact presentation when the linked brand is generic', async () => {
      const result = await profile('Marcaine', [
        { openfda: { brand_name: ['BUPIVACAINE HYDROCHLORIDE'] }, presentation: 'Marcaine, 5 mg' },
        { openfda: { brand_name: ['MARCAINE'] }, presentation: 'Marcaine, 10 mg' },
      ]);
      expect(result.structuredContent).toMatchObject({
        shortage: { namesInput: true, presentation: 'Marcaine, 5 mg', total: 2 },
      });
      expect(textOfResult(result)).toContain('**Presentation:** Marcaine, 5 mg');
    });

    it.each([
      { openfda: { brand_name: ['CLEOCIN PHOSPHATE'] } },
      { openfda: { brand_name: ['Clindamycin', 'CLEOCIN PHOSPHATE'] } },
      { presentation: 'CLEOCIN PHOSPHATE, Injection' },
      { openfda: { brand_name: 'Clindamycin' }, presentation: 'CLEOCIN PHOSPHATE, Injection' },
    ])('discloses a longer name from %j on both surfaces', async (record) => {
      const result = await profile('Cleocin', [
        { openfda: { brand_name: 'Cleocinex' }, presentation: 'Other, Cleocin' },
        { presentation: 'Other Cleocin Phosphate, Injection' },
        { ...record, status: 'Current', company_name: 'Pfizer' },
        { presentation: 'Cleocin XR', status: 'Resolved' },
      ]);
      const match = 'CLEOCIN PHOSPHATE';
      expect(result.structuredContent).toMatchObject({
        shortage: {
          namesInput: true,
          company: 'Pfizer',
          status: 'Current',
          total: 4,
          statusCounts: [
            { status: null, count: 2 },
            { status: 'Current', count: 1 },
            { status: 'Resolved', count: 1 },
          ],
        },
        notice: expect.stringContaining(match),
      });
      for (const surface of [
        (result.structuredContent as { notice: string }).notice,
        textOfResult(result),
      ]) {
        expect(surface).toContain(match);
        expect(surface).toContain('name alone');
        expect(surface).toContain('formulation or strength');
        expect(surface).not.toContain('No shortage record names');
      }
    });

    it('keeps a matching harmonized qualifier even when the lead drops it', async () => {
      const result = await profile('Marcaine', [
        { openfda: { brand_name: ['MARCAINE WITH EPINEPHRINE'] } },
        { openfda: { brand_name: ['MARCAINE SPINAL'] }, presentation: 'Marcaine, Injection' },
        { openfda: { brand_name: ['MARCAINE'] }, company_name: 'Hospira' },
      ]);
      expect(result.structuredContent).toMatchObject({
        shortage: { product: 'MARCAINE', namesInput: true },
      });
      expect(textOfResult(result)).toContain('**Product:** MARCAINE | **Company:** Hospira');
      expect(textOfResult(result)).not.toContain('name alone');
    });

    it('shows an exact linked name even when it follows another brand', async () => {
      const result = await profile('Marcaine', [
        { openfda: { brand_name: ['MARCAINE SPINAL', 'MARCAINE'] } },
      ]);
      expect(result.structuredContent).toMatchObject({
        shortage: { product: 'MARCAINE', namesInput: true },
      });
      expect(textOfResult(result)).toContain('**Product:** MARCAINE |');
      expect(textOfResult(result)).not.toContain('name alone');
    });

    it('limits a negative finding to the examined records', async () => {
      const result = await profile(
        'Cleocin',
        Array(100).fill({ presentation: 'Other, Cleocin' }),
        101,
      );
      expect(result.structuredContent).toMatchObject({
        shortage: { namesInput: false, total: 101 },
        notice: expect.stringContaining('newest 100 of 101'),
      });
      expect(textOfResult(result)).toContain('No shortage record among the newest 100 names');
    });
  });

  /*
   * #157 — with no brand match, the newest record the feed lists for the ingredient alone
   * is shown ahead of a combination or premix, and a notice says how the feed lists the
   * records when none is. Records as api.fda.gov returned them on 2026-12-21. What counts
   * as alone is tabled at `isIngredientAlone`; these prove the selection and the wiring.
   */
  describe("an ingredient's own shortage record (#157)", () => {
    const record = (
      generic: string,
      form: string,
      brand: string,
      presentation: string,
      status = 'Current',
    ) =>
      shortageRecord({
        generic,
        form,
        status,
        company: `Company of ${brand}`,
        presentation,
        brand,
        updated: '12/15/2026',
      });
    /** Lists under clindamycin alone: only its linked label's name holds the diluent. */
    const CLINDAMYCIN_PREMIX = record(
      'Clindamycin Phosphate Injection',
      'Injection',
      'CLINDAMYCIN IN 5 PERCENT DEXTROSE',
      'Clindamycin Phosphate In 5% Dextrose In Plastic Container, Injection, 18 mg/1 mL (NDC 72572-076-24)',
    );
    const DEXTROSE_50 = record(
      'Dextrose Monohydrate 50% Injection',
      'Injection',
      'DEXTROSE MONOHYDRATE',
      'Dextrose Monohydrate 50%, Injection, 25 g/50 mL (NDC 76329-3302-1)',
    );
    const DEXTROSE_10 = record(
      'Dextrose Monohydrate 10% Injection',
      'Injection',
      'DEXTROSE',
      'Dextrose Monohydrate 10%, Injection, 10 g/100 mL (NDC 0264-7520-20)',
      'To Be Discontinued',
    );
    const XYLOCAINE_EPINEPHRINE = record(
      'Epinephrine Bitartrate, Lidocaine Hydrochloride Injection',
      'Injection',
      'XYLOCAINE',
      'Xylocaine, Injection, .01 mg/1 mL; 20 mg/1 mL (NDC 63323-483-27)',
    );
    const SENSORCAINE = record(
      'Bupivacaine Hydrochloride, Epinephrine Bitartrate Injection',
      'Injection',
      'SENSORCAINE',
      'Sensorcaine, Injection, 2.5 mg/1 mL; .0091 mg/1 mL (NDC 63323-461-57)',
    );
    const LIDOCAINE = record(
      'Lidocaine Hydrochloride Injection',
      'Injection',
      'LIDOCAINE HYDROCHLORIDE',
      'Lidocaine Hydrochloride, Injection, 20 mg/1 mL (NDC 76329-3390-1)',
    );
    const QUINAPRIL_HCTZ = record(
      'Quinapril/Hydrochlorothiazide Tablet',
      'Tablet',
      'QUINAPRIL AND HYDROCHLOROTHIAZIDE',
      'Quinapril/Hydrochlorothiazide, Tablet, 25 mg; 20 mg (NDC 62135-669-90)',
    );
    const DONEPEZIL_MEMANTINE = record(
      'Donepezil Hydrochloride; Memantine Hydrochloride Capsule, Extended Release',
      'Capsule, Extended Release',
      'MEMANTINE AND DONEPEZIL HYDROCHLORIDES EXTENDED-RELEASE',
      'Donepezil Hydrochloride; Memantine Hydrochloride, Capsule, Extended Release, 10 mg; 28 mg (NDC 69238-1247-3)',
      'To Be Discontinued',
    );

    type Structured = {
      meta: { fanOutKey: string };
      shortage: Record<string, unknown>;
      notice?: string;
    };
    /** A profile of `drug`, resolved on a label naming `generic`, whose shortage search answers `records`. */
    const profile = async (
      drug: string,
      records: unknown[],
      { generic = drug, total }: { generic?: string; total?: number } = {},
    ) => {
      const serve = serveProfile({
        flagged: [{ openfda: { generic_name: [generic], brand_name: [drug] } }],
        shortage: { results: records, ...(total !== undefined && { total }) },
      });
      // No recalls, so the notices under test stand alone.
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) =>
        endpoint === 'drug/enforcement' ? { meta: meta(), results: [] } : serve(endpoint, params),
      );
      const result = await runToolContract(drugProfileTool, { drug });
      return { structured: result.structuredContent as Structured, text: textOfResult(result) };
    };
    const NOT_ALONE = /None of the .*matching shortage records/;

    it('dextrose: shows its own newest record over a newer premix, counts unchanged', async () => {
      const { structured, text } = await profile('dextrose', [
        CLINDAMYCIN_PREMIX,
        DEXTROSE_50,
        DEXTROSE_10,
      ]);

      expect(structured.shortage).toEqual({
        status: 'Current',
        availability: null,
        product: 'DEXTROSE MONOHYDRATE',
        generic_name: 'Dextrose Monohydrate 50% Injection',
        company: 'Company of DEXTROSE MONOHYDRATE',
        presentation: 'Dextrose Monohydrate 50%, Injection, 25 g/50 mL (NDC 76329-3302-1)',
        initial_posting_date: null,
        update_date: '12/15/2026',
        namesInput: true,
        total: 3,
        statusCounts: [
          { status: 'Current', count: 2 },
          { status: 'To Be Discontinued', count: 1 },
        ],
      });
      expect(structured.notice).toBeUndefined();
      expect(text).toContain('**Product:** DEXTROSE MONOHYDRATE | **Company:**');
      expect(text).toContain('**Generic name:** Dextrose Monohydrate 50% Injection');
      expect(text).toContain('**Records:** 3 — by status: Current 2, To Be Discontinued 1');
      expect(text).not.toMatch(NOT_ALONE);
    });

    it('hydrochlorothiazide: names the one combination the feed lists, on both surfaces', async () => {
      const { structured, text } = await profile('hydrochlorothiazide', [
        QUINAPRIL_HCTZ,
        QUINAPRIL_HCTZ,
      ]);

      const notice =
        'None of the matching shortage records is listed under `hydrochlorothiazide` alone; they are listed as `Quinapril/Hydrochlorothiazide Tablet`.';
      expect(structured.notice).toBe(notice);
      expect(text).toContain(notice);
      expect(structured.shortage).toMatchObject({
        product: 'QUINAPRIL AND HYDROCHLOROTHIAZIDE',
        generic_name: 'Quinapril/Hydrochlorothiazide Tablet',
        namesInput: true,
        total: 2,
      });
      expect(text).toContain('**Generic name:** Quinapril/Hydrochlorothiazide Tablet');
    });

    it('epinephrine: shows the newest record and lists each distinct name once, in record order', async () => {
      const { structured } = await profile('epinephrine', [
        XYLOCAINE_EPINEPHRINE,
        SENSORCAINE,
        XYLOCAINE_EPINEPHRINE,
      ]);

      expect(structured.shortage).toMatchObject({ product: 'XYLOCAINE', total: 3 });
      expect(structured.notice).toBe(
        'None of the matching shortage records is listed under `epinephrine` alone; they are listed as `Epinephrine Bitartrate, Lidocaine Hydrochloride Injection`, `Bupivacaine Hydrochloride, Epinephrine Bitartrate Injection`.',
      );
    });

    it('lists every distinct name read, with no cap', async () => {
      const names = Array.from({ length: 100 }, (_, i) => `Drug${i} and Epinephrine Injection`);
      const { structured } = await profile(
        'epinephrine',
        names.map((name) => record(name, 'Injection', 'BRAND', 'Brand, Injection')),
      );

      expect(structured.notice).toBe(
        `None of the matching shortage records is listed under \`epinephrine\` alone; they are listed as ${names.map((name) => `\`${name}\``).join(', ')}.`,
      );
    });

    it.each([
      [100, 'None of the matching shortage records is listed under'],
      [101, 'None of the newest 100 matching shortage records is listed under'],
    ])('with %d matches, opens "%s"', async (total, opening) => {
      const { structured } = await profile('epinephrine', Array(100).fill(XYLOCAINE_EPINEPHRINE), {
        total,
      });

      expect(structured.notice?.startsWith(opening)).toBe(true);
      // The count notice stands after it, and only above 100.
      expect(structured.notice?.endsWith('newest 100 of 101 matching records.')).toBe(total > 100);
    });

    it('shows an older record for the ingredient alone, wherever it sits among those read', async () => {
      const { structured } = await profile('epinephrine', [
        ...Array(98).fill(XYLOCAINE_EPINEPHRINE),
        record('Epinephrine Injection', 'Injection', 'EPINEPHRINE', 'Epinephrine, newer'),
        record('Epinephrine Injection', 'Injection', 'EPINEPHRINE', 'Epinephrine, older'),
      ]);

      expect(structured.shortage).toMatchObject({ presentation: 'Epinephrine, newer', total: 100 });
      expect(structured.notice).toBeUndefined();
    });

    it('Adrenalin: a brand with no brand match carries the notice under its generic key', async () => {
      const { structured, text } = await profile(
        'Adrenalin',
        [XYLOCAINE_EPINEPHRINE, SENSORCAINE],
        {
          generic: 'EPINEPHRINE',
        },
      );

      expect(structured.meta.fanOutKey).toBe('EPINEPHRINE');
      expect(structured.shortage).toMatchObject({ product: 'XYLOCAINE', namesInput: false });
      expect(structured.notice).toBe(
        'None of the matching shortage records is listed under `EPINEPHRINE` alone; they are listed as `Epinephrine Bitartrate, Lidocaine Hydrochloride Injection`, `Bupivacaine Hydrochloride, Epinephrine Bitartrate Injection`.',
      );
      expect(text).toContain(
        'No shortage record names `Adrenalin` itself; the record above matched the fan-out key.',
      );
    });

    it("prefers the generic key's own record for a brand with no brand match", async () => {
      const { structured, text } = await profile('Ztlido', [XYLOCAINE_EPINEPHRINE, LIDOCAINE], {
        generic: 'LIDOCAINE HYDROCHLORIDE',
      });

      expect(structured.shortage).toMatchObject({
        generic_name: 'Lidocaine Hydrochloride Injection',
        namesInput: false,
      });
      expect(structured.notice).toBeUndefined();
      // The record shown is the older of the two.
      expect(text).toContain('the record above matched the fan-out key.');
      expect(text).not.toContain('newest for the fan-out key');
    });

    it('Xylocaine: a brand match outranks a newer record for the ingredient alone, with no notice', async () => {
      const { structured } = await profile('Xylocaine', [LIDOCAINE, XYLOCAINE_EPINEPHRINE], {
        generic: 'LIDOCAINE HYDROCHLORIDE',
      });

      expect(structured.shortage).toMatchObject({ product: 'XYLOCAINE', namesInput: true });
      expect(structured.notice).toBeUndefined();
    });

    it.each([
      ['a slash', 'quinapril/hydrochlorothiazide', undefined, [QUINAPRIL_HCTZ]],
      [
        'a diluent after "in"',
        'clindamycin in 5 percent dextrose',
        undefined,
        [CLINDAMYCIN_PREMIX],
      ],
      [
        'a typed semicolon, a space by the time it keys the search',
        'Donepezil Hydrochloride; Memantine Hydrochloride',
        undefined,
        [DONEPEZIL_MEMANTINE],
      ],
      [
        "a resolved generic's semicolon",
        'Namzaric',
        'DONEPEZIL HYDROCHLORIDE; MEMANTINE HYDROCHLORIDE',
        [DONEPEZIL_MEMANTINE],
      ],
    ])(
      'takes the newest record, with no notice, for a key naming a combination: %s',
      async (_why, drug, generic, records) => {
        const single = record(
          'Memantine Hydrochloride Capsule',
          'Capsule',
          'MEMANTINE',
          'Memantine',
        );
        const { structured } = await profile(drug, [...records, single], {
          ...(generic && { generic }),
        });

        expect(structured.meta.fanOutKey).not.toContain(';');
        expect(structured.shortage.generic_name).toBe(records[0]!.generic_name);
        expect(structured.notice).toBeUndefined();
      },
    );

    it.each([
      ['a typed name', 'epinephrine;', undefined],
      ['a typed name, a comma the key keeps', 'epinephrine,', undefined],
      ['a resolved generic', 'Adrenalin', 'EPINEPHRINE;'],
    ])('reads a trailing separator on %s as joining nothing', async (_why, drug, generic) => {
      const { structured } = await profile(drug, [XYLOCAINE_EPINEPHRINE], {
        ...(generic && { generic }),
      });

      expect(structured.notice).toMatch(NOT_ALONE);
    });

    it('says nothing of how records are listed when none carries a name', async () => {
      const { structured, text } = await profile('epinephrine', [{ status: 'Current' }]);

      expect(structured.shortage).toMatchObject({ status: 'Current', generic_name: null });
      expect(structured.notice).toBeUndefined();
      expect(text).toContain('## Shortage\n**Status:** Current');
      expect(text.slice(text.indexOf('## Shortage'))).toContain('**Generic name:** n/a');
    });

    it('describes the selection, the shown name, and the notice', () => {
      const { shortage } = drugProfileTool.output.shape;
      expect(shortage.description).toContain('ingredient alone');
      expect(shortage.unwrap().shape.generic_name.description).toContain('generic_name');
      expect(drugProfileTool.enrichment!.notice.description).toContain('ingredient alone');
    });
  });

  // Issue #26 — every section failure used to be swallowed into an empty best-effort
  // result, so an invalid API key was reported as a drug that could not be resolved.
  describe('section failure classification (#26)', () => {
    it('propagates a configuration error alongside rejected URLs', async () => {
      const failure = new McpError(JsonRpcErrorCode.ConfigurationError, 'Invalid configuration');
      mockQuery.mockImplementation(async (endpoint: string) => {
        if (endpoint === 'drug/shortages') throw failure;
        throw new McpError(JsonRpcErrorCode.InvalidRequest, 'URI too long', { status: 414 });
      });

      await expect(drugProfileTool.handler({ drug: 'Cleocin' }, ctx)).rejects.toBe(failure);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('propagates an auth failure instead of reporting an unresolved drug', async () => {
      mockQuery.mockRejectedValue(
        unauthorized('openFDA API key is missing or invalid.', { reason: 'unauthorized' }),
      );

      const err = (await Promise.resolve(drugProfileTool.handler({ drug: 'metformin' }, ctx)).catch(
        (e: unknown) => e,
      )) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.Unauthorized);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('stops before the fan-out when identity resolution fails globally', async () => {
      mockQuery.mockRejectedValue(
        forbidden('Access to this openFDA endpoint is forbidden.', { reason: 'forbidden' }),
      );

      await expect(
        drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'metformin' }), ctx),
      ).rejects.toThrow(McpError);
      // Only the first round — the label search and the approval selection beside it (#85).
      expect(mockQuery.mock.calls.map(([endpoint]) => endpoint)).toEqual([
        'drug/label',
        'drug/drugsfda',
      ]);
    });

    it('propagates cancellation rather than returning a half-built profile', async () => {
      mockQuery.mockRejectedValue(
        new McpError(JsonRpcErrorCode.InternalError, 'Request was aborted.', {
          errorSource: 'FetchAborted',
        }),
      );

      const err = (await Promise.resolve(drugProfileTool.handler({ drug: 'metformin' }, ctx)).catch(
        (e: unknown) => e,
      )) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.message).toMatch(/aborted/i);
    });

    it('reports a per-section failure in structuredContent and content[]', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) => {
        if (endpoint === 'drug/enforcement') {
          throw serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          });
        }
        return fullUpstream(endpoint, params);
      });

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.degraded).toEqual([
        {
          section: 'recalls',
          reason: 'upstream_error',
          message: expect.stringContaining('gateway timeout'),
        },
      ]);
      expect(result.recalls).toEqual([]);
      expect(result.label).not.toBeNull();

      const text = textOf(drugProfileTool.format!(result));
      expect(text).toContain('## Degraded');
      expect(text).toContain('recalls');
      expect(text).toContain('upstream_error');
      expect(text).toContain('gateway timeout');

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('recalls (upstream_error)');
      expect(notice).not.toMatch(/spelling/i);
    });

    it('collapses the three adverse-event sub-queries into one degraded entry', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) => {
        if (endpoint === 'drug/event') {
          throw serviceUnavailable('openFDA upstream error: shard failure', {
            reason: 'upstream_error',
          });
        }
        return fullUpstream(endpoint, params);
      });

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(mockQuery.mock.calls.filter(([endpoint]) => endpoint === 'drug/event')).toHaveLength(
        3,
      );
      expect(result.degraded.map((d) => d.section)).toEqual(['adverse_events']);
      expect(result.adverse_events).toBeNull();
    });

    /**
     * Any one adverse-event sub-query failing leaves the section unknown: no
     * bucket sum or zero stands in for the figure that failed, and the reactions
     * that did arrive are not reported beside a fabricated total (#63).
     */
    it.each([
      ['the match total', (params: { count?: string }) => params.count === undefined],
      ['the serious tally', (params: { count?: string }) => params.count === 'serious'],
      [
        'the reaction tally',
        (params: { count?: string }) => params.count?.startsWith('patient.reaction') === true,
      ],
    ])('nulls adverse_events when %s fails alone', async (_name, failing) => {
      mockQuery.mockImplementation(
        async (endpoint: string, params: { count?: string; limit?: number }) => {
          if (endpoint === 'drug/event' && failing(params)) {
            throw serviceUnavailable('openFDA upstream error: shard failure', {
              reason: 'upstream_error',
            });
          }
          return fullUpstream(endpoint, params);
        },
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.adverse_events).toBeNull();
      expect(result.degraded).toEqual([
        {
          section: 'adverse_events',
          reason: 'upstream_error',
          message: expect.stringContaining('shard failure'),
        },
      ]);
      // Every other section still resolves.
      expect(result.label).not.toBeNull();
      expect(result.recalls).toHaveLength(1);
      expect(getEnrichment(ctx).sectionsFound).toBe(4);
      expect(getEnrichment(ctx).notice).toMatch(
        /Partial profile .* adverse_events \(upstream_error\)/,
      );

      const text = textOf(drugProfileTool.format!(result));
      expect(text).toContain('Unknown — the adverse-event search failed upstream (see Degraded).');
      expect(text).not.toContain('No adverse-event data.');
      expect(text).not.toContain('**Total reports:**');
      expect(text).toContain('## Degraded (1 section)');
    });

    it('propagates cancellation of the match total rather than reporting the section degraded', async () => {
      mockQuery.mockImplementation(
        async (endpoint: string, params: { count?: string; limit?: number }) => {
          if (endpoint === 'drug/event' && params.count === undefined) {
            throw new McpError(JsonRpcErrorCode.InternalError, 'Request was aborted.', {
              errorSource: 'FetchAborted',
            });
          }
          return fullUpstream(endpoint, params);
        },
      );

      const err = (await Promise.resolve(
        drugProfileTool.handler(drugProfileTool.input.parse({ drug: 'metformin' }), ctx),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.message).toMatch(/aborted/i);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('never blames spelling when every section failed upstream', async () => {
      mockQuery.mockRejectedValue(
        serviceUnavailable('openFDA upstream error: HTTP 503', { reason: 'upstream_error' }),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.meta.resolvedVia).toBe('none');
      expect(getEnrichment(ctx).sectionsFound).toBe(0);
      expect(result.degraded.length).toBeGreaterThan(0);
      const notice = getEnrichment(ctx).notice as string;
      expect(notice).not.toMatch(/spelling/i);
      expect(notice).toMatch(/failed upstream/i);
      expect(notice).toMatch(/identity was not resolved/i);
    });

    it('leaves degraded empty on a fully resolved profile', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { count?: string }) =>
        fullUpstream(endpoint, params),
      );

      const result = await drugProfileTool.handler(
        drugProfileTool.input.parse({ drug: 'metformin' }),
        ctx,
      );

      expect(result.degraded).toEqual([]);
      expect(textOf(drugProfileTool.format!(result))).not.toContain('## Degraded');
    });
  });

  /**
   * Issue #85 — identity, label, approval, and shortage were each the first record
   * an arbitrary openFDA window returned, so a repackager's label, a biosimilar's, a
   * generic's application, or another product's shortage read as the drug's. Each
   * section is now chosen by a rule and names the product it describes.
   */
  describe('product selection (#85)', () => {
    type Structured = {
      identity: Record<string, unknown>;
      label: Record<string, unknown> | null;
      approval: Record<string, unknown> | null;
      shortage: Record<string, unknown> | null;
      degraded: Array<{ section: string; reason: string; message: string }>;
      notice?: string;
    };
    const labelSearches = () =>
      mockQuery.mock.calls
        .filter(([endpoint]) => endpoint === 'drug/label')
        .map(([, params]) => (params as { search: string }).search);
    const METFORMIN: ProfileUpstream = {
      flagged: [LABELS.zituvimet, LABELS.westminsterMetformin],
      unrestricted: [LABELS.asMedicationMetformin],
      ownLabel: [],
      selection: { results: applications(APPLICATION_ROWS.metformin), total: 28 },
      shortage: { results: METFORMIN_SHORTAGES },
    };

    it('metformin: an original-packager label, the GLUCOPHAGE application, each naming its own', async () => {
      mockQuery.mockImplementation(serveProfile(METFORMIN));

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as Structured;
      expect(structured.identity).toMatchObject({
        product_ndc: '69367-412',
        manufacturer: 'Westminster Pharmaceuticals, LLC',
        application_number: 'ANDA203832',
        is_original_packager: true,
      });
      expect(structured.approval).toEqual({
        applicationNumber: 'NDA020357',
        sponsor: 'EMD SERONO INC',
        marketingStatus: 'Discontinued',
        approvalDate: null,
        reviewPriority: null,
        submissionClass: null,
        brandNames: ['GLUCOPHAGE'],
        candidates: 28,
      });
      // GLUCOPHAGE has no original-packager label, so the one in hand stays; the
      // unrestricted search (the repackager's 50090-7011) never runs.
      expect(labelSearches()).toEqual([
        flaggedLabelSearch('metformin'),
        ownLabelSearch('NDA020357'),
      ]);
      expect(mockQuery).toHaveBeenCalledTimes(8);
      expect(structured.degraded).toEqual([]);

      const text = textOf(result.content);
      expect(text).toContain(
        '**Manufacturer:** Westminster Pharmaceuticals, LLC | **Application number:** ANDA203832 | **Original packager:** yes',
      );
      expect(text).toContain(
        '**Application number:** NDA020357 | **Sponsor:** EMD SERONO INC | **Marketing status:** Discontinued',
      );
      expect(text).toContain('**Brand names:** GLUCOPHAGE');
      expect(text).toContain(
        'The identity and label above come from ANDA203832, a different application.',
      );
    });

    it('metformin: names both Mylan presentations the shortage records cover', async () => {
      mockQuery.mockImplementation(serveProfile(METFORMIN));

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect((result.structuredContent as Structured).shortage).toEqual({
        status: 'To Be Discontinued',
        availability: null,
        product: 'METFORMIN HYDROCHLORIDE',
        generic_name: 'Metformin Hydrochloride Tablet, Extended Release',
        company: 'Mylan Pharmaceuticals Inc., a Viatris Company',
        presentation:
          'Metformin Hydrochloride, Tablet, Extended Release, 1000 mg (NDC 0378-6001-91)',
        initial_posting_date: null,
        update_date: '10/22/2026',
        namesInput: true,
        total: 2,
        statusCounts: [{ status: 'To Be Discontinued', count: 2 }],
      });
      const text = textOf(result.content);
      expect(text).toContain(
        '**Product:** METFORMIN HYDROCHLORIDE | **Company:** Mylan Pharmaceuticals Inc., a Viatris Company',
      );
      expect(text).toContain(
        '**Presentation:** Metformin Hydrochloride, Tablet, Extended Release, 1000 mg (NDC 0378-6001-91)',
      );
      expect(text).toContain('**Records:** 2 — by status: To Be Discontinued 2');
      expect(text).not.toContain('No shortage record names');
      expect(mockQuery.mock.calls.find(([e]) => e === 'drug/shortages')?.[1]).toMatchObject({
        sort: 'update_date:desc',
        limit: 100,
      });
    });

    it('tallies shortage statuses most frequent first, whatever order the records come in', async () => {
      const record = (status: string, ndc: string) =>
        shortageRecord({
          generic: 'Metformin Hydrochloride Tablet',
          form: 'Tablet',
          status,
          company: 'Mylan Pharmaceuticals Inc., a Viatris Company',
          presentation: `Metformin Hydrochloride, Tablet, 500 mg (NDC ${ndc})`,
          brand: 'METFORMIN HYDROCHLORIDE',
          updated: '10/22/2026',
        });
      // First seen: Current, Resolved, To Be Discontinued; neither that order nor its reverse is the answer.
      const shortages = [
        record('Current', '0378-0001-01'),
        record('Resolved', '0378-0002-01'),
        record('To Be Discontinued', '0378-0003-01'),
        record('To Be Discontinued', '0378-0004-01'),
        record('Current', '0378-0005-01'),
        record('To Be Discontinued', '0378-0006-01'),
      ];
      mockQuery.mockImplementation(
        serveProfile({ ...METFORMIN, shortage: { results: shortages } }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const shortage = (result.structuredContent as Structured).shortage as {
        statusCounts: unknown;
      };
      expect(shortage.statusCounts).toEqual([
        { status: 'To Be Discontinued', count: 3 },
        { status: 'Current', count: 2 },
        { status: 'Resolved', count: 1 },
      ]);
      expect(textOf(result.content)).toContain(
        '**Records:** 6 — by status: To Be Discontinued 3, Current 2, Resolved 1',
      );
    });

    it("adalimumab: a biosimilar's label gives way to BLA125057's original-packager label", async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [LABELS.idacio, LABELS.cyltezo],
          ownLabel: [LABELS.humiraCordavis, LABELS.humiraAbbvie],
          selection: { results: applications(APPLICATION_ROWS.adalimumab), total: 11 },
          shortage: { results: ADALIMUMAB_SHORTAGES },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'adalimumab' });

      const structured = result.structuredContent as Structured & {
        meta: { fanOutKey: string; resolvedVia: string };
      };
      expect(structured.approval).toMatchObject({
        applicationNumber: 'BLA125057',
        brandNames: ['HUMIRA'],
      });
      expect(structured.identity).toMatchObject({
        generic_name: 'ADALIMUMAB',
        application_number: 'BLA125057',
        is_original_packager: true,
      });
      expect(structured.identity.generic_name).not.toBe('ADALIMUMAB-AACF');
      expect(structured.label?.indications).toContain('Cordavis Limited');
      // The key comes from the name's own resolution, before the label moved (#82).
      expect(structured.meta).toMatchObject({ fanOutKey: 'adalimumab', resolvedVia: 'label' });
      expect(mockQuery).toHaveBeenCalledTimes(8);
      expect(textOf(result.content)).not.toContain('a different application');
    });

    it("Humira: the brand's own label and application in 7 requests; the shortage names Hyrimoz", async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [LABELS.humiraCordavis, LABELS.humiraAbbvie],
          selection: { results: applications(APPLICATION_ROWS.humira), total: 1 },
          shortage: { results: ADALIMUMAB_SHORTAGES },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Humira' });

      const structured = result.structuredContent as Structured;
      expect(structured.approval).toMatchObject({ applicationNumber: 'BLA125057' });
      expect(structured.identity).toMatchObject({ application_number: 'BLA125057' });
      // The label in hand is already BLA125057's own: no by-application lookup.
      expect(labelSearches()).toEqual([flaggedLabelSearch('Humira')]);
      expect(mockQuery).toHaveBeenCalledTimes(7);
      expect(structured.shortage).toEqual({
        status: 'To Be Discontinued',
        availability: null,
        product: 'HYRIMOZ',
        generic_name: 'Adalimumab-adaz Injection',
        company: 'Sandoz Inc.',
        presentation: 'Hyrimoz, Injection, 80 mg/.8 mL (NDC 61314-454-36)',
        initial_posting_date: null,
        update_date: '01/13/2026',
        namesInput: false,
        total: 6,
        statusCounts: [{ status: 'To Be Discontinued', count: 6 }],
      });

      const text = textOf(result.content, 0);
      expect(text).toContain('**Product:** HYRIMOZ | **Company:** Sandoz Inc.');
      expect(text).toContain('**Records:** 6 — by status: To Be Discontinued 6');
      const html = renderCommonMark(text);
      expect(html).toContain(
        'No shortage record names <code>Humira</code> itself; the record above matched the fan-out key.',
      );
      // The heading's name, the fan-out key, and the shortage line's name.
      expect(codeLiteralsIn(html)).toEqual(['Humira', 'ADALIMUMAB', 'Humira']);
    });

    it("shows a brand's own shortage record ahead of a newer one for the same ingredient", async () => {
      const simlandi = ADALIMUMAB_SHORTAGES[5]!;
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [
            labelRecord({
              set: 's-simlandi',
              generic: 'ADALIMUMAB-RYVK',
              brand: 'Simlandi',
              manufacturer: 'Teva Pharmaceuticals USA, Inc.',
              ndc: '51759-274',
              application: 'BLA761299',
              original: true,
            }),
          ],
          shortage: { results: ADALIMUMAB_SHORTAGES.slice(0, 1).concat(simlandi) },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Simlandi' });

      expect((result.structuredContent as Structured).shortage).toMatchObject({
        product: 'SIMLANDI',
        company: 'Teva Pharmaceuticals USA, Inc.',
        namesInput: true,
        total: 2,
      });
    });

    it('Lipitor: label and approval both NDA020702, in 7 requests', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [LABELS.lipitorViatris],
          selection: { results: applications(APPLICATION_ROWS.lipitor), total: 1 },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Lipitor' });

      const structured = result.structuredContent as Structured;
      expect(structured.approval).toMatchObject({
        applicationNumber: 'NDA020702',
        brandNames: ['LIPITOR'],
      });
      expect(structured.identity).toMatchObject({
        application_number: 'NDA020702',
        manufacturer: 'Viatris Specialty LLC',
      });
      expect(mockQuery).toHaveBeenCalledTimes(7);
    });

    it('names the picked application on identity when the label lists it beside another', async () => {
      const lipitor = LABELS.lipitorViatris;
      const listingBoth = {
        ...lipitor,
        openfda: { ...lipitor.openfda, application_number: ['ANDA090000', 'NDA020702'] },
      };
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [listingBoth],
          selection: { results: applications(APPLICATION_ROWS.lipitor), total: 1 },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Lipitor' });

      expect((result.structuredContent as Structured).identity).toMatchObject({
        application_number: 'NDA020702',
      });
      expect(textOf(result.content)).not.toContain('a different application');
      // The label already lists the pick, so no by-application lookup runs.
      expect(mockQuery).toHaveBeenCalledTimes(7);
    });

    it('names the looked-up application on identity when the label it finds lists it beside another', async () => {
      const glucophage = labelRecord({
        set: 'glucophage-1',
        generic: 'METFORMIN HYDROCHLORIDE',
        brand: 'Glucophage',
        manufacturer: 'EMD Serono Inc',
        ndc: '0000-0001',
        application: 'ANDA000001',
        original: true,
      });
      const listingBoth = {
        ...glucophage,
        openfda: { ...glucophage.openfda, application_number: ['ANDA000001', 'NDA020357'] },
      };
      mockQuery.mockImplementation(serveProfile({ ...METFORMIN, ownLabel: [listingBoth] }));

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect((result.structuredContent as Structured).identity).toMatchObject({
        manufacturer: 'EMD Serono Inc',
        application_number: 'NDA020357',
      });
    });

    it('apixaban: the reference NDA, never the tentative approval', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [LABELS.apixabanIndoco],
          ownLabel: [],
          selection: { results: applications(APPLICATION_ROWS.apixaban), total: 4 },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'apixaban' });

      const structured = result.structuredContent as Structured;
      expect(structured.approval).toMatchObject({
        applicationNumber: 'NDA202155',
        marketingStatus: 'Prescription',
      });
      expect(structured.identity).toMatchObject({
        application_number: 'ANDA209898',
        manufacturer: 'Indoco Remedies Limited',
      });
    });

    it("Eliquis: only repackager labels — still resolves, and says the label is not an original packager's", async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [],
          unrestricted: [LABELS.eliquisAphena],
          ndc: [{ brand_name: 'Eliquis', generic_name: 'apixaban', product_ndc: '0003-0893' }],
          ownLabel: [],
          selection: { results: applications(APPLICATION_ROWS.eliquis), total: 2 },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Eliquis' });

      const structured = result.structuredContent as Structured & {
        meta: { resolvedVia: string };
      };
      expect(structured.meta.resolvedVia).toBe('label');
      expect(structured.identity).toMatchObject({
        product_ndc: '71610-811',
        manufacturer: 'Aphena Pharma Solutions - Tennessee, LLC',
        application_number: 'NDA202155',
        is_original_packager: false,
      });
      expect(structured.approval).toMatchObject({ applicationNumber: 'NDA202155' });
      expect(labelSearches()).toEqual([
        flaggedLabelSearch('Eliquis'),
        'openfda.generic_name:"Eliquis" OR openfda.brand_name:"Eliquis"',
        ownLabelSearch('NDA202155'),
      ]);
      expect(mockQuery).toHaveBeenCalledTimes(10);
      expect(textOf(result.content)).toContain(
        "**Original packager:** no — openFDA does not flag this record as the original packager's",
      );
    });

    it('reads identity from drug/ndc, labeler and application included, when no label matches', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [],
          unrestricted: [],
          ndc: [
            {
              brand_name: 'Tylenol',
              generic_name: 'acetaminophen',
              product_ndc: '50580-449',
              labeler_name: 'Kenvue Brands LLC',
              application_number: 'M013',
              openfda: { is_original_packager: [true] },
            },
          ],
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Tylenol' });

      expect((result.structuredContent as Structured).identity).toMatchObject({
        manufacturer: 'Kenvue Brands LLC',
        application_number: 'M013',
        is_original_packager: true,
      });
    });

    it('keeps the label in hand, named, with a notice when the by-application lookup fails', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          ...METFORMIN,
          ownLabel: serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          }),
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as Structured;
      expect(structured.identity).toMatchObject({ application_number: 'ANDA203832' });
      expect(structured.label?.indications).toContain('Westminster');
      // The label is known — the one in hand — so the section is not degraded.
      expect(structured.degraded).toEqual([]);
      expect(structured.notice).toBe(
        "Label lookup partly failed — the original-packager label search for NDA020357 (upstream_error); the label shown is Westminster Pharmaceuticals, LLC's, filed under ANDA203832. Retry for the drug's own label.",
      );
    });

    it('raises no lookup notice when a failed lookup leaves the picked application’s own label shown', async () => {
      const answer = serveProfile({
        unrestricted: [LABELS.humiraAbbvie],
        ndc: [],
        selection: { results: applications(APPLICATION_ROWS.humira) },
      });
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
        if (endpoint === 'drug/label' && params.search === flaggedLabelSearch('Humira')) {
          throw serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          });
        }
        // Empty recalls so #146's recall notice does not mask the lookup-notice check.
        if (endpoint === 'drug/enforcement') {
          return { meta: meta({ total: 0 }), results: [] };
        }
        return answer(endpoint, params);
      });

      const result = await runToolContract(drugProfileTool, { drug: 'Humira' });

      const structured = result.structuredContent as Structured;
      // The unrestricted search found BLA125057's own original-packager label: nothing to retry for.
      expect(structured.identity).toMatchObject({ application_number: 'BLA125057' });
      expect(structured.approval).toMatchObject({ applicationNumber: 'BLA125057' });
      expect(structured.degraded).toEqual([]);
      expect(structured.notice).toBeUndefined();
    });

    it('reports the label unknown when the by-application lookup fails with no label in hand', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [],
          unrestricted: [],
          ndc: [],
          ownLabel: serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          }),
          selection: { results: applications(APPLICATION_ROWS.troglitazone), total: 2 },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'troglitazone' });

      const structured = result.structuredContent as Structured;
      expect(structured.label).toBeNull();
      expect(structured.degraded).toEqual([
        { section: 'label', reason: 'upstream_error', message: expect.stringContaining('gateway') },
      ]);
      expect(structured.approval).toMatchObject({ applicationNumber: 'NDA020719' });
      expect(textOf(result.content)).toContain(
        'Unknown — the label search failed upstream (see Degraded).',
      );
    });

    it('falls back to the fan-out key query, ranked the same, when the name matches no NDA, BLA, or brand', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [LABELS.westminsterMetformin],
          selection: { results: [] },
          fallback: {
            results: applications([
              [
                'ANDA211309',
                'SAPTALIS',
                [['METFORMIN HYDROCHLORIDE', 'Prescription', 'No', ['METFORMIN HYDROCHLORIDE']]],
              ],
              [
                'ANDA075975',
                'TEVA',
                [['METFORMIN HYDROCHLORIDE', 'Prescription', 'No', ['METFORMIN HYDROCHLORIDE']]],
              ],
            ]),
            total: 2,
          },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const drugsfda = mockQuery.mock.calls
        .filter(([endpoint]) => endpoint === 'drug/drugsfda')
        .map(([, params]) => params);
      expect(drugsfda).toEqual([
        { search: selectionSearch('metformin'), limit: 100 },
        {
          search:
            'openfda.generic_name:"metformin" OR products.active_ingredients.name:"metformin"',
          limit: 100,
        },
      ]);
      expect((result.structuredContent as Structured).approval).toMatchObject({
        applicationNumber: 'ANDA075975',
        candidates: 2,
      });
      // The fallback stands in for the by-application lookup, never beside it.
      expect(labelSearches()).toEqual([flaggedLabelSearch('metformin')]);
      expect(mockQuery).toHaveBeenCalledTimes(8);
    });

    it('leaves the approval unknown, with no fallback search, when the selection fails', async () => {
      // A failed selection is unknown, not a name that matched nothing: the fallback would answer here.
      const answer = serveProfile({
        ...METFORMIN,
        fallback: {
          results: applications([
            [
              'ANDA075975',
              'TEVA',
              [['METFORMIN HYDROCHLORIDE', 'Prescription', 'No', ['METFORMIN HYDROCHLORIDE']]],
            ],
          ]),
          total: 1,
        },
      });
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
        if (endpoint === 'drug/drugsfda' && params.search?.includes('application_number:NDA*')) {
          throw serviceUnavailable('openFDA upstream error: gateway timeout', {
            reason: 'upstream_error',
          });
        }
        return answer(endpoint, params);
      });

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as Structured;
      expect(structured.approval).toBeNull();
      expect(structured.degraded).toEqual([
        {
          section: 'approval',
          reason: 'upstream_error',
          message: expect.stringContaining('gateway'),
        },
      ]);
      expect(
        mockQuery.mock.calls.filter(([endpoint]) => endpoint === 'drug/drugsfda'),
      ).toHaveLength(1);
    });

    it.each([
      [100, false],
      [101, true],
    ])('discloses an approval match total of %d only above 100: %s', async (total, disclosed) => {
      mockQuery.mockImplementation(
        serveProfile({
          ...METFORMIN,
          selection: { results: applications(APPLICATION_ROWS.metformin), total },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as Structured;
      expect(structured.approval).toMatchObject({ candidates: total });
      const text = textOf(result.content);
      if (disclosed) {
        expect(structured.notice).toBe(
          "Approval was ranked over the first 100 of 101 matching Drugs@FDA applications, so the drug's own application may lie beyond them.",
        );
        expect(text).toContain(
          "**Candidates ranked:** the first 100 of 101 matching applications — the drug's own may lie past them",
        );
      } else {
        expect(structured.notice).toBeUndefined();
        expect(text).toContain('**Candidates ranked:** 100 matching applications');
      }
    });

    it.each([
      [100, false],
      [101, true],
    ])('discloses a shortage match total of %d only above 100: %s', async (total, disclosed) => {
      mockQuery.mockImplementation(
        serveProfile({ ...METFORMIN, shortage: { results: METFORMIN_SHORTAGES, total } }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      const structured = result.structuredContent as Structured;
      expect(structured.shortage).toMatchObject({ total });
      const text = textOf(result.content);
      if (disclosed) {
        expect(structured.notice).toBe(
          'Shortage status counts cover the newest 100 of 101 matching records.',
        );
        expect(text).toContain(
          '**Records:** 101 — by status over the newest 100: To Be Discontinued 2',
        );
      } else {
        expect(structured.notice).toBeUndefined();
        expect(text).toContain('**Records:** 100 — by status: To Be Discontinued 2');
      }
    });

    it('joins every notice one profile raises into one', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          ...METFORMIN,
          selection: { results: applications(APPLICATION_ROWS.metformin), total: 101 },
          shortage: { results: METFORMIN_SHORTAGES, total: 101 },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect((result.structuredContent as Structured).notice).toBe(
        "Approval was ranked over the first 100 of 101 matching Drugs@FDA applications, so the drug's own application may lie beyond them. Shortage status counts cover the newest 100 of 101 matching records.",
      );
    });

    /**
     * Rounds counted at the stub: a request issued before any earlier one settled
     * is in the same round. The cheapest path, the by-application path, and the
     * no-original-packager path, never more than three rounds.
     */
    it.each([
      [
        'the label already belongs to the picked application',
        'Humira',
        {
          flagged: [LABELS.humiraAbbvie],
          selection: { results: applications(APPLICATION_ROWS.humira) },
        },
        7,
      ],
      ['the label belongs to another application', 'metformin', METFORMIN, 8],
      [
        'no original-packager label matches the name',
        'Eliquis',
        {
          flagged: [],
          unrestricted: [LABELS.eliquisAphena],
          ownLabel: [],
          selection: { results: applications(APPLICATION_ROWS.eliquis) },
        },
        10,
      ],
    ] as const)(
      'when %s, %s takes its request count in at most three rounds',
      async (_why, drug, upstream, requests) => {
        const answer = serveProfile(upstream as ProfileUpstream);
        let settled = 0;
        const rounds = new Set<number>();
        mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
          rounds.add(settled);
          try {
            return await answer(endpoint, params);
          } finally {
            settled++;
          }
        });

        await runToolContract(drugProfileTool, { drug });

        expect(mockQuery).toHaveBeenCalledTimes(requests);
        expect(rounds.size).toBeLessThanOrEqual(3);
      },
    );

    it('passes one deadline, 50 s from the start, to every request of every round', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [],
          unrestricted: [LABELS.eliquisAphena],
          ownLabel: [],
          selection: { results: applications(APPLICATION_ROWS.eliquis) },
        }),
      );

      const before = Date.now();
      await runToolContract(drugProfileTool, { drug: 'Eliquis' });
      const after = Date.now();

      const deadlines = mockQuery.mock.calls.map(
        ([, , , options]) => (options as { deadlineAtMs?: number } | undefined)?.deadlineAtMs,
      );
      expect(deadlines).toHaveLength(10);
      expect(new Set(deadlines).size).toBe(1);
      const [deadline] = deadlines as number[];
      expect(deadline).toBeGreaterThanOrEqual(before + 50_000);
      expect(deadline).toBeLessThanOrEqual(after + 50_000);
    });

    it('reports a sub-query the deadline cut as a timeout in degraded, never failing the call', async () => {
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
        if (endpoint === 'drug/shortages') {
          throw timeout(
            'openFDA:drug/shortages exceeded its 2000ms retry deadline after 1 attempt.',
            {
              reason: 'retry_deadline_exceeded',
            },
          );
        }
        return serveProfile(METFORMIN)(endpoint, params);
      });

      const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Structured;
      expect(structured.shortage).toBeNull();
      expect(structured.degraded).toEqual([
        { section: 'shortage', reason: 'timeout', message: expect.stringContaining('deadline') },
      ]);
      expect(structured.notice).toContain('shortage (timeout)');
    });
  });

  /*
   * #165 — among labels whose names match equally well the latest `effective_time` wins,
   * and the by-application lookup asks for the newest first. Labels as api.fda.gov
   * returned them on 2026-12-21, in its response order.
   */
  describe('newest of equally ranked labels (#165)', () => {
    /** An original packager's label whose generic name is `generic`, with its own indications. */
    const dated = (
      set: string,
      generic: string,
      effective: string | undefined,
      application: string,
      manufacturer: string,
      original = true,
    ) => ({
      ...labelRecord({
        set,
        generic,
        brand: generic,
        manufacturer,
        ndc: '00000-000',
        application,
        original,
        ...(effective && { effective }),
      }),
      indications_and_usage: [`Indications of ${set}.`],
    });
    const splSetId = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { identity: { spl_set_id: string | null } }).identity.spl_set_id;

    const WG_SOLUTION = dated(
      '2bf8d2fb',
      'CISPLATIN',
      '20210916',
      'NDA018057',
      'WG Critical Care, LLC',
    );
    const WG_POWDER = dated(
      '508496cb',
      'CISPLATIN',
      '20260624',
      'NDA018057',
      'WG Critical Care, LLC',
    );

    it("cisplatin: shows the newer of the application's two labels, its text included", async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [
            dated('00396546', 'CISPLATIN', '20261130', 'ANDA207323', 'Sagent Pharmaceuticals'),
            dated('0219eae9', 'CISPLATIN', '20240516', 'ANDA207323', 'FOSUN PHARMA USA INC'),
            dated('0372598e', 'CISPLATIN', '20231218', 'ANDA207323', 'BluePoint Laboratories'),
            WG_SOLUTION,
            WG_POWDER,
          ],
          ownLabel: [WG_SOLUTION, WG_POWDER],
          selection: {
            results: applications([
              [
                'NDA018057',
                'HQ SPCLT PHARMA',
                [['CISPLATIN', 'Prescription', 'Yes', ['CISPLATIN']]],
              ],
            ]),
          },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'cisplatin' });

      expect(result.structuredContent).toMatchObject({
        identity: { spl_set_id: '508496cb', application_number: 'NDA018057' },
        label: { indications: 'Indications of 508496cb.' },
        approval: { applicationNumber: 'NDA018057' },
      });
      const text = textOf(result.content);
      expect(text).toContain('**SPL set ID:** 508496cb');
      expect(text).toContain('**Indications:** Indications of 508496cb.');
      expect(mockQuery).toHaveBeenCalledTimes(8);
    });

    it('heparin: reads the newest label of an application with more labels than one page', async () => {
      const heparin = (set: string, effective: string, manufacturer = 'Fresenius Kabi USA, LLC') =>
        dated(set, 'HEPARIN SODIUM', effective, 'NDA017029', manufacturer);
      // The five an unsorted page holds, then those past it.
      const labels = [
        heparin('2a173253', '20260430'),
        heparin('3facd525', '20210901'),
        heparin('9207cef5', '20250815'),
        heparin('a120bdfd', '20240105'),
        heparin('cb1c1e7a', '20240430'),
        heparin('ed937dd2', '20251127'),
        heparin('cece935c', '20261203', 'Phlow Corporation'),
      ];
      const serve = serveProfile({
        flagged: [dated('other', 'HEPARIN SODIUM', '20230101', 'ANDA000001', 'Another Labeler')],
        selection: {
          results: applications([
            [
              'NDA017029',
              'FRESENIUS KABI USA',
              [['HEPARIN SODIUM', 'Prescription', 'Yes', ['HEPARIN SODIUM']]],
            ],
          ]),
        },
      });
      mockQuery.mockImplementation(
        async (endpoint: string, params: { search?: string; sort?: string; limit?: number }) => {
          if (!params.search?.startsWith('openfda.application_number:')) {
            return serve(endpoint, params);
          }
          const matched =
            params.sort === 'effective_time:desc'
              ? labels.toSorted((a, b) => b.effective_time!.localeCompare(a.effective_time!))
              : labels;
          return {
            meta: meta({ total: labels.length }),
            results: matched.slice(0, params.limit),
          };
        },
      );

      const result = await runToolContract(drugProfileTool, { drug: 'heparin' });

      expect(result.structuredContent).toMatchObject({
        identity: { spl_set_id: 'cece935c', manufacturer: 'Phlow Corporation' },
      });
      // By date, newer combinations would crowd a plain drug out of the name search's page.
      expect(
        mockQuery.mock.calls.filter(([e]) => e === 'drug/label').map(([, params]) => params),
      ).toEqual([
        { search: flaggedLabelSearch('heparin'), limit: 5 },
        { search: ownLabelSearch('NDA017029'), sort: 'effective_time:desc', limit: 5 },
      ]);
    });

    const plain = (set: string, effective?: string) =>
      dated(set, 'METFORMIN HYDROCHLORIDE', effective, 'ANDA000001', 'A Labeler');
    const combination = (set: string, effective?: string) =>
      dated(set, 'ALOGLIPTIN AND METFORMIN HYDROCHLORIDE', effective, 'ANDA000002', 'B Labeler');
    it.each([
      ['a later date second', [plain('older', '20240101'), plain('newer', '20260101')], 'newer'],
      ['a later date first', [plain('newer', '20260101'), plain('older', '20240101')], 'newer'],
      [
        'the latest of three, in the middle',
        [plain('a', '20240101'), plain('newest', '20260101'), plain('c', '20250101')],
        'newest',
      ],
      ['the same date', [plain('first', '20260101'), plain('second', '20260101')], 'first'],
      ['no dates', [plain('first'), plain('second')], 'first'],
      ['a dated one after an undated', [plain('undated'), plain('dated', '20200101')], 'dated'],
      ['an undated one after a dated', [plain('dated', '20200101'), plain('undated')], 'dated'],
      [
        'a better match over a newer, worse one',
        [combination('combination', '20261201'), plain('plain', '20200101')],
        'plain',
      ],
      [
        'a better match first over a newer, worse one',
        [plain('plain', '20200101'), combination('combination', '20261201')],
        'plain',
      ],
    ] as const)('ranks labels by match, then date: %s', async (_why, flagged, expected) => {
      mockQuery.mockImplementation(serveProfile({ flagged: [...flagged] }));

      expect(splSetId(await runToolContract(drugProfileTool, { drug: 'metformin' }))).toBe(
        expected,
      );
    });

    it("takes the newest repackager's label when no original packager's matches", async () => {
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [],
          unrestricted: [
            dated('older', 'APIXABAN', '20240101', 'NDA202155', 'A Repackager', false),
            dated('newer', 'APIXABAN', '20260101', 'NDA202155', 'B Repackager', false),
          ],
        }),
      );

      expect(splSetId(await runToolContract(drugProfileTool, { drug: 'apixaban' }))).toBe('newer');
    });

    it('keeps response order between drug/ndc records, which carry no date', async () => {
      const listing = (product_ndc: string) => ({
        generic_name: 'apixaban',
        brand_name: 'apixaban',
        product_ndc,
      });
      mockQuery.mockImplementation(
        serveProfile({ flagged: [], unrestricted: [], ndc: [listing('1-1'), listing('2-2')] }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'apixaban' });

      expect(result.structuredContent).toMatchObject({
        meta: { resolvedVia: 'ndc' },
        identity: { product_ndc: '1-1' },
      });
    });

    /** The lookup runs only when the label that wins the tie is not the picked application's own. */
    it.each([
      ["the application's own label is newest", '20260817', 7, 'e9481622'],
      ['another label is newest', '20200101', 8, 'e9481622'],
    ] as const)('apixaban: when %s (%s), %d requests', async (_why, effective, requests, set) => {
      const own = dated(set, 'APIXABAN', effective, 'NDA202155', 'E.R. Squibb & Sons, L.L.C.');
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [
            dated('095a08ac', 'APIXABAN', '20210615', 'ANDA209898', 'Indoco Remedies Limited'),
            dated('19a60552', 'APIXABAN', '20240523', 'ANDA209810', 'Amneal Pharmaceuticals'),
            own,
          ],
          ownLabel: [own],
          selection: { results: applications(APPLICATION_ROWS.apixaban) },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'apixaban' });

      expect(splSetId(result)).toBe(set);
      expect(mockQuery).toHaveBeenCalledTimes(requests);
    });
  });

  describe('dated label, shortage, and adverse-event data (#161)', () => {
    type Structured = {
      identity: { application_number: string | null };
      label: Record<string, unknown> | null;
      adverse_events: Record<string, unknown> | null;
      approval: { applicationNumber: string | null } | null;
      shortage: Record<string, unknown> | null;
      degraded: unknown[];
      notice?: string;
    };
    const NEWER_SUPPLEMENT = /latest efficacy or labeling supplement/;
    /** A profile over `upstream` with no recalls, so only the notices under test are raised. */
    const profile = async (drug: string, upstream: ProfileUpstream) => {
      const serve = serveProfile(upstream);
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) =>
        endpoint === 'drug/enforcement' ? { meta: meta(), results: [] } : serve(endpoint, params),
      );
      const result = await runToolContract(drugProfileTool, { drug });
      expect(result.isError).toBeFalsy();
      return { structured: result.structuredContent as Structured, text: textOfResult(result) };
    };
    /** One Drugs@FDA application for a single-ingredient `brand`, carrying `rows`. */
    const application = (
      number: string,
      brand: string,
      ingredient: string,
      rows: SubmissionRow[],
    ) => ({
      ...applications([[number, 'SPONSOR', [[brand, 'Prescription', 'Yes', [ingredient]]]]])[0],
      submissions: submissions(rows),
    });
    const labeling = (date: string): SubmissionRow => [
      'SUPPL',
      '9',
      'AP',
      date,
      'STANDARD',
      'LABELING',
      'Labeling',
    ];
    const wegovyLabel = labelRecord({
      set: 'f5e548d0',
      generic: 'SEMAGLUTIDE',
      brand: 'WEGOVY',
      manufacturer: 'A-S Medication Solutions',
      ndc: '50090-5824',
      application: 'NDA215256',
      original: false,
      effective: '20240423',
    });
    const WEGOVY_NOTICE =
      'The label shown is dated 20240423, and the latest efficacy or labeling supplement Drugs@FDA lists on NDA215256 was approved 20261218, so the label may not carry recent changes.';

    it('Wegovy: dates all three sections and says the label predates a supplement, with no extra request', async () => {
      const { structured, text } = await profile('Wegovy', {
        flagged: [],
        unrestricted: [wegovyLabel],
        ndc: [],
        ownLabel: [],
        selection: {
          results: [application('NDA215256', 'WEGOVY', 'SEMAGLUTIDE', SUBMISSION_ROWS.wegovy)],
        },
        shortage: {
          results: [
            shortageRecord({
              generic: 'Semaglutide Tablet',
              form: 'Tablet',
              status: 'To Be Discontinued',
              company: 'Novo Nordisk, Inc.',
              presentation: 'Rybelsus, Tablet, 3 mg (NDC 0169-4303-30)',
              brand: 'RYBELSUS',
              posted: '06/03/2026',
              updated: '06/04/2026',
            }),
          ],
        },
      });

      expect(structured.label).toMatchObject({ effective_time: '20240423' });
      expect(structured.adverse_events).toMatchObject({ total: 2007, last_updated: '2026-01-01' });
      expect(structured.shortage).toMatchObject({
        product: 'RYBELSUS',
        initial_posting_date: '06/03/2026',
        update_date: '06/04/2026',
      });
      expect(structured.notice).toBe(WEGOVY_NOTICE);
      expect(text).toContain('**Effective date:** 20240423');
      expect(text).toContain(
        '**Total reports:** 2007 | **Serious count:** 500 | **Data updated:** 2026-01-01',
      );
      expect(text).toContain('**Initial posting date:** 06/03/2026 | **Update date:** 06/04/2026');
      expect(text).toContain(WEGOVY_NOTICE);
      // The same ten a repackager-only brand always took.
      expect(mockQuery).toHaveBeenCalledTimes(10);
    });

    it('stands ahead of the recall notice, as on the live Wegovy profile', async () => {
      mockQuery.mockImplementation(
        serveProfile({
          unrestricted: [wegovyLabel],
          selection: {
            results: [application('NDA215256', 'WEGOVY', 'SEMAGLUTIDE', SUBMISSION_ROWS.wegovy)],
          },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Wegovy' });

      expect(
        (result.structuredContent as Structured).notice?.startsWith(
          `${WEGOVY_NOTICE} Recalls were searched under fan-out key`,
        ),
      ).toBe(true);
    });

    const own = (effective: string | undefined, app = 'NDA000001') =>
      labelRecord({
        set: 'own',
        generic: 'EXAMPLIDE',
        brand: 'Examplin',
        manufacturer: 'Maker',
        ndc: '00000-001',
        application: app,
        original: true,
        ...(effective && { effective }),
      });
    /** NDA000001 is the reference product, so it is the approval; NDA000002 ranks below it. */
    const pick = (rows: SubmissionRow[]) => application('NDA000001', 'EXAMPLIN', 'EXAMPLIDE', rows);
    const other = (number: string, rows: SubmissionRow[]) =>
      application(number, 'OTHERIN', 'EXAMPLIDE', rows);

    it.each([
      ['exactly 30 days later', '20261114', undefined],
      ['31 days later', '20261115', '20261115'],
    ])('a labeling supplement %s', async (_why, approved, named) => {
      const { structured } = await profile('Examplin', {
        flagged: [own('20261015')],
        selection: { results: [pick([labeling(approved)])] },
      });

      expect(structured.notice).toBe(
        named &&
          `The label shown is dated 20261015, and the latest efficacy or labeling supplement Drugs@FDA lists on NDA000001 was approved ${named}, so the label may not carry recent changes.`,
      );
    });

    it("reads the shown label's own application, not the approval's", async () => {
      // The approval's own label is missing, so the label in hand is another application's.
      const { structured } = await profile('examplide', {
        flagged: [own('20240101', 'NDA000002')],
        ownLabel: [],
        selection: {
          results: [pick([labeling('20260101')]), other('NDA000002', [labeling('20250505')])],
        },
      });

      expect(structured.approval).toMatchObject({ applicationNumber: 'NDA000001' });
      expect(structured.identity).toMatchObject({ application_number: 'NDA000002' });
      expect(structured.notice).toContain('lists on NDA000002 was approved 20250505,');
    });

    it.each([
      ['was not fetched', 'ANDA000003', [pick([labeling('20260101')])]],
      [
        'has no such supplement',
        'NDA000002',
        [pick([labeling('20260101')]), other('NDA000002', [])],
      ],
    ])(
      "says nothing when the label's application %s, whatever the approval carries",
      async (_why, labelApplication, results) => {
        const { structured } = await profile('examplide', {
          flagged: [own('20240101', labelApplication)],
          ownLabel: [],
          selection: { results },
        });

        expect(structured.approval).toMatchObject({ applicationNumber: 'NDA000001' });
        expect(structured.identity).toMatchObject({ application_number: labelApplication });
        expect(structured.notice).toBeUndefined();
      },
    );

    it('says nothing when neither the label nor a fetched application carries a number', async () => {
      const { application_number: _number, ...unnumbered } = pick([labeling('20260101')]);
      const { structured } = await profile('Examplin', {
        flagged: [
          {
            effective_time: '20240101',
            openfda: { generic_name: ['EXAMPLIDE'], brand_name: ['Examplin'] },
          },
        ],
        selection: { results: [unnumbered] },
      });

      expect(structured.identity).toMatchObject({ application_number: null });
      expect(structured.notice).toBeUndefined();
    });

    it("reads a generic's application among the fan-out key's matches", async () => {
      const { structured } = await profile('examplide', {
        flagged: [own('20240101', 'ANDA000003')],
        selection: { results: [] },
        fallback: { results: [other('ANDA000003', [labeling('20250505')])] },
      });

      expect(structured.notice).toContain('lists on ANDA000003 was approved 20250505,');
    });

    it('stands after a partly failed label lookup', async () => {
      const { structured } = await profile('examplide', {
        flagged: [own('20240101', 'NDA000002')],
        ownLabel: serviceUnavailable('openFDA upstream error', { reason: 'upstream_error' }),
        selection: { results: [pick([]), other('NDA000002', [labeling('20250505')])] },
      });

      expect(structured.notice).toBe(
        "Label lookup partly failed — the original-packager label search for NDA000001 (upstream_error); the label shown is Maker's, filed under NDA000002. Retry for the drug's own label. The label shown is dated 20240101, and the latest efficacy or labeling supplement Drugs@FDA lists on NDA000002 was approved 20250505, so the label may not carry recent changes.",
      );
    });

    it('answers null for each date a record lacks, and says nothing of its age', async () => {
      const { structured, text } = await profile('Examplin', {
        flagged: [own(undefined)],
        selection: { results: [pick([labeling('20260101')])] },
        shortage: { results: [{ generic_name: 'Examplide Tablet', status: 'Current' }] },
      });

      expect(structured.label).toMatchObject({ effective_time: null });
      expect(structured.shortage).toMatchObject({ initial_posting_date: null, update_date: null });
      expect(structured.notice).toBeUndefined();
      expect(text).toContain('**Effective date:** n/a');
      expect(text).toContain('**Initial posting date:** n/a | **Update date:** n/a');
    });

    it('raises no label notice for a drug/ndc identity, which shows no label', async () => {
      const { structured, text } = await profile('Examplin', {
        flagged: [],
        unrestricted: [],
        ndc: [
          { generic_name: 'EXAMPLIDE', brand_name: 'Examplin', application_number: 'NDA000001' },
        ],
        ownLabel: [],
        selection: { results: [pick([labeling('20260101')])] },
      });

      expect(structured.identity).toMatchObject({ application_number: 'NDA000001' });
      expect(structured.label).toBeNull();
      expect(structured.notice).toBeUndefined();
      expect(text).not.toMatch(NEWER_SUPPLEMENT);
      expect(text).not.toContain('**Effective date:**');
    });

    it('describes each date and the notice', () => {
      const { label, adverse_events, shortage } = drugProfileTool.output.shape;
      expect(label.unwrap().shape.effective_time.description).toContain('repackager');
      expect(adverse_events.unwrap().shape.last_updated.description).toContain('weeks behind');
      expect(shortage.unwrap().shape.initial_posting_date.description).toContain('MM/DD/YYYY');
      expect(shortage.unwrap().shape.update_date.description).toContain('MM/DD/YYYY');
      expect(drugProfileTool.enrichment!.notice.description).toContain('supplement');
    });
  });

  describe('a name that matched no label or application (#160)', () => {
    /** A profile over `upstream`; `events` and `recalls` say whether those searches match, `failing` which endpoint fails. */
    const profile = async (
      drug: string,
      {
        events = true,
        recalls = false,
        failing,
        ...upstream
      }: ProfileUpstream & { events?: boolean; recalls?: boolean; failing?: string },
    ) => {
      const serve = serveProfile(upstream);
      mockQuery.mockImplementation(async (endpoint: string, params: { search?: string }) => {
        if (endpoint === failing) {
          throw serviceUnavailable('openFDA upstream error', { reason: 'upstream_error' });
        }
        const missed =
          (endpoint === 'drug/event' && !events) || (endpoint === 'drug/enforcement' && !recalls);
        return missed ? { meta: meta(), results: [] } : serve(endpoint, params);
      });
      const result = await runToolContract(drugProfileTool, { drug });
      expect(result.isError).toBeFalsy();
      return {
        structured: result.structuredContent as {
          meta: { resolvedVia: string; fanOutKey: string };
          adverse_events: unknown;
          approval: unknown;
          shortage: unknown;
          notice?: string;
        },
        text: textOfResult(result),
      };
    };
    const NOT_THE_DRUG = 'so an empty section describes that name, not the drug.';
    const EVENTS = ' Adverse events are reports that used the name as typed.';
    const ADVICE = ' If US labels use another name for this drug, profile its US generic name.';
    const none = (name: string) =>
      `No drug label, NDC Directory listing, or Drugs@FDA application matched ${name}, ${NOT_THE_DRUG}`;
    const ndcOnly = (name: string) =>
      `No drug label or Drugs@FDA application matched ${name}, only an NDC Directory listing, ${NOT_THE_DRUG}`;
    /** The bulk-ingredient listing `salbutamol` resolves through. */
    const SALBUTAMOL = {
      product_ndc: '48292-0904',
      generic_name: 'Albuterol Salbutamol base',
      brand_name: null,
      finished: false,
      openfda: {},
    };

    it.each([
      ['frusemide', {}, 'none', `${none('`frusemide`')}${EVENTS}${ADVICE}`],
      ['salbutamol', { ndc: [SALBUTAMOL] }, 'ndc', `${ndcOnly('`salbutamol`')}${EVENTS}${ADVICE}`],
      [
        'semaglutide cyanocobalamin',
        { events: false, recalls: true },
        'none',
        `${none('`semaglutide cyanocobalamin`')}${ADVICE}`,
      ],
      // A listing alone: every section is empty, yet the name did resolve.
      [
        'salbutamol',
        { ndc: [SALBUTAMOL], events: false },
        'ndc',
        `${ndcOnly('`salbutamol`')}${ADVICE}`,
      ],
      // A listing with no generic name keys on its brand: the typed name, in the record's case.
      [
        'mg dermasan',
        { ndc: [{ product_ndc: '50241-259', brand_name: 'MG DermaSan' }], events: false },
        'ndc',
        `${ndcOnly('`mg dermasan`')}${ADVICE}`,
      ],
    ])(
      '%s (%j) resolves via %s and says what was searched',
      async (drug, upstream, via, notice) => {
        const { structured, text } = await profile(drug, upstream);

        expect(structured.meta.resolvedVia).toBe(via);
        expect(structured.notice).toBe(notice);
        expect(text).toContain(notice);
        // Each search the notice names ran, and the notice cost no request.
        expect(mockQuery.mock.calls.map(([endpoint]) => endpoint).toSorted()).toEqual([
          'drug/drugsfda',
          'drug/drugsfda',
          'drug/enforcement',
          'drug/event',
          'drug/event',
          'drug/event',
          'drug/label',
          'drug/label',
          'drug/ndc',
          'drug/shortages',
        ]);
      },
    );

    it('names the words searched as one code literal, whatever the caller typed', async () => {
      const { structured, text } = await profile('*frusemide*;\n_x_', {});

      // The searches read the `;` and the line break as one space, so the notice does too.
      expect(structured.notice).toBe(`${none('`*frusemide* _x_`')}${EVENTS}${ADVICE}`);
      expect(codeLiteralsIn(renderCommonMark(text)).at(-1)).toBe('*frusemide* _x_');
    });

    it('stands ahead of a shortage notice, both true', async () => {
      const { structured } = await profile('rifampicin', {
        shortage: {
          results: [
            {
              generic_name: 'Rifampin Injection',
              dosage_form: 'Injection',
              openfda: { generic_name: ['RIFAMPICIN'] },
            },
          ],
        },
      });

      expect(structured.notice).toBe(
        `${none('`rifampicin`')}${EVENTS}${ADVICE} None of the matching shortage records is listed under \`rifampicin\` alone; they are listed as \`Rifampin Injection\`.`,
      );
    });

    it.each([
      [
        'an application by name, its labels gone',
        'troglitazone',
        { selection: { results: applications(APPLICATION_ROWS.troglitazone) } },
        'none',
      ],
      [
        "an application among the fan-out key's matches",
        'jantoven sodium',
        { fallback: { results: applications(APPLICATION_ROWS.jantoven) } },
        'none',
      ],
      [
        'an application beside a drug/ndc listing',
        'troglitazone',
        {
          ndc: [{ generic_name: 'troglitazone' }],
          selection: { results: applications(APPLICATION_ROWS.troglitazone) },
        },
        'ndc',
      ],
      // The sections are searched under the generic, so they do not describe the typed name.
      [
        "a brand listing, keyed on the listing's generic",
        'Tylenol',
        { ndc: [{ brand_name: 'Tylenol', generic_name: 'acetaminophen' }] },
        'ndc',
      ],
      ['a label', 'metformin', { flagged: [LABELS.westminsterMetformin] }, 'label'],
    ])('says nothing when the name matched %s', async (_why, drug, upstream, via) => {
      const { structured, text } = await profile(drug, upstream);

      expect(structured.meta.resolvedVia).toBe(via);
      expect(structured.notice).toBeUndefined();
      expect(text).not.toContain(NOT_THE_DRUG);
    });

    it.each([
      ['frusemide', 'drug/enforcement', 'recalls', {}],
      ['frusemide', 'drug/drugsfda', 'approval', {}],
      ['frusemide', 'drug/label', 'label', {}],
      ['frusemide', 'drug/ndc', 'identity', {}],
      ['frusemide', 'drug/event', 'adverse_events', {}],
      ['salbutamol', 'drug/shortages', 'shortage', { ndc: [SALBUTAMOL] }],
      ['salbutamol', 'drug/label', 'label', { ndc: [SALBUTAMOL] }],
    ])(
      '%s with %s failing gets only the partial-profile notice',
      async (drug, failing, section, upstream) => {
        const { structured } = await profile(drug, { ...upstream, failing });

        const unresolved = drug === 'frusemide';
        expect(structured.notice).toBe(
          `Partial profile — these sections failed upstream and are unknown, not empty: ${section} (upstream_error). Retry for a complete profile.${unresolved ? ' Identity was not resolved either, which may be a consequence of the same failures.' : ''}`,
        );
      },
    );

    it('describes the notice', () => {
      expect(drugProfileTool.enrichment!.notice.description).toContain(
        'no label or Drugs@FDA application',
      );
    });
  });

  /**
   * A label can carry the typed name only inside a longer brand, on a different drug:
   * `adrenaline` is on one US label, a hand gel's. Records as api.fda.gov returned them
   * on 2026-12-25, trimmed to the fields the profile reads.
   */
  describe('a name found only inside a longer brand (#166)', () => {
    const label = (
      brand: string,
      generic: string,
      application = 'M003',
      set = brand,
    ): ReturnType<typeof labelRecord> =>
      labelRecord({
        set,
        generic,
        brand,
        manufacturer: 'Acme',
        ndc: '0000-0001',
        application,
        original: true,
      });
    const HAND_GEL = label('Anti Bacterial Hand Gel Adrenaline', 'ALCOHOL');
    const MELON_MUSE = label('Melon Muse', 'ALCOHOL');
    const MUSE: ApplicationRow = [
      'NDA020700',
      'MEDA PHARMS',
      [['MUSE', 'Prescription', 'Yes', ['ALPROSTADIL']]],
    ];

    const profile = async (drug: string, upstream: ProfileUpstream) => {
      mockQuery.mockImplementation(serveProfile(upstream));
      const result = await runToolContract(drugProfileTool, { drug });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        approval: { applicationNumber: string } | null;
        identity: { brand_names: string[] };
        label: unknown;
        meta: { fanOutKey: string; resolvedVia: string };
        notice?: string;
      };
      if (structured.notice) expect(textOfResult(result)).toContain(structured.notice);
      return structured;
    };
    const searched = (endpoint: string) =>
      mockQuery.mock.calls
        .filter(([name]) => name === endpoint)
        .map(([, params]) => (params as { search: string }).search);
    const PART = 'is only part of the brand name';

    it('keys on the typed name, not the other drug, and says what the label is', async () => {
      const {
        approval,
        identity,
        label: shown,
        meta,
        notice,
      } = await profile('adrenaline', {
        flagged: [HAND_GEL],
        selection: { results: [] },
      });

      expect(meta.fanOutKey).toBe('adrenaline');
      expect(searched('drug/enforcement')).toEqual([
        'openfda.generic_name:"adrenaline" OR product_description:"adrenaline"',
      ]);
      expect(searched('drug/shortages')).toEqual([
        'generic_name:"adrenaline" OR openfda.generic_name:"adrenaline"',
      ]);
      expect(searched('drug/drugsfda')).toEqual([
        selectionSearch('adrenaline'),
        'openfda.generic_name:"adrenaline" OR products.active_ingredients.name:"adrenaline"',
      ]);
      expect(approval).toBeNull();
      expect(identity.brand_names).toEqual(['Anti Bacterial Hand Gel Adrenaline']);
      expect(shown).not.toBeNull();
      expect(notice).toBe(
        '`adrenaline` is only part of the brand name `Anti Bacterial Hand Gel Adrenaline` (generic `ALCOHOL`), so identity and label may describe another drug; recalls and shortage were searched under `adrenaline`. If US labels use another name for the drug you mean, profile its US generic name.',
      );
    });

    it('keys on the ingredient of an application whose own brand opens with the name', async () => {
      const upstream = {
        flagged: [MELON_MUSE],
        selection: { results: applications([MUSE]) },
      };
      const { approval, meta, notice } = await profile('MUSE', upstream);

      expect(approval?.applicationNumber).toBe('NDA020700');
      expect(meta.fanOutKey).toBe('ALPROSTADIL');
      expect(searched('drug/enforcement')).toEqual([
        'openfda.generic_name:"ALPROSTADIL" OR product_description:"ALPROSTADIL" OR product_description:"MUSE"',
      ]);
      // The application has no label of its own here, so the sanitizer's is still the one shown.
      expect(notice).toContain(
        '`MUSE` is only part of the brand name `Melon Muse` (generic `ALCOHOL`), so identity and label may describe another drug; recalls and shortage were searched under `ALPROSTADIL`, recalls under `MUSE` too.',
      );
      expect(notice).not.toContain('If US labels use another name');
    });

    it('says nothing once the application’s own label is the one shown', async () => {
      const { identity, meta, notice } = await profile('MUSE', {
        flagged: [MELON_MUSE],
        selection: { results: applications([MUSE]) },
        ownLabel: [label('MUSE', 'ALPROSTADIL', 'NDA020700')],
      });

      expect(identity.brand_names).toEqual(['MUSE']);
      expect(meta.fanOutKey).toBe('ALPROSTADIL');
      expect(notice ?? '').not.toContain(PART);
    });

    it.each([
      ['its generic is the ingredient', 'M032', 'MINOXIDIL'],
      ['it is filed under that application', 'NDA019501', 'MINOXIDIL TOPICAL 2%'],
      ['it is filed there under a salt name', 'NDA019501', 'MINOXIDIL SULFATE'],
    ])(
      'says nothing about a longer brand the application confirms: %s',
      async (_label, application, generic) => {
        const { approval, meta, notice } = await profile('Rogaine', {
          flagged: [label("Women's Rogaine", generic, application)],
          selection: {
            results: applications([
              ['NDA019501', 'KENVUE', [['ROGAINE', 'Over-the-counter', 'Yes', ['MINOXIDIL']]]],
            ]),
          },
        });

        expect(approval?.applicationNumber).toBe('NDA019501');
        expect(meta.fanOutKey).toBe('MINOXIDIL');
        expect(notice ?? '').not.toContain(PART);
      },
    );

    const CONSTA = label('RISPERDAL CONSTA', 'RISPERIDONE', 'NDA021346');
    const CONSTA_ROW: ApplicationRow = [
      'NDA021346',
      'J AND J',
      [['RISPERDAL CONSTA', 'Prescription', 'Yes', ['RISPERIDONE']]],
    ];
    const DISKUS = label('FLOVENT DISKUS', 'FLUTICASONE PROPIONATE', 'NDA020833');
    const DISKUS_ROW: ApplicationRow = [
      'NDA020833',
      'GLAXO',
      [['FLOVENT DISKUS', 'Prescription', 'Yes', ['FLUTICASONE PROPIONATE']]],
    ];
    const SEREVENT_ROW: ApplicationRow = [
      'NDA020692',
      'GLAXO',
      [['SEREVENT DISKUS', 'Discontinued', 'No', ['SALMETEROL XINAFOATE']]],
    ];
    const ADVAIR_ROW: ApplicationRow = [
      'NDA021077',
      'GLAXO',
      [['ADVAIR DISKUS', 'Prescription', 'No', ['FLUTICASONE PROPIONATE', 'SALMETEROL XINAFOATE']]],
    ];

    it.each([
      ['Consta', CONSTA, [CONSTA_ROW], 'RISPERIDONE'],
      ['Diskus', DISKUS, [DISKUS_ROW, SEREVENT_ROW], 'Diskus'],
      ['Diskus', DISKUS, [DISKUS_ROW, ADVAIR_ROW], 'Diskus'],
    ] as const)(
      'keys on the label’s generic only when every application matched carries it: %s (%#)',
      async (drug, shown, rows, key) => {
        const { meta, notice } = await profile(drug, {
          flagged: [shown],
          selection: { results: applications([...rows]) },
        });
        expect(meta.fanOutKey).toBe(key);
        expect(notice).toContain(PART);
        expect(notice).toContain(`recalls and shortage were searched under \`${key}\`.`);
      },
    );

    it('names the application’s brand when its own label carries another', async () => {
      const { identity, meta, notice } = await profile('PM', {
        flagged: [label('Pain Relief PM', 'ACETAMINOPHEN, DIPHENHYDRAMINE HCL')],
        selection: {
          results: applications([
            [
              'NDA020943',
              'RECRO',
              [['VERELAN PM', 'Prescription', 'Yes', ['VERAPAMIL HYDROCHLORIDE']]],
            ],
          ]),
        },
        ownLabel: [label('Verapamil Hydrochloride', 'VERAPAMIL HYDROCHLORIDE', 'NDA020943')],
      });
      expect(identity.brand_names).toEqual(['Verapamil Hydrochloride']);
      expect(meta.fanOutKey).toBe('PM');
      expect(notice).toContain(
        '`PM` is only part of the brand name `VERELAN PM` (generic `VERAPAMIL HYDROCHLORIDE`), so identity, label, and approval may describe another drug; recalls and shortage were searched under `PM`.',
      );
    });

    it('names the application’s brand when no label carries the name', async () => {
      const { meta, notice } = await profile('Dromoran', {
        selection: {
          results: applications([
            [
              'NDA008720',
              'VALEANT',
              [['LEVO-DROMORAN', 'Discontinued', 'No', ['LEVORPHANOL TARTRATE']]],
            ],
          ]),
        },
      });
      expect(meta).toMatchObject({ fanOutKey: 'Dromoran', resolvedVia: 'none' });
      expect(notice).toContain(
        '`Dromoran` is only part of the brand name `LEVO-DROMORAN`, so approval may describe another drug; recalls and shortage were searched under `Dromoran`.',
      );
    });

    it('joins the ingredients of an application that has no generic name', async () => {
      const { meta } = await profile('Twinject', {
        flagged: [label('Extra Twinject Rub', 'MENTHOL')],
        selection: {
          results: applications([
            ['NDA000001', 'ACME', [['TWINJECT', 'Prescription', 'Yes', ['ALPHA', 'BETA']]]],
          ]),
        },
      });
      expect(meta.fanOutKey).toBe('ALPHA AND BETA');
    });

    it('reads the generic name of the application first', async () => {
      const [application] = applications([MUSE]);
      const { meta } = await profile('MUSE', {
        flagged: [MELON_MUSE],
        selection: {
          results: [{ ...application, openfda: { generic_name: ['ALPROSTADIL URETHRAL'] } }],
        },
      });
      expect(meta.fanOutKey).toBe('ALPROSTADIL URETHRAL');
    });

    it('keys on the typed name when the application only holds it as an ingredient', async () => {
      const { approval, meta, notice } = await profile('camphor', {
        flagged: [label('Icy Camphor Rub', 'MENTHOL')],
        selection: {
          results: applications([
            ['NDA000002', 'ACME', [['OTHERBRAND', 'Prescription', 'Yes', ['CAMPHOR']]]],
          ]),
        },
      });
      expect(approval?.applicationNumber).toBe('NDA000002');
      expect(meta.fanOutKey).toBe('camphor');
      expect(notice).toContain('so identity and label may describe another drug;');
    });

    it('counts the approval among what may be another drug when it too holds the name inside', async () => {
      const { approval, meta, notice } = await profile('Muse', {
        flagged: [MELON_MUSE],
        selection: {
          results: applications([
            ['NDA000003', 'ACME', [['COLD MUSE RELIEF', 'Prescription', 'Yes', ['ZINC']]]],
          ]),
        },
      });
      expect(approval?.applicationNumber).toBe('NDA000003');
      expect(meta.fanOutKey).toBe('Muse');
      expect(notice).toContain('so identity, label, and approval may describe another drug;');
    });

    it('names identity alone for an NDC listing, and gives the advice once', async () => {
      const {
        label: shown,
        meta,
        notice,
      } = await profile('adrenaline', {
        ndc: [{ brand_name: 'Hand Gel Adrenaline', generic_name: 'Alcohol', openfda: {} }],
        selection: { results: [] },
      });
      expect(meta).toMatchObject({ resolvedVia: 'ndc', fanOutKey: 'adrenaline' });
      expect(shown).toBeNull();
      expect(notice).toContain('No drug label or Drugs@FDA application matched `adrenaline`');
      expect(notice).toContain(
        '`adrenaline` is only part of the brand name `Hand Gel Adrenaline` (generic `Alcohol`), so identity may describe another drug; recalls and shortage were searched under `adrenaline`.',
      );
      expect(notice?.match(/profile its US generic name/g)).toHaveLength(1);
    });

    it('leaves out a generic name the record does not carry', async () => {
      const { notice } = await profile('adrenaline', {
        flagged: [{ openfda: { brand_name: ['Hand Gel Adrenaline'] } }],
        selection: { results: [] },
      });
      expect(notice).toContain('the brand name `Hand Gel Adrenaline`, so identity');
    });

    it.each([
      ['Humalog', 'Humalog KwikPen', 'INSULIN LISPRO', 'INSULIN LISPRO'],
      ['Tylenol', 'TYLENOL Extra Strength', 'ACETAMINOPHEN', 'ACETAMINOPHEN'],
      ['menthol', 'Icy Menthol Rub', 'CAMPHOR AND MENTHOL', 'menthol'],
    ])(
      'changes nothing for %s, which opens the brand or is in the generic name: %s',
      async (drug, brand, generic, key) => {
        const { meta, notice } = await profile(drug, {
          flagged: [label(brand, generic)],
          selection: { results: [] },
        });
        expect(meta.fanOutKey).toBe(key);
        expect(notice ?? '').not.toContain(PART);
      },
    );

    it('says nothing when the application’s own label only qualifies a brand the name opened', async () => {
      const { identity, meta, notice } = await profile('Motrin', {
        flagged: [label('Motrin IB', 'IBUPROFEN', 'M013')],
        selection: {
          results: applications([
            ['NDA020516', 'KENVUE', [["CHILDREN'S MOTRIN", 'Prescription', 'Yes', ['IBUPROFEN']]]],
          ]),
        },
        ownLabel: [label("Children's Motrin", 'IBUPROFEN', 'NDA020516')],
      });
      expect(identity.brand_names).toEqual(["Children's Motrin"]);
      expect(meta.fanOutKey).toBe('IBUPROFEN');
      expect(notice ?? '').not.toContain(PART);
    });
  });

  describe('approval ranking: brand prefix over brand contains (#173)', () => {
    const label = (brand: string, generic: string, application: string, set = application) =>
      labelRecord({
        set,
        generic,
        brand,
        manufacturer: 'Original Pharma',
        ndc: '0000-0001',
        application,
        original: true,
      });

    it('Loestrin picks NDA017354 and keeps Loestrin Fe 28 Day label instead of swapping to Lo Loestrin Fe', async () => {
      const loestrinLabel = label(
        'Loestrin Fe 28 Day',
        'NORETHINDRONE ACETATE AND ETHINYL ESTRADIOL AND FERROUS FUMARATE',
        'ANDA076081',
        'loestrin-fe-28',
      );
      const loLoestrinLabel = label(
        'Lo Loestrin Fe',
        'NORETHINDRONE ACETATE AND ETHINYL ESTRADIOL, ETHINYL ESTRADIOL, AND FERROUS FUMARATE',
        'NDA022501',
        'lo-loestrin-fe',
      );
      const base = serveProfile({
        flagged: [loestrinLabel],
        selection: { results: applications(APPLICATION_ROWS.loestrin) },
      });
      mockQuery.mockImplementation(async (endpoint, params) => {
        if (endpoint === 'drug/label' && params.search?.includes('NDA022501')) {
          return { meta: meta({ total: 1 }), results: [loLoestrinLabel] };
        }
        return base(endpoint, params);
      });

      const result = await runToolContract(drugProfileTool, { drug: 'Loestrin' });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        approval: { applicationNumber: string } | null;
        identity: { application_number: string | null; brand_names: string[] };
        meta: { fanOutKey: string };
      };
      expect(structured.approval?.applicationNumber).toBe('NDA017354');
      expect(structured.identity.application_number).toBe('ANDA076081');
      expect(structured.identity.brand_names).toEqual(['Loestrin Fe 28 Day']);
      const text = textOfResult(result);
      expect(text).toContain('**Application number:** NDA017354');
      expect(text).toContain('**Brand names:** Loestrin Fe 28 Day');
      expect(text).toContain(
        'The identity and label above come from ANDA076081, a different application.',
      );
      expect(text).not.toContain('Lo Loestrin Fe');
      expect(mockQuery.mock.calls).toHaveLength(8);
    });

    it('Ogestrel picks ANDA075406 and sets meta.fanOutKey to ETHINYL ESTRADIOL AND NORGESTREL', async () => {
      const lowOgestrelLabel = label(
        'Low-Ogestrel',
        'NORGESTREL AND ETHINYL ESTRADIOL',
        'ANDA075288',
        'low-ogestrel',
      );
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [lowOgestrelLabel],
          selection: { results: applications(APPLICATION_ROWS.ogestrel) },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Ogestrel' });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        approval: { applicationNumber: string } | null;
        meta: { fanOutKey: string };
        notice?: string;
      };
      expect(structured.approval?.applicationNumber).toBe('ANDA075406');
      expect(structured.meta.fanOutKey).toBe('ETHINYL ESTRADIOL AND NORGESTREL');
      expect(structured.notice).toContain('`Low-Ogestrel`');
      expect(structured.notice).toContain(
        'recalls and shortage were searched under `ETHINYL ESTRADIOL AND NORGESTREL`.',
      );
      expect(structured.notice).not.toContain('If US labels use another name');
      const enforcementSearches = mockQuery.mock.calls
        .filter(([ep]) => ep === 'drug/enforcement')
        .map(([, p]) => (p as { search: string }).search);
      expect(enforcementSearches).toEqual([
        'openfda.generic_name:"ETHINYL ESTRADIOL AND NORGESTREL" OR product_description:"ETHINYL ESTRADIOL AND NORGESTREL"',
      ]);
      const text = textOfResult(result);
      expect(text).toContain('fan-out key: `ETHINYL ESTRADIOL AND NORGESTREL`');
      expect(text).toContain('**Application number:** ANDA075406');
      expect(text).toContain(structured.notice!);
      expect(mockQuery.mock.calls).toHaveLength(8);
    });

    it('Cortrophin keeps NDA008975 over discontinued CORTROPHIN-ZINC', async () => {
      const cortrophinLabel = label(
        'Purified Cortrophin Gel',
        'REPOSITORY CORTICOTROPIN',
        'NDA008975',
        'cortrophin-gel',
      );
      mockQuery.mockImplementation(
        serveProfile({
          flagged: [cortrophinLabel],
          selection: { results: applications(APPLICATION_ROWS.cortrophin) },
        }),
      );

      const result = await runToolContract(drugProfileTool, { drug: 'Cortrophin' });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        approval: { applicationNumber: string } | null;
        identity: { application_number: string | null };
      };
      expect(structured.approval?.applicationNumber).toBe('NDA008975');
      expect(structured.identity.application_number).toBe('NDA008975');
      expect(textOfResult(result)).toContain('**Application number:** NDA008975');
      expect(mockQuery.mock.calls).toHaveLength(7);
    });
  });

  it("shows the label of the application that lists a typed ingredient, not a same-named product's (#179)", async () => {
    // Two of the original packager's labels openFDA holds for methotrexate, 2026-12-28.
    const chartwell = labelRecord({
      set: '2609da8f',
      generic: 'METHOTREXATE',
      brand: 'Methotrexate',
      manufacturer: 'Chartwell RX, LLC',
      ndc: '62135-772',
      application: 'ANDA210454',
      original: true,
      effective: '20261217',
    });
    const hospira = labelRecord({
      set: 'bd287e89',
      generic: 'METHOTREXATE',
      brand: 'Methotrexate',
      manufacturer: 'Hospira, Inc.',
      ndc: '61703-124',
      application: 'NDA011719',
      original: true,
      effective: '20261029',
    });
    const base = serveProfile({
      flagged: [chartwell],
      selection: { results: applications(APPLICATION_ROWS.methotrexate) },
    });
    mockQuery.mockImplementation(async (endpoint, params) =>
      endpoint === 'drug/label' && params.search === ownLabelSearch('NDA011719')
        ? { meta: meta({ total: 1 }), results: [hospira] }
        : base(endpoint, params),
    );

    const result = await runToolContract(drugProfileTool, { drug: 'methotrexate' });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      approval: { applicationNumber: string; sponsor: string } | null;
      identity: { application_number: string | null; manufacturer: string | null };
      label: { indications: string | null } | null;
      meta: { fanOutKey: string };
      notice?: string;
    };
    expect(structured.approval).toMatchObject({
      applicationNumber: 'NDA011719',
      sponsor: 'HOSPIRA',
    });
    expect(structured.identity).toMatchObject({
      application_number: 'NDA011719',
      manufacturer: 'Hospira, Inc.',
    });
    expect(structured.label?.indications).toBe('Indications from the Hospira, Inc. label.');
    expect(structured.meta.fanOutKey).toBe('methotrexate');
    expect(structured.notice).toBeUndefined();
    const text = textOfResult(result);
    expect(text).toContain('**Application number:** NDA011719 | **Sponsor:** HOSPIRA');
    expect(text).toContain(
      '**Manufacturer:** Hospira, Inc. | **Application number:** NDA011719 | **Original packager:** yes',
    );
    expect(text).toContain('Indications from the Hospira, Inc. label.');
    expect(text).toContain('fan-out key: `methotrexate`');
    expect(text).not.toContain('NDA020079');
    expect(text).not.toContain('a different application');
  });
});

/**
 * The adverse-event total against the real OpenFdaService, with only the HTTP
 * boundary stubbed: the outgoing `limit=0` request, the total it carries into
 * both response surfaces, and openFDA's no-match 404 (#63).
 */
describe('openfda_drug_profile adverse-event total at the HTTP boundary', () => {
  const http = createFetchMock();
  const NO_MATCHES = () =>
    Response.json({ error: { code: 'NOT_FOUND', message: 'No matches found!' } }, { status: 404 });
  const page = (results: unknown[], total: number) =>
    Response.json({
      meta: { results: { skip: 0, limit: results.length, total }, last_updated: '2026-07-30' },
      results,
    });
  const paramsOf = (req: Request) => new URL(req.url).searchParams;
  const isEvent = (req: Request) => new URL(req.url).pathname === '/drug/event.json';
  const eventRequests = () => http.calls.map((call) => call.request).filter(isEvent);

  beforeAll(async () => {
    const actual = await vi.importActual<typeof import('@/services/openfda/openfda-service.js')>(
      '@/services/openfda/openfda-service.js',
    );
    actual.initOpenFdaService();
    vi.mocked(getOpenFdaService).mockImplementation(actual.getOpenFdaService);
  });

  beforeEach(() => {
    http.reset();
    http.install();
  });

  afterEach(() => {
    http.restore();
  });

  describe('profile query length (#139)', () => {
    const pathIs = (path: string) => (req: Request) => new URL(req.url).pathname === path;
    const tooLong = () => new Response(null, { status: 414 });
    const shorter = 'Use a shorter brand or generic name.';

    it('keeps a valid event miss when all other requests return 414', async () => {
      http.route({ match: isEvent, respond: NO_MATCHES }, { match: () => true, respond: tooLong });
      const result = await runToolContract(drugProfileTool, {
        drug: `${'dextrose '.repeat(544)}dext`,
      });
      expect(result.structuredContent).toMatchObject({
        sectionsFound: 0,
        adverse_events: null,
        recalls_total: null,
        degraded: ['identity', 'label', 'recalls', 'approval', 'shortage'].map((section) => ({
          section,
          reason: 'query_too_long',
        })),
        notice: expect.stringContaining(shorter),
      });
      const text = textOfResult(result);
      expect(text).toContain(shorter);
      expect(text).toContain('No adverse-event data.');
      expect(text).toContain('Unknown — the recall search failed');
      expect(text).not.toMatch(/retry/i);
    });

    it('preserves populated sections when only approval fails', async () => {
      http.route(
        {
          match: pathIs('/drug/drugsfda.json'),
          respond: () => new Response('<title>URI Too Long</title>', { status: 414 }),
        },
        {
          match: pathIs('/drug/label.json'),
          respond: () =>
            page([{ openfda: { brand_name: ['Cleocin'] }, indications_and_usage: ['Example'] }], 1),
        },
        {
          match: pathIs('/drug/enforcement.json'),
          respond: () => page([{ recall_number: 'D-99' }], 1),
        },
        { match: () => true, respond: NO_MATCHES },
      );
      const result = await runToolContract(drugProfileTool, {
        name: `Cleocin${'-'.repeat(2350)}`,
      } as never);
      expect(result.structuredContent).toMatchObject({
        meta: { resolvedVia: 'label' },
        label: { indications: 'Example' },
        recalls_total: 1,
        degraded: [{ section: 'approval', reason: 'query_too_long' }],
        notice: expect.stringContaining(shorter),
      });
      const text = textOfResult(result);
      expect(text).toContain('D-99');
      expect(text).toContain('approval (query_too_long)');
      expect(text).toContain(shorter);
      expect(text).not.toMatch(/retry/i);
    });

    it('rejects a profile when all six sections are blocked by HTTP 414', async () => {
      http.route({ match: () => true, respond: tooLong });
      const result = await runToolContract(drugProfileTool, {
        drug_name: 'dextrose '.repeat(940),
      } as never);
      expect(http.calls).toHaveLength(9);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'query_too_long', retryable: false, recovery: { hint: shorter } },
        },
      });
      expect(textOfResult(result)).toContain(shorter);
      expect(textOfResult(result)).toContain('not retryable');
    });

    it('preserves an NDC-only identity despite five blocked sections', async () => {
      http.route(
        { match: pathIs('/drug/ndc.json'), respond: () => page([{ product_ndc: '0009-3448' }], 1) },
        { match: () => true, respond: tooLong },
      );
      const result = await runToolContract(drugProfileTool, { drug: 'Cleocin' });
      expect(result.structuredContent).toMatchObject({
        meta: { resolvedVia: 'ndc' },
        sectionsFound: 0,
        notice: expect.stringContaining(shorter),
      });
      expect(textOfResult(result)).toContain('0009-3448');
    });

    it('keeps a mixed failure profile even if every section has a 414', async () => {
      http.route(
        {
          match: pathIs('/drug/label.json'),
          respond: () => new Response(null, { status: 400 }),
          once: true,
        },
        { match: () => true, respond: tooLong },
      );
      const result = await runToolContract(drugProfileTool, { drug: 'Cleocin' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining(shorter),
        degraded: expect.arrayContaining([
          expect.objectContaining({ section: 'label', reason: 'query_too_long' }),
        ]),
      });
      expect(textOfResult(result)).toContain(shorter);
    });

    it('does not infer 414 from the response text or retry a permanent error', async () => {
      http.route(
        {
          match: pathIs('/drug/shortages.json'),
          respond: () => new Response('HTTP 414', { status: 418 }),
        },
        { match: () => true, respond: NO_MATCHES },
      );
      const result = await runToolContract(drugProfileTool, { drug: 'Cleocin' });
      expect(result.structuredContent).toMatchObject({
        degraded: [{ section: 'shortage', reason: 'upstream_error' }],
      });
      expect(textOfResult(result)).not.toMatch(/shorter|retry/i);
    });

    it('keeps a fallback label and gives shortening guidance for the failed lookup', async () => {
      http.route(
        { match: pathIs('/drug/label.json'), respond: tooLong, once: true },
        { match: pathIs('/drug/label.json'), respond: () => page([LABELS.humiraCordavis], 1) },
        { match: () => true, respond: NO_MATCHES },
      );
      const result = await runToolContract(drugProfileTool, { drug: 'Humira' });
      expect(result.structuredContent).toMatchObject({
        degraded: [],
        notice: expect.stringContaining(shorter),
        identity: { application_number: 'BLA125057' },
      });
      expect(textOfResult(result)).toContain('original-packager label search (query_too_long)');
      expect(textOfResult(result)).not.toMatch(/retry/i);
    });

    it.each([
      [414, 'query_too_long', true],
      [414, 'query_too_long', false],
      [400, 'query_error', true],
      [400, 'query_error', false],
    ] as const)(
      'prioritizes HTTP %i (%s) over a transient event failure (permanent first: %s)',
      async (status, reason, first) => {
        vi.useFakeTimers();
        try {
          http.route(
            {
              match: (req) => isEvent(req) && !paramsOf(req).has('count'),
              respond: () =>
                new Promise<Response>((resolve) =>
                  setTimeout(() => resolve(new Response(null, { status })), first ? 0 : 12_000),
                ),
            },
            {
              match: (req) => isEvent(req) || pathIs('/drug/shortages.json')(req),
              respond: () => new Response('Unavailable', { status: 503 }),
            },
            { match: () => true, respond: NO_MATCHES },
          );
          const pending = runToolContract(drugProfileTool, { drug: 'Aspirin' });
          await vi.runAllTimersAsync();
          const result = await pending;
          expect(eventRequests()).toHaveLength(9);
          expect(result.structuredContent).toMatchObject({
            adverse_events: null,
            degraded: [
              { section: 'adverse_events', reason },
              { section: 'shortage', reason: 'upstream_error' },
            ],
            notice: expect.stringContaining('Retry for shortage.'),
          });
          const text = textOfResult(result);
          expect(text).toContain('Unknown — the adverse-event search failed');
          expect(text).toContain(`adverse_events (${reason})`);
          expect(text).toContain('Retry for shortage.');
          if (status === 414) {
            expect(result.structuredContent).toMatchObject({
              notice: expect.stringContaining(shorter),
            });
            expect(text).toContain(shorter);
          } else {
            expect(text).not.toContain(shorter);
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each([true, false])('keeps 414 ahead of a query error (414 first: %s)', async (first) => {
      vi.useFakeTimers();
      try {
        http.route(
          {
            match: (req) => isEvent(req) && !paramsOf(req).has('count'),
            respond: () =>
              new Promise<Response>((resolve) =>
                setTimeout(() => resolve(tooLong()), first ? 0 : 1000),
              ),
          },
          {
            match: isEvent,
            respond: () =>
              new Promise<Response>((resolve) =>
                setTimeout(() => resolve(new Response(null, { status: 400 })), first ? 1000 : 0),
              ),
          },
          { match: () => true, respond: NO_MATCHES },
        );
        const pending = runToolContract(drugProfileTool, { drug: 'Zyrtec' });
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(eventRequests()).toHaveLength(3);
        expect(result.structuredContent).toMatchObject({
          adverse_events: null,
          degraded: [{ section: 'adverse_events', reason: 'query_too_long' }],
          notice: expect.stringContaining(shorter),
        });
        const text = textOfResult(result);
        expect(text).toContain(shorter);
        expect(text).not.toMatch(/retry/i);
      } finally {
        vi.useRealTimers();
      }
    });

    it('normalizes a long name before building queries and preserves the raw echo', async () => {
      http.route(
        {
          match: pathIs('/drug/label.json'),
          respond: () => page([{ openfda: { brand_name: ['Cleocin'] } }], 1),
        },
        { match: () => true, respond: NO_MATCHES },
      );
      const drug = `Cleocin${'®'.repeat(4900)}`;
      const result = await runToolContract(drugProfileTool, { drug });
      expect(result.structuredContent).toMatchObject({
        meta: { drug, resolvedVia: 'label' },
        degraded: [],
      });
      expect(textOfResult(result)).toContain(drug);
      expect(paramsOf(http.calls[0]!.request).get('search')).toBe(
        `(${flaggedLabelSearch('Cleocin')})`,
      );
    });
  });

  it('reads total from a limit=0 search for the same match, on both surfaces', async () => {
    http.route(
      {
        match: (req) => isEvent(req) && paramsOf(req).get('count') === 'serious',
        respond: () =>
          page(
            [
              { term: 1, count: 293498 },
              { term: 2, count: 139294 },
            ],
            0,
          ),
      },
      {
        match: (req) => isEvent(req) && paramsOf(req).has('count'),
        respond: () => page([{ term: 'NAUSEA', count: 31210 }], 0),
      },
      { match: isEvent, respond: () => page([], 432898) },
      { match: () => true, respond: NO_MATCHES },
    );

    const result = await runToolContract(drugProfileTool, { drug: 'metformin' });

    expect(result.isError).toBeFalsy();
    const totalRequests = eventRequests()
      .map(paramsOf)
      .filter((params) => !params.has('count'));
    expect(totalRequests).toHaveLength(1);
    // The service wraps every search in one pair of parentheses on the wire (#84).
    expect(totalRequests[0]!.get('search')).toBe('(patient.drug.medicinalproduct:"metformin")');
    expect(totalRequests[0]!.get('limit')).toBe('0');
    expect(totalRequests[0]!.has('sort')).toBe(false);

    const structured = result.structuredContent as {
      adverse_events: { total: number; seriousCount: number } | null;
      degraded: unknown[];
    };
    expect(structured.adverse_events).toMatchObject({ total: 432898, seriousCount: 293498 });
    expect(structured.degraded).toEqual([]);
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('**Total reports:** 432898 | **Serious count:** 293498');
  });

  it.each([
    ['2026-10-28', '2026-10-28', '2026-10-28'],
    [undefined, null, 'n/a'],
  ])(
    "dates the section by the match total's own last_updated (%s), on both surfaces",
    async (last_updated, expected, rendered) => {
      http.route(
        {
          match: (req) => isEvent(req) && !paramsOf(req).has('count'),
          respond: () =>
            Response.json({
              meta: {
                results: { skip: 0, limit: 0, total: 9 },
                ...(last_updated && { last_updated }),
              },
              results: [],
            }),
        },
        // A tally dated differently: the section's date is the total's.
        { match: isEvent, respond: () => page([{ term: 'NAUSEA', count: 9 }], 0) },
        { match: () => true, respond: NO_MATCHES },
      );

      const result = await runToolContract(drugProfileTool, { drug: 'frusemide' });

      expect(result.structuredContent).toMatchObject({
        adverse_events: { total: 9, last_updated: expected },
      });
      expect(textOfResult(result)).toContain(`**Data updated:** ${rendered}`);
      expect(http.calls).toHaveLength(10);
    },
  );

  it('leaves adverse_events null and nothing degraded when drug/event matches nothing', async () => {
    http.route({ match: () => true, respond: NO_MATCHES });

    const result = await runToolContract(drugProfileTool, { drug: 'zzqxnotadrug' });

    expect(result.isError).toBeFalsy();
    expect(eventRequests()).toHaveLength(3);
    // Both label searches, drug/ndc, and the Drugs@FDA selection miss: the
    // fallback profile's 10 requests (#85).
    expect(http.calls).toHaveLength(10);
    const structured = result.structuredContent as {
      adverse_events: unknown;
      recalls_total: number | null;
      degraded: unknown[];
    };
    expect(structured.adverse_events).toBeNull();
    // openFDA's no-match 404 is a known zero, not the unknown a failed search reports (#79).
    expect(structured.recalls_total).toBe(0);
    expect(structured.degraded).toEqual([]);
  });

  /**
   * A caller that cancels while a sub-query sleeps between retries. `withRetry`
   * rejects the backoff with the signal's own reason — no `McpError` — so a check
   * keyed on the error's shape files the cancellation as one more degraded
   * section and completes the call. Driven through the real service and the real
   * `withRetry`, on fake timers so the backoff is held open until the abort lands.
   */
  describe('cancellation during a retry backoff', () => {
    const pathOf = (req: Request) => new URL(req.url).pathname;
    const SERVER_ERROR = () =>
      Response.json({ error: { code: 'SERVER_ERROR', message: 'shard failure' } }, { status: 500 });
    const LABEL = () =>
      page(
        [{ set_id: 's-1', openfda: { generic_name: ['metformin'], brand_name: ['Glucophage'] } }],
        1,
      );

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Identity resolution and every sub-query of the fan-out after it. */
    const SUB_QUERIES: Array<[string, (req: Request) => boolean]> = [
      ['the drug/label identity lookup', (req) => pathOf(req) === '/drug/label.json'],
      ['the adverse-event match total', (req) => isEvent(req) && !paramsOf(req).has('count')],
      [
        'the reactions count',
        (req) =>
          isEvent(req) && paramsOf(req).get('count') === 'patient.reaction.reactionmeddrapt.exact',
      ],
      ['the seriousness count', (req) => isEvent(req) && paramsOf(req).get('count') === 'serious'],
      ['the recall search', (req) => pathOf(req) === '/drug/enforcement.json'],
      ['the approval search', (req) => pathOf(req) === '/drug/drugsfda.json'],
      ['the shortage search', (req) => pathOf(req) === '/drug/shortages.json'],
    ];

    it.each(SUB_QUERIES)(
      'reports the call cancelled when the cancel lands while %s backs off',
      async (_label, failing) => {
        vi.useFakeTimers();
        http.route(
          { match: failing, respond: SERVER_ERROR },
          { match: (req) => pathOf(req) === '/drug/label.json', respond: LABEL },
          { match: () => true, respond: NO_MATCHES },
        );
        const controller = new AbortController();
        const pending = runToolContract(
          drugProfileTool,
          { drug: 'metformin' },
          { context: { signal: controller.signal } },
        );

        // Settle every request without moving the clock, so the failed one sits in its backoff.
        const failed = () => http.calls.filter((call) => failing(call.request));
        for (let i = 0; i < 200 && failed().length === 0; i++) await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(0);
        expect(failed()).toHaveLength(1);
        const requestsBeforeCancel = http.calls.length;

        controller.abort();
        const result = await pending;

        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
          JsonRpcErrorCode.RequestCancelled,
        );
        // The retry never fired, and nothing further went upstream once the caller left.
        expect(failed()).toHaveLength(1);
        expect(http.calls).toHaveLength(requestsBeforeCancel);
      },
    );

    it('stops before the fan-out when the cancel lands while the drug/ndc fallback backs off', async () => {
      vi.useFakeTimers();
      http.route(
        { match: (req) => pathOf(req) === '/drug/ndc.json', respond: SERVER_ERROR },
        { match: () => true, respond: NO_MATCHES },
      );
      const controller = new AbortController();
      const pending = runToolContract(
        drugProfileTool,
        { drug: 'metformin' },
        { context: { signal: controller.signal } },
      );

      const ndc = () => http.calls.filter((call) => pathOf(call.request) === '/drug/ndc.json');
      for (let i = 0; i < 200 && ndc().length === 0; i++) await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 50; i++) await vi.advanceTimersByTimeAsync(0);
      expect(ndc()).toHaveLength(1);

      controller.abort();
      const result = await pending;

      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
      // Only the first round (label, approval selection) and the second (the
      // unrestricted label, the one ndc attempt) went upstream (#85).
      expect(http.calls.map((call) => pathOf(call.request))).toEqual([
        '/drug/label.json',
        '/drug/drugsfda.json',
        '/drug/label.json',
        '/drug/ndc.json',
      ]);
    });
  });

  /**
   * One profile deadline across every round (#85), through the real service and
   * the real `withRetry` on fake timers. The approval selection holds the first
   * round for 14 s, then the shortage search never answers: its attempts (15 s,
   * 15 s, then the 3 s left) and backoffs (1 s, 2 s) end on the profile's
   * instant, 50 s from the start. A deadline of its own, started with the
   * fan-out, would hold the call open until 62 s — past the 60 s client default.
   */
  describe('profile deadline', () => {
    const pathIs = (path: string) => (req: Request) => new URL(req.url).pathname === path;
    let random: { mockRestore: () => void };

    beforeEach(() => {
      vi.useFakeTimers();
      // Jitter at its midpoint, so backoff is exactly 1 s, then 2 s.
      random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.useRealTimers();
      random.mockRestore();
    });

    it('cuts a sub-query that never answers at 50 s from the start, as a degraded timeout', async () => {
      http.route(
        {
          match: pathIs('/drug/drugsfda.json'),
          respond: () =>
            new Promise<Response>((resolve) =>
              setTimeout(() => resolve(page(applications(APPLICATION_ROWS.lipitor), 1)), 14_000),
            ),
        },
        { match: pathIs('/drug/label.json'), respond: () => page([LABELS.lipitorViatris], 1) },
        {
          match: pathIs('/drug/shortages.json'),
          respond: (req) =>
            new Promise<Response>((_resolve, reject) => {
              req.signal.addEventListener('abort', () => reject(req.signal.reason), {
                once: true,
              });
            }),
        },
        { match: () => true, respond: NO_MATCHES },
      );
      const start = Date.now();
      let settledAt: number | undefined;
      const pending = runToolContract(drugProfileTool, { drug: 'Lipitor' });
      const settle = () => {
        settledAt = Date.now();
      };
      pending.then(settle, settle);

      await vi.advanceTimersByTimeAsync(49_999);
      expect(settledAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 50 && settledAt === undefined; i++) await vi.advanceTimersByTimeAsync(0);

      expect(settledAt).toBe(start + 50_000);
      const result = await pending;
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        approval: { applicationNumber: string } | null;
        shortage: unknown;
        degraded: Array<{ section: string; reason: string; message: string }>;
      };
      expect(structured.approval?.applicationNumber).toBe('NDA020702');
      expect(structured.shortage).toBeNull();
      expect(structured.degraded).toEqual([
        { section: 'shortage', reason: 'timeout', message: expect.stringContaining('deadline') },
      ]);
      expect(
        http.calls.filter((call) => pathIs('/drug/shortages.json')(call.request)),
      ).toHaveLength(3);
    });

    /**
     * Every request hangs: the first round's retries end at 48 s, the second
     * round gets the 2 s left, and the fan-out round starts on the deadline
     * itself. With nothing left, it must send nothing — a request issued with
     * no budget still reaches openFDA before its 0 ms timeout cuts it.
     */
    it('sends no request once the profile deadline has passed', async () => {
      const started: number[] = [];
      http.route({
        match: () => true,
        respond: (req) => {
          started.push(Date.now());
          return new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        },
      });
      const start = Date.now();
      let settledAt: number | undefined;
      const pending = runToolContract(drugProfileTool, { drug: 'Lipitor' });
      const settle = () => {
        settledAt = Date.now();
      };
      pending.then(settle, settle);

      await vi.advanceTimersByTimeAsync(50_000);
      for (let i = 0; i < 50 && settledAt === undefined; i++) await vi.advanceTimersByTimeAsync(0);

      expect(settledAt).toBe(start + 50_000);
      expect(started.every((at) => at < start + 50_000)).toBe(true);
      const result = await pending;
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        degraded: Array<{ section: string; reason: string }>;
      };
      expect(structured.degraded.map((d) => d.reason)).toEqual(
        structured.degraded.map(() => 'timeout'),
      );
    });
  });

  /**
   * #112 — a sub-query answered by a 200 that is not openFDA JSON is the
   * upstream's fault: after the retry ladder its section is degraded as
   * upstream_error, never unexpected_error, and never filled from the body as
   * an empty section. Real service and real `withRetry`, on fake timers.
   */
  describe('a sub-query answered by a 200 that is no openFDA JSON', () => {
    const pathIs = (path: string) => (req: Request) => new URL(req.url).pathname === path;
    let random: { mockRestore: () => void };

    beforeEach(() => {
      vi.useFakeTimers();
      random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.useRealTimers();
      random.mockRestore();
    });

    it.each<[string, () => Response]>([
      [
        'an HTML page',
        () =>
          new Response('<html><head><title>Gateway maintenance</title></head></html>', {
            status: 200,
          }),
      ],
      ['an empty object', () => Response.json({})],
    ])('degrades the section as upstream_error for %s', async (_label, respond) => {
      http.route(
        { match: pathIs('/drug/shortages.json'), respond },
        {
          match: pathIs('/drug/label.json'),
          respond: () =>
            page(
              [
                {
                  set_id: 's-1',
                  openfda: { generic_name: ['metformin'], brand_name: ['Glucophage'] },
                },
              ],
              1,
            ),
        },
        { match: () => true, respond: NO_MATCHES },
      );

      const pending = runToolContract(drugProfileTool, { drug: 'metformin' });
      await vi.runAllTimersAsync();
      const result = await pending;

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        shortage: unknown;
        degraded: Array<{ section: string; reason: string; message: string }>;
      };
      expect(structured.shortage).toBeNull();
      expect(structured.degraded).toEqual([
        {
          section: 'shortage',
          reason: 'upstream_error',
          message: expect.stringContaining('drug/shortages answered HTTP 200'),
        },
      ]);
      expect(
        http.calls.filter((call) => pathIs('/drug/shortages.json')(call.request)),
      ).toHaveLength(4);
    });
  });
});

/**
 * The approval rule at its own seam (#85): every application ranked on its own
 * products, tier by tier, the lowest application number breaking a tie. The
 * corpus rows are each input's live selection matches. Each precedence pair
 * gives the winner nothing but its one tier — the loser is better on every
 * later tier and carries the lower number — and each look-alike pair shows a
 * near miss that earns no tier. The handler tests above prove the wiring.
 */
describe('pickApplication', () => {
  const pick = (rows: ApplicationRow[], input: string, key: string) =>
    pickApplication(applications(rows), input, key)?.application_number;

  it.each([
    // [input, fan-out key, rows, pick]
    ['metformin', 'metformin', APPLICATION_ROWS.metformin, 'NDA020357'],
    ['adalimumab', 'adalimumab', APPLICATION_ROWS.adalimumab, 'BLA125057'],
    ['Humira', 'ADALIMUMAB', APPLICATION_ROWS.humira, 'BLA125057'],
    ['atorvastatin', 'atorvastatin', APPLICATION_ROWS.atorvastatin, 'NDA020702'],
    ['Lipitor', 'ATORVASTATIN CALCIUM', APPLICATION_ROWS.lipitor, 'NDA020702'],
    ['apixaban', 'apixaban', APPLICATION_ROWS.apixaban, 'NDA202155'],
    ['Eliquis', 'APIXABAN', APPLICATION_ROWS.eliquis, 'NDA202155'],
    ['insulin glargine', 'insulin glargine', APPLICATION_ROWS.insulinGlargine, 'BLA021081'],
    ['trastuzumab', 'trastuzumab', APPLICATION_ROWS.trastuzumab, 'BLA103792'],
    ['ibuprofen', 'ibuprofen', APPLICATION_ROWS.ibuprofen, 'NDA018989'],
    ['warfarin', 'warfarin', APPLICATION_ROWS.warfarin, 'NDA009218'],
    [
      'sitagliptin and metformin',
      'sitagliptin and metformin',
      APPLICATION_ROWS.sitagliptinAndMetformin,
      'NDA022044',
    ],
    ['Jantoven', 'WARFARIN SODIUM', APPLICATION_ROWS.jantoven, 'ANDA040416'],
    ['troglitazone', 'troglitazone', APPLICATION_ROWS.troglitazone, 'NDA020719'],
    ['Cortrophin', 'CORTICOTROPIN', APPLICATION_ROWS.cortrophin, 'NDA008975'],
    ['Ortho Tri', 'ETHINYL ESTRADIOL AND NORGESTIMATE', APPLICATION_ROWS.orthoTri, 'NDA019697'],
    [
      'Ortho Tri-Cyclen',
      'ETHINYL ESTRADIOL AND NORGESTIMATE',
      APPLICATION_ROWS.orthoTri,
      'NDA019697',
    ],
    [
      'Loestrin',
      'ETHINYL ESTRADIOL AND NORETHINDRONE ACETATE',
      APPLICATION_ROWS.loestrin,
      'NDA017354',
    ],
    [
      'Loestrin Fe',
      'ETHINYL ESTRADIOL AND NORETHINDRONE ACETATE',
      APPLICATION_ROWS.loestrin,
      'NDA017354',
    ],
    ['Ogestrel', 'Ogestrel', APPLICATION_ROWS.ogestrel, 'ANDA075406'],
    ['methotrexate', 'methotrexate', APPLICATION_ROWS.methotrexate, 'NDA011719'],
    ['methotrexate sodium', 'methotrexate sodium', APPLICATION_ROWS.methotrexate, 'NDA011719'],
    ['fluocinonide', 'fluocinonide', APPLICATION_ROWS.fluocinonide, 'NDA016908'],
    [
      'dolutegravir sodium',
      'dolutegravir sodium',
      APPLICATION_ROWS.dolutegravirSodium,
      'NDA204790',
    ],
    [
      'netarsudil mesylate',
      'netarsudil mesylate',
      APPLICATION_ROWS.netarsudilMesylate,
      'NDA208254',
    ],
    ['fenofibric acid', 'fenofibric acid', APPLICATION_ROWS.fenofibricAcid, 'NDA022418'],
    ['Isovue', 'IOPAMIDOL', APPLICATION_ROWS.isovue, 'NDA018735'],
    [
      'Naphcon',
      'NAPHAZOLINE HYDROCHLORIDE AND PHENIRAMINE MALEATE',
      APPLICATION_ROWS.naphcon,
      'NDA020226',
    ],
    ['Inderide', 'Inderide', APPLICATION_ROWS.inderide, 'NDA018031'],
  ] as const)('%s (key %j) picks from its corpus', (input, key, rows, expected) => {
    expect(pick([...rows] as ApplicationRow[], input, key)).toBe(expected);
  });

  it.each([
    // [why, input, key, rows, pick]
    [
      'a brand equal to the input outranks every later tier',
      'Jantoven',
      'WARFARIN SODIUM',
      [
        ['NDA009218', 'BMS', [['COUMADIN', 'Prescription', 'Yes', ['WARFARIN SODIUM']]]],
        ['ANDA040416', 'UPSHER', [['JANTOVEN', 'Discontinued', 'No', ['WARFARIN SODIUM']]]],
      ],
      'ANDA040416',
    ],
    [
      'an exact brand outranks a brand prefix regardless of marketing status',
      'Loestrin',
      'ETHINYL ESTRADIOL AND NORETHINDRONE ACETATE',
      [
        [
          'NDA017354',
          'TEVA',
          [
            [
              'LOESTRIN FE 1/20',
              'Prescription',
              'Yes',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
        [
          'ANDA099999',
          'OTHER',
          [['LOESTRIN', 'Discontinued', 'No', ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE']]],
        ],
      ],
      'ANDA099999',
    ],
    [
      'a whitespace-delimited brand prefix outranks a marketed contains-only NDA',
      'Loestrin',
      'ETHINYL ESTRADIOL AND NORETHINDRONE ACETATE',
      [
        [
          'NDA022501',
          'APIL',
          [
            [
              'LO LOESTRIN FE',
              'Prescription',
              'Yes',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
        [
          'NDA017354',
          'TEVA',
          [
            [
              'LOESTRIN FE 1/20',
              'Discontinued',
              'No',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
      ],
      'NDA017354',
    ],
    [
      'a whitespace-delimited brand prefix outranks ingredient shape and NDA over ANDA',
      'Prevpac',
      'LANSOPRAZOLE',
      [
        ['NDA020406', 'TAKEDA', [['MY PREVPAC', 'Prescription', 'Yes', ['LANSOPRAZOLE']]]],
        [
          'ANDA050757',
          'TAKEDA',
          [
            [
              'PREVPAC PLUS',
              'Discontinued',
              'No',
              ['AMOXICILLIN', 'CLARITHROMYCIN', 'LANSOPRAZOLE'],
            ],
          ],
        ],
      ],
      'ANDA050757',
    ],
    [
      'a multi-word brand input matches a whitespace-delimited brand prefix across internal hyphens',
      'Ortho Tri Cyclen',
      'ETHINYL ESTRADIOL AND NORGESTIMATE',
      [
        [
          'NDA099001',
          'OTHER',
          [['MY ORTHO TRI-CYCLEN', 'Prescription', 'Yes', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']]],
        ],
        [
          'NDA021241',
          'JANSSEN',
          [['ORTHO TRI-CYCLEN LO', 'Discontinued', 'No', ['ETHINYL ESTRADIOL', 'NORGESTIMATE']]],
        ],
      ],
      'NDA021241',
    ],
    [
      'leading whitespace on brand_name still qualifies as a brand prefix',
      'Loestrin',
      'ETHINYL ESTRADIOL AND NORETHINDRONE ACETATE',
      [
        [
          'NDA022501',
          'APIL',
          [
            [
              'LO LOESTRIN FE',
              'Prescription',
              'Yes',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
        [
          'NDA017354',
          'TEVA',
          [
            [
              '  LOESTRIN FE 1/20',
              'Discontinued',
              'No',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
      ],
      'NDA017354',
    ],
    [
      'leading punctuation on brand_name does not qualify as a brand prefix',
      'Loestrin',
      'ETHINYL ESTRADIOL AND NORETHINDRONE ACETATE',
      [
        [
          'NDA022501',
          'APIL',
          [
            [
              'LO LOESTRIN FE',
              'Prescription',
              'Yes',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
        [
          'NDA017354',
          'TEVA',
          [
            [
              '-LOESTRIN FE 1/20',
              'Discontinued',
              'No',
              ['ETHINYL ESTRADIOL', 'NORETHINDRONE ACETATE'],
            ],
          ],
        ],
      ],
      'NDA022501',
    ],
    [
      'a brand equal to the input outranks a one-ingredient match for a single name',
      'Prevpac',
      'LANSOPRAZOLE',
      [
        ['NDA020406', 'TAKEDA', [['PREVACID', 'Prescription', 'Yes', ['LANSOPRAZOLE']]]],
        [
          'NDA050757',
          'TAKEDA',
          [['PREVPAC', 'Discontinued', 'No', ['AMOXICILLIN', 'CLARITHROMYCIN', 'LANSOPRAZOLE']]],
        ],
      ],
      'NDA050757',
    ],
    [
      'a brand named for its ingredient is no brand',
      'apixaban',
      'apixaban',
      [
        ['NDA202155', 'BMS', [['ELIQUIS', 'Prescription', 'Yes', ['APIXABAN']]]],
        ['NDA200446', 'LUPIN', [['APIXABAN', 'Prescription', 'No', ['APIXABAN']]]],
      ],
      'NDA202155',
    ],
    [
      'a brand of ingredient names and connectives is no brand',
      'sitagliptin and metformin hydrochloride',
      'sitagliptin and metformin hydrochloride',
      [
        [
          'NDA022044',
          'MSD',
          [['JANUMET', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN']]],
        ],
        [
          'ANDA002426',
          'APOTEX',
          [
            [
              'SITAGLIPTIN AND METFORMIN HYDROCHLORIDE',
              'Prescription',
              'Yes',
              ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN'],
            ],
          ],
        ],
      ],
      'NDA022044',
    ],
    [
      'a generic-named brand prefix on an ingredient query is no brand (single ingredient)',
      'metformin',
      'metformin',
      [
        [
          'NDA020357',
          'EMD SERONO',
          [['GLUCOPHAGE', 'Discontinued', 'Yes', ['METFORMIN HYDROCHLORIDE']]],
        ],
        [
          'ANDA090001',
          'GENERIC',
          [['METFORMIN ER', 'Prescription', 'No', ['METFORMIN HYDROCHLORIDE']]],
        ],
      ],
      'NDA020357',
    ],
    [
      'a generic-named brand prefix on an ingredient query is no brand (OTC combo)',
      'ibuprofen',
      'ibuprofen',
      [
        ['NDA018989', 'HALEON', [['ADVIL', 'Over-the-counter', 'Yes', ['IBUPROFEN']]]],
        [
          'NDA205110',
          'HALEON',
          [['IBUPROFEN PM', 'Over-the-counter', 'Yes', ['DIPHENHYDRAMINE CITRATE', 'IBUPROFEN']]],
        ],
      ],
      'NDA018989',
    ],
    [
      'a generic-named brand prefix on a combination ingredient query is no brand',
      'sitagliptin and metformin',
      'sitagliptin and metformin',
      [
        [
          'NDA022044',
          'MSD',
          [['JANUMET', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN']]],
        ],
        [
          'ANDA202426',
          'APOTEX',
          [
            [
              'SITAGLIPTIN AND METFORMIN ER',
              'Prescription',
              'No',
              ['METFORMIN HYDROCHLORIDE', 'SITAGLIPTIN'],
            ],
          ],
        ],
      ],
      'NDA022044',
    ],
    [
      'a hyphen after the input makes no brand prefix when no matched brand has a space there',
      'Cortrophin',
      'CORTICOTROPIN',
      [
        [
          'NDA009854',
          'ANI',
          [['CORTROPHIN-ZINC', 'Discontinued', 'No', ['CORTICOTROPIN-ZINC HYDROXIDE']]],
        ],
        [
          'NDA008975',
          'ANI',
          [['PURIFIED CORTROPHIN GEL', 'Prescription', 'Yes', ['CORTICOTROPIN']]],
        ],
      ],
      'NDA008975',
    ],
    [
      'a slash after the input makes no brand prefix when no matched brand has a space there',
      'Alpha',
      'DRUGA',
      [
        ['NDA000001', 'A', [['ALPHA/BETA', 'Discontinued', 'No', ['DRUGA']]]],
        ['NDA000002', 'B', [['MY ALPHA', 'Prescription', 'Yes', ['DRUGA']]]],
      ],
      'NDA000002',
    ],
    [
      'an apostrophe after the input makes no brand prefix when no matched brand has a space there',
      'Alpha',
      'DRUGA',
      [
        ['NDA000001', 'A', [["ALPHA'S RELIEF", 'Discontinued', 'No', ['DRUGA']]]],
        ['NDA000002', 'B', [['MY ALPHA', 'Prescription', 'Yes', ['DRUGA']]]],
      ],
      'NDA000002',
    ],
    [
      'a hyphenated brand ranks level with a spaced one, so a later tier decides',
      'Alpha',
      'DRUGA',
      [
        ['NDA000001', 'A', [['ALPHA READI', 'Prescription', 'No', ['DRUGA']]]],
        ['NDA000002', 'A', [['ALPHA-250', 'Discontinued', 'Yes', ['DRUGA']]]],
      ],
      'NDA000002',
    ],
    [
      'an exact brand outranks both a hyphenated and a spaced one',
      'Alpha',
      'DRUGA',
      [
        ['NDA000001', 'A', [['ALPHA-250', 'Prescription', 'Yes', ['DRUGA']]]],
        ['NDA000002', 'A', [['ALPHA READI', 'Prescription', 'Yes', ['DRUGA']]]],
        ['ANDA000003', 'B', [['ALPHA', 'Discontinued', 'No', ['DRUGA', 'DRUGB']]]],
      ],
      'ANDA000003',
    ],
    [
      'leading punctuation earns no prefix tier beside a spaced brand',
      'Alpha',
      'DRUGA',
      [
        ['NDA000001', 'A', [['-ALPHA ONE', 'Prescription', 'Yes', ['DRUGA']]]],
        ['ANDA000002', 'B', [['ALPHA TWO', 'Discontinued', 'No', ['DRUGA']]]],
      ],
      'ANDA000002',
    ],
    [
      'a spaced brand behind leading punctuation does not count for a hyphenated one',
      'Alpha',
      'DRUGA',
      [
        ['NDA000001', 'A', [['-ALPHA ONE', 'Discontinued', 'No', ['DRUGA']]]],
        ['NDA000002', 'A', [['ALPHA-250', 'Discontinued', 'No', ['DRUGA']]]],
        ['NDA000003', 'B', [['MY ALPHA', 'Prescription', 'Yes', ['DRUGA']]]],
      ],
      'NDA000003',
    ],
    [
      'an exact brand is no brand when another application lists the input as an ingredient',
      'druga',
      'druga',
      [
        ['NDA000001', 'A', [['DRUGA', 'Prescription', 'Yes', ['DRUGB']]]],
        ['ANDA000002', 'B', [['X', 'None (Tentative Approval)', 'No', ['DRUGA SODIUM']]]],
      ],
      'ANDA000002',
    ],
    [
      'a brand prefix is no brand when another application lists the input as an ingredient',
      'druga',
      'druga',
      [
        ['NDA000001', 'A', [['DRUGA FORTE', 'Prescription', 'Yes', ['DRUGB']]]],
        ['ANDA000002', 'B', [['X', 'None (Tentative Approval)', 'No', ['DRUGA SODIUM']]]],
      ],
      'ANDA000002',
    ],
    [
      "words spread over one product's ingredients, one repeated and a connective between, are an ingredient name",
      'sodium chloride and sodium bicarbonate',
      'sodium chloride and sodium bicarbonate',
      [
        [
          'NDA000001',
          'A',
          [
            [
              'SODIUM CHLORIDE AND SODIUM BICARBONATE',
              'Prescription',
              'No',
              ['DEXTROSE', 'SODIUM CHLORIDE'],
            ],
          ],
        ],
        [
          'ANDA000002',
          'B',
          [['X', 'Discontinued', 'Yes', ['SODIUM BICARBONATE', 'SODIUM CHLORIDE']]],
        ],
      ],
      'ANDA000002',
    ],
    [
      'words spread over two products are no ingredient name, so the brand counts',
      'druga drugb',
      'DRUGC',
      [
        [
          'NDA000001',
          'A',
          [
            ['X', 'Prescription', 'Yes', ['DRUGA']],
            ['Y', 'Prescription', 'Yes', ['DRUGB']],
          ],
        ],
        ['ANDA000002', 'B', [['DRUGA DRUGB', 'Discontinued', 'No', ['DRUGC', 'DRUGD']]]],
      ],
      'ANDA000002',
    ],
    [
      'one word no ingredient holds keeps an ingredient-led name a brand',
      'Druga Plus',
      'DRUGB',
      [
        ['NDA000001', 'A', [['X', 'Prescription', 'Yes', ['DRUGA']]]],
        ['ANDA000002', 'B', [['DRUGA PLUS', 'Discontinued', 'No', ['DRUGB', 'DRUGC']]]],
      ],
      'ANDA000002',
    ],
    [
      'a brand holding a connective is still a brand',
      'Kenalog in Orabase',
      'TRIAMCINOLONE ACETONIDE',
      [
        ['NDA000001', 'A', [['KENALOG', 'Prescription', 'Yes', ['TRIAMCINOLONE ACETONIDE']]]],
        [
          'NDA012097',
          'APOTHECON',
          [['KENALOG IN ORABASE', 'Discontinued', 'No', ['TRIAMCINOLONE ACETONIDE']]],
        ],
      ],
      'NDA012097',
    ],
    [
      'one ingredient outranks a combination for a single name',
      'metformin',
      'metformin',
      [
        [
          'NDA005000',
          'A',
          [['DUO', 'Prescription', 'Yes', ['GLIPIZIDE', 'METFORMIN HYDROCHLORIDE']]],
        ],
        ['ANDA076869', 'B', [['M', 'Discontinued', 'No', ['METFORMIN HYDROCHLORIDE']]]],
      ],
      'ANDA076869',
    ],
    [
      'a combination outranks one ingredient for a combination name',
      'glipizide and metformin',
      'glipizide and metformin',
      [
        ['NDA005000', 'A', [['M', 'Prescription', 'Yes', ['METFORMIN HYDROCHLORIDE']]]],
        [
          'ANDA076869',
          'B',
          [['DUO', 'Discontinued', 'No', ['GLIPIZIDE', 'METFORMIN HYDROCHLORIDE']]],
        ],
      ],
      'ANDA076869',
    ],
    [
      'one ingredient outranks a combination even when only the combination is plain',
      'insulin glargine',
      'insulin glargine',
      [
        [
          'NDA208673',
          'A',
          [['SOLIQUA', 'Prescription', 'Yes', ['INSULIN GLARGINE', 'LIXISENATIDE']]],
        ],
        ['BLA761201', 'B', [['SEMGLEE', 'Discontinued', 'No', ['INSULIN GLARGINE-YFGN']]]],
      ],
      'BLA761201',
    ],
    [
      'an ingredient without a biologic suffix outranks a suffixed one',
      'adalimumab',
      'adalimumab',
      [
        ['BLA100000', 'A', [['BIOSIM', 'Prescription', 'Yes', ['ADALIMUMAB-AACF']]]],
        ['BLA125057', 'B', [['HUMIRA', 'Discontinued', 'No', ['ADALIMUMAB']]]],
      ],
      'BLA125057',
    ],
    [
      "an ingredient led by the key's words outranks one that is not",
      'trastuzumab',
      'trastuzumab',
      [
        ['BLA100000', 'A', [['KADCYLA', 'Prescription', 'Yes', ['ADO-TRASTUZUMAB EMTANSINE']]]],
        ['BLA103792', 'B', [['HERCEPTIN', 'Discontinued', 'No', ['TRASTUZUMAB']]]],
      ],
      'BLA103792',
    ],
    [
      'a reference drug outranks NDA over ANDA and every later tier',
      'atorvastatin',
      'atorvastatin',
      [
        ['NDA000100', 'A', [['A', 'Prescription', 'No', ['ATORVASTATIN CALCIUM']]]],
        ['ANDA020702', 'B', [['B', 'Discontinued', 'Yes', ['ATORVASTATIN CALCIUM']]]],
      ],
      'ANDA020702',
    ],
    [
      'an NDA or BLA outranks an ANDA',
      'atorvastatin',
      'atorvastatin',
      [
        ['ANDA000100', 'A', [['A', 'Prescription', 'No', ['ATORVASTATIN CALCIUM']]]],
        ['NDA020702', 'B', [['B', 'Discontinued', 'No', ['ATORVASTATIN CALCIUM']]]],
      ],
      'NDA020702',
    ],
    [
      'a marketed product outranks a discontinued one',
      'apixaban',
      'apixaban',
      [
        ['NDA100000', 'A', [['A', 'Discontinued', 'No', ['APIXABAN']]]],
        ['NDA202155', 'B', [['B', 'Prescription', 'No', ['APIXABAN']]]],
      ],
      'NDA202155',
    ],
    [
      'an over-the-counter product is marketed',
      'ibuprofen',
      'ibuprofen',
      [
        ['NDA017463', 'A', [['A', 'Discontinued', 'Yes', ['IBUPROFEN']]]],
        ['NDA018989', 'B', [['B', 'Over-the-counter', 'Yes', ['IBUPROFEN']]]],
      ],
      'NDA018989',
    ],
    [
      'a discontinued product outranks a tentative approval',
      'apixaban',
      'apixaban',
      [
        ['NDA100000', 'A', [['A', 'None (Tentative Approval)', 'No', ['APIXABAN']]]],
        ['NDA202155', 'B', [['B', 'Discontinued', 'No', ['APIXABAN']]]],
      ],
      'NDA202155',
    ],
    [
      'an application ranks as its best product',
      'apixaban',
      'apixaban',
      [
        ['NDA100000', 'A', [['A', 'Prescription', 'No', ['APIXABAN']]]],
        [
          'NDA202155',
          'B',
          [
            ['B', 'Discontinued', 'No', ['APIXABAN']],
            ['B SPRINKLE', 'Prescription', 'Yes', ['APIXABAN']],
          ],
        ],
      ],
      'NDA202155',
    ],
    [
      'an equal rank goes to the lowest application number, in any order',
      'troglitazone',
      'troglitazone',
      [
        ['NDA020720', 'A', [['REZULIN', 'Discontinued', 'No', ['TROGLITAZONE']]]],
        ['NDA020719', 'B', [['PRELAY', 'Discontinued', 'No', ['TROGLITAZONE']]]],
      ],
      'NDA020719',
    ],
  ] as const)('%s', (_why, input, key, rows, expected) => {
    expect(pick(rows as unknown as ApplicationRow[], input, key)).toBe(expected);
    // Each pair decides on its tier alone, so the order the applications arrive in cannot matter.
    expect(pick([...rows].reverse() as unknown as ApplicationRow[], input, key)).toBe(expected);
  });

  it('ranks on products, never the openfda block', () => {
    // openFDA drops HERZUMA's suffix from its block; read there, HERZUMA would
    // pass as plain trastuzumab and win on the lower number.
    const [herzuma, herceptin] = applications([
      ['BLA100001', 'CELLTRION', [['HERZUMA', 'Prescription', 'No', ['TRASTUZUMAB-PKRB']]]],
      ['BLA103792', 'GENENTECH', [['HERCEPTIN', 'Prescription', 'No', ['TRASTUZUMAB']]]],
    ]);
    const harmonized = { ...herzuma!, openfda: { generic_name: ['TRASTUZUMAB'] } };

    expect(
      pickApplication([harmonized, herceptin!], 'trastuzumab', 'trastuzumab')?.application_number,
    ).toBe('BLA103792');
  });

  it('ranks an application with no products below any that match', () => {
    expect(
      pickApplication(
        [
          { application_number: 'NDA000001', sponsor_name: 'SPARSE' },
          ...applications([
            ['ANDA076869', 'B', [['M', 'Prescription', 'No', ['METFORMIN HYDROCHLORIDE']]]],
          ]),
        ],
        'metformin',
        'metformin',
      )?.application_number,
    ).toBe('ANDA076869');
  });

  it.each(['ALPHA-250', 'ALPHA/BETA', "ALPHA'S RELIEF"])(
    '%s outranks a brand that only contains the input when a spaced brand is matched too',
    (brand) => {
      const contains: ApplicationRow = [
        'NDA000001',
        'A',
        [['MY ALPHA', 'Prescription', 'Yes', ['DRUGA']]],
      ];
      const joined: ApplicationRow = [
        'NDA000002',
        'B',
        [[brand, 'Discontinued', 'Yes', ['DRUGA']]],
      ];
      const spaced: ApplicationRow = [
        'NDA000003',
        'C',
        [['ALPHA FORTE', 'Discontinued', 'No', ['DRUGA']]],
      ];

      expect(pick([contains, joined, spaced], 'Alpha', 'DRUGA')).toBe('NDA000002');
      expect(pick([contains, joined], 'Alpha', 'DRUGA')).toBe('NDA000001');
    },
  );

  it('ranks a brand past products that carry no brand or no ingredients', () => {
    const [forte] = applications([
      ['ANDA000003', 'C', [['ALPHA FORTE', 'Discontinued', 'No', ['DRUGA']]]],
    ]);

    expect(
      pickApplication(
        [
          { application_number: 'NDA000001', products: [{ marketing_status: 'Prescription' }] },
          { application_number: 'NDA000002', products: [{ brand_name: 'MY ALPHA' }] },
          forte!,
        ],
        'Alpha',
        'DRUGA',
      )?.application_number,
    ).toBe('ANDA000003');
  });

  it('picks nothing from no applications', () => {
    expect(pickApplication([], 'metformin', 'metformin')).toBeUndefined();
  });
});

/**
 * The approval's original-submission pick at its own seam (#106): among `submissions[]`
 * entries typed ORIG with status AP, the earliest `submission_status_date`, ties to the
 * lowest `submission_number`. Array order is not chronology, so every case is also
 * checked reversed. The handler tests above prove the wiring; this table is the rule.
 */
describe('originalApproval', () => {
  const none = { approvalDate: null, reviewPriority: null, submissionClass: null };
  const approved = (approvalDate: string | null, reviewPriority: string | null, cls: string) => ({
    approvalDate,
    reviewPriority,
    submissionClass: cls,
  });

  it.each([
    // [why, submission rows, expected]
    [
      'Eliquis: the one original among supplements',
      SUBMISSION_ROWS.eliquis,
      approved('20121228', 'PRIORITY', NME),
    ],
    [
      'Pavblu: the earlier of two originals; no description falls back to the class code',
      SUBMISSION_ROWS.pavblu,
      approved('20240823', 'STANDARD', 'UNKNOWN'),
    ],
    [
      'Savaysa: two originals the same day go to the lower number',
      SUBMISSION_ROWS.savaysa,
      approved('20150108', 'STANDARD', NME),
    ],
    [
      'submission numbers compare as numbers, not text',
      [
        ['ORIG', '10', 'AP', '20150108', 'STANDARD', 'EFFICACY', 'Efficacy'],
        ['ORIG', '9', 'AP', '20150108', 'PRIORITY', 'TYPE 1', NME],
      ],
      approved('20150108', 'PRIORITY', NME),
    ],
    [
      'an original that is not approved is skipped, however early',
      [
        ['ORIG', '1', 'TA', '20100104', 'STANDARD', 'TYPE 3', 'Type 3 - New Dosage Form'],
        ['ORIG', '2', 'AP', '20120601', 'PRIORITY', 'TYPE 5', 'Type 5 - New Formulation'],
      ],
      approved('20120601', 'PRIORITY', 'Type 5 - New Formulation'),
    ],
    ['Abanta: a tentative approval only', SUBMISSION_ROWS.abanta, none],
    ["Tritec: a supplement's date is never the approval's", SUBMISSION_ROWS.tritec, none],
    ['an empty submissions array', [], none],
    [
      'an undated original ranks after a dated one',
      [
        ['ORIG', '1', 'AP', undefined, 'STANDARD', 'TYPE 1', NME],
        ['ORIG', '2', 'AP', '20150108', 'PRIORITY', 'EFFICACY', 'Efficacy'],
      ],
      approved('20150108', 'PRIORITY', 'Efficacy'),
    ],
    [
      'an undated original alone still names its priority and class',
      [['ORIG', '1', 'AP', undefined, 'STANDARD', 'TYPE 1', NME]],
      approved(null, 'STANDARD', NME),
    ],
    [
      'an unnumbered original ranks after a numbered one the same day',
      [
        ['ORIG', undefined, 'AP', '20150108', 'PRIORITY', 'TYPE 2'],
        ['ORIG', '3', 'AP', '20150108', 'STANDARD', 'TYPE 1', NME],
      ],
      approved('20150108', 'STANDARD', NME),
    ],
    [
      'an ANDA original with no priority or class leaves both null',
      [['ORIG', '1', 'AP', '20031002']],
      { approvalDate: '20031002', reviewPriority: null, submissionClass: null },
    ],
    [
      'empty strings read as absent',
      [['ORIG', '1', 'AP', '20121228', '', 'TYPE 1', '']],
      approved('20121228', null, 'TYPE 1'),
    ],
  ] as Array<[string, SubmissionRow[], ReturnType<typeof originalApproval>]>)(
    '%s',
    (_why, rows, expected) => {
      expect(originalApproval({ submissions: submissions(rows) })).toEqual(expected);
      expect(originalApproval({ submissions: submissions([...rows].reverse()) })).toEqual(expected);
    },
  );

  it('answers null for every field when the application has no submissions', () => {
    expect(originalApproval({ application_number: 'NDA013448' })).toEqual(none);
  });
});

/**
 * When an application's latest approved efficacy or labeling supplement counts as newer
 * than its label, at its own seam (#161). Array order is not chronology, so every case is
 * also checked reversed. The handler tests above prove the wiring; this table is the rule.
 */
describe('supplementAfterLabel', () => {
  const suppl = (
    date: string | undefined,
    classCode = 'LABELING',
    status = 'AP',
  ): SubmissionRow => ['SUPPL', '1', status, date, 'STANDARD', classCode];

  it.each([
    // [why, label date, submission rows, expected]
    ['Wegovy: the latest of five', '20240423', SUBMISSION_ROWS.wegovy, '20261218'],
    ['an efficacy supplement', '20240101', [suppl('20250101', 'EFFICACY')], '20250101'],
    ['a label newer than the supplement', '20260101', [suppl('20250101')], null],
    ['the same day', '20250101', [suppl('20250101')], null],
    // Autumn clock changes fall inside this window: 30 local days hold an extra hour.
    ['30 days', '20261015', [suppl('20261114')], null],
    ['31 days', '20261015', [suppl('20261115')], '20261115'],
    ['30 days over a leap day', '20240201', [suppl('20240302')], null],
    ['31 days over a leap day', '20240201', [suppl('20240303')], '20240303'],
    ['31 days over a year end', '20251215', [suppl('20260115')], '20260115'],
    ['the latest of two', '20261015', [suppl('20261116'), suppl('20261115')], '20261116'],
    // Newer supplements that say nothing of the label text.
    [
      'later manufacturing, REMS, unclassified, and tentative supplements',
      '20240101',
      [
        suppl('20250101'),
        suppl('20260101', 'MANUF (CMC)'),
        suppl('20260201', 'REMS'),
        suppl('20260301', 'S'),
        suppl('20260401', 'LABELING', 'TA'),
        suppl('20260501', 'EFFICACY', 'TA'),
      ],
      '20250101',
    ],
    ['a manufacturing supplement alone', '20240101', [suppl('20260101', 'MANUF (CMC)')], null],
    ['a REMS supplement alone', '20240101', [suppl('20260101', 'REMS')], null],
    ['a tentative approval alone', '20240101', [suppl('20260101', 'LABELING', 'TA')], null],
    [
      'an original classed EFFICACY',
      '20240101',
      [['ORIG', '2', 'AP', '20260101', 'STANDARD', 'EFFICACY', 'Efficacy']],
      null,
    ],
    ['an undated supplement', '20240101', [suppl(undefined)], null],
    ['a supplement date that is not eight digits', '20240101', [suppl('2026-01-01')], null],
    [
      'a date that is not eight digits beside one that is',
      '20240101',
      [suppl('2026-01-01'), suppl('20250101')],
      '20250101',
    ],
    ['a label date that is not eight digits', '2024', [suppl('20260101')], null],
    ['an undated label', null, [suppl('20260101')], null],
    ['no submissions', '20240101', [], null],
  ] as Array<[string, string | null, SubmissionRow[], string | null]>)(
    '%s',
    (_why, effectiveTime, rows, expected) => {
      const app = (ordered: SubmissionRow[]) => ({ submissions: submissions(ordered) });
      expect(supplementAfterLabel(app(rows), effectiveTime)).toBe(expected);
      expect(supplementAfterLabel(app([...rows].reverse()), effectiveTime)).toBe(expected);
    },
  );

  it('answers null when the application carries no submissions field', () => {
    expect(supplementAfterLabel({ application_number: 'NDA013448' }, '20240101')).toBeNull();
  });
});

/**
 * Whether the feed lists a shortage record for an ingredient alone, at its own seam (#157),
 * over names and dosage forms from drug/shortages on 2026-12-21. A separator before the
 * dosage form joins ingredients; one after it does not. The handler tests above prove the
 * wiring; this table is the rule.
 */
describe('isIngredientAlone', () => {
  it.each([
    // [key, generic_name, dosage_form, alone, why]
    // A comma only inside the dosage form.
    [
      'metformin',
      'Metformin Hydrochloride Tablet, Extended Release',
      'Tablet',
      true,
      'a form comma',
    ],
    [
      'carbamazepine',
      'Carbamazepine Capsule, Extended Release',
      'Capsule, Extended Release',
      true,
      'a dosage_form that holds the comma too',
    ],
    [
      'felodipine',
      'Felodipine Tablet, Film Coated, Extended Release',
      'Tablet',
      true,
      'two commas',
    ],
    [
      'oseltamivir',
      'Oseltamivir Phosphate Powder, for Suspension',
      'Powder, For Suspension',
      true,
      'a form cased another way',
    ],
    [
      'METHYLPHENIDATE',
      'Methylphenidate Film, Extended Release',
      'Film, Extended Release',
      true,
      '',
    ],
    [
      'alcohol',
      'Dehydrated Alcohol Injection, Solution',
      'Injection',
      true,
      'a key inside the name',
    ],
    ['bendamustine', 'Bendamustine Hydrochloride Injection, Solution', 'Injection', true, ''],
    // Combinations and premixes.
    ['hydrochlorothiazide', 'Quinapril/Hydrochlorothiazide Tablet', 'Tablet', false, 'a slash'],
    [
      'epinephrine',
      'Epinephrine Bitartrate, Lidocaine Hydrochloride Injection',
      'Injection',
      false,
      'a comma, the key opening the name',
    ],
    [
      'memantine',
      'Donepezil Hydrochloride; Memantine Hydrochloride Capsule, Extended Release',
      'Capsule, Extended Release',
      false,
      'a semicolon',
    ],
    ['belladonna', 'Belladonna and Opium Suppository', 'Suppository', false, 'and'],
    ['dextrose', 'Cefazolin in Dextrose Injection', 'Injection', false, 'a diluent'],
    ['cefazolin', 'Cefazolin in Dextrose Injection', 'Injection', false, 'the drug in a diluent'],
    ['iron', 'Iron with Vitamin C Tablet', 'Tablet', false, 'with'],
    ['vitamin c', 'Iron+Vitamin C Tablet', 'Tablet', false, 'a plus sign'],
    [
      'sodium chloride',
      'Calcium Chloride; Dextrose; Magnesium Chloride; Sodium Chloride; Sodium Lactate Intraperitoneal Injection, Solution',
      'Solution',
      false,
      'a form word that is not the first of the form',
    ],
    [
      'insulin lispro',
      'Insulin Lispro Protamine and Insulin Lispro Injection',
      'Injection',
      false,
      '',
    ],
    // `and`, `with`, `in` are words, never letters inside one.
    ['pindolol', 'Pindolol Tablet', 'Tablet', true, 'in inside a word'],
    ['candesartan', 'Candesartan Tablet', 'Tablet', true, 'and inside a word'],
    // No usable dosage form: the whole name is read.
    [
      'hydrocortisone',
      'Ciprofloxacin Hydrochloride and Hydrocortisone Otic Suspension/Drops',
      undefined,
      false,
      'no dosage_form, a combination',
    ],
    [
      'rivaroxaban',
      'Rivaroxaban For Suspension',
      undefined,
      true,
      'no dosage_form, one ingredient',
    ],
    [
      'metformin',
      'Metformin Tablet, Extended Release',
      undefined,
      false,
      'no dosage_form, a comma',
    ],
    ['metformin', 'Metformin Tablet, Extended Release', '', false, 'an empty dosage_form'],
    ['metformin', 'Metformin Tablet, Extended Release', 'Capsule', false, 'a form not in the name'],
    ['a', 'Tablet A, B', 'Tablet', false, 'a form that opens the name'],
    ['tab', 'Tab, Chew Tablet', 'Tab', false, 'a form opening the name, again as a longer word'],
    ['x', 'X Tablets, Y Tablet', 'Tablet', false, 'the form as a whole word only'],
    ['x', 'X (Tablet), Coated', '(Tablet)', true, 'pattern characters in the form are literal'],
    // The key and the name need not open alike, and either may be the longer.
    ['water', 'Sterile Water Injection', 'Injection', true, 'a name longer than the key'],
    ['glargine', 'Insulin Glargine-aglr Injection', 'Injection', true, 'a hyphen ends a word'],
    ['semaglutide', 'Semaglutide Tablet', 'Tablet', true, 'the name itself'],
    ['AZITHROMYCIN DIHYDRATE', 'Azithromycin Tablet', 'Tablet', true, 'a key longer than the name'],
    [
      'LIDOCAINE HYDROCHLORIDE ANHYDROUS',
      'Lidocaine Hydrochloride Injection',
      'Injection',
      true,
      '',
    ],
    [
      'STERILE WATER FOR INJECTION',
      'Sterile Water Injection',
      'Injection',
      true,
      'a form in the key',
    ],
    ['ORAL SEMAGLUTIDE', 'Semaglutide Tablet', 'Tablet', true, 'the name closing the key'],
    [
      'SODIUM HYDROCHLORIDE LIDOCAINE',
      'Lidocaine Hydrochloride Injection',
      'Injection',
      false,
      'order',
    ],
    ['dextrose', 'Dextrose, Injection', 'Injection', true, 'a comma that leads into the form'],
    // Another ingredient, matched through the linked label's name.
    ['dextrose', 'Clindamycin Phosphate Injection', 'Injection', false, 'another drug'],
    [
      'amphetamine',
      'Dextroamphetamine Transdermal System',
      'Transdermal System',
      false,
      'a part word',
    ],
    ['rifampicin', 'Rifampin Injection', 'Injection', false, 'another spelling'],
    ['epinephrine', undefined, 'Injection', false, 'no generic_name'],
    ['---', 'Epinephrine Injection', 'Injection', false, 'a key with no words'],
  ] as const)('%j in %j (form %j): %s %s', (key, generic_name, dosage_form, alone, _why) => {
    expect(isIngredientAlone({ generic_name, dosage_form }, key)).toBe(alone);
  });
});

/** How a typed name sits in a record's names, read by whole words (#166). */
describe('nameMatch', () => {
  it.each([
    // [term, generics, brands, match]
    ['adrenaline', ['ALCOHOL'], ['Anti Bacterial Hand Gel Adrenaline'], 'inside'],
    ['MUSE', ['ALCOHOL'], ['Melon Muse'], 'inside'],
    ['Humalog', ['INSULIN LISPRO'], ['Humalog KwikPen'], 'brand'],
    ['humalog kwikpen', ['INSULIN LISPRO'], ['Humalog KwikPen'], 'brand'],
    ['metformin', ['METFORMIN HYDROCHLORIDE'], ['Glucophage'], 'generic'],
    // The generic name decides first, and any name on the record counts.
    ['menthol', ['CAMPHOR AND MENTHOL'], ['Menthol Rub'], 'generic'],
    ['menthol', ['CAMPHOR', 'MENTHOL'], ['Icy Menthol'], 'generic'],
    ['tylenol', ['ACETAMINOPHEN'], ["Children's Tylenol", 'Tylenol'], 'brand'],
    // Sole hyphenated brands still classify as 'brand', not 'inside'.
    ['Toprol', ['METOPROLOL SUCCINATE'], ['TOPROL-XL'], 'brand'],
    ['Duragesic', ['FENTANYL'], ['DURAGESIC-100'], 'brand'],
    // Part of a word is no match.
    ['muse', ['ALCOHOL'], ['Amusement'], undefined],
    ['muse', [], [], undefined],
    ['---', ['ALCOHOL'], ['Melon Muse'], undefined],
  ] as const)('%j in generics %j and brands %j is %s', (term, generics, brands, match) => {
    expect(nameMatch(term, generics, brands)).toBe(match);
  });
});

/**
 * The fan-out key rule at its own seam (#82): the typed term when its words occur,
 * in order and case-insensitively, in the resolved generic name; otherwise the
 * resolved generic, then the brand, then the term, with #25's blank guard. The
 * handler tests above prove the wiring; this table is the rule.
 */
describe('fanOutKeyFor', () => {
  it.each([
    // [term, generic, brand, key, why]
    ['adalimumab', 'ADALIMUMAB-AACF', 'IDACIO', 'adalimumab', 'a hyphen ends a word'],
    ['metformin', 'METFORMIN HYDROCHLORIDE', 'Glucophage', 'metformin', 'a salt name'],
    ['metformin', 'METFORMIN ER 500 MG', undefined, 'metformin', 'a strength suffix'],
    ['insulin glargine', 'INSULIN GLARGINE-YFGN', undefined, 'insulin glargine', 'two words'],
    ['Insulin  Glargine', 'INSULIN GLARGINE', undefined, 'Insulin  Glargine', 'spacing, case'],
    ['glargine insulin', 'INSULIN GLARGINE', undefined, 'INSULIN GLARGINE', 'word order'],
    [
      'sitagliptin and metformin',
      'SITAGLIPTIN AND METFORMIN HYDROCHLORIDE',
      'Janumet',
      'sitagliptin and metformin',
      'a combination',
    ],
    ['metform', 'METFORMIN HCL', undefined, 'METFORMIN HCL', 'a prefix, not a word'],
    ['formin', 'METFORMIN', undefined, 'METFORMIN', 'a suffix, not a word'],
    ['metfor.*', 'METFORMIN HCL', undefined, 'METFORMIN HCL', 'regex syntax is literal'],
    ['café', 'CAFÉ EXTRACT', undefined, 'café', 'non-ASCII letters'],
    ['a a b', 'A A A B', undefined, 'a a b', 'a repeated first word'],
    ['a b a b c', 'A B A B A B C', undefined, 'a b a b c', 'an overlapping restart'],
    ['a a b', 'A A A', undefined, 'A A A', 'a near miss on repeated words'],
    [
      'metformin hydrochloride extended',
      'METFORMIN HYDROCHLORIDE',
      undefined,
      'METFORMIN HYDROCHLORIDE',
      'more words than the generic',
    ],
    ['---', 'METFORMIN', undefined, 'METFORMIN', 'a term with no words'],
    ['Glucophage', 'metformin hydrochloride', 'Glucophage', 'metformin hydrochloride', 'a brand'],
    ['Lipitor', 'ATORVASTATIN CALCIUM', 'Lipitor', 'ATORVASTATIN CALCIUM', 'a brand'],
    ['metformin', null, 'Glucophage', 'Glucophage', 'no generic resolved'],
    ['notadrug', null, undefined, 'notadrug', 'nothing resolved'],
    ['metformin', '"', undefined, 'metformin', 'a blank resolved generic (#25)'],
    ['metform', '  METFORMIN HCL  ', undefined, 'METFORMIN HCL', 'a padded resolved generic'],
    // A key taken from a record is read as the typed name is (#98).
    [
      'Tylenol-Codeine',
      'ACETAMINOPHEN; CODEINE',
      'Tylenol-Codeine',
      'ACETAMINOPHEN CODEINE',
      'a refused character in the resolved generic',
    ],
    ['Ozempic', 'SEMAGLUTIDE®', 'Ozempic', 'SEMAGLUTIDE', 'a trailing refused character'],
    ['metform', 'METFORMIN\r\n\tHCL', undefined, 'METFORMIN HCL', 'a line break and a tab'],
    ['metformin', null, 'Gluco;phage', 'Gluco phage', 'a refused character in the brand'],
    ['Oddbrand', '*', 'Oddbrand', 'Oddbrand', 'a resolved generic with no letter or digit'],
    ['x1', '®™', undefined, 'x1', 'a resolved generic of refused characters only'],
  ] as const)('%j in %j (brand %j) keys %j — %s', (term, generic, brand, key, _why) => {
    expect(fanOutKeyFor(term, generic, brand)).toBe(key);
  });

  /**
   * The match reads caller text, so it is timed on its worst shapes across a 64×
   * span on this thread's CPU time, growing by doubling and checking the bound at
   * each size. A naive rescan from every start goes quadratic on the first shape.
   */
  describe('timing', { timeout: 120_000 }, () => {
    const shapes: [string, (n: number) => [string, string]][] = [
      ['repeated words with a near miss', (n) => [`${'a '.repeat(n / 4)}b`, 'a '.repeat(n / 2)]],
      [
        'one long line ending in a break',
        (n) => [`${'§1 x'.repeat(n / 4)}\ny`, `${'§1 x'.repeat(n / 4)}\nz`],
      ],
      ['breaks throughout', (n) => ['  \r\n'.repeat(n / 4), '  \r\n'.repeat(n / 4)]],
      ['a long digit run', (n) => ['1'.repeat(n), '1'.repeat(n)]],
    ];

    it.each(shapes)('stays linear on %s', (_name, build) => {
      const run = ([term, generic]: [string, string]) => fanOutKeyFor(term, generic, undefined);
      let ratio = 0;
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const { t5k, t320k: tN } = linearTiming(run, build(5_000), build(n));
        expect(tN).toBeLessThan(500_000);
        ratio = tN / t5k;
      }
      expect(ratio).toBeLessThan(256);
    });
  });
});

/**
 * The name as the profile searches it, at its own seam (#98): canonical
 * diacritics are dropped, each run of whitespace and characters openFDA refuses
 * becomes one space, then the ends are trimmed. The handler tests above prove
 * the wiring; these tables are the rule.
 */
describe('readDrugName', () => {
  const termOf = (name: string) => readDrugName(name).term;

  it.each([
    ['acetaminophen; codeine', 'acetaminophen codeine'],
    ['Ozempic®', 'Ozempic'],
    ['  insulin \t\r\n glargine  ', 'insulin glargine'],
    ['a ;® ™\tb', 'a b'],
    ['café', 'cafe'],
    ['a😀b', 'a b'],
    ['a\x00b\x7fc', 'a b c'],
    [`a${String.fromCodePoint(0xa0)}b`, 'a b'],
    ['®™', ''],
  ])('reads %j as %j', (name, searched) => {
    expect(termOf(name)).toBe(searched);
  });

  /**
   * A letter with a canonical diacritic is read as the letter without it, before
   * the refused-run rule: openFDA stores such names unaccented. Only canonical
   * decomposition, so `™` stays one refused character (compatibility
   * decomposition would make it `TM`), and a letter with no decomposition (`ø`,
   * CJK) is refused as before.
   */
  it.each([
    ['Néoral', 'Neoral'],
    ['é', 'e'],
    ['ÅñÜ', 'AnU'],
    [`Ne${String.fromCodePoint(0x301)}oral`, 'Neoral'],
    [`${String.fromCodePoint(0x212a)}2`, 'K2'],
    ['Ozempic®', 'Ozempic'],
    ['Humira™', 'Humira'],
    ['Søren', 'S ren'],
    ['a阿司匹林b', 'a b'],
    ['阿司匹林', ''],
    [`a ${String.fromCodePoint(0x301)}b`, 'a b'],
    [String.fromCodePoint(0x301, 0x308), ''],
    [`Ne${String.fromCodePoint(0x301, 0x316)}oral`, 'Neoral'],
    // A mark that overlays an ASCII symbol leaves the symbol, which a phrase reads as a word break too.
    ['a≠b', 'a=b'],
    // #147 — smart punctuation folds where unambiguous; other occurrences still read as spaces.
    [`Children${String.fromCodePoint(0x2019)}s Motrin`, "Children's Motrin"],
    [`O${String.fromCodePoint(0x2018)}Brien`, "O'Brien"],
    [`D${String.fromCodePoint(0x2013)}0140${String.fromCodePoint(0x2013)}2027`, 'D-0140-2027'],
    [`a${String.fromCodePoint(0x2014)}b`, 'a-b'],
    [`a${String.fromCodePoint(0x2212)}2`, 'a-2'],
    [`Caf${String.fromCodePoint(0xe9)}${String.fromCodePoint(0x2019)}s`, "Cafe's"],
    [`${String.fromCodePoint(0x2018)}Motrin${String.fromCodePoint(0x2019)}`, 'Motrin'],
    [`aspirin ${String.fromCodePoint(0x2013)} ibuprofen`, 'aspirin ibuprofen'],
  ])('folds %j to %j', (name, searched) => {
    expect(termOf(name)).toBe(searched);
  });

  it('folds curly apostrophe in handler and emits a fold notice while ASCII stays silent (#147)', async () => {
    const queryMock = vi.fn().mockResolvedValue({
      meta: { total: 0, skip: 0, limit: 5, lastUpdated: '2026-12-17' },
      results: [],
    });
    vi.mocked(getOpenFdaService).mockReturnValue({ query: queryMock } as never);

    const curlyCtx = createMockContext({ errors: drugProfileTool.errors });
    await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: `Children${String.fromCodePoint(0x2019)}s Motrin` }),
      curlyCtx,
    );
    expect(queryMock.mock.calls[0]?.[1]).toMatchObject({
      search: expect.stringContaining('"Children\'s Motrin"'),
    });
    expect(getEnrichment(curlyCtx).notice).toContain(
      "Folded smart punctuation to ASCII (U+2019 -> ').",
    );

    queryMock.mockClear();
    const asciiCtx = createMockContext({ errors: drugProfileTool.errors });
    await drugProfileTool.handler(
      drugProfileTool.input.parse({ drug: "Children's Motrin" }),
      asciiCtx,
    );
    expect(queryMock.mock.calls[0]?.[1]).toMatchObject({
      search: expect.stringContaining('"Children\'s Motrin"'),
    });
    expect(getEnrichment(asciiCtx).notice).toMatch(/^Could not resolve/);
  });

  it.each([...'!#$;?^`|~'])('reads the refused mark %j as a word break', (mark) => {
    expect(termOf(`a${mark}b`)).toBe('a b');
  });

  it('keeps every other printable ASCII character as written', () => {
    const accepted = Array.from({ length: 0x7e - 0x20 }, (_, i) => String.fromCharCode(0x21 + i))
      .filter((c) => !'!#$;?^`|~'.includes(c))
      .join('');

    expect(accepted).toHaveLength(85);
    expect(termOf(`a ${accepted} b`)).toBe(`a ${accepted} b`);
  });

  /**
   * The name is caller-sized, so the read is timed on its worst shapes — one per
   * class of character it replaces — across a 64× span on this thread's CPU time.
   */
  describe('timing', { timeout: 120_000 }, () => {
    const shapes: [string, (n: number) => string][] = [
      ['a run of refused marks', (n) => ';'.repeat(n)],
      ['words between refused marks', (n) => 'ab;'.repeat(n / 3)],
      ['a run of non-ASCII and astral characters', (n) => '®😀'.repeat(n / 3)],
      ['a run of accented letters', (n) => 'é'.repeat(n)],
      [
        'letters each followed by a combining mark',
        (n) => `e${String.fromCodePoint(0x301)}`.repeat(n / 2),
      ],
      [
        'one letter and a run of combining marks',
        (n) => `e${String.fromCodePoint(0x301, 0x316).repeat(n / 2)}`,
      ],
      ['one long line ending in a break', (n) => `${'a'.repeat(n - 1)}\n`],
      ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ];

    it.each(shapes)('stays linear on %s', (_name, build) => {
      let ratio = 0;
      for (let n = 10_000; n <= 320_000; n *= 2) {
        const { t5k, t320k: tN } = linearTiming(termOf, build(5_000), build(n));
        expect(tN).toBeLessThan(500_000);
        ratio = tN / t5k;
      }
      expect(ratio).toBeLessThan(256);
    });
  });
});
