/**
 * @fileoverview The notice on how openFDA reads a `search`: words with no field
 * (#154), `AND` and `OR` mixed in one group (#153), and the letter case and
 * wildcards of the forms it suggests (#170). The occurrence rule and the
 * suggested forms are checked against an evaluator written here from openFDA's
 * answers, not from the server's own reading. Totals in the comments are
 * api.fda.gov's on 2026-12-21, and on 2026-12-25 for #170.
 * @module tests/mcp-server/tools/search-reading.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import {
  caseSensitiveField,
  getCatalogedEndpoints,
  getFieldGroups,
} from '@/mcp-server/tools/field-catalog.js';
import { malformedSearchError, prepareSearch } from '@/mcp-server/tools/search-expression.js';

const ctx = createMockContext({ errors: [malformedSearchError] });

const notice = (search: string, endpoint = 'food/enforcement') =>
  prepareSearch(endpoint, search, ctx).searchNotice;

/** The queries a notice says to write, in order. */
const formsOf = (search: string, endpoint?: string): string[] => {
  const text = notice(search, endpoint) ?? '';
  const from = Math.max(text.lastIndexOf('Write '), text.lastIndexOf(', write '));
  return from < 0
    ? []
    : [...text.slice(from).matchAll(/`([^`]+)`/g)].map((match) => match[1] as string);
};

describe('the combined notice', () => {
  it('folds a loose word into its value, then offers both groupings', () => {
    expect(
      notice(
        'reason_for_recall:listeria monocytogenes or reason_for_recall:salmonella and classification:"Class I"',
      ),
    ).toBe(
      '`monocytogenes` has no field, so the search looks for it in every field. AND and OR have no precedence: here `reason_for_recall:salmonella` and `classification:"Class I"` are required, and `reason_for_recall:listeria` and `monocytogenes` are ignored. Write `(reason_for_recall:"listeria monocytogenes" OR reason_for_recall:salmonella) AND classification:"Class I"` or `reason_for_recall:"listeria monocytogenes" OR (reason_for_recall:salmonella AND classification:"Class I")`.',
    );
  });

  it('offers one form when the folded query no longer mixes', () => {
    // 6,066 as sent, 6,033 as suggested.
    expect(notice('reason_for_recall:listeria monocytogenes and classification:"Class I"')).toBe(
      '`monocytogenes` has no field, so the search looks for it in every field. AND and OR have no precedence: here `monocytogenes` and `classification:"Class I"` are required, and `reason_for_recall:listeria` is ignored. Write `reason_for_recall:"listeria monocytogenes" AND classification:"Class I"`.',
    );
  });

  it('says a loose word after AND is ignored, with nothing about precedence', () => {
    // 6,156 as sent, 6,033 as suggested.
    expect(notice('classification:"Class I" AND reason_for_recall:listeria monocytogenes')).toBe(
      '`monocytogenes` has no field, so the search looks for it in every field and ignores it here. Write `classification:"Class I" AND reason_for_recall:"listeria monocytogenes"`.',
    );
  });

  it('comes after the punctuation and single-quote notices', () => {
    const name = `'Trader Joe${String.fromCodePoint(0x2019)}s'`;
    expect(notice(`recalling_firm:${name} AND status:Ongoing Terminated`)).toBe(
      'Folded smart punctuation to ASCII (U+2019 -> \'). Read single quotes as double quotes: `"Trader Joe\'s"`. `Terminated` has no field, so the search looks for it in every field and ignores it here. Write `recalling_firm:"Trader Joe\'s" AND status:"Ongoing Terminated"`.',
    );
  });
});

describe('AND and OR mixed in one group (#153)', () => {
  it.each([
    [
      // 11,521, Wegovy alone; 46,409 as the first form
      'patient.drug.medicinalproduct:"ozempic" OR patient.drug.medicinalproduct:"wegovy" AND serious:1',
      'AND and OR have no precedence: here `patient.drug.medicinalproduct:"wegovy"` and `serious:1` are required, and `patient.drug.medicinalproduct:"ozempic"` is ignored. Write `(patient.drug.medicinalproduct:"ozempic" OR patient.drug.medicinalproduct:"wegovy") AND serious:1` or `patient.drug.medicinalproduct:"ozempic" OR (patient.drug.medicinalproduct:"wegovy" AND serious:1)`.',
    ],
    [
      // 6,156; 9,177 as the first form
      'classification:"Class I" AND reason_for_recall:listeria OR reason_for_recall:salmonella',
      'AND and OR have no precedence: here `classification:"Class I"` and `reason_for_recall:listeria` are required, and `reason_for_recall:salmonella` is ignored. Write `classification:"Class I" AND (reason_for_recall:listeria OR reason_for_recall:salmonella)` or `(classification:"Class I" AND reason_for_recall:listeria) OR reason_for_recall:salmonella`.',
    ],
    [
      // 172, all four; 52,661 as the second form
      'patient.drug.medicinalproduct:"ozempic" AND serious:1 OR patient.drug.medicinalproduct:"wegovy" AND patient.patientsex:2',
      'AND and OR have no precedence: here `patient.drug.medicinalproduct:"ozempic"`, `serious:1`, `patient.drug.medicinalproduct:"wegovy"`, and `patient.patientsex:2` are all required, so OR acts as AND. Write `patient.drug.medicinalproduct:"ozempic" AND (serious:1 OR patient.drug.medicinalproduct:"wegovy") AND patient.patientsex:2` or `(patient.drug.medicinalproduct:"ozempic" AND serious:1) OR (patient.drug.medicinalproduct:"wegovy" AND patient.patientsex:2)`.',
    ],
    [
      // 1,357; 22,816 as suggested
      'reason_for_recall:listeria OR NOT classification:"Class I"',
      'AND and OR have no precedence: here `reason_for_recall:listeria` is required, and `classification:"Class I"` is excluded, so OR acts as AND. Write `reason_for_recall:listeria OR (NOT classification:"Class I")`.',
    ],
  ])('explains %j and sends it as written', (search, expected) => {
    expect(notice(search, 'drug/event')).toBe(expected);
    expect(prepareSearch('drug/event', search, ctx).search).toBe(search);
  });

  it.each([
    ['a:1 AND b:2 c:3', '`a:1` and `b:2` are required, and `c:3` is ignored.'],
    ['a:1 OR b:2 AND NOT c:3', '`b:2` is required, `c:3` is excluded, and `a:1` is ignored.'],
    ['a:1 NOT b:2 AND c:3', '`c:3` is required, `b:2` is excluded, and `a:1` is ignored.'],
    ['NOT a:1 OR b:2', '`b:2` is required, and `a:1` is excluded, so OR acts as AND.'],
    ['NOT a:1 OR NOT b:2', '`a:1` and `b:2` are both excluded, so OR acts as AND.'],
    ['a:1 OR b:2 +c:3', '`c:3` is required, and `a:1` and `b:2` are ignored.'],
    ['+a:1 OR +b:2', '`a:1` and `b:2` are both required, so OR acts as AND.'],
    ['a:1 && b:2 OR c:3', '`a:1` and `b:2` are required, and `c:3` is ignored.'],
    ['a:1 AND b:2 c:3 AND d:4', 'are all required, so a space acts as AND.'],
    [
      'a:1 AND b:2 OR NOT c:3',
      '`a:1` and `b:2` are required, and `c:3` is excluded, so OR acts as AND.',
    ],
    [
      'a:1 OR b:2 OR NOT c:3',
      'at least one of `a:1` and `b:2` is required, and `c:3` is excluded, so OR acts as AND beside it.',
    ],
  ])('fires on %j', (search, reading) => {
    expect(notice(search)).toContain('AND and OR have no precedence: here ');
    expect(notice(search)).toContain(reading);
  });

  it.each([
    '(a:1 OR b:2) AND c:3',
    '(a:1 AND b:2) OR (c:3 AND d:4)',
    'a:1 OR (NOT b:2)',
    '(NOT a:1) OR b:2',
    'a:1 OR b:2',
    'a:1 AND b:2 AND c:3',
    'a:1 b:2',
    'a:1 b:2 c:3',
    '+a:1 b:2',
    'a:1 AND b:2 NOT c:3',
    'a:1 AND b:2 +c:3',
    'a:1 OR b:2 NOT c:3',
    'a:1 OR b:2 -c:3',
    'a:1 NOT b:2 c:3',
    'NOT a:1 AND b:2',
    'NOT a:1 b:2',
    'a:1',
    'NOT a:1',
    'f:("x" OR "y") AND g:1',
    'f:(x y)',
  ])('stays silent on %j', (search) => {
    expect(notice(search)).toBeUndefined();
  });

  it('reads a nested group, and writes the whole query', () => {
    expect(notice('NOT (a:1 OR b:2 AND c:3)')).toBe(
      'AND and OR have no precedence: here `b:2` and `c:3` are required, and `a:1` is ignored. Write `NOT ((a:1 OR b:2) AND c:3)` or `NOT (a:1 OR (b:2 AND c:3))`.',
    );
    expect(formsOf('d:4 AND ( e:5 AND (a:1 OR b:2 AND c:3) )')).toEqual([
      'd:4 AND ( e:5 AND ((a:1 OR b:2) AND c:3) )',
      'd:4 AND ( e:5 AND (a:1 OR (b:2 AND c:3)) )',
    ]);
  });

  it('reads a field group by its values', () => {
    // 118 as sent, the total of (salmonella AND milk)
    expect(notice('reason_for_recall:(listeria OR salmonella AND milk)')).toBe(
      'AND and OR have no precedence: here `salmonella` and `milk` are required, and `listeria` is ignored. Write `reason_for_recall:((listeria OR salmonella) AND milk)` or `reason_for_recall:(listeria OR (salmonella AND milk))`.',
    );
  });

  it('explains each mixed group, outermost first, and fixes them all in every form', () => {
    expect(notice('(a:1 OR b:2 AND c:3) OR d:4 AND e:5')).toBe(
      'AND and OR have no precedence: here `d:4` and `e:5` are required, and `(a:1 OR b:2 AND c:3)` is ignored. AND and OR have no precedence: here `b:2` and `c:3` are required, and `a:1` is ignored. Write `(((a:1 OR b:2) AND c:3) OR d:4) AND e:5` or `(a:1 OR (b:2 AND c:3)) OR (d:4 AND e:5)`.',
    );
  });

  it('shortens a long group in the explanation, never in a form', () => {
    const group = `(${Array.from({ length: 20 }, (_, i) => `field_${i}:value`).join(' OR ')})`;
    const search = `${group} OR b:2 AND c:3`;
    expect(notice(search)).toContain(
      `\`${group.slice(0, 40)}${String.fromCodePoint(0x2026)})\` is ignored`,
    );
    expect(formsOf(search)).toEqual([`(${group} OR b:2) AND c:3`, `${group} OR (b:2 AND c:3)`]);
  });
});

