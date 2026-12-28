/**
 * @fileoverview Barcodes typed on `identifiers.id` (#184): the stored form each
 * scan, unpadded number, and lowercase identifier goes out in, what is left as
 * typed, and both across the rest of the search language — quotes, field groups,
 * operators, negation, URL form, wildcards, and ranges. Every scan here is one a
 * reporter typed in a device adverse event or a number `device/udi` stores
 * (2026-12-28).
 * @module tests/mcp-server/tools/search-barcodes.test
 */

import { describe, expect, it } from 'vitest';
import { barcodeNotice, readBarcodes } from '@/mcp-server/tools/search-barcodes.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

const UDI = 'device/udi';
const GS = String.fromCharCode(0x1d);
const read = (search: string) => readBarcodes(UDI, search).search;

/** One value after `identifiers.id:`, as the module sends it. */
const sent = (value: string) => read(`identifiers.id:${value}`).slice('identifiers.id:'.length);

describe('readBarcodes', () => {
  describe('one value', () => {
    /** Typed value → what goes out, the same quoted and bare. */
    it.each([
      // A GS1 scan: the number after (01).
      ['(01)08717648227325(17)280328', '"08717648227325"'],
      ['(01)08717648227325', '"08717648227325"'],
      ['(17)260427(10)LOT-1(01)00884450316672', '"00884450316672"'],
      ['(01)20385083000432(11)251213(17)271213(10)ph1k12132511', '"20385083000432"'],
      ['(01)10888628001138(17)Unknown', '"10888628001138"'],
      // 212 devices are stored under this number, whose check digit is wrong.
      ['(01)00008315920000(17)280328', '"00008315920000"'],
      // The number inside (01) written without its leading zeros.
      ['(01)7332747091441(10)12062974', '("07332747091441" OR "7332747091441")'],
      ['(01)813502011371(10)1463387(17)211231', '("00813502011371" OR "813502011371")'],
      // Two devices in one value, and one device twice.
      ['(01)00015482542108,(01)00015482540500', '("00015482542108" OR "00015482540500")'],
      ['(01)00884450316672(10)H17849(01)00884450316672', '"00884450316672"'],
      // (01) written again before a serial number, or with nothing in it.
      ['(01)00880304474093(17)030212(01)267450', '"00880304474093"'],
      ['(01)00889024505438(17)290124(01)33909191', '"00889024505438"'],
      ['(01)00195451000102(01)A230113D', '"00195451000102"'],
      ['(01)(01)00888912166867', '"00888912166867"'],
      ['(01)20385(01)20385081120033(11)210304', '"20385081120033"'],
      // The same scan without its parentheses, which a scanner sends.
      ['0108717648227325172803281012345', '"08717648227325"'],
      ['0108717648227325', '"08717648227325"'],
      ['0100850007728021GH01CGF', '"00850007728021"'],
      [`010871764822732510LOT-1${GS}17280328`, '"08717648227325"'],
      // Unpadded numbers.
      ['041167080450', '("00041167080450" OR "041167080450")'],
      ['7613203021012', '("07613203021012" OR "7613203021012")'],
      ['17002806', '("00000017002806" OR "17002806")'],
      // HIBCC scans: up to the first / or $.
      ['+B614AB20001/$$+722C00129/16D20220126C', '"B614AB20001"'],
      ['+B614AB20001$', '"B614AB20001"'],
      ['+2138071M5K15/$$1022100133912N', '"2138071M5K15"'],
      ['+10610586019548$$+7427763/16D20200129', '"10610586019548"'],
      // Nothing marks the end, and the last character fits as the scanner's check character.
      ['+B614AB200011', '("B614AB200011" OR "B614AB20001")'],
      ['+B614AB20001%', '"B614AB20001"'],
      ['+B614AB200011+$$722C00129', '("B614AB200011" OR "B614AB20001")'],
      // Lowercase, alone and on a scan.
      ['b382sd9320', '("B382SD9320" OR "b382sd9320")'],
      ['m743113000AP01615', '("M743113000AP01615" OR "m743113000AP01615")'],
      ['+b614ab20001/$$+722c00129', '("B614AB20001" OR "b614ab20001")'],
      ['+b614ab200011', '("B614AB200011" OR "b614ab200011" OR "B614AB20001" OR "b614ab20001")'],
      // A last character HIBCC's sum does not give is no check character: without it the number is another device's.
      ['+B614AB200016', '"B614AB200016"'],
      ['+B194CP12001', '"B194CP12001"'],
      ['+D818115303+', '"D818115303"'],
      // An ISBT 128 scan: 16 characters after =/ on a tissue product.
      ['=/W4184428010T0473', '"W4184428010T0473"'],
      [
        '=/W4184428010T0473=,000025=A99971312345600=>014032=}013032&,1000000000000XYZ123',
        '"W4184428010T0473"',
      ],
      // A GS1 scan with its dates ahead of the number.
      ['17280328112601010108717648227325', '"08717648227325"'],
      ['1728032801087176482273251012345', '"08717648227325"'],
    ])('sends %j as %s', (typed, expected) => {
      expect(sent(typed), 'bare').toBe(expected);
      expect(sent(`"${typed}"`), 'quoted').toBe(expected);
      expect(sent(`'${typed}'`), 'single-quoted').toBe(expected);
      expect(sent(`" ${typed} "`), 'padded').toBe(expected);
    });

    it.each([
      ['a scan spaced out as printed', '(01) 08717648227325 (17) 280328 (10) ABC123'],
      ['parentheses escaped', String.raw`\(01\)08717648227325\(17\)280328`],
    ])('reads %s', (_name, typed) => {
      expect(sent(typed)).toBe('"08717648227325"');
      expect(sent(`"${typed}"`)).toBe('"08717648227325"');
    });

    /** What a box prints under the bars, the asterisks of a HIBCC label, and a scan with its lot first. */
    it.each([
      ['0 41167 08045 0', '("00041167080450" OR "041167080450")'],
      ['0-41167-08045-0', '("00041167080450" OR "041167080450")'],
      ['7 613203 021012', '("07613203021012" OR "7613203021012")'],
      ['0 8717648 22732 5', '"08717648227325"'],
      ['(01) 0 8717648 22732 5 (17)280328', '"08717648227325"'],
      ['(01) 0 41167 08045 0', '("00041167080450" OR "041167080450")'],
      ['*+B614AB200011*', '("B614AB200011" OR "B614AB20001")'],
      ['*+B614AB20001/$$+722C00129/16D20220126C*', '"B614AB20001"'],
      [`10LOT-1${GS}010871764822732517280328`, '"08717648227325"'],
      [`21SN12${GS}172803280108717648227325`, '"08717648227325"'],
      ['=)D023QF1511', '"D023QF1511"'],
      ['=)D023QF1511&)RZ12345678', '"D023QF1511"'],
    ])('reads %j in quotes', (typed, expected) => {
      expect(sent(`"${typed}"`)).toBe(expected);
    });

    it('reads a bare HIBCC scan in its asterisks, where they are no wildcard', () => {
      expect(sent('*+B614AB20001/$$+722C00129*')).toBe('"B614AB20001"');
    });

    it('reads a HIBCC scan whose special characters are escaped', () => {
      expect(sent(String.raw`\+B614AB20001\/\$\$\+722C00129`)).toBe('"B614AB20001"');
    });

    it.each([
      // Already stored: GS1, a package number, HIBCC, ICCBBA, NDC.
      '"08717648227325"',
      '08717648227325',
      '40073010712186',
      '"B614AB20001"',
      '"W4184428010T0473"',
      '"1928342896382100"',
      '57599-0818-00',
      '"57599-0818-00"',
      // Too short or too long to be a number a barcode holds.
      '8857972',
      '41167080450',
      '"087176482273251"',
      // An 01 prefix with a check digit that does not fit is some other number.
      '0108717648227326',
      '"010871764822732617280328"',
      // Text, and text around a number.
      'unknown',
      '"Unknown"',
      '"DI 08717648227325"',
      '"08717648227325 stent"',
      '"(01)08717648227325 stent"',
      '"(01)10816312024422_AND_(01)10816312024439"',
      '"(01)33909191"',
      '"0108717648227325 stent"',
      '"UDI: (01)08717648227325"',
      '"(01)N/A(11)251115"',
      '"(01)000076300073254701(17)280528"',
      // Digits in parts whose check digit does not fit, or too few or too many of them.
      '"0 41167 08045 1"',
      '"(01) 0 41167 08045 1"',
      '"0193-2882-50"',
      '"555-867-5309"',
      '"08717648227325 17280328"',
      // Not the length ISBT 128 gives a device number.
      '"=/W4184428010T047"',
      '"=/W4184428010T04731"',
      // A secondary HIBCC barcode names no device.
      '"+$$7G580I22120AXA"',
      // Not one value.
      '0871764822*',
      '041167080450*',
      'b382*',
      '[041167080450 TO 041167080459]',
      '{b382sd9320 TO *}',
      '>=041167080450',
      '/04116708045./',
      '*',
    ])('leaves %s as typed', (typed) => {
      const search = `identifiers.id:${typed}`;
      expect(readBarcodes(UDI, search)).toEqual({
        blanked: search,
        search,
        stored: [],
        unstored: [],
      });
    });

    /*
     * Bare, openFDA reads the parentheses as a group holding `01` and the rest as
     * loose words: 34,858 unrelated devices for one of these.
     */
    it.each([
      ['(01)000076300073254701(17)280528', '"(01)000076300073254701(17)280528"'],
      ['(01)N/A(11)251115(17)271115', '"(01)N/A(11)251115(17)271115"'],
      ['(17)280328(10)ABC', '"(17)280328(10)ABC"'],
      ['(01)0871764*', '"(01)0871764*"'],
    ])(
      'quotes the bare scan %s, which names no device, instead of reading a group',
      (typed, out) => {
        const reading = readBarcodes(UDI, `identifiers.id:${typed} AND is_rx:true`);
        expect(reading.search).toBe(`identifiers.id:${out} AND is_rx:true`);
        expect(reading).toMatchObject({ stored: [], unstored: [out] });
      },
    );

    it('keeps a character openFDA refuses in `blanked`, where the caller wrote it', () => {
      const search = 'identifiers.id:(01)SKU$12(17)280328 OR identifiers.id:+B614AB20001/$$+7';
      const { blanked } = readBarcodes(UDI, search);
      expect(blanked).toHaveLength(search.length);
      expect(blanked.indexOf('$')).toBe(search.indexOf('$'));
      expect(blanked.lastIndexOf('$')).toBe(search.indexOf('$'));
    });
  });

  describe('beside the rest of the search language', () => {
    const SCAN = '(01)08717648227325(17)280328';
    const STENT = '"08717648227325"';
    const UPC = '("00041167080450" OR "041167080450")';
    const HIBC = '+B614AB20001/$$+722C00129/16D20220126C';

    it.each([
      // Beside another clause, before and after it, and in a group of clauses.
      [`identifiers.id:${SCAN} AND is_rx:true`, `identifiers.id:${STENT} AND is_rx:true`],
      [`is_rx:true AND identifiers.id:${HIBC}`, 'is_rx:true AND identifiers.id:"B614AB20001"'],
      [
        `(identifiers.id:${SCAN}) AND (brand_name:"XIENCE Sierra")`,
        `(identifiers.id:${STENT}) AND (brand_name:"XIENCE Sierra")`,
      ],
      [
        `(identifiers.id:${HIBC} OR identifiers.id:041167080450) is_rx:true`,
        `(identifiers.id:"B614AB20001" OR identifiers.id:${UPC}) is_rx:true`,
      ],
      ['identifiers.id : 041167080450', `identifiers.id : ${UPC}`],
      // A number in the parts a box prints, without quotes.
      ['identifiers.id:0 41167 08045 0', `identifiers.id:${UPC}`],
      ['identifiers.id:0 41167 08045 0 AND is_rx:true', `identifiers.id:${UPC} AND is_rx:true`],
      [
        'identifiers.id:(01) 0 8717648 22732 5 (17)280328 AND is_rx:true',
        `identifiers.id:${STENT} AND is_rx:true`,
      ],
      [`identifiers.id:(0 41167 08045 0 OR ${SCAN})`, `identifiers.id:(${UPC} OR ${STENT})`],
      // Two numbers, and parts that make none.
      ['identifiers.id:(041167080450 40073010712186)', `identifiers.id:(${UPC} 40073010712186)`],
      ['identifiers.id:0 41167 08045 1', 'identifiers.id:0 41167 08045 1'],
      // In a field group, joined every way a group joins.
      [`identifiers.id:(${SCAN} OR 041167080450)`, `identifiers.id:(${STENT} OR ${UPC})`],
      [
        `identifiers.id:(${SCAN} (01)00884450316672(17)230225)`,
        'identifiers.id:(("08717648227325" OR "00884450316672"))',
      ],
      [
        `identifiers.id:(${HIBC} OR "${SCAN}" OR 40073010712186)`,
        `identifiers.id:("B614AB20001" OR ${STENT} OR 40073010712186)`,
      ],
      [
        `identifiers.id:((${SCAN}) OR (041167080450 OR b382sd9320))`,
        `identifiers.id:((${STENT}) OR (${UPC} OR ("B382SD9320" OR "b382sd9320")))`,
      ],
      ['identifiers.id:(+B614AB200011)', 'identifiers.id:(("B614AB200011" OR "B614AB20001"))'],
      // A + before a number or a phrase in a group is openFDA's required operator.
      [`identifiers.id:(+041167080450 +"${SCAN}")`, `identifiers.id:(+${UPC} +${STENT})`],
      // Excluded.
      [`NOT identifiers.id:${SCAN}`, `NOT identifiers.id:${STENT}`],
      ['-identifiers.id:041167080450', `-identifiers.id:${UPC}`],
      [`identifiers.id:(${SCAN} NOT 041167080450)`, `identifiers.id:(${STENT} NOT ${UPC})`],
      ['identifiers.id:(b382* -041167080450)', `identifiers.id:(b382* -${UPC})`],
      // URL form.
      ['identifiers.id:041167080450+AND+is_rx:true', `identifiers.id:${UPC}+AND+is_rx:true`],
      [`identifiers.id:${HIBC}+AND+is_rx:true`, 'identifiers.id:"B614AB20001"+AND+is_rx:true'],
      [`identifiers.id:${SCAN}+is_rx:true`, `identifiers.id:${STENT}+is_rx:true`],
      [`+identifiers.id:${SCAN}`, `+identifiers.id:${STENT}`],
      [`identifiers.id:(041167080450+OR+${HIBC})`, `identifiers.id:(${UPC}+OR+"B614AB20001")`],
      // A scan, a wildcard, and a range in one group.
      [
        `identifiers.id:(${SCAN} OR 0004116* OR [1 TO 2])`,
        `identifiers.id:(${STENT} OR 0004116* OR [1 TO 2])`,
      ],
      // A clause on another field inside the group keeps its own value.
      [
        'identifiers.id:(041167080450 OR catalog_number:041167080450)',
        `identifiers.id:(${UPC} OR catalog_number:041167080450)`,
      ],
      [
        'identifiers.id:(catalog_number:(041167080450 OR b382sd9320) OR 041167080450)',
        `identifiers.id:(catalog_number:(041167080450 OR b382sd9320) OR ${UPC})`,
      ],
      // A slash date, a slashed term, and a regular expression before the barcode.
      [
        `publish_date:>=01/2024 AND catalog_number:AB/12 AND identifiers.id:${HIBC}`,
        'publish_date:>=01/2024 AND catalog_number:AB/12 AND identifiers.id:"B614AB20001"',
      ],
      [
        `brand_name:/xie.*/ AND identifiers.id:${SCAN}`,
        `brand_name:/xie.*/ AND identifiers.id:${STENT}`,
      ],
      // An operator word ends a group that only looks like the start of a scan.
      ['identifiers.id:(01) AND is_rx:true', 'identifiers.id:(01) AND is_rx:true'],
      ['identifiers.id:(01 OR 02)', 'identifiers.id:(01 OR 02)'],
    ])('reads %s', (typed, expected) => {
      const once = read(typed);
      expect(once).toBe(expected);
      expect(read(once), 'sent again').toBe(once);
    });

    it.each([
      '_exists_:identifiers.id',
      '_exists_:identifiers.id AND _missing_:identifiers.type',
      `catalog_number:"${SCAN}"`,
      'catalog_number:041167080450',
      'version_or_model_number:b382sd9320',
      'identifiers.unit_of_use_id:041167080450',
      'premarket_submissions.submission_number:k191536a',
      `brand_name:"see identifiers.id:041167080450"`,
      'identifiers.id.exact:"041167080450"',
      '041167080450',
      SCAN,
      'identifiers.id:',
      'identifiers.id:"041167080450',
      'identifiers.id:(',
    ])('leaves %s alone', (search) => {
      expect(read(search)).toBe(search);
    });

    it('reads nothing on another endpoint', () => {
      for (const endpoint of ['device/event', 'device/recall', 'drug/ndc']) {
        const search = `identifiers.id:${SCAN}`;
        expect(readBarcodes(endpoint, search).search, endpoint).toBe(search);
      }
    });
  });

  it('keeps every other character at its place in `blanked`', () => {
    const search = 'identifiers.id:(01)08717648227325(17)280328 AND brand_name:"a$b"';
    const { blanked } = readBarcodes(UDI, search);
    expect(blanked).toHaveLength(search.length);
    expect(blanked.indexOf('$')).toBe(search.indexOf('$'));
    expect(blanked).not.toContain('(01)');
  });
});

