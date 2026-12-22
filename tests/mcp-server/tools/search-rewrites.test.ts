/**
 * @fileoverview The rewrites `prepareSearch` makes to a caller's `search` when
 * it has one reading (single quotes, lowercase operators, split comparators),
 * the inputs it must leave as written, and the values it rejects (#154). Each
 * case runs the whole pipeline, and the output goes through it again unchanged.
 * Totals in the comments are api.fda.gov's on 2026-12-21, as written before and
 * as sent now.
 * @module tests/mcp-server/tools/search-rewrites.test
 */

import type { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { malformedSearchError, prepareSearch } from '@/mcp-server/tools/search-expression.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

const ctx = createMockContext({ errors: [malformedSearchError] });

/** What the pipeline sends for `search`, checked to be a fixed point of it. */
function sent(search: string, endpoint = 'food/enforcement'): string {
  const once = prepareSearch(endpoint, search, ctx).search;
  expect(prepareSearch(endpoint, once, ctx).search).toBe(once);
  return once;
}

/** The rejection `search` raises, or `undefined` when it is sent. */
function rejection(endpoint: string, search: string): McpError | undefined {
  try {
    prepareSearch(endpoint, search, ctx);
  } catch (error) {
    return error as McpError;
  }
  return;
}

describe('lowercase and / or', () => {
  it.each([
    // drug/event 14,040,839 → 440,976
    [
      'patient.drug.medicinalproduct:"aspirin" and serious:1',
      'patient.drug.medicinalproduct:"aspirin" AND serious:1',
    ],
    ['aspirin and serious:1', 'aspirin AND serious:1'], // 14,048,293 → 809,951
    [
      'classification:"Class I" And status:"Terminated"',
      'classification:"Class I" AND status:"Terminated"',
    ],
    ['classification:"Class I" and listeria', 'classification:"Class I" AND listeria'], // 24,395 → 6,156
    ['"salmonella" and "listeria"', '"salmonella" AND "listeria"'], // 23,551 → 155
    ['a:x and b:y', 'a:x AND b:y'],
    ['(a:1) or (b:2)', '(a:1) OR (b:2)'],
    ['a:"x" or (b:1 or c:2)', 'a:"x" OR (b:1 OR c:2)'],
    ['a:[1 TO 2] and foo', 'a:[1 TO 2] AND foo'],
    ['a:/re/ or foo', 'a:/re/ OR foo'],
    ['foo or [1 TO 2]', 'foo OR [1 TO 2]'],
    ['a:"x" and +b:1', 'a:"x" AND +b:1'],
    ['a:"x" and -b:1', 'a:"x" AND -b:1'],
    // 16,514 → 155 and 12,532 → 11,063: inside a field group a value sits on each side.
    ['reason_for_recall:(listeria and salmonella)', 'reason_for_recall:(listeria AND salmonella)'],
    ['reason_for_recall:(listeria or salmonella)', 'reason_for_recall:(listeria OR salmonella)'],
    ['f:((a or b) and c)', 'f:((a OR b) AND c)'],
    ['state:(wa or or)', 'state:(wa OR or)'],
    // Only the `and` before a field clause can't be part of the firm's name.
    [
      'recalling_firm:Johnson and Johnson and classification:"Class I"',
      'recalling_firm:Johnson and Johnson AND classification:"Class I"',
    ],
    ['f:one two and b:"x"', 'f:one two AND b:"x"'],
    // A hyphenated or slashed term goes out quoted, which ends the value.
    ['f:Coca-Cola and Pepsi', 'f:"Coca-Cola" AND Pepsi'],
    // So does a comparison: 5,673,987 → 63,915
    ['patient.patientweight:>100 and aspirin', 'patient.patientweight:>100 AND aspirin'],
    // URL-form separators.
    ['a:"x"+and+b:"y"', 'a:"x" AND b:"y"'],
    ['a:x+and+b:y', 'a:x AND b:y'], // drug/event aspirin and serious: 12,310,119 → 440,976
    ['a:x+or+not+b:y', 'a:x OR NOT b:y'],
    ['a:"x"+and+listeria', 'a:"x" AND listeria'],
    ['a:x+and+(b:y+or+c:z)', 'a:x AND (b:y OR c:z)'],
  ])('%j is sent as %j', (search, expected) => {
    expect(sent(search)).toBe(expected);
  });
});

describe('lowercase not', () => {
  it.each([
    // drug/enforcement 15,287 → 296, 16,513 → 296, 121 → 296, 15,003 → 3,390
    [
      'classification:"Class I" not status:"Terminated"',
      'classification:"Class I" NOT status:"Terminated"',
    ],
    [
      'classification:"Class I" and not status:"Terminated"',
      'classification:"Class I" AND NOT status:"Terminated"',
    ],
    [
      'classification:"Class I" AND not status:"Terminated"',
      'classification:"Class I" AND NOT status:"Terminated"',
    ],
    ['not status:"Terminated"', 'NOT status:"Terminated"'],
    ['a:"x" or not b:y', 'a:"x" OR NOT b:y'],
    ['a:1 && Not b:2', 'a:1 && NOT b:2'],
    ['a:"x" not (b:1 or c:2)', 'a:"x" NOT (b:1 OR c:2)'],
    ['a:"x" not "y"', 'a:"x" NOT "y"'],
    ['f:(product not "sterile")', 'f:(product NOT "sterile")'],
    ['f:(product not [1 TO 2])', 'f:(product NOT [1 TO 2])'],
    // 0 → 7,166
    ['patient.patientweight:(>100 not <200)', 'patient.patientweight:(>100 NOT <200)'],
    // Directly after an operator it can only negate, a bare word included.
    ['a:"x" and not sterile', 'a:"x" AND NOT sterile'],
    ['a:"x" AND not sterile', 'a:"x" AND NOT sterile'],
    ['f:(a and not b)', 'f:(a AND NOT b)'],
    ['foo and not b:y', 'foo AND NOT b:y'],
  ])('%j is sent as %j', (search, expected) => {
    expect(sent(search)).toBe(expected);
  });
});

describe('an operator word that can be part of the text stays as written', () => {
  it.each([
    'salmonella and listeria',
    'salmonella and not listeria',
    'recalling_firm:Johnson and Johnson',
    'brand_name:advil or motrin',
    'a:"x" not sterile',
    'f:product not sterile',
    // 5,193; as NOT it would answer 2,725, the opposite records.
    'reason_for_recall:(product not sterile)',
    'state:or',
    'state:and AND b:1',
    'state:(or ca)',
    'state:(not ca)',
    'and a:1',
    'a:1 and',
    'a:1 not',
    '(a:1 and) b:2',
    'a:1 and AND b:2',
    'a:1 AND and',
    'and',
    'and:1',
    'to and:1',
    'a:"salt and pepper"',
    'f:"[a to b]"',
    'a:/x and y/',
    'a\\ and b:1',
    'a:1 android',
    'a:1 +not b:2',
    'a:1 NOT not b:2',
    // Keeps the + whose neighbours are both plain words.
    'a:x+and+b',
    'a:x+or+b',
  ])('%j', (search) => {
    expect(sent(search)).toBe(search);
  });
});

describe('an unquoted value of several words on a field matched by its whole value', () => {
  it.each([
    // openFDA reads the words of the group as one value: 185 and 7 as written, 0 with AND.
    ['other/nsde', 'proprietary_name:(Bisoprolol Fumarate And Hydrochlorothiazide)'],
    ['device/510k', 'applicant.exact:(Smith and Nephew, Inc.)'],
    ['drug/event', 'patient.reaction.reactionmeddrapt.exact:(Nausea and vomiting)'],
    ['drug/event', 'some.uncataloged.exact:(this or that)'],
    ['other/nsde', 'marketing_category:(OTC monograph not final)'],
    // One word of a mixed-case value keeps its case too: 1 as written, 0 with LL.
    ['drug/orangebook', 'products.brand_name.exact:(ANGIOTENSIN ll ACETATE)'],
    [
      'drug/drugsfda',
      'products.brand_name.exact:(DOLUTEGRAVIR, EMTRICITABINE and TENOFOVIR ALAFENAMIDE)',
    ],
  ])('%s sends %s as written', (endpoint, search) => {
    expect(sent(search, endpoint)).toBe(search);
  });

  it.each([
    // No stored value holds a lowercase letter, or one of the words, so there it is an operator.
    ['device/510k', 'product_code:(dxn or lzg)', 'product_code:(DXN OR LZG)'],
    ['drug/shortages', 'status:(Current or Resolved)', 'status:(Current OR Resolved)'],
    ['drug/drugsfda', 'sponsor_name:(pfizer or novartis)', 'sponsor_name:(PFIZER OR NOVARTIS)'],
    ['drug/event', 'patient.patientsex:(1 or 2)', 'patient.patientsex:(1 OR 2)'],
    // A quoted value ends the text.
    [
      'other/nsde',
      'proprietary_name:("Eliquis" or "Warfarin Sodium")',
      'proprietary_name:("Eliquis" OR "Warfarin Sodium")',
    ],
    // The analyzed form of the same field reads each word on its own.
    ['device/510k', 'applicant:(Smith and Nephew)', 'applicant:(Smith AND Nephew)'],
    // A value with no uppercase letter can match nothing as written.
    ['drug/drugsfda', 'sponsor_name:(takeda pharms usa)', 'sponsor_name:(TAKEDA PHARMS USA)'],
  ])('%s sends %s as %s', (endpoint, search, expected) => {
    expect(sent(search, endpoint)).toBe(expected);
  });

  it('names the word and writes both readings', () => {
    const { searchNotice } = prepareSearch(
      'other/nsde',
      'proprietary_name:(Bisoprolol Fumarate And Hydrochlorothiazide)',
      ctx,
    );
    expect(searchNotice).toBe(
      '`And` is searched as a word in `proprietary_name`, not read as an operator. Write `proprietary_name:"Bisoprolol Fumarate And Hydrochlorothiazide"` or `proprietary_name:("Bisoprolol Fumarate" AND Hydrochlorothiazide)`.',
    );
  });
});

describe('lowercase to in a range', () => {
  it.each([
    ['receivedate:[20240101 to 20241231]', 'receivedate:[20240101 TO 20241231]'], // HTTP 500 → 1,319,106
    ['receivedate:{20240101 To 20241231]', 'receivedate:{20240101 TO 20241231]'],
    ['receivedate:[20240101 tO "20241231"]', 'receivedate:[20240101 TO "20241231"]'],
    ['f:["a b" to "c d"]', 'f:["a b" TO "c d"]'],
    ['f:[* to 5]', 'f:[* TO 5]'],
    ['[1 to 2]', '[1 TO 2]'],
    ['f:([1 to 2] or [3 to 4])', 'f:([1 TO 2] OR [3 TO 4])'],
    ['receivedate:[20180101+to+20231231]', 'receivedate:[20180101 TO 20231231]'],
    ['f:["a"+To+"b"]', 'f:["a" TO "b"]'],
    ['f:[to to to]', 'f:[to TO to]'],
  ])('%j is sent as %j', (search, expected) => {
    expect(sent(search, 'drug/event')).toBe(expected);
  });

  it.each([
    'f:[to TO z]',
    'f:[a TO to]',
    'f:[a+to+b TO z]',
    'f:[a+to TO z]',
    'f:[to+ TO z]',
    'f:[a to b c]',
    'f:[a to]',
    'f:[to]',
    'f:"[a to b]"',
    'f:[a "to" b]',
  ])('leaves %j as written', (search) => {
    expect(sent(search)).toBe(search);
  });
});

describe('single quotes around a value', () => {
  it.each([
    ["device_name:'insulin pump'", 'device_name:"insulin pump"'], // device/510k 2,689 → 38
    [
      "device_name:'insulin pump' AND product_code:LZG", // 85 → 18
      'device_name:"insulin pump" AND product_code:LZG',
    ],
    ["product_code:'LZG'", 'product_code:"LZG"'], // 0 → 85
    ["recalling_firm:'Trader Joe's'", 'recalling_firm:"Trader Joe\'s"'], // 206 → 4
    ["'insulin pump'", '"insulin pump"'],
    ["f:'Children's Motrin'", 'f:"Children\'s Motrin"'],
    ["f:'Physicians' Choice'", 'f:"Physicians\' Choice"'],
    ["f:'Physicians' Choice' AND x:1", 'f:"Physicians\' Choice" AND x:1'],
    ["f:'Physicians' and Surgeons' Choice'", 'f:"Physicians\' and Surgeons\' Choice"'],
    ["f:'rock 'n' roll'", 'f:"rock \'n\' roll"'],
    ["f:('undeclared milk' OR 'soy')", 'f:("undeclared milk" OR "soy")'],
    ["f:('undeclared milk' or soy)", 'f:("undeclared milk" OR soy)'],
    ["a:'x y' b:'z'", 'a:"x y" b:"z"'],
    ["a:'x y' and b:'z'", 'a:"x y" AND b:"z"'],
    ["a:'x y' and not b:1", 'a:"x y" AND NOT b:1'],
    ["'salmonella' and listeria", '"salmonella" AND listeria'],
    // The first closes before a plain word, so only the last is a quoted value.
    ["f:'one' two 'three'", 'f:\'one\' two "three"'],
    ["'a b' and c or 'd'", '"a b" AND c OR "d"'],
    ["a:1 -'x y'", 'a:1 -"x y"'],
    ["+'x y' +b:1", '+"x y" +b:1'],
    ["a:'x y' (b:1 or c:2)", 'a:"x y" (b:1 OR c:2)'],
    // Before anything that reads delimiters.
    ["f:'a) b'", 'f:"a) b"'],
    ["f:'x/y z'", 'f:"x/y z"'],
    // URL-form separators beside the quotes.
    [
      "device_name:'insulin pump'+AND+product_code:'LZG'",
      'device_name:"insulin pump" AND product_code:"LZG"',
    ],
    // A range bound: 0 → 1,319,106 on drug/event.
    ["f:['20240101' TO '20241231']", 'f:["20240101" TO "20241231"]'],
    ["f:['a' to 'b']", 'f:["a" TO "b"]'],
  ])('%j is sent as %j', (search, expected) => {
    expect(sent(search)).toBe(expected);
  });

  it.each([
    "f:Children's",
    "f:Physicians' Choice",
    "f:'tis the season",
    "rock 'n' roll",
    "f:\"it's 'x' y\"",
    'f:\'a "b" c\'',
    "f:'one' two",
    "f:''",
    "f:' '",
    "f:'tis x:1 AND b:2",
    "a:/it's 'x' y/",
    "5' b:1",
    "f:x\\ 'y'",
  ])('leaves %j as written', (search) => {
    expect(sent(search)).toBe(search);
  });

  it('names what it read as double quotes, once for the call', () => {
    expect(prepareSearch('device/510k', "device_name:'insulin pump'", ctx).searchNotice).toBe(
      'Read single quotes as double quotes: `"insulin pump"`.',
    );
    expect(
      prepareSearch('device/510k', "device_name:'insulin pump' AND product_code:'LZG'", ctx)
        .searchNotice,
    ).toBe('Read single quotes as double quotes: `"insulin pump"` and `"LZG"`.');
    expect(prepareSearch('device/510k', 'device_name:"insulin pump"', ctx).searchNotice).toBe(
      undefined,
    );
  });
});

describe('a comparator split from its value', () => {
  it.each([
    ['patient.patientweight:> 100', 'patient.patientweight:>100'], // 2,849,137 → 538,614
    ['patient.patientweight:>"100"', 'patient.patientweight:>100'],
    ['patient.patientweight:>= "100"', 'patient.patientweight:>=100'],
    ['patient.patientweight:<  5 AND serious:1', 'patient.patientweight:<5 AND serious:1'],
    // 0 → 554,905
    ['patient.patientweight:(>= 100 and <= 200)', 'patient.patientweight:(>=100 AND <=200)'],
    ['receivedate:>= 2024-01-05', 'receivedate:>=2024-01-05'],
    // 21,054,159, every report, → 3,648,399
    ['receivedate:>= 01/05/2024', 'receivedate:>=2024-01-05'],
    ['receivedate:>="01/05/2024"', 'receivedate:>=2024-01-05'],
    ["patient.patientweight:> '100'", 'patient.patientweight:>100'],
  ])('%j is sent as %j', (search, expected) => {
    expect(sent(search, 'drug/event')).toBe(expected);
  });

  it.each([
    'patient.patientweight:>100',
    'patient.patientweight:">=5"',
    'patient.patientweight:> and serious:1',
    'patient.patientweight:> AND serious:1',
    'patient.patientweight:> serious:1',
    'patient.patientweight:>"5 kg"',
    'patient.patientweight:> *',
    'patient.patientweight:> >5',
    'patient.patientweight:> (5)',
    'patient.patientweight:>',
    '> 100',
    'f:>"a:b"',
    'f:>"1/2"',
  ])('leaves %j as written', (search) => {
    // `and serious:1` is still an operator before a field clause.
    expect(sent(search, 'drug/event')).toBe(search.replace(' and serious', ' AND serious'));
  });
});

describe('a value with no letter or digit', () => {
  it.each([
    ['food/enforcement', 'recalling_firm:"..."', '...'], // 29,717, every record
    ['food/enforcement', 'recalling_firm:...', '...'],
    ['food/enforcement', 'recalling_firm:""', ''],
    ['food/enforcement', 'recalling_firm:"*"', '*'],
    ['food/enforcement', 'recalling_firm:_', '_'],
    ['food/enforcement', 'recalling_firm:\\*', '\\*'],
    ['food/enforcement', 'recalling_firm:("..." OR "-")', '...'],
    ['food/enforcement', 'recalling_firm:(& AND (. OR "/"))', '&'],
    // The group's own values are all marks; the other field's value doesn't make them searchable.
    ['food/enforcement', 'recalling_firm:(& AND classification:"Class I")', '&'],
    ['food/enforcement', 'recalling_firm:(pfizer) AND recalling_firm:(&)', '&'],
    ['food/enforcement', 'NOT recalling_firm:"-"', '-'],
    ['food/enforcement', 'classification:"Class I" AND (recalling_firm:"/")', '/'],
    ['food/enforcement', "recalling_firm:'...'", '...'],
    ['drug/label', 'openfda.brand_name:"..." AND openfda.generic_name:"aspirin"', '...'], // 715
  ])('is rejected on the %s text field in %j', (endpoint, search, value) => {
    const error = rejection(endpoint, search);
    const field = endpoint === 'drug/label' ? 'openfda.brand_name' : 'recalling_firm';
    expect(error?.data).toMatchObject({ reason: 'malformed_search' });
    expect(error?.message).toContain(`${field} holds "${value}", a value with no letter or digit`);
    expect(error?.message).toContain(`match punctuation as stored on ${field}.exact.`);
  });

  it('names no .exact form on a text field that has none', () => {
    const error = rejection('drug/event', 'patient.drug.drugindication:"..."');
    expect(error?.message).toContain('patient.drug.drugindication.exact');
    const none = rejection('food/enforcement', 'reason_for_recall:"..."');
    expect(none?.data).toMatchObject({ reason: 'malformed_search' });
    expect(none?.message).toBe(
      'reason_for_recall holds "...", a value with no letter or digit. openFDA searches this field by word, so the value matches nothing, and openFDA can drop the clause and answer without it. To fix it, remove the clause, search for a word, or write reason_for_recall:* for any value.',
    );
  });

  it('reports a delimiter fault first', () => {
    expect(rejection('food/enforcement', 'recalling_firm:"..." AND (a:1')?.message).toContain(
      'leaves a group open',
    );
  });

  it.each([
    ['device/event', 'device.model_number.exact:"*"'], // 85,936
    ['device/event', 'device.lot_number.exact:"-"'], // 492
    ['device/event', 'device.device_report_product_code.exact:"---"'], // 3,436
    ['device/event', 'device.model_number.exact:""'], // 7,196,118
    ['device/510k', 'product_code:""'], // 1,445
    ['device/udi', 'version_or_model_number.exact:"/"'], // 179
    ['food/enforcement', 'recalling_firm:*'],
    ['food/enforcement', 'recalling_firm:**'], // 29,717, as `*`
    ['food/enforcement', 'recalling_firm:[* TO *]'],
    ['food/enforcement', '_exists_:recalling_firm'],
    ['food/enforcement', 'not_a_cataloged_field:"..."'],
    ['food/enforcement', '"..."'],
    ['food/enforcement', '*'],
    ['food/enforcement', 'recalling_firm:"3"'],
    // An unquoted wildcard reads the words as stored, marks included.
    ['drug/enforcement', 'product_description:*.*'], // 6,365 of 18,237
    ['drug/enforcement', 'product_description:*_*'], // 12
  ])('is sent as written on %s in %j', (endpoint, search) => {
    expect(sent(search, endpoint)).toBe(search);
  });

  // openFDA drops the mark and answers on the group's other values: the counts match the group without it.
  it.each([
    ['device/enforcement', 'recalling_firm:(Smith & Nephew)'], // 311
    ['device/enforcement', 'recalling_firm:(Nephew &)'], // 309
    ['device/enforcement', 'recalling_firm:(Smith AND & AND Nephew)'], // 309
    ['device/enforcement', 'recalling_firm:(Smith AND "&" AND Nephew)'], // 309
    ['device/enforcement', 'recalling_firm:("..." OR "Nephew")'], // 309
    ['device/enforcement', 'recalling_firm:(Nephew AND (& OR .))'], // 309
    ['device/enforcement', 'recalling_firm:((& OR .) AND (Nephew))'],
    ['device/enforcement', 'recalling_firm:(& AND [a TO b])'], // 7,454
    ['device/enforcement', 'recalling_firm:(& AND *)'], // 40,821, as `*`
    ['drug/enforcement', 'product_description:(10 % dextrose)'], // 3,591
  ])('is left in a group that holds a searchable value on %s in %j', (endpoint, search) => {
    expect(sent(search, endpoint)).toBe(search);
  });
});

describe('the pipeline on ordinary queries', () => {
  it.each([
    'ozempic',
    'ozempic AND serious:1',
    'recalling_firm:pfiz*',
    'f:*',
    'f:[* TO 5]',
    'a:"x" AND b:"y" OR c:"z"',
    '+a:x -b:y',
    'NOT a:x',
    '(a:1 OR b:2) AND NOT c:3',
  ])('sends %j as written', (search) => {
    expect(sent(search)).toBe(search);
  });
});

/*
 * Every combination of a few tokens that sit on the rewrite boundaries, joined
 * by a space, run through the pipeline twice: the second pass changes nothing,
 * so the query a tool echoes, and binds a cursor to, is the one it would send again.
 */
describe('the pipeline is idempotent', () => {
  const TOKENS = ['and', 'not', 'AND', 'foo', 'f:"x"', "'x", "y'", "'z'", 'a-b', 'f:(', ')', 'f:>'];
  /** `product_code` on 510(k) is stored uppercase, `NOT` among its values. */
  const CASED_TOKENS = [
    'and',
    'or',
    'not',
    'AND',
    'foo',
    'a-b',
    ')',
    'product_code:(',
    'product_code:or',
    'product_code:"dxn"',
    'product_code:not',
  ];

  it.each([
    ['drug/event', TOKENS],
    ['device/510k', CASED_TOKENS],
  ])('over every sequence of four boundary tokens on %s', (endpoint, tokens) => {
    const moved: string[] = [];
    const run = (search: string) => {
      try {
        return prepareSearch(endpoint, search, ctx).search;
      } catch {
        return;
      }
    };
    const total = tokens.length ** 4;
    for (let n = 0; n < total; n += 1) {
      let rest = n;
      const parts: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        parts.push(tokens[rest % tokens.length] as string);
        rest = Math.floor(rest / tokens.length);
      }
      const once = run(parts.join(' '));
      if (once !== undefined && run(once) !== once) moved.push(`${parts.join(' ')} → ${once}`);
    }
    expect(moved).toEqual([]);
  });
});