describe('words with no field (#154)', () => {
  it.each([
    [
      'recalling_firm:Philips Respironics', // 1,849 on device/enforcement, 94 as suggested
      '`Respironics` has no field, so the search looks for it in every field and matches any record holding it. Write `recalling_firm:"Philips Respironics"`.',
    ],
    [
      'salmonella and listeria', // 23,551
      '`salmonella and listeria` have no field, so the search looks for them in every field and matches any record holding one. Write `"salmonella and listeria"` or `salmonella AND listeria`.',
    ],
    [
      'recalling_firm:Johnson and Johnson',
      '`and Johnson` have no field, so the search looks for them in every field and matches any record holding one. Write `recalling_firm:"Johnson and Johnson"` or `recalling_firm:(Johnson AND Johnson)`.',
    ],
    [
      'classification:"Class I" listeria', // 14,414; 6,156 and 14,414 as suggested
      '`listeria` has no field, so the search looks for it in every field and matches any record holding it. Write `classification:"Class I" AND listeria` or `classification:"Class I" OR listeria`.',
    ],
    [
      'classification:"Class I" and', // 24,057; 13,057 as suggested
      '`and` has no field, so the search looks for it in every field and matches any record holding it. Write `classification:"Class I"`.',
    ],
    [
      '+classification:"Class I" listeria', // 13,057, Class I alone
      '`listeria` has no field, so the search looks for it in every field and ignores it here. Write `classification:"Class I" AND listeria` or `classification:"Class I" OR listeria`.',
    ],
    [
      'reason_for_recall:(product not sterile)', // 5,193
      '`not` is searched as a word in `reason_for_recall`, not read as an operator. Write `reason_for_recall:"product not sterile"` or `reason_for_recall:(product AND NOT sterile)`.',
    ],
  ])('explains %j', (search, expected) => {
    expect(notice(search)).toBe(expected);
  });

  // Beside an operator openFDA reads `Stryker Corp.` as two values: 99 records unquoted, 131 as suggested.
  it.each([
    [
      'applicant.exact:(Smith and Nephew, Inc. OR Stryker Corp.)',
      'Write `applicant.exact:("Smith and Nephew, Inc." OR "Stryker Corp.")` or `applicant.exact:((Smith AND "Nephew, Inc.") OR "Stryker Corp.")`.',
    ],
    [
      'applicant.exact:(Smith and Nephew, Inc. AND NOT Stryker Corp.)',
      'Write `applicant.exact:("Smith and Nephew, Inc." AND NOT "Stryker Corp.")` or `applicant.exact:((Smith AND "Nephew, Inc.") AND NOT "Stryker Corp.")`.',
    ],
    [
      'applicant:(Smith OR Stryker Corp. AND Zimmer)',
      'Write `applicant:((Smith OR Stryker OR Corp.) AND Zimmer)` or `applicant:(Smith OR Stryker OR (Corp. AND Zimmer))`.',
    ],
  ])(
    'quotes a name of several words only where the field matches whole values: %j',
    (search, forms) => {
      expect(notice(search, 'device/510k')?.endsWith(forms)).toBe(true);
    },
  );

  it('claims a match on the word alone only where that is so', () => {
    // An exclusion, or a group inside another clause, can still turn the record away.
    expect(notice('a:"x" foo NOT b:"y"')).toContain('in every field as an alternative. ');
    expect(notice('a:"x" AND (foo bar)')).toContain('in every field as alternatives. ');
    // The only alternative left has to match.
    expect(notice('NOT a:"x" foo')).toContain('looks for it in every field. ');
  });

  it.each([
    // A run folds into the value, group, or modifier it follows.
    ['NOT recalling_firm:Philips Respironics', ['NOT recalling_firm:"Philips Respironics"']],
    ['f:one two g:three four', ['f:"one two" g:"three four"']],
    ['a:"x" AND foo bar', ['a:"x" AND "foo bar"']],
    ['a:"x" AND (foo bar)', ['a:"x" AND "foo bar"']],
    ['recalling_firm:Coca-Cola Bottling', ['recalling_firm:"Coca-Cola Bottling"']],
    ['recalling_firm:Johnson & Johnson', ['recalling_firm:"Johnson & Johnson"']],
    // Quotes would turn the wildcard into text.
    ['recalling_firm:Philip* Respironics', ['recalling_firm:(Philip* AND Respironics)']],
    ['asp* foo bar', ['asp* AND "foo bar"']],
    // A word after a whole value stands alone: a comparison, a coded number, an identifier.
    ['f:>100 foo', ['f:>100 AND foo', 'f:>100 OR foo']],
    ['serious:1 foo', ['serious:1 AND foo', 'serious:1 OR foo'], 'drug/event'],
    [
      'recall_number:D-0123-2024 foo',
      ['recall_number:"D-0123-2024" AND foo', 'recall_number:"D-0123-2024" OR foo'],
      'drug/enforcement',
    ],
    ['recalling_firm:3M Health', ['recalling_firm:"3M Health"']],
    // Operator words, read as words and as operators.
    [
      'a:"x" not sterile',
      ['a:"x" AND "not sterile"', 'a:"x" OR "not sterile"', 'a:"x" AND NOT sterile'],
    ],
    ['f:product not sterile', ['f:"product not sterile"', 'f:(product AND NOT sterile)']],
    ['red dye and milk or soy', ['"red dye and milk or soy"', '("red dye" AND milk) OR soy']],
    ['milk or not soy', ['"milk or not soy"', 'milk OR (NOT soy)']],
    ['recalling_firm:Acme or &', ['recalling_firm:"Acme or &"', 'recalling_firm:Acme']],
    [
      'f:(product not sterile OR "x")',
      ['f:("product not sterile" OR "x")', 'f:((product AND NOT sterile) OR "x")'],
    ],
    // Written OR stays an alternative.
    ['a:"x" OR b:"y" foo', ['(a:"x" OR b:"y") AND foo', 'a:"x" OR b:"y" OR foo']],
    ['a:"x" foo -b:"y"', ['a:"x" AND foo AND NOT b:"y"', '(a:"x" OR foo) AND NOT b:"y"']],
  ] as [string, string[], string?][])('suggests forms for %j', (search, forms, endpoint) => {
    expect(formsOf(search, endpoint)).toEqual(forms);
  });

  it.each([
    'ozempic',
    'ozempic AND serious:1',
    'ozempic OR wegovy',
    '"liver injury" serious:1',
    'classification:"Class I" -listeria',
    'NOT ozempic',
    'recalling_firm:pfizer',
    'state:(or ca)',
    'reason_for_recall:(listeria salmonella)',
    // Punctuation alone matches nothing: 13,057, Class I alone.
    'classification:"Class I" &',
    '* classification:"Class I"',
  ])('stays silent on %j', (search) => {
    expect(notice(search)).toBeUndefined();
  });

  it('quotes a caller wildcard as code, unescaped', () => {
    expect(notice('f:a*b *c*')).toContain('`*c*` has no field');
  });
});