describe('barcodeNotice', () => {
  const notice = (search: string) => barcodeNotice(readBarcodes(UDI, search));

  it('names each value as sent, once', () => {
    expect(notice('identifiers.id:(041167080450 OR 041167080450 OR (01)08717648227325)')).toBe(
      'Sent each barcode on identifiers.id as device/udi stores it: `"00041167080450" OR "041167080450"` and `"08717648227325"`.',
    );
  });

  it('says a scan with no device number went out whole, beside one that has it', () => {
    expect(notice('identifiers.id:((01)N/A(17)280328 OR (01)08717648227325)')).toBe(
      'Sent each barcode on identifiers.id as device/udi stores it: `"08717648227325"`. Found no device number in `"(01)N/A(17)280328"`, so it went out as one value.',
    );
  });

  it('says nothing about a search it left alone', () => {
    expect(notice('identifiers.id:"08717648227325"')).toBeUndefined();
  });
});

describe('barcode timing', { timeout: 0 }, () => {
  const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const F = 'identifiers.id:';
  /** Each shape whole times over, `n` characters in all. */
  const over =
    (unit: string, open = '', close = '') =>
    (n: number) =>
      open +
      unit.repeat(Math.max(1, Math.floor((n - open.length - close.length) / unit.length))) +
      close;

  it.each<[string, (n: number) => string]>([
    ['unclosed field groups', over(`${F}(`)],
    ['unclosed groups inside one', over('(', F)],
    ['groups nested and closed', (n) => `${F}${'('.repeat(n / 2)}${')'.repeat(n / 2)}`],
    ['one long number', over('0', F)],
    ['one long number in a phrase', over('0', `${F}"`, '"')],
    ['one long scan', over('(01)08717648227325', F)],
    ['scans with a number cut short', over('(01)0871764', F)],
    ['a scan of one long element', over('1', `${F}(01)`)],
    ['a scan before a long run of spaces', over(' ', `${F}(01)`, 'x')],
    ['scans spaced apart', over('(01)   ', F)],
    ['pluses after a HIBCC scan', over('+', `${F}+B614AB20001`)],
    ['pluses before words that open no field', over('+aaaa', F)],
    ['openers with no closer', over(`${F}'a `)],
    ['one unclosed quote before a long run', over('a', `${F}'`)],
    ['slashes', over('/', F)],
    ['unclosed ranges', over(`${F}[`)],
    ['backslashes', over('\\', F)],
    ['the field name with no colon', over('identifiers.id ')],
    ['numbers in one group', over('041167080450 ', `${F}(`, ')')],
    ['distinct clauses', over(`${F}041167080450 OR `)],
    ['one long line ending in a break', over('041167080450 ', `${F}(`, ')\ny')],
    ['breaks throughout', over('  \r\n', F)],
    ['bare digits in parts', over('0 41167 ', F)],
    ['long bare digits in parts', (n) => `${F}${'1'.repeat(n / 2)} ${'1 '.repeat(n / 4)}`],
    ['digits in parts', over('0 4116-', `${F}"`, '1"')],
    ['a scan of digits in parts', over('0 4116-', `${F}"(01)`, 'x"')],
    ['dates before a number cut short', over('17280328', `${F}"`, '01"')],
    ['separators before dates', over(`${GS}17280328`, `${F}"`, '"')],
    ['one long HIBCC number', over('A1', `${F}+`)],
  ])('stays linear on %s', (_name, build) => {
    const run = (search: string) => barcodeNotice(readBarcodes(UDI, search));
    const small = build(5_000);
    let ratio = 0;
    for (const size of SIZES) {
      const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
      expect(tSize, `${size} characters`).toBeLessThan(500_000);
      ratio = tSize / t5k;
    }
    expect(ratio).toBeLessThan(256);
  });
});