describe('search rewrite timing', { timeout: 0 }, () => {
  const SIZES = [5_000, 20_000, 80_000, 320_000];
  const shapes: [string, (n: number) => string][] = [
    ['single quotes that never close', (n) => "'a ".repeat(n / 3)],
    ['single-quoted words back to back', (n) => "'a' b ".repeat(n / 6)],
    ['single-quoted values', (n) => "f:'a b' ".repeat(n / 8)],
    ['a soft close before each opener', (n) => "'a' and b ".repeat(n / 10)],
    ['closing quotes before a long space', (n) => `'a'${' '.repeat(n - 4)}b`],
    ['closing quotes with no opener', (n) => "a' ".repeat(n / 3)],
    ['one long word after each quote', (n) => `'a' ${'b'.repeat(n - 4)}`],
    ['lowercase operators between words', (n) => 'a and '.repeat(n / 6)],
    ['nothing but lowercase operators', (n) => 'and or not '.repeat(n / 11)],
    ['lowercase operators between clauses', (n) => 'a:"x" and '.repeat(n / 10)],
    ['lowercase operators in URL form', (n) => 'a:x+and+not+'.repeat(n / 12)],
    ['lowercase to in ranges', (n) => 'f:[1 to 2] '.repeat(n / 11)],
    ['an unclosed range of to', (n) => `[${'to '.repeat(n / 3)}`],
    ['an unclosed range of quotes', (n) => `['${"' 'a ".repeat(n / 5)}`],
    ['a range of unclosed phrases', (n) => `["${'\\" '.repeat(n / 3)}]`],
    ['split comparators', (n) => 'f:> 5 '.repeat(n / 6)],
    ['comparators with no value', (n) => 'f:> '.repeat(n / 4)],
    ['field groups of values and operators', (n) => 'f:(a not b) '.repeat(n / 12)],
    ['groups nested and closed', (n) => `${'(a and '.repeat(n / 9)}b${')'.repeat(n / 9)}`],
    [
      'groups that mix operators, nested',
      (n) => `${'(a:1 OR b:2 AND '.repeat(n / 17)}c:3${')'.repeat(n / 17)}`,
    ],
    ['mixed operators in one flat group', (n) => `${'a:1 AND b:2 OR '.repeat(n / 15)}c:3`],
    ['loose words', (n) => `f:a${' b'.repeat(n / 2 - 2)}`],
    ['loose words after closed values', (n) => 'f:"a" b '.repeat(n / 8)],
    ['values with no letter or digit', (n) => `${'f:"." '.repeat(n / 6)}`],
    ['marks in one group', (n) => `patient.drug.drugindication:(${'& '.repeat(n / 2)}a)`],
    [
      'marks in nested groups',
      (n) => `patient.drug.drugindication:(${'(& '.repeat(n / 4)}a${')'.repeat(n / 4)})`,
    ],
  ];

  it.each(shapes)('stays linear on %s', (_name, build) => {
    const run = (search: string) => {
      try {
        return prepareSearch('drug/event', search, ctx);
      } catch (error) {
        return error;
      }
    };
    const small = build(SIZES[0]!);
    let ratio = 0;
    for (const size of SIZES.slice(1)) {
      const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
      ratio = tSize / t5k;
    }
    expect(ratio).toBeLessThan(256);
  });
});