describe('the stored letter case of a suggested value (#170)', () => {
  it.each([
    // Never stored in lowercase: 19 as suggested, 0 with only the first word in uppercase.
    ['drug/drugsfda', 'sponsor_name:novo nordisk inc', ['sponsor_name:"NOVO NORDISK INC"']],
    ['drug/drugsfda', 'sponsor_name:NOVO NORDISK INC', ['sponsor_name:"NOVO NORDISK INC"']],
    [
      'drug/drugsfda',
      'sponsor_name:eli lilly and co', // 23
      ['sponsor_name:"ELI LILLY AND CO"', 'sponsor_name:("ELI LILLY" AND CO)'],
    ],
    [
      'drug/drugsfda',
      'products.brand_name.exact:tylenol and codeine',
      [
        'products.brand_name.exact:"TYLENOL AND CODEINE"',
        'products.brand_name.exact:(TYLENOL AND CODEINE)',
      ],
    ],
    // Typed in mixed case, which a few stored values are: as stored in most records, then as typed.
    [
      'drug/drugsfda',
      'sponsor_name:Novo Nordisk Inc',
      ['sponsor_name:"NOVO NORDISK INC"', 'sponsor_name:"Novo Nordisk Inc"'],
    ],
    [
      'drug/drugsfda',
      'products.brand_name.exact:ANGIOTENSIN ll ACETATE',
      [
        'products.brand_name.exact:"ANGIOTENSIN LL ACETATE"',
        'products.brand_name.exact:"ANGIOTENSIN ll ACETATE"',
      ],
    ],
    [
      'drug/event',
      'primarysource.reportercountry.exact:United States',
      [
        'primarysource.reportercountry.exact:"UNITED STATES"',
        'primarysource.reportercountry.exact:"United States"',
      ],
    ],
    [
      'drug/drugsfda',
      'sponsor_name:Johnson and Johnson',
      [
        'sponsor_name:"JOHNSON AND JOHNSON"',
        'sponsor_name:"Johnson and Johnson"',
        'sponsor_name:(JOHNSON AND JOHNSON)',
      ],
    ],
    // Stored in uppercase, or in lowercase, whatever was typed.
    [
      'device/510k',
      'product_code:dxn or mnh', // 1,537 as the second form
      ['product_code:"DXN OR MNH"', 'product_code:(DXN OR MNH)'],
    ],
    ['device/510k', 'product_code:Dxn Mnh', ['product_code:"DXN MNH"']],
    // A value that is now a reserved word is quoted.
    [
      'device/510k',
      'product_code:dxn or to',
      ['product_code:"DXN OR TO"', 'product_code:(DXN OR "TO")'],
    ],
    [
      'drug/orangebook',
      'approved_prior_to_1982:TRUE or False',
      ['approved_prior_to_1982:"true or false"', 'approved_prior_to_1982:(true OR false)'],
    ],
    // Fixed terms, in the case of the term each value is.
    ['drug/shortages', 'status:to be discontinued', ['status:"To Be Discontinued"']], // 435
    [
      'drug/shortages',
      'status:current or to be discontinued', // 1,547 as the second form
      ['status:"Current or to be discontinued"', 'status:(Current OR "To Be Discontinued")'],
    ],
    // Case that does not matter, or that the catalog does not settle, stays as typed.
    ['device/510k', 'applicant:abbott Diabetes', ['applicant:"abbott Diabetes"']],
    ['device/510k', 'applicant.exact:abbott Diabetes', ['applicant.exact:"abbott Diabetes"']],
    ['drug/drugsfda', 'made_up:abbott Diabetes', ['made_up:"abbott Diabetes"']],
    // Among other clauses, and excluded.
    [
      'drug/drugsfda',
      'sponsor_name:novo nordisk inc AND products.route:oral',
      ['sponsor_name:"NOVO NORDISK INC" AND products.route:oral'],
    ],
    [
      'drug/drugsfda',
      'NOT sponsor_name:Novo Nordisk Inc',
      ['NOT sponsor_name:"NOVO NORDISK INC"', 'NOT sponsor_name:"Novo Nordisk Inc"'],
    ],
    [
      'drug/drugsfda',
      'products.route:oral OR sponsor_name:Novo Nordisk Inc AND products.route:topical',
      [
        '(products.route:oral OR sponsor_name:"NOVO NORDISK INC") AND products.route:topical',
        'products.route:oral OR (sponsor_name:"NOVO NORDISK INC" AND products.route:topical)',
        '(products.route:oral OR sponsor_name:"Novo Nordisk Inc") AND products.route:topical',
      ],
    ],
    // A field group: a fixed term as stored, and a name as typed, since a single word beside it is.
    [
      'drug/shortages',
      'status:(to be discontinued OR current AND resolved)',
      [
        'status:(("To Be Discontinued" OR Current) AND Resolved)',
        'status:("To Be Discontinued" OR (Current AND Resolved))',
      ],
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(Novo Nordisk OR Pfizer AND merck)',
      [
        'sponsor_name:(("Novo Nordisk" OR Pfizer) AND MERCK)',
        'sponsor_name:("Novo Nordisk" OR (Pfizer AND MERCK))',
        'sponsor_name:("Novo Nordisk" OR "Pfizer AND MERCK")',
      ],
    ],
  ] as [string, string, string[]][])('on %s, %s', (endpoint, search, forms) => {
    expect(formsOf(search, endpoint)).toEqual(forms);
  });

  it('writes a wildcard on a field matched as one value as one term, its spaces escaped', () => {
    // 22; no whole value is both NOVO and NORD*
    expect(formsOf('sponsor_name:novo nord*', 'drug/drugsfda')).toEqual([
      'sponsor_name:NOVO\\ NORD*',
    ]);
    expect(formsOf('sponsor_name:Novo Nord*', 'drug/drugsfda')).toEqual([
      'sponsor_name:NOVO\\ NORD*',
      'sponsor_name:Novo\\ Nord*',
    ]);
    expect(formsOf('sponsor_name:johnson and john*', 'drug/drugsfda')).toEqual([
      'sponsor_name:JOHNSON\\ AND\\ JOHN*',
      'sponsor_name:(JOHNSON AND JOHN*)',
    ]);
    // Words the server quoted, and the slash that would open a regular expression.
    expect(formsOf('applicant.exact:Hologic/Gen-Probe diag*', 'device/510k')).toEqual([
      'applicant.exact:Hologic\\/Gen-Probe\\ diag*',
    ]);
    expect(formsOf('applicant.exact:Smith & Neph*', 'device/510k')).toEqual([
      'applicant.exact:Smith\\ &\\ Neph*',
    ]);
    expect(formsOf('sponsor_name:(novo nord* OR pfizer AND merck)', 'drug/drugsfda')).toEqual([
      'sponsor_name:((NOVO\\ NORD* OR PFIZER) AND MERCK)',
      'sponsor_name:(NOVO\\ NORD* OR (PFIZER AND MERCK))',
      'sponsor_name:(NOVO\\ NORD* OR "PFIZER AND MERCK")',
    ]);
  });

  it.each([
    // 14,941; `open,\\ cla*` matches none.
    ['device/recall', 'recall_status:open, cla*', 'recall_status:Open,\\ Cla*'],
    ['drug/shortages', 'therapeutic_category:TOTAL PAREN*', 'therapeutic_category:Total\\ Paren*'],
    // No listed value opens with it (`Other` alone is one), or the wildcard stands inside.
    ['animalandveterinary/event', 'animal.species:other cam*', 'animal.species:Other\\ cam*'],
    [
      'drug/shortages',
      'therapeutic_category:total *nutrition',
      'therapeutic_category:total\\ *nutrition',
    ],
  ])(
    'writes a wildcard in the case of the listed values it opens: %s %s',
    (endpoint, search, form) => {
      expect(formsOf(search, endpoint)).toEqual([form]);
    },
  );

  it('keeps AND around a wildcard where the field is searched by word', () => {
    // 17
    expect(formsOf('recalling_firm:Novo nord*', 'drug/enforcement')).toEqual([
      'recalling_firm:(Novo AND nord*)',
    ]);
  });

  describe('multi-word values beside operators on whole-value fields (#172)', () => {
    it.each([
      [
        'drug/drugsfda',
        'sponsor_name:(NOVO NORDISK INC OR PFIZER)',
        'The search splits `NOVO NORDISK INC` into separate values beside an operator in `sponsor_name`. For one value, write `sponsor_name:("NOVO NORDISK INC" OR PFIZER)`.',
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(PFIZER OR NOVO NORDISK INC)',
        'The search splits `NOVO NORDISK INC` into separate values beside an operator in `sponsor_name`. For one value, write `sponsor_name:(PFIZER OR "NOVO NORDISK INC")`.',
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(NOVO NORD* OR PFIZER)',
        'The search splits `NOVO NORD*` into separate values beside an operator in `sponsor_name`. For one value, write `sponsor_name:(NOVO\\ NORD* OR PFIZER)`.',
      ],
      [
        'device/510k',
        'product_code:(DXN MNH OR LZG)',
        'The search splits `DXN MNH` into separate values beside an operator in `product_code`. For one value, write `product_code:("DXN MNH" OR LZG)`.',
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(PFIZER MERCK OR ABBVIE)',
        'The search splits `PFIZER MERCK` into separate values beside an operator in `sponsor_name`. For one value, write `sponsor_name:("PFIZER MERCK" OR ABBVIE)`.',
      ],
      [
        'drug/event',
        'patient.reaction.reactionmeddrapt.exact:(Liver injury OR Cardiac arrest)',
        'The search splits `Liver injury` and `Cardiac arrest` into separate values beside an operator in `patient.reaction.reactionmeddrapt.exact`. To keep each as one value, write `patient.reaction.reactionmeddrapt.exact:("Liver injury" OR "Cardiac arrest")`.',
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(NOT NOVO NORDISK INC)',
        'The search splits `NOVO NORDISK INC` into separate values beside an operator in `sponsor_name`. For one value, write `sponsor_name:(NOT "NOVO NORDISK INC")`.',
      ],
      // An operator word before a sign or `NOT` stays a word of the value before it, which then matches nothing.
      [
        'drug/event',
        'patient.reaction.reactionmeddrapt.exact:(nausea and -vomiting)',
        '`and` is searched as a word in `patient.reaction.reactionmeddrapt.exact`, not read as an operator. Write `patient.reaction.reactionmeddrapt.exact:("nausea and" NOT vomiting)` or `patient.reaction.reactionmeddrapt.exact:(nausea NOT vomiting)`.',
      ],
      [
        'drug/event',
        'patient.reaction.reactionmeddrapt.exact:(chest pain or NOT nausea)',
        '`or` is searched as a word in `patient.reaction.reactionmeddrapt.exact`, not read as an operator. Write `patient.reaction.reactionmeddrapt.exact:("chest pain or" NOT nausea)` or `patient.reaction.reactionmeddrapt.exact:("chest pain" NOT nausea)`.',
      ],
      // openFDA matches a word holding a `*` on its own: 11 applications, and 1,041 as one value.
      [
        'drug/drugsfda',
        'sponsor_name:(WATSON LAB*)',
        'The search splits `WATSON LAB*` into separate values in `sponsor_name`. For one value, write `sponsor_name:(WATSON\\ LAB*)`.',
      ],
    ])('on %s, leaves %s as written with a notice', (endpoint, search, expected) => {
      const prepared = prepareSearch(endpoint, search, ctx);
      expect(prepared.search).toBe(search);
      expect(prepared.searchNotice).toBe(expected);
      for (const form of formsOf(search, endpoint)) {
        const again = prepareSearch(endpoint, form, ctx);
        expect(again.search).toBe(form);
        expect(again.searchNotice).toBeUndefined();
      }
    });

    it.each([
      ['drug/drugsfda', 'sponsor_name:(NOVO NORDISK INC)'],
      ['drug/drugsfda', 'sponsor_name:(PFIZER OR (NOVO NORDISK INC))'],
      ['drug/drugsfda', 'sponsor_name:("PFIZER" NOVO NORDISK INC)'],
      // `NOT` takes the word after it and leaves the ones before it one value (902 applications).
      ['drug/drugsfda', 'sponsor_name:(WATSON LABS NOT LILLY)'],
      ['drug/drugsfda', 'sponsor_name:(WATSON LABS -LILLY)'],
      // The search over an FDA data file keeps a word with a `*` in its value.
      ['drug/purplebook', 'products.dosage_form.exact:(TABLET, FILM*)'],
      ['device/510k', 'applicant:(Smith OR Stryker Corp.)'],
      ['device/510k', 'applicant.exact:("Coca-Cola" "Pepsi-Cola" OR "Fanta")'],
    ])('stays silent on %s %s', (endpoint, search) => {
      const prepared = prepareSearch(endpoint, search, ctx);
      expect(prepared.search).toBe(search);
      expect(prepared.searchNotice).toBeUndefined();
    });

    it.each([
      [
        'drug/drugsfda',
        'sponsor_name:(ELI LILLY AND CO)',
        ['sponsor_name:("ELI LILLY" AND CO)', 'sponsor_name:"ELI LILLY AND CO"'],
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(ELI LILLY AND CO OR PFIZER)',
        [
          'sponsor_name:("ELI LILLY" AND (CO OR PFIZER))',
          'sponsor_name:(("ELI LILLY" AND CO) OR PFIZER)',
          'sponsor_name:("ELI LILLY AND CO" OR PFIZER)',
        ],
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(SMITH AND NEPHEW OR PFIZER)',
        [
          'sponsor_name:(SMITH AND (NEPHEW OR PFIZER))',
          'sponsor_name:((SMITH AND NEPHEW) OR PFIZER)',
          'sponsor_name:("SMITH AND NEPHEW" OR PFIZER)',
        ],
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(Smith and Nephew)',
        ['sponsor_name:"Smith and Nephew"', 'sponsor_name:(Smith AND Nephew)'],
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(smith and neph*)',
        ['sponsor_name:(SMITH\\ AND\\ NEPH*)', 'sponsor_name:(SMITH AND NEPH*)'],
      ],
      [
        'drug/drugsfda',
        'products.brand_name.exact:(telmisartan and hydro*)',
        [
          'products.brand_name.exact:(TELMISARTAN\\ AND\\ HYDRO*)',
          'products.brand_name.exact:(TELMISARTAN AND HYDRO*)',
        ],
      ],
      [
        'drug/drugsfda',
        'sponsor_name:(smith and neph* OR pfizer)',
        [
          'sponsor_name:(SMITH\\ AND\\ NEPH* OR PFIZER)',
          'sponsor_name:((SMITH AND NEPH*) OR PFIZER)',
        ],
      ],
    ] as [string, string, string[]][])(
      'offers the whole quoted name alongside AND splits on storesAnd field %s %s',
      (endpoint, search, forms) => {
        expect(formsOf(search, endpoint)).toEqual(forms);
        for (const form of forms) {
          const again = prepareSearch(endpoint, form, ctx);
          expect(again.search).toBe(form);
          expect(again.searchNotice).toBeUndefined();
        }
      },
    );

    it('suggests only queries that go out unchanged with no notice for whole-value field groups', () => {
      const cases: [string, string][] = [
        ['drug/drugsfda', 'sponsor_name:(NOVO NORDISK INC OR PFIZER)'],
        ['drug/drugsfda', 'sponsor_name:(NOVO NORD* OR PFIZER)'],
        ['drug/drugsfda', 'sponsor_name:(ELI LILLY AND CO)'],
        ['drug/drugsfda', 'sponsor_name:(ELI LILLY AND CO OR PFIZER)'],
        ['drug/drugsfda', 'sponsor_name:(SMITH AND NEPHEW OR PFIZER)'],
        ['drug/drugsfda', 'sponsor_name:(Smith and Nephew)'],
        ['drug/drugsfda', 'sponsor_name:(NOT NOVO NORDISK INC)'],
        ['drug/drugsfda', 'sponsor_name:(eli lilly and co OR novo nordisk inc)'],
        ['device/510k', 'product_code:(DXN MNH OR LZG)'],
        ['drug/event', 'patient.reaction.reactionmeddrapt.exact:(Liver injury OR Cardiac arrest)'],
        ['device/510k', 'applicant.exact:(Smith & Nephew OR Stryker Corp.)'],
        ['drug/shortages', 'status:(foo bar OR Current)'],
      ];
      for (const [endpoint, search] of cases) {
        const forms = formsOf(search, endpoint);
        expect(forms.length, `${endpoint} ${search}`).toBeGreaterThan(0);
        for (const form of forms) {
          const again = prepareSearch(endpoint, form, ctx);
          expect(again.search, form).toBe(form);
          expect(again.searchNotice, form).toBeUndefined();
        }
      }
    });
  });

  // Synchronous throughout: a time limit could not stop it and would only measure how busy the machine is.
  it('suggests only queries that go out unchanged with no notice, on every cataloged field', {
    timeout: 0,
  }, () => {
    const failed: string[] = [];
    let settled = 0;
    let checked = 0;
    for (const endpoint of getCatalogedEndpoints()) {
      for (const field of (getFieldGroups(endpoint) ?? []).flatMap((group) => group.fields)) {
        for (const path of [field.path, `${field.path}.exact`]) {
          const entry = caseSensitiveField(endpoint, path);
          if (entry && (entry.storedCase || entry.storedValues)) settled += 1;
          const stored = entry?.storedValues?.find((value) =>
            /^[A-Za-z]+(?: [A-Za-z]+)+$/.test(value),
          );
          const values = [
            'ab cd',
            'Ab Cd',
            'ab and cd',
            'ab or Cd',
            'ab-cd ef',
            'ab/cd ef*',
            'ab cd*',
          ];
          for (const value of [
            ...values,
            ...(stored ? [stored.toLowerCase(), stored.toUpperCase()] : []),
          ]) {
            for (const search of [`${path}:${value}`, `x:1 AND ${path}:${value}`]) {
              for (const form of formsOf(search, endpoint)) {
                checked += 1;
                const again = prepareSearch(endpoint, form, ctx);
                if (again.search !== form || again.searchNotice !== undefined) {
                  failed.push(`${endpoint} ${search} → ${form} → ${again.search}`);
                }
              }
            }
          }
        }
      }
    }
    expect(failed).toEqual([]);
    expect(settled).toBeGreaterThan(80);
    expect(checked).toBeGreaterThan(10_000);
  });
});

/*
 * An evaluator for openFDA's boolean reading, from its answers to 32 mixed
 * food-recall queries (#153). It holds one truth value per clause letter: an
 * operand beside AND is required, NOT excludes, and the rest are optional and
 * count only where nothing is required.
 */
interface Term {
  join: 'AND' | 'OR' | undefined;
  not: boolean;
  value: string | Term[];
}
type Truth = Record<string, boolean>;

function parse(query: string): Term[] {
  const tokens = query.match(/AND|OR|NOT|[a-d]|[()]/g) ?? [];
  let at = 0;
  const group = (): Term[] => {
    const terms: Term[] = [];
    let join: Term['join'];
    let not = false;
    while (at < tokens.length && tokens[at] !== ')') {
      const token = tokens[at] as string;
      at += 1;
      if (token === 'AND' || token === 'OR') join = token;
      else if (token === 'NOT') not = true;
      else {
        terms.push({ join, not, value: token === '(' ? group() : token });
        if (token === '(') at += 1;
        join = undefined;
        not = false;
      }
    }
    return terms;
  };
  return group();
}

const holds = ({ value }: Term, truth: Truth): boolean =>
  typeof value === 'string' ? (truth[value] as boolean) : openFdaMatches(value, truth);

function openFdaMatches(terms: readonly Term[], truth: Truth): boolean {
  const required = terms.map(
    ({ join, not }, i) => !not && (join === 'AND' || terms[i + 1]?.join === 'AND'),
  );
  const held = terms.map((term) => holds(term, truth));
  if (terms.some(({ not }, i) => (not && held[i]) || (required[i] && !held[i]))) return false;
  const optional = held.filter((_, i) => !terms[i]?.not && !required[i]);
  return required.includes(true) || optional.length === 0 || optional.includes(true);
}

/** The usual reading: `inner` binds first, and a space is AND before NOT, OR otherwise. */
function precedenceMatches(terms: readonly Term[], truth: Truth, inner: 'AND' | 'OR'): boolean {
  const runs: boolean[][] = [];
  terms.forEach((term, i) => {
    const met = holds(term, truth) !== term.not;
    const join = term.join ?? (term.not ? 'AND' : 'OR');
    if (i > 0 && join === inner) runs[runs.length - 1]?.push(met);
    else runs.push([met]);
  });
  return inner === 'AND'
    ? runs.some((run) => run.every(Boolean))
    : runs.every((run) => run.some(Boolean));
}

const ASSIGNMENTS: Truth[] = Array.from({ length: 16 }, (_, bits) => ({
  a: (bits & 1) > 0,
  b: (bits & 2) > 0,
  c: (bits & 4) > 0,
  d: (bits & 8) > 0,
}));
const agree = (left: (truth: Truth) => boolean, right: (truth: Truth) => boolean) =>
  ASSIGNMENTS.every((truth) => left(truth) === right(truth));

describe('every flat group of two to four clauses', () => {
  const groups: string[] = [];
  const build = (written: string, count: number, length: number) => {
    if (count === length) {
      groups.push(written);
      return;
    }
    for (const join of count === 0 ? [''] : [' AND ', ' OR ', ' ']) {
      for (const not of ['', 'NOT ']) {
        build(`${written}${join}${not}${'abcd'[count]}`, count + 1, length);
      }
    }
  };
  for (const length of [2, 3, 4]) build('', 0, length);

  /** Each letter as a clause whose value is closed, and back. */
  const clauses = (letters: string) => letters.replace(/[a-d]/g, (letter) => `f:"${letter}"`);
  const letters = (query: string) => query.replace(/f:"([a-d])"/g, '$1');

  it('raises the notice only where openFDA does not read it with the usual precedence', () => {
    const read = groups.map((group) => {
      const terms = parse(group);
      return {
        fires: notice(clauses(group)) !== undefined,
        group,
        usual: agree(
          (truth) => openFdaMatches(terms, truth),
          (truth) => precedenceMatches(terms, truth, 'AND'),
        ),
      };
    });
    expect(groups).toHaveLength(516);
    expect(read.filter(({ fires }) => fires)).toHaveLength(396);
    expect(read.filter(({ fires, usual }) => fires && usual)).toEqual([]);
    // Silent and different: only an exclusion beside a space, `(a OR b) AND NOT c`.
    const silent = read.filter(({ fires, usual }) => !fires && !usual);
    expect(silent).toHaveLength(34);
    expect(silent.filter(({ group }) => !/[a-d] NOT|NOT [a-d] [a-d]/.test(group))).toEqual([]);
  });

  it('suggests forms openFDA reads as the two groupings, each silent when sent back', () => {
    const wrong: string[] = [];
    for (const group of groups) {
      const forms = formsOf(clauses(group));
      if (forms.length === 0) continue;
      const terms = parse(group);
      // One form stands for both groupings where they come out the same.
      (['OR', 'AND'] as const).forEach((inner, order) => {
        const form = forms[order] ?? (forms[0] as string);
        const written = parse(letters(form));
        const matches = agree(
          (truth) => openFdaMatches(written, truth),
          (truth) => precedenceMatches(terms, truth, inner),
        );
        if (!matches) wrong.push(`${group} → ${letters(form)} is not ${inner} first`);
        if (notice(form) !== undefined) wrong.push(`${group} → ${letters(form)} raises a notice`);
      });
    }
    expect(wrong).toEqual([]);
  });
});

describe('every suggested form', () => {
  const TOKENS = [
    'foo',
    'and',
    'not',
    'AND',
    'OR',
    'NOT',
    'f:bar',
    'f:"x y"',
    '(',
    ')',
    'f:(',
    'a-b',
    'as*',
  ];
  /** Operators with nothing to join and empty groups, which openFDA cannot parse. */
  const UNPARSABLE = /(?:^|\()\s*(?:AND|OR)|(?:AND|OR|NOT)\s*(?:$|\)|AND|OR)|NOT\s+NOT|\(\s*\)/;

  // Synchronous throughout: a time limit could not stop it and would only measure how busy the machine is.
  it('goes out unchanged with no notice, over every sequence of four boundary tokens', {
    timeout: 0,
  }, () => {
    const failed: string[] = [];
    let checked = 0;
    for (let n = 0; n < TOKENS.length ** 4; n += 1) {
      const parts: string[] = [];
      for (let i = 0, rest = n; i < 4; i += 1, rest = Math.floor(rest / TOKENS.length)) {
        parts.push(TOKENS[rest % TOKENS.length] as string);
      }
      const search = parts.join(' ');
      const opened = parts.filter((part) => part.endsWith('(')).length;
      if (opened !== parts.filter((part) => part === ')').length) continue;
      let forms: string[];
      try {
        if (UNPARSABLE.test(prepareSearch('food/enforcement', search, ctx).search)) continue;
        forms = formsOf(search);
      } catch {
        // A `)` ahead of its `(` is rejected.
        continue;
      }
      for (const form of forms) {
        checked += 1;
        const again = prepareSearch('food/enforcement', form, ctx);
        if (again.search !== form || again.searchNotice !== undefined) {
          failed.push(`${search} → ${form}`);
        }
      }
    }
    expect(failed).toEqual([]);
    expect(checked).toBeGreaterThan(5_000);
  });
});
