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
import {
  caseSensitiveField,
  getCatalogedEndpoints,
  getFieldGroups,
  LONE_JOINED_WORDS,
} from '@/mcp-server/tools/field-catalog.js';
import { malformedSearchError, prepareSearch } from '@/mcp-server/tools/search-expression.js';
import { readOperatorPluses } from '@/mcp-server/tools/search-plus.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

const ctx = createMockContext({ errors: [malformedSearchError] });

/** The notice on an `and` sent both ways (#178): the fields, then the search read as AND only and with names only. */
const BOTH_READINGS =
  /^Read `and` in (.+?) both as AND between values and as part of a name\. For AND only, write `([^`]+)`; for names only, `([^`]+)`\./;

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

  // Characterization: open-vocabulary whole-value runs stay unquoted, word-searched groups stay untouched.
  it.each([
    ['drug/drugsfda', 'sponsor_name:(NOVO NORDISK INC)'],
    ['drug/drugsfda', 'sponsor_name:(NOVO NORDISK INC OR PFIZER)'],
    ['drug/drugsfda', 'sponsor_name:(NOVO NORD* OR PFIZER)'],
    ['device/510k', 'product_code:(DXN MNH OR LZG)'],
    ['drug/drugsfda', 'sponsor_name:(PFIZER MERCK OR ABBVIE)'],
    ['drug/event', 'patient.reaction.reactionmeddrapt.exact:(Liver injury OR Cardiac arrest)'],
    ['device/510k', 'applicant:(Smith OR Stryker Corp.)'],
  ])(
    'characterization: %s sends open-vocabulary / word-searched %s as written',
    (endpoint, search) => {
      expect(sent(search, endpoint)).toBe(search);
    },
  );
});

/*
 * #187 — words side by side on a field matched by its whole value are one value, a
 * hyphenated or slashed one included. Quoted on its own, it left the rest of the
 * value to match other records. Totals are api.fda.gov's on 2026-12-28, before → now.
 */
describe('a hyphenated or slashed word in a value of several words (#187)', () => {
  const REACTION = 'patient.reaction.reactionmeddrapt.exact';

  it.each([
    // 1,868 → 7, 6 → 3, 0 → 2, 185,379 → 3,168, 0 → 1, and 0 → 5,198.
    ['food/event', 'reactions.exact:(non-cardiac chest pain)', '("NON-CARDIAC CHEST PAIN")'],
    ['drug/drugsfda', 'sponsor_name:(bristol-myers squibb)', '("BRISTOL-MYERS SQUIBB")'],
    [
      'drug/drugsfda',
      'openfda.brand_name.exact:(allegra-d allergy and congestion)',
      '("ALLEGRA-D ALLERGY AND CONGESTION")',
    ],
    ['drug/event', `${REACTION}:(non-cardiac chest pain)`, '("non-cardiac chest pain")'],
    [
      'drug/enforcement',
      'recalling_firm.exact:(Bristol-Myers Squibb Company)',
      '("Bristol-Myers Squibb Company")',
    ],
    ['drug/ndc', 'active_ingredients.strength:(10 mg/1)', '("10 mg/1")'],
    ['drug/ndc', 'active_ingredients.strength:(50 mg/1.25mL)', '("50 mg/1.25mL")'],
    // The word in the middle or at the end, two of them, and extra spaces.
    ['food/event', 'reactions.exact:(chest pain non-cardiac)', '("CHEST PAIN NON-CARDIAC")'],
    ['food/event', 'reactions.exact:(acute  non-cardiac pain)', '("ACUTE NON-CARDIAC PAIN")'],
    ['device/510k', 'device_name.exact:(Solid-State X-Ray Unit)', '("Solid-State X-Ray Unit")'],
    // An operator in any case, a quoted value, a clause, or a sign ends the value: 16,988.
    [
      'food/event',
      'reactions.exact:(non-cardiac chest pain OR nausea)',
      '("NON-CARDIAC CHEST PAIN" OR NAUSEA)',
    ],
    [
      'food/event',
      'reactions.exact:(nausea or non-cardiac chest pain)',
      '(NAUSEA OR "NON-CARDIAC CHEST PAIN")',
    ],
    [
      'food/event',
      'reactions.exact:(nausea and not non-cardiac chest pain)',
      '(NAUSEA AND NOT "NON-CARDIAC CHEST PAIN")',
    ],
    [
      'food/event',
      'reactions.exact:(nausea not non-cardiac chest pain)',
      '(NAUSEA NOT "NON-CARDIAC CHEST PAIN")',
    ],
    [
      'food/event',
      'reactions.exact:("nausea" non-cardiac chest pain)',
      '("NAUSEA" "NON-CARDIAC CHEST PAIN")',
    ],
    [
      'food/event',
      'reactions.exact:(rash OR (non-cardiac chest pain))',
      '(RASH OR ("NON-CARDIAC CHEST PAIN"))',
    ],
    // Beside an operator that a hyphenated word settles, where the letter case is open.
    [
      'other/nsde',
      'proprietary_name:(cold-x relief or anti-itch cream)',
      '("cold-x relief" OR "anti-itch cream")',
    ],
    // `and` in a name keeps the letter case of the words around it.
    ['drug/drugsfda', 'sponsor_name:(bristol-myers and squibb)', '("BRISTOL-MYERS AND SQUIBB")'],
    ['drug/drugsfda', 'sponsor_name:(BRISTOL-MYERS and SQUIBB)', '("BRISTOL-MYERS AND SQUIBB")'],
    [
      'drug/drugsfda',
      'sponsor_name:(bristol-myers and liebel-flarsheim)',
      '("BRISTOL-MYERS AND LIEBEL-FLARSHEIM")',
    ],
    // A mixed-case name can be stored that way, so it goes as typed.
    ['drug/drugsfda', 'sponsor_name:(Bristol-Myers Squibb)', '("Bristol-Myers Squibb")'],
    // A phrase would read the `*` as text: 15 → 3.
    ['drug/drugsfda', 'sponsor_name:(bristol-myers squ*)', '(BRISTOL-MYERS\\ SQU*)'],
    ['drug/ndc', 'active_ingredients.strength:(10 mg/1 to*)', '(10\\ mg\\/1\\ to*)'],
    // An `.exact` form the catalog doesn't list, and a field of an FDA data file.
    ['drug/label', 'openfda.substance_name.exact:(ALPHA-D GLUCOSE)', '("ALPHA-D GLUCOSE")'],
    ['drug/purplebook', 'proper_name.exact:(adalimumab-atto kit)', '("adalimumab-atto kit")'],
  ])('%s sends %s as %s', (endpoint, search, group) => {
    const path = search.slice(0, search.indexOf(':'));
    expect(sent(search, endpoint)).toBe(`${path}:${group}`);
  });

  // openFDA gives a sign the one word after it: 161,984 reports of the one reaction without the other, where
  // `-"fatigue covid-19"` leaves out nothing.
  it.each([
    [`${REACTION}:(-fatigue covid-19)`, '(-fatigue "covid-19")'],
    [`${REACTION}:(-covid-19 fatigue)`, '(-"covid-19" fatigue)'],
    [`${REACTION}:(+fatigue covid-19 nausea)`, '(+fatigue "covid-19" nausea)'],
    [`${REACTION}:(nausea -fatigue covid-19)`, '(nausea -fatigue "covid-19")'],
  ])('gives a sign the one word after it: %s is sent as %s', (search, group) => {
    expect(sent(search, 'drug/event')).toBe(`${REACTION}:${group}`);
  });

  it('says so where the words after a sign can be one value', () => {
    expect(prepareSearch('food/event', 'reactions.exact:(-non-cardiac chest pain)', ctx)).toEqual({
      search: 'reactions.exact:(-"NON-CARDIAC" CHEST PAIN)',
      searchNotice:
        'The search splits `NON-CARDIAC CHEST PAIN` into separate values beside an operator in `reactions.exact`. For one value, write `reactions.exact:(NOT "NON-CARDIAC CHEST PAIN")`.',
    });
  });

  /*
   * A total above 0 shows that the value is stored only where every match has to hold it.
   * Beside anything else, a list read as one value would lose its members unseen:
   * 1,234,816 reports as three reactions, 346,349 as two.
   */
  it.each([
    [
      'drug/event',
      `${REACTION}:(fatigue covid-19 or pyrexia)`,
      'fatigue covid-19',
      `${REACTION}:((fatigue OR "covid-19") OR pyrexia)`,
    ],
    [
      'drug/event',
      `${REACTION}:(fatigue, covid-19 or pyrexia)`,
      'fatigue, covid-19',
      `${REACTION}:((fatigue OR "covid-19") OR pyrexia)`,
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(merck AND bristol-myers pfizer)',
      'BRISTOL-MYERS PFIZER',
      'sponsor_name:(MERCK AND ("BRISTOL-MYERS" OR PFIZER))',
    ],
    // Excluded, a value nothing stores leaves every record in.
    [
      'drug/drugsfda',
      'sponsor_name:(NOT bristol-myers pfizer)',
      'BRISTOL-MYERS PFIZER',
      'sponsor_name:(NOT ("BRISTOL-MYERS" OR PFIZER))',
    ],
    [
      'drug/drugsfda',
      'products.route:ORAL NOT sponsor_name:(bristol-myers pfizer)',
      'BRISTOL-MYERS PFIZER',
      'products.route:ORAL NOT sponsor_name:(("BRISTOL-MYERS" OR PFIZER))',
    ],
    [
      'drug/drugsfda',
      'products.route:ORAL OR sponsor_name:(bristol-myers pfizer)',
      'BRISTOL-MYERS PFIZER',
      'products.route:ORAL OR sponsor_name:(("BRISTOL-MYERS" OR PFIZER))',
    ],
  ])('%s says that %s reads %s as one value', (endpoint, search, value, list) => {
    const field = search.includes('sponsor_name') ? 'sponsor_name' : REACTION;
    expect(prepareSearch(endpoint, search, ctx).searchNotice).toBe(
      `Read \`${value}\` as one value in \`${field}\`. For separate values, write \`${list}\`.`,
    );
    expect(prepareSearch(endpoint, list, ctx)).toEqual({ search: list });
  });

  it('names each such value once', () => {
    const { searchNotice } = prepareSearch(
      'food/event',
      'reactions.exact:(non-cardiac pain OR drug-induced rash OR non-cardiac pain)',
      ctx,
    );
    expect(searchNotice).toMatch(
      /^Read `NON-CARDIAC PAIN` and `DRUG-INDUCED RASH` each as one value in `reactions\.exact`\. For separate values, write /,
    );
  });

  it.each([
    'sponsor_name:(bristol-myers squibb)',
    'sponsor_name:(bristol-myers squibb) AND products.route:ORAL',
    '(products.route:ORAL OR products.route:TOPICAL) AND (sponsor_name:(bristol-myers squibb))',
    '+sponsor_name:(bristol-myers squibb) products.route:ORAL',
  ])('says nothing where every match holds the value: %s', (search) => {
    expect(prepareSearch('drug/drugsfda', search, ctx).searchNotice ?? '').not.toContain(
      'one value',
    );
  });

  it.each([
    // Every word is hyphenated or slashed: two products, two sponsors.
    ['drug/ndc', 'product_ndc:(0002-1433 0002-1434)', '("0002-1433" "0002-1434")'],
    [
      'drug/drugsfda',
      'sponsor_name:(liebel-flarsheim bristol-myers)',
      '("LIEBEL-FLARSHEIM" "BRISTOL-MYERS")',
    ],
    // A hyphenated word is always a value of its own on the field: 46,697, and 0 as one value.
    ['drug/label', 'openfda.route.exact:(oral intra-articular)', '(ORAL "INTRA-ARTICULAR")'],
    // The catalog lacks the route on these two: 1,790 recalls and 12,156,998 reports as a list, none as one value.
    ['drug/enforcement', 'openfda.route.exact:(ORAL INTRA-ARTICULAR)', '(ORAL "INTRA-ARTICULAR")'],
    [
      'drug/event',
      'patient.drug.openfda.route.exact:(ORAL INTRA-ARTICULAR)',
      '(ORAL "INTRA-ARTICULAR")',
    ],
    ['drug/event', 'safetyreportid:(4322505-4 10003300)', '("4322505-4" 10003300)'],
    // Part numbers: 330,677 reports, and none as one value.
    ['device/event', 'device.model_number.exact:(9500-161 24600)', '("9500-161" 24600)'],
    ['device/udi', 'catalog_number.exact:(PEEK-IM1004 1001)', '("PEEK-IM1004" 1001)'],
    // 19,447 clearances, and none as one value.
    [
      'device/510k',
      'openfda.medical_specialty_description.exact:(Radiology Obstetrics/Gynecology)',
      '(Radiology "Obstetrics/Gynecology")',
    ],
    [
      'drug/drugsfda',
      'products.marketing_status:(over-the-counter prescription)',
      '("Over-the-counter" Prescription)',
    ],
    ['cosmetic/event', 'report_type:(pre-mocra expedited)', '("Pre-MoCRA" expedited)'],
    ['drug/ndc', 'product_ndc:(0002-1433 or 0002-1434)', '("0002-1433" OR "0002-1434")'],
    // Alone in its group, or with nothing beside it but an operator.
    ['drug/drugsfda', 'sponsor_name:(bristol-myers)', '("BRISTOL-MYERS")'],
    ['drug/drugsfda', 'sponsor_name:(bristol-myers OR pfizer)', '("BRISTOL-MYERS" OR PFIZER)'],
    ['drug/enforcement', 'recalling_firm.exact:(Hy-Vee or Kroger)', '("Hy-Vee" OR Kroger)'],
    // A lone `*` is any value, not a word of one.
    ['drug/drugsfda', 'sponsor_name:(bristol-myers *)', '("BRISTOL-MYERS" *)'],
    // Fields searched by word, and a path the catalog doesn't list.
    ['drug/enforcement', 'recalling_firm:(bristol-myers squibb)', '("bristol-myers" squibb)'],
    ['drug/label', 'some.uncataloged:(bristol-myers squibb)', '("bristol-myers" squibb)'],
    // Dates and numbers, which never hold two words.
    ['drug/enforcement', 'report_date:(2024-01-02 20240103)', '("2024-01-02" 20240103)'],
    ['drug/event', 'patient.patientonsetage:(50 60-70)', '(50 "60-70")'],
  ])('%s keeps %s a list, sent as %s', (endpoint, search, group) => {
    const path = search.slice(0, search.indexOf(':'));
    expect(prepareSearch(endpoint, search, ctx)).toEqual({ search: `${path}:${group}` });
    expect(sent(search, endpoint)).toBe(`${path}:${group}`);
  });

  // Where the letter case is open, a word the server leaves in lowercase keeps the notice that names it.
  it.each([
    [
      'drug/event',
      `${REACTION}:(non-cardiac chest pain or nausea)`,
      '("non-cardiac" chest pain or nausea)',
      `\`or\` is searched as a word in \`${REACTION}\`, not read as an operator. Write \`${REACTION}:"non-cardiac chest pain or nausea"\` or \`${REACTION}:("non-cardiac chest pain" OR nausea)\`.`,
    ],
    [
      'drug/event',
      `${REACTION}:(non-cardiac chest pain not nausea)`,
      '("non-cardiac" chest pain not nausea)',
      `\`not\` is searched as a word in \`${REACTION}\`, not read as an operator. Write \`${REACTION}:"non-cardiac chest pain not nausea"\` or \`${REACTION}:("non-cardiac chest pain" AND NOT nausea)\`.`,
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(Bristol-Myers Squibb and Co)',
      '("Bristol-Myers" Squibb and Co)',
      '`and` is searched as a word in `sponsor_name`, not read as an operator. Write `sponsor_name:"Bristol-Myers Squibb and Co"` or `sponsor_name:("Bristol-Myers Squibb" AND Co)`.',
    ],
  ])('%s keeps the notice on the word in %s', (endpoint, search, group, notice) => {
    const path = search.slice(0, search.indexOf(':'));
    expect(prepareSearch(endpoint, search, ctx)).toEqual({
      search: `${path}:${group}`,
      searchNotice: notice,
    });
  });

  it('reads the words one way on every cataloged field: a list where such a word stands alone, else one value', () => {
    const counts = { lists: 0, values: 0, words: 0 };
    for (const endpoint of getCatalogedEndpoints()) {
      for (const field of (getFieldGroups(endpoint) ?? []).flatMap((group) => group.fields)) {
        for (const path of [field.path, `${field.path}.exact`]) {
          if (field.type !== 'string') continue;
          const query = sent(`${path}:(ALPHA-BETA GAMMA)`, endpoint);
          const isWhole = path.endsWith('.exact') || ['bare', 'both'].includes(field.countable);
          const standsAlone =
            field.storedValues !== undefined ||
            LONE_JOINED_WORDS[endpoint]?.includes(field.path) === true;
          const group = isWhole && !standsAlone ? '"ALPHA-BETA GAMMA"' : '"ALPHA-BETA" GAMMA';
          expect(query.toUpperCase(), endpoint).toBe(`${path.toUpperCase()}:(${group})`);
          counts[isWhole ? (standsAlone ? 'lists' : 'values') : 'words'] += 1;
        }
      }
    }
    expect(counts.lists).toBeGreaterThan(70);
    expect(counts.values).toBeGreaterThan(400);
    expect(counts.words).toBeGreaterThan(100);
  });
});

/*
 * #172 — settled multi-word values inside a field:( … ) group: listed
 * storedValues entries (any case, including values with parens or opening with
 * `Not`) and storesAnd fields with lowercase `and`.
 */
describe('settled multi-word values in a field group (#172)', () => {
  it.each([
    // drug/shortages status (1,547 and 435 live)
    [
      'drug/shortages',
      'status:(To Be Discontinued OR Current)',
      'status:("To Be Discontinued" OR Current)',
    ],
    ['drug/shortages', 'status:(to be discontinued)', 'status:("To Be Discontinued")'],
    [
      'drug/shortages',
      'status:(to be discontinued or current)',
      'status:("To Be Discontinued" OR Current)',
    ],
    [
      'drug/shortages',
      'status:(Current OR (to be discontinued))',
      'status:(Current OR ("To Be Discontinued"))',
    ],
    [
      'drug/shortages',
      'status:(To Be Discontinued OR "Resolved")',
      'status:("To Be Discontinued" OR "Resolved")',
    ],
    [
      'drug/shortages',
      'status:(to be discontinued AND update_date:2026)',
      'status:("To Be Discontinued" AND update_date:[2026-01-01 TO 2026-12-31])',
    ],
    [
      'drug/shortages',
      'status:(to be discontinued OR current+or+resolved)',
      'status:("To Be Discontinued" OR Current OR Resolved)',
    ],
    // device/event patient.sequence_number_outcome (225,368 live)
    [
      'device/event',
      'patient.sequence_number_outcome:(death or not applicable)',
      'patient.sequence_number_outcome:(Death OR "Not Applicable")',
    ],
    [
      'device/event',
      'patient.sequence_number_outcome:(not applicable or death)',
      'patient.sequence_number_outcome:("Not Applicable" OR Death)',
    ],
    [
      'device/event',
      'patient.sequence_number_outcome:(death and not not applicable)',
      'patient.sequence_number_outcome:(Death AND NOT "Not Applicable")',
    ],
    [
      'device/event',
      'patient.sequence_number_outcome:(NOT not applicable)',
      'patient.sequence_number_outcome:(NOT "Not Applicable")',
    ],
    [
      'device/event',
      'patient.sequence_number_outcome:(death and not life threatening)',
      'patient.sequence_number_outcome:(Death AND NOT "Life Threatening")',
    ],
    // Every other cataloged field with multi-word storedValues (including parens, commas, prefix overlap)
    [
      'drug/drugsfda',
      'products.marketing_status:(none (tentative approval) or prescription)',
      'products.marketing_status:("None (Tentative Approval)" OR Prescription)',
    ],
    [
      'drug/shortages',
      'therapeutic_category:(total parenteral nutrition or medical imaging or inborn errors)',
      'therapeutic_category:("Total Parenteral Nutrition" OR "Medical Imaging" OR "Inborn Errors")',
    ],
    [
      'drug/shortages',
      'availability:(limited availability or available)',
      'availability:("Limited Availability" OR Available)',
    ],
    [
      'cosmetic/event',
      'report_type:(expedited (15-day) or non-expedited (periodic))',
      'report_type:("Expedited (15-Day)" OR "Non-Expedited (Periodic)")',
    ],
    [
      'device/510k',
      'advisory_committee_description:(general, plastic surgery or ear, nose, throat or dental)',
      'advisory_committee_description:("General, Plastic Surgery" OR "Ear, Nose, Throat" OR Dental)',
    ],
    [
      'device/510k',
      'advisory_committee_description.exact:(clinical chemistry or general hospital)',
      'advisory_committee_description.exact:("Clinical Chemistry" OR "General Hospital")',
    ],
    [
      'device/recall',
      'recall_status:(open, classified or completed)',
      'recall_status:("Open, Classified" OR Completed)',
    ],
    ['device/covid19serology', 'panel:(panel 1 or panel 2)', 'panel:("Panel 1" OR "Panel 2")'],
    [
      'animalandveterinary/event',
      'drug.route:(auricular (otic) or respiratory (inhalation))',
      'drug.route:("Auricular (Otic)" OR "Respiratory (Inhalation)")',
    ],
    // Prefix overlap: "No" vs "No information provided"
    [
      'tobacco/problem',
      'nonuser_affected:(no information provided or no or yes)',
      'nonuser_affected:("No information provided" OR No OR Yes)',
    ],
  ])('rewrites multi-word storedValues on %s: %s → %s', (endpoint, search, expected) => {
    const prepared = prepareSearch(endpoint, search, ctx);
    expect(prepared.search).toBe(expected);
    expect(prepared.searchNotice).toBeUndefined();
    expect(sent(expected, endpoint)).toBe(expected);
  });

  it('rewrites every multi-word storedValues entry across the catalog', () => {
    let checked = 0;
    for (const endpoint of getCatalogedEndpoints()) {
      for (const field of (getFieldGroups(endpoint) ?? []).flatMap((group) => group.fields)) {
        for (const form of [field.path, `${field.path}.exact`]) {
          const entry = caseSensitiveField(endpoint, form);
          if (!entry?.storedValues) continue;
          for (const value of entry.storedValues) {
            if (!/\s/.test(value)) continue;
            checked += 1;
            const single = `${form}:(${value.toLowerCase()})`;
            expect(sent(single, endpoint), single).toBe(`${form}:("${value}")`);
            const withOr = `${form}:(${value.toLowerCase()} OR "${value}")`;
            expect(sent(withOr, endpoint), withOr).toBe(`${form}:("${value}" OR "${value}")`);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(25);
  });

  it.each([
    // storesAnd fields with lowercase `and` (44, 23, 30 live)
    ['drug/drugsfda', 'sponsor_name:(smith and nephew)', 'sponsor_name:("SMITH AND NEPHEW")'],
    ['drug/drugsfda', 'sponsor_name:(eli lilly and co)', 'sponsor_name:("ELI LILLY AND CO")'],
    [
      'drug/drugsfda',
      'sponsor_name:(eli lilly and co or pfizer)',
      'sponsor_name:("ELI LILLY AND CO" OR PFIZER)',
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(smith and nephew and not pfizer)',
      'sponsor_name:("SMITH AND NEPHEW" AND NOT PFIZER)',
    ],
    ['drug/drugsfda', 'sponsor_name:(SMITH and NEPHEW)', 'sponsor_name:("SMITH AND NEPHEW")'],
    ['drug/drugsfda', 'sponsor_name:(back to basics)', 'sponsor_name:("BACK TO BASICS")'],
    [
      'drug/orangebook',
      'products.brand_name.exact:(telmisartan and hydrochlorothiazide)',
      'products.brand_name.exact:("TELMISARTAN AND HYDROCHLOROTHIAZIDE")',
    ],
    [
      'drug/drugsfda',
      'products.brand_name.exact:(lipitor or crestor)',
      'products.brand_name.exact:(LIPITOR OR CRESTOR)',
    ],
    [
      'drug/drugsfda',
      'openfda.generic_name.exact:(carbidopa and levodopa)',
      'openfda.generic_name.exact:("CARBIDOPA AND LEVODOPA")',
    ],
    [
      'drug/orangebook',
      'products.application_name.exact:(smith and neph*)',
      'products.application_name.exact:(SMITH\\ AND\\ NEPH*)',
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(smith and nephew) AND products.marketing_status:(none (tentative approval) or prescription)',
      'sponsor_name:("SMITH AND NEPHEW") AND products.marketing_status:("None (Tentative Approval)" OR Prescription)',
    ],
  ])(
    'keeps lowercase and as part of storesAnd value on %s: %s → %s',
    (endpoint, search, expected) => {
      const prepared = prepareSearch(endpoint, search, ctx);
      expect(prepared.search).toBe(expected);
      expect(prepared.searchNotice).toBeUndefined();
      expect(sent(expected, endpoint)).toBe(expected);
    },
  );

  it('reads lowercase and as part of a name on every storesAnd field but the five that list values', () => {
    const names: string[] = [];
    const joining: string[] = [];
    for (const endpoint of getCatalogedEndpoints()) {
      for (const field of (getFieldGroups(endpoint) ?? []).flatMap((group) => group.fields)) {
        for (const form of [field.path, `${field.path}.exact`]) {
          const entry = caseSensitiveField(endpoint, form);
          if (!entry?.storesAnd || !entry.storedCase) continue;
          const two = prepareSearch(endpoint, `${form}:(alpha and beta)`, ctx);
          const mixed = `${form}:(alpha and beta or gamma)`;
          if (two.search === `${form}:("ALPHA AND BETA")`) {
            names.push(`${endpoint} ${form}`);
            expect(two.searchNotice, form).toBeUndefined();
            expect(sent(mixed, endpoint), form).toBe(`${form}:("ALPHA AND BETA" OR GAMMA)`);
            continue;
          }
          joining.push(`${endpoint} ${form}`);
          expect(two.search).toBe(`${form}:("ALPHA AND BETA" OR (ALPHA AND BETA))`);
          expect(two.searchNotice, form).toBeDefined();
          expect(sent(mixed, endpoint), form).toBe(
            `${form}:(("ALPHA AND BETA" OR (ALPHA AND BETA)) OR GAMMA)`,
          );
        }
      }
    }
    // `availability` on drug/shortages, the twelfth name field, lists its values instead of a case.
    expect(names).toHaveLength(11);
    expect(joining).toEqual([
      'drug/event patient.drug.activesubstance.activesubstancename.exact',
      'drug/event patient.drug.openfda.brand_name.exact',
      'drug/event patient.drug.openfda.generic_name.exact',
      'drug/ndc active_ingredients.name.exact',
      'food/event reactions.exact',
    ]);
  });
});

/*
 * #178 — five fields hold several values per record and store names with `AND` in
 * them, so `and` between two names can mean either. The search sends both readings,
 * and the notice writes each alone. Totals are api.fda.gov's on 2026-12-28.
 */
describe('lowercase and between two names on a field that lists several values (#178)', () => {
  const G = 'patient.drug.openfda.generic_name.exact';
  const B = 'patient.drug.openfda.brand_name.exact';
  const R = 'reactions.exact';

  /** What `search` sends, and the two searches its notice offers, each checked to go out as it stands with nothing to say. */
  const read = (endpoint: string, search: string) => {
    const { search: both, searchNotice: notice = '' } = prepareSearch(endpoint, search, ctx);
    const [, fields, andOnly, namesOnly] = BOTH_READINGS.exec(notice) ?? [];
    for (const query of [both, andOnly, namesOnly]) {
      if (query === undefined) continue;
      expect(prepareSearch(endpoint, query, ctx)).toEqual({ search: query });
    }
    return { andOnly, both, fields, namesOnly, notice };
  };

  it.each([
    // As sent, joined, and as one name: 116,184, 0, and 116,184.
    ['drug/event', G, 'sacubitril and valsartan', '(SACUBITRIL AND VALSARTAN)'],
    // 20,928, 20,928, and 0; then 34,515, 24,350, and 10,270.
    ['drug/event', G, 'metformin and glipizide', '(METFORMIN AND GLIPIZIDE)'],
    ['drug/event', G, 'Metformin And Glipizide', '(METFORMIN AND GLIPIZIDE)'],
    ['drug/event', G, 'METFORMIN and GLIPIZIDE', '(METFORMIN AND GLIPIZIDE)'],
    ['drug/event', G, 'lisinopril and hydrochlorothiazide', '(LISINOPRIL AND HYDROCHLOROTHIAZIDE)'],
    // 61,104, 84,600, 7,477, and 361, none of them stored as one name.
    ['drug/event', B, 'humira and enbrel', '(HUMIRA AND ENBREL)'],
    [
      'drug/event',
      'patient.drug.activesubstance.activesubstancename.exact',
      'adalimumab and methotrexate',
      '(ADALIMUMAB AND METHOTREXATE)',
    ],
    ['food/event', R, 'nausea and vomiting', '(NAUSEA AND VOMITING)'],
    [
      'drug/ndc',
      'active_ingredients.name.exact',
      'acetaminophen and caffeine',
      '(ACETAMINOPHEN AND CAFFEINE)',
    ],
    // Each value of several words is one: 109,933, 12,274, and 98,643; then 4,062, 4,062, and 0.
    [
      'drug/event',
      G,
      'oxycodone hydrochloride and acetaminophen',
      '("OXYCODONE HYDROCHLORIDE" AND ACETAMINOPHEN)',
    ],
    ['food/event', R, 'abdominal pain and vomiting', '("ABDOMINAL PAIN" AND VOMITING)'],
    // A comma belongs to the word before it: 21,133, all of them as one name.
    [
      'drug/event',
      G,
      'acetaminophen, aspirin, and caffeine',
      '("ACETAMINOPHEN, ASPIRIN," AND CAFFEINE)',
    ],
    // A hyphenated word is quoted with the other words of its value, or on its own.
    ['food/event', R, 'non-cardiac chest pain and nausea', '("NON-CARDIAC CHEST PAIN" AND NAUSEA)'],
    ['drug/event', G, 'co-trimoxazole and glipizide', '("CO-TRIMOXAZOLE" AND GLIPIZIDE)'],
  ])('%s sends %s:(%s) as one name or %s', (endpoint, path, words, group) => {
    const name = `"${words.toUpperCase()}"`;
    const { both, notice } = read(endpoint, `${path}:(${words})`);
    expect(both).toBe(`${path}:(${name} OR ${group})`);
    expect(notice).toBe(
      `Read \`and\` in \`${path}\` both as AND between values and as part of a name. For AND only, write \`${path}:${group}\`; for names only, \`${path}:${name}\`.`,
    );
  });

  // Each search typed, sent, with `and` as AND only, and with names only.
  it.each([
    // An escaped term where a value holds a wildcard, in both readings: 2,295.
    [
      '(metformin hydro* and glipizide)',
      '(METFORMIN\\ HYDRO*\\ AND\\ GLIPIZIDE OR (METFORMIN\\ HYDRO* AND GLIPIZIDE))',
      '(METFORMIN\\ HYDRO* AND GLIPIZIDE)',
      '(METFORMIN\\ HYDRO*\\ AND\\ GLIPIZIDE)',
    ],
    [
      '(metform* and glipizide)',
      '(METFORM*\\ AND\\ GLIPIZIDE OR (METFORM* AND GLIPIZIDE))',
      '(METFORM* AND GLIPIZIDE)',
      '(METFORM*\\ AND\\ GLIPIZIDE)',
    ],
    // Beside another operand the pair has parentheses of its own: 559,043.
    [
      '(metformin and glipizide or aspirin)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) OR ASPIRIN)',
      '((METFORMIN AND GLIPIZIDE) OR ASPIRIN)',
      '("METFORMIN AND GLIPIZIDE" OR ASPIRIN)',
    ],
    [
      '(aspirin OR metformin and glipizide)',
      '(ASPIRIN OR ("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)))',
      '(ASPIRIN OR (METFORMIN AND GLIPIZIDE))',
      '(ASPIRIN OR "METFORMIN AND GLIPIZIDE")',
    ],
    [
      '(metformin and glipizide "aspirin")',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) "ASPIRIN")',
      '((METFORMIN AND GLIPIZIDE) "ASPIRIN")',
      '("METFORMIN AND GLIPIZIDE" "ASPIRIN")',
    ],
    // Several names in one group, each both ways.
    [
      '(metformin and glipizide or aspirin and caffeine)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) OR ("ASPIRIN AND CAFFEINE" OR (ASPIRIN AND CAFFEINE)))',
      '((METFORMIN AND GLIPIZIDE) OR (ASPIRIN AND CAFFEINE))',
      '("METFORMIN AND GLIPIZIDE" OR "ASPIRIN AND CAFFEINE")',
    ],
    // Only the `and` between two unquoted names has two readings: 3,897.
    [
      '("metformin" and glipizide and aspirin)',
      '("METFORMIN" AND ("GLIPIZIDE AND ASPIRIN" OR (GLIPIZIDE AND ASPIRIN)))',
      '("METFORMIN" AND (GLIPIZIDE AND ASPIRIN))',
      '("METFORMIN" AND "GLIPIZIDE AND ASPIRIN")',
    ],
    [
      '(metformin and glipizide and not aspirin)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND NOT ASPIRIN)',
      '((METFORMIN AND GLIPIZIDE) AND NOT ASPIRIN)',
      '("METFORMIN AND GLIPIZIDE" AND NOT ASPIRIN)',
    ],
    [
      '(metformin and glipizide and -aspirin)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND -ASPIRIN)',
      '((METFORMIN AND GLIPIZIDE) AND -ASPIRIN)',
      '("METFORMIN AND GLIPIZIDE" AND -ASPIRIN)',
    ],
    [
      '(metformin and glipizide and serious:1)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND serious:1)',
      '((METFORMIN AND GLIPIZIDE) AND serious:1)',
      '("METFORMIN AND GLIPIZIDE" AND serious:1)',
    ],
    [
      '(metformin and glipizide and _exists_:serious)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND _exists_:serious)',
      '((METFORMIN AND GLIPIZIDE) AND _exists_:serious)',
      '("METFORMIN AND GLIPIZIDE" AND _exists_:serious)',
    ],
    [
      '(metformin and glipizide and [A TO B])',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND [A TO B])',
      '((METFORMIN AND GLIPIZIDE) AND [A TO B])',
      '("METFORMIN AND GLIPIZIDE" AND [A TO B])',
    ],
    // An `AND` in capitals is an operator, whatever the `and` beside it is.
    [
      '(metformin and glipizide AND aspirin)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND ASPIRIN)',
      '((METFORMIN AND GLIPIZIDE) AND ASPIRIN)',
      '("METFORMIN AND GLIPIZIDE" AND ASPIRIN)',
    ],
    // A sign or `NOT` before a name covers it both ways, as it does before the group.
    [
      '(NOT metformin hydrochloride and glipizide)',
      '(NOT ("METFORMIN HYDROCHLORIDE AND GLIPIZIDE" OR ("METFORMIN HYDROCHLORIDE" AND GLIPIZIDE)))',
      '(NOT ("METFORMIN HYDROCHLORIDE" AND GLIPIZIDE))',
      '(NOT "METFORMIN HYDROCHLORIDE AND GLIPIZIDE")',
    ],
    [
      '(-metformin and glipizide)',
      '(-("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)))',
      '(-(METFORMIN AND GLIPIZIDE))',
      '(-"METFORMIN AND GLIPIZIDE")',
    ],
    // 539,747, where `(ASPIRIN AND NOT AMOXICILLIN AND "CLAVULANATE POTASSIUM")` is 0.
    [
      '(aspirin and not amoxicillin and clavulanate potassium)',
      '(ASPIRIN AND NOT ("AMOXICILLIN AND CLAVULANATE POTASSIUM" OR (AMOXICILLIN AND "CLAVULANATE POTASSIUM")))',
      '(ASPIRIN AND NOT (AMOXICILLIN AND "CLAVULANATE POTASSIUM"))',
      '(ASPIRIN AND NOT "AMOXICILLIN AND CLAVULANATE POTASSIUM")',
    ],
    // `not` before a hyphenated word is an operator, as it is with no `and` after it.
    [
      '(aspirin and not co-trimoxazole and glipizide)',
      '(ASPIRIN AND NOT ("CO-TRIMOXAZOLE AND GLIPIZIDE" OR ("CO-TRIMOXAZOLE" AND GLIPIZIDE)))',
      '(ASPIRIN AND NOT ("CO-TRIMOXAZOLE" AND GLIPIZIDE))',
      '(ASPIRIN AND NOT "CO-TRIMOXAZOLE AND GLIPIZIDE")',
    ],
    [
      '(not co-trimoxazole and glip*)',
      '(NOT (CO-TRIMOXAZOLE\\ AND\\ GLIP* OR ("CO-TRIMOXAZOLE" AND GLIP*)))',
      '(NOT ("CO-TRIMOXAZOLE" AND GLIP*))',
      '(NOT CO-TRIMOXAZOLE\\ AND\\ GLIP*)',
    ],
    // Spaces inside the parentheses go with them.
    [
      '( metformin  and glipizide )',
      '( "METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE) )',
      '( METFORMIN AND GLIPIZIDE )',
      '"METFORMIN AND GLIPIZIDE"',
    ],
    // A group inside a group, at either end and at each depth.
    [
      '((metformin and glipizide) and aspirin)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND ASPIRIN)',
      '((METFORMIN AND GLIPIZIDE) AND ASPIRIN)',
      '("METFORMIN AND GLIPIZIDE" AND ASPIRIN)',
    ],
    [
      '(aspirin and (metformin and (glipizide and insulin lispro)))',
      '(ASPIRIN AND (METFORMIN AND ("GLIPIZIDE AND INSULIN LISPRO" OR (GLIPIZIDE AND "INSULIN LISPRO"))))',
      '(ASPIRIN AND (METFORMIN AND (GLIPIZIDE AND "INSULIN LISPRO")))',
      '(ASPIRIN AND (METFORMIN AND "GLIPIZIDE AND INSULIN LISPRO"))',
    ],
  ])('sends G:%s as G:%s', (typed, group, values, name) => {
    const { andOnly, both, namesOnly } = read('drug/event', `${G}:${typed}`);
    expect(both).toBe(`${G}:${group}`);
    expect(andOnly).toBe(`${G}:${values}`);
    expect(namesOnly).toBe(`${G}:${name}`);
  });

  it.each([
    [
      `NOT ${G}:(metformin and glipizide)`,
      `NOT ${G}:("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE))`,
      `NOT ${G}:(METFORMIN AND GLIPIZIDE)`,
      `NOT ${G}:"METFORMIN AND GLIPIZIDE"`,
    ],
    [
      `serious:1 -${G}:(metformin and glipizide)`,
      `serious:1 -${G}:("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE))`,
      `serious:1 -${G}:(METFORMIN AND GLIPIZIDE)`,
      `serious:1 -${G}:"METFORMIN AND GLIPIZIDE"`,
    ],
    [
      `${G}:(metformin and glipizide) and serious:1`,
      `${G}:("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND serious:1`,
      `${G}:(METFORMIN AND GLIPIZIDE) AND serious:1`,
      `${G}:"METFORMIN AND GLIPIZIDE" AND serious:1`,
    ],
    [
      `serious:1 AND (${G}:(metformin and glipizide) OR ${G}:("ASPIRIN"))`,
      `serious:1 AND (${G}:("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) OR ${G}:("ASPIRIN"))`,
      `serious:1 AND (${G}:(METFORMIN AND GLIPIZIDE) OR ${G}:("ASPIRIN"))`,
      `serious:1 AND (${G}:"METFORMIN AND GLIPIZIDE" OR ${G}:("ASPIRIN"))`,
    ],
  ])('writes the rest of the query around the name: %s', (search, both, andOnly, namesOnly) => {
    expect(read('drug/event', search)).toMatchObject({ andOnly, both, namesOnly });
  });

  /*
   * #188 — in a list of three or more, a stored name can join some of the names and leave
   * the rest as values of their own. Each name is asked for on its own or inside such a name.
   */
  it.each([
    // 0 → 5,317, the total of the pair in quotes beside aspirin, in either order.
    [
      '(sacubitril and valsartan and aspirin)',
      '("SACUBITRIL AND VALSARTAN AND ASPIRIN" OR ((SACUBITRIL OR "SACUBITRIL AND VALSARTAN") AND (VALSARTAN OR "SACUBITRIL AND VALSARTAN" OR "VALSARTAN AND ASPIRIN") AND (ASPIRIN OR "VALSARTAN AND ASPIRIN")))',
      '(SACUBITRIL AND VALSARTAN AND ASPIRIN)',
      '"SACUBITRIL AND VALSARTAN AND ASPIRIN"',
    ],
    [
      '(aspirin and sacubitril and valsartan)',
      '("ASPIRIN AND SACUBITRIL AND VALSARTAN" OR ((ASPIRIN OR "ASPIRIN AND SACUBITRIL") AND (SACUBITRIL OR "ASPIRIN AND SACUBITRIL" OR "SACUBITRIL AND VALSARTAN") AND (VALSARTAN OR "SACUBITRIL AND VALSARTAN")))',
      '(ASPIRIN AND SACUBITRIL AND VALSARTAN)',
      '"ASPIRIN AND SACUBITRIL AND VALSARTAN"',
    ],
    // Four names: up to three of them in one stored name.
    [
      '(a and b and c and d)',
      '("A AND B AND C AND D" OR ((A OR "A AND B" OR "A AND B AND C") AND (B OR "A AND B" OR "B AND C" OR "A AND B AND C" OR "B AND C AND D") AND (C OR "B AND C" OR "C AND D" OR "A AND B AND C" OR "B AND C AND D") AND (D OR "C AND D" OR "B AND C AND D")))',
      '(A AND B AND C AND D)',
      '"A AND B AND C AND D"',
    ],
    // Names of several words, a hyphenated one, and a wildcard.
    [
      '(insulin lispro and co-trimoxazole and glip*)',
      '(INSULIN\\ LISPRO\\ AND\\ CO-TRIMOXAZOLE\\ AND\\ GLIP* OR (("INSULIN LISPRO" OR "INSULIN LISPRO AND CO-TRIMOXAZOLE") AND ("CO-TRIMOXAZOLE" OR "INSULIN LISPRO AND CO-TRIMOXAZOLE" OR CO-TRIMOXAZOLE\\ AND\\ GLIP*) AND (GLIP* OR CO-TRIMOXAZOLE\\ AND\\ GLIP*)))',
      '("INSULIN LISPRO" AND "CO-TRIMOXAZOLE" AND GLIP*)',
      '(INSULIN\\ LISPRO\\ AND\\ CO-TRIMOXAZOLE\\ AND\\ GLIP*)',
    ],
    // Parentheses of its own after a sign or `NOT`, and beside another operand or a pair.
    [
      '(NOT a and b and c)',
      '(NOT ("A AND B AND C" OR ((A OR "A AND B") AND (B OR "A AND B" OR "B AND C") AND (C OR "B AND C"))))',
      '(NOT (A AND B AND C))',
      '(NOT "A AND B AND C")',
    ],
    [
      '(-a and b and c)',
      '(-("A AND B AND C" OR ((A OR "A AND B") AND (B OR "A AND B" OR "B AND C") AND (C OR "B AND C"))))',
      '(-(A AND B AND C))',
      '(-"A AND B AND C")',
    ],
    [
      '(a and b and c or d and e)',
      '(("A AND B AND C" OR ((A OR "A AND B") AND (B OR "A AND B" OR "B AND C") AND (C OR "B AND C"))) OR ("D AND E" OR (D AND E)))',
      '((A AND B AND C) OR (D AND E))',
      '("A AND B AND C" OR "D AND E")',
    ],
  ])('finds a stored name inside a list of three or more: G:%s (#188)', (typed, ...groups) => {
    const [group, values, name] = groups.map((written) => `${G}:${written}`);
    const { andOnly, both, namesOnly, notice } = read('drug/event', `${G}:${typed}`);
    expect([both, andOnly, namesOnly]).toEqual([group, values, name]);
    expect(notice).toBe(
      `Read \`and\` in \`${G}\` both as AND between values and as part of a name. For AND only, write \`${values}\`; for names only, \`${name}\`.`,
    );
  });

  it('leaves names joined by an uppercase AND as written (#188)', () => {
    expect(read('drug/event', `${G}:(a AND b AND c)`)).toMatchObject({
      both: `${G}:(A AND B AND C)`,
      notice: '',
    });
  });

  /** Whether the group openFDA is sent matches a record that stores `values`: one operator to a group, as it is sent. */
  const matches = (group: string, values: ReadonlySet<string>) => {
    const tokens = group.match(/"[^"]*"|[()]|[^\s()]+/g) ?? [];
    let at = 0;
    const operand = (): boolean => {
      const token = tokens[at++] as string;
      if (token !== '(') return values.has(token.replaceAll('"', ''));
      let held = operand();
      while (tokens[at] !== ')') {
        const operator = tokens[at++];
        const next = operand();
        held = operator === 'AND' ? held && next : held || next;
      }
      at += 1;
      return held;
    };
    return operand();
  };

  it('matches every way to store the names of a list, up to three in one name, and no record without one of them (#188)', () => {
    let checked = 0;
    for (let length = 2; length <= 7; length += 1) {
      const names = Array.from({ length }, (_, i) => `N${i}`);
      const search = `${G}:(${names.join(' and ').toLowerCase()})`;
      const group = sent(search, 'drug/event').slice(G.length + 1);
      // Each bit says whether a name joins the one before it.
      for (let joins = 0; joins < 2 ** (length - 1); joins += 1) {
        const stored: string[][] = [];
        names.forEach((name, i) => {
          if (i > 0 && joins & (1 << (i - 1))) stored.at(-1)?.push(name);
          else stored.push([name]);
        });
        const longest = Math.max(...stored.map((name) => name.length));
        const record = new Set(stored.map((name) => name.join(' AND ')));
        const isFound = longest <= 3 || longest === length;
        expect(matches(group, record), `${length}: ${[...record]}`).toBe(isFound);
        for (const name of record) {
          const without = new Set([...record].filter((other) => other !== name));
          expect(matches(group, without), `${length}: ${[...without]}`).toBe(false);
        }
        checked += 1;
      }
    }
    expect(checked).toBe(126);
  });

  // openFDA refuses a request past 8,177 characters, and a list it answers today has to stay answered.
  describe('a list too long to ask for each name beside its neighbours (#188)', () => {
    const encoded = (search: string) => new URLSearchParams({ '': search }).toString().length - 1;
    const listOf = (count: number, name: (i: number) => string) =>
      Array.from({ length: count }, (_, i) => name(i));
    const asTwoReadings = (names: readonly string[], values: readonly string[]) =>
      `${G}:("${names.join(' AND ')}" OR (${values.join(' AND ')}))`;

    it.each([
      ['names of one word', (i: number) => `DRUGNAME${i}`],
      // Quoted only later in the pipeline, so its quotes count too.
      ['hyphenated names', (i: number) => `DRUG-${i}`],
      ['names of several words', (i: number) => `DRUG ${i} SODIUM`],
    ])('is one name or separate values, over %s', (_what, name) => {
      let longest = 0;
      let shortest = Number.POSITIVE_INFINITY;
      for (let count = 3; count <= 60; count += 1) {
        const names = listOf(count, name);
        const search = sent(`${G}:(${names.join(' and ')})`, 'drug/event');
        const values = names.map((value) => (/[- ]/.test(value) ? `"${value}"` : value));
        if (search === asTwoReadings(names, values)) shortest = Math.min(shortest, count);
        else {
          longest = count;
          expect(encoded(search), `${count} names`).toBeLessThanOrEqual(7_000);
        }
      }
      expect(longest).toBeGreaterThan(20);
      expect(shortest).toBe(longest + 1);
    });

    it('goes out as it did where it was near the limit already', () => {
      const names = listOf(250, (i) => `DRUGNAME${i}`);
      const search = sent(`${G}:(${names.join(' and ')})`, 'drug/event');
      expect(search).toBe(asTwoReadings(names, names));
      expect(encoded(search)).toBeGreaterThan(7_000);
    });
  });

  it('names each field once, and reads every name of the search one way in each form', () => {
    expect(
      read('drug/event', `${B}:(humira and enbrel) AND ${G}:(a and b or c and d)`),
    ).toMatchObject({
      andOnly: `${B}:(HUMIRA AND ENBREL) AND ${G}:((A AND B) OR (C AND D))`,
      fields: `\`${B}\` and \`${G}\``,
      namesOnly: `${B}:"HUMIRA AND ENBREL" AND ${G}:("A AND B" OR "C AND D")`,
    });
  });

  it('leaves out of the notice a field where and is part of a name either way', () => {
    const country = 'primarysource.reportercountry.exact:(trinidad and tobago)';
    const { both, fields } = read('drug/event', `${G}:(metformin and glipizide) AND ${country}`);
    expect(both).toContain('primarysource.reportercountry.exact:("TRINIDAD AND TOBAGO")');
    expect(fields).toBe(`\`${G}\``);
  });

  it.each([
    ['a quoted value before', '("metformin" and glipizide)', '("METFORMIN" AND GLIPIZIDE)'],
    ['a quoted value after', '(metformin and "glipizide")', '(METFORMIN AND "GLIPIZIDE")'],
    ['a range', '([A TO B] and glipizide)', '([A TO B] AND GLIPIZIDE)'],
    ['a regular expression', '(/MET.*/ and glipizide)', '(/MET.*/ AND GLIPIZIDE)'],
    ['a clause of its own', '(serious:1 and metformin)', '(serious:1 AND METFORMIN)'],
    ['an existence clause', '(metformin and _exists_:serious)', '(METFORMIN AND _exists_:serious)'],
    [
      'a group',
      '(aspirin and ("metformin" OR "glipizide"))',
      '(ASPIRIN AND ("METFORMIN" OR "GLIPIZIDE"))',
    ],
    ['an excluded value', '(metformin and -glipizide)', '(METFORMIN AND -GLIPIZIDE)'],
    ['a not', '(metformin and not glipizide)', '(METFORMIN AND NOT GLIPIZIDE)'],
    ['an uppercase AND', '(metformin AND glipizide)', '(METFORMIN AND GLIPIZIDE)'],
    ['the one name', '"metformin and glipizide"', '"METFORMIN AND GLIPIZIDE"'],
  ])('says nothing beside %s, where and has one reading: G:%s', (_name, typed, group) => {
    const { both, notice } = read('drug/event', `${G}:${typed}`);
    expect(both).toBe(`${G}:${group}`);
    expect(notice).toBe('');
  });

  /*
   * Operators the caller mixed, and words the group splits, keep their own notice,
   * whose forms hold the name both ways.
   */
  it.each([
    [
      '(metformin and glipizide or aspirin AND caffeine)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) OR ASPIRIN AND CAFFEINE)',
      '("METFORMIN AND GLIPIZIDE" OR ASPIRIN AND CAFFEINE)',
      'AND and OR have no precedence: here `ASPIRIN` and `CAFFEINE` are required, and `("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE))` is ignored. ',
    ],
    [
      '(oxycodone hydrochloride and acetaminophen or aspirin tablets)',
      '(("OXYCODONE HYDROCHLORIDE AND ACETAMINOPHEN" OR ("OXYCODONE HYDROCHLORIDE" AND ACETAMINOPHEN)) OR ASPIRIN TABLETS)',
      '("OXYCODONE HYDROCHLORIDE AND ACETAMINOPHEN" OR "ASPIRIN TABLETS")',
      'The search splits `ASPIRIN TABLETS` into separate values beside an operator ',
    ],
  ])('stands before the notice on the rest of the group: G:%s', (typed, group, names, other) => {
    const { search, searchNotice = '' } = prepareSearch('drug/event', `${G}:${typed}`, ctx);
    expect(search).toBe(`${G}:${group}`);
    const [own = '', , , namesOnly] = BOTH_READINGS.exec(searchNotice) ?? [];
    expect(namesOnly).toBe(`${G}:${names}`);
    const rest = searchNotice.slice(own.length + 1);
    expect(rest.slice(0, other.length)).toBe(other);
    // Sent again, the search says only the rest, and each form offered there says nothing.
    expect(prepareSearch('drug/event', search, ctx)).toEqual({ search, searchNotice: rest });
    const forms = [...rest.matchAll(/`(patient\.[^`]+:[^`]+)`/g)].map(([, form]) => form as string);
    expect(forms.length).toBeGreaterThan(0);
    for (const form of forms) {
      expect(prepareSearch('drug/event', form, ctx)).toEqual({ search: form });
    }
  });

  // In URL form, with the `+` on both sides of the word or on one.
  it.each([
    [`${G}:(metformin+and+glipizide)`, `${G}:(metformin and glipizide)`],
    [`${G}:metformin+and+glipizide`, `${G}:(metformin and glipizide)`],
    [`${G}:(metformin+and glipizide)`, `${G}:(metformin and glipizide)`],
    [`${G}:(metformin and+glipizide)`, `${G}:(metformin and glipizide)`],
    [
      `${G}:(oxycodone+hydrochloride+and+acetaminophen)`,
      `${G}:(oxycodone hydrochloride and acetaminophen)`,
    ],
    [`${G}:(acetaminophen,+aspirin,+and+caffeine)`, `${G}:(acetaminophen, aspirin, and caffeine)`],
    [`${G}:(metformin+hydro*+and+glipizide)`, `${G}:(metformin hydro* and glipizide)`],
    [`${G}:(metformin+and+glipizide+and+aspirin)`, `${G}:(metformin and glipizide and aspirin)`],
    [`${G}:(metformin+and+glipizide+or+aspirin)`, `${G}:(metformin and glipizide or aspirin)`],
    [`${G}:metformin+and+glipizide+or+aspirin`, `${G}:(metformin and glipizide or aspirin)`],
    [`${G}:(aspirin or metformin+and+glipizide)`, `${G}:(aspirin or metformin and glipizide)`],
    [`${G}:(aspirin+or+metformin+and+glipizide)`, `${G}:(aspirin or metformin and glipizide)`],
    [
      `${G}:("aspirin"+and+metformin+and+glipizide)`,
      `${G}:("aspirin" and metformin and glipizide)`,
    ],
    [`${G}:(metformin+and+glipizide+and+-aspirin)`, `${G}:(metformin and glipizide and -aspirin)`],
    [`${G}:(aspirin+or+-metformin+and+glipizide)`, `${G}:(aspirin or -metformin and glipizide)`],
    [`${G}:(-metformin+and+glipizide)`, `${G}:(-metformin and glipizide)`],
    [
      `${G}:(aspirin AND NOT metformin+and+glipizide)`,
      `${G}:(aspirin AND NOT metformin and glipizide)`,
    ],
    [
      `${G}:(aspirin+and+not+metformin+and+glipizide)`,
      `${G}:(aspirin and not metformin and glipizide)`,
    ],
    [`${G}:(metformin+and+-glipizide)`, `${G}:(metformin and -glipizide)`],
    [`${G}:(metformin+and+not+glipizide)`, `${G}:(metformin and not glipizide)`],
    [`${G}:(not+metformin+and+glipizide)`, `${G}:(not metformin and glipizide)`],
    [`${G}:(a/b+and+c-d)`, `${G}:(a/b and c-d)`],
    [`${G}:(a+and+b+or+c+and+d)+and+serious:1`, `${G}:(a and b or c and d) and serious:1`],
    [`NOT ${G}:metformin+and+glipizide`, `NOT ${G}:(metformin and glipizide)`],
  ])('reads %s as %s, notice included', (plus, spaced) => {
    expect(prepareSearch('drug/event', plus, ctx)).toEqual(
      prepareSearch('drug/event', spaced, ctx),
    );
  });

  // A `+` also shows where a name ends, which spaces do not.
  it.each([
    [
      '(aspirin metformin+and+glipizide)',
      '(ASPIRIN ("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)))',
    ],
    [
      '(metformin+and+glipizide+and aspirin)',
      '(("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND ASPIRIN)',
    ],
    [
      '(-metformin+and+glipizide "aspirin")',
      '(-("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) "ASPIRIN")',
    ],
    [
      'metformin+and+glipizide+and serious:1',
      '("METFORMIN AND GLIPIZIDE" OR (METFORMIN AND GLIPIZIDE)) AND serious:1',
    ],
    // A slash that joins no hyphenated or slashed term is escaped, or it would open a regular expression.
    ['(a_b/c+and+d)', '(A_B\\/C\\ AND\\ D OR (A_B\\/C AND D))'],
    ['(a.b/c+and+d)', '("A.B/C AND D" OR ("A.B/C" AND D))'],
    ['(a/b*+and+d)', '(A\\/B*\\ AND\\ D OR (A\\/B* AND D))'],
  ])('keeps the name a + marks: G:%s is sent as G:%s', (typed, group) => {
    expect(read('drug/event', `${G}:${typed}`).both).toBe(`${G}:${group}`);
  });

  it.each([
    // Searched by word: 27,359. Letter case left open: the word stays, with its own notice.
    [
      'drug/event',
      'patient.drug.openfda.generic_name:(metformin and glipizide)',
      '(metformin AND glipizide)',
    ],
    ['drug/ndc', 'generic_name.exact:(metformin and glipizide)', '(metformin and glipizide)'],
    // A few brands are stored in mixed case, so one typed that way goes as typed.
    ['drug/drugsfda', 'products.brand_name.exact:(Tylenol and Codeine)', '(Tylenol and Codeine)'],
    ['drug/drugsfda', 'products.brand_name.exact:(tylenol and codeine)', '("TYLENOL AND CODEINE")'],
  ])('leaves other fields as they were: %s %s', (endpoint, search, group) => {
    const once = sent(search, endpoint);
    expect(once).toBe(`${search.slice(0, search.indexOf('('))}${group}`);
    expect(prepareSearch(endpoint, search, ctx).searchNotice ?? '').not.toContain('Read `and`');
  });
});

/*
 * #168 — in URL form a `+` is a space. Between two plain words it can also be
 * text, so the endpoint-blind separator step keeps it; on a field matched only as
 * stored, a lowercase `or` between two `+` joins two values of that field.
 */
describe('a + beside and, or, not, or to on a field matched only as stored (#168)', () => {
  it.each([
    // 0 as `(DXN+OR+MNH)`, 1,537 as sent now.
    ['device/510k', 'product_code:(dxn+or+mnh)', 'product_code:(DXN OR MNH)'],
    ['device/510k', 'product_code:(dxn+Or+mnh)', 'product_code:(DXN OR MNH)'],
    // 0 before, 259 now; then 0 before, 1,173 now.
    ['drug/drugsfda', 'sponsor_name:(pfizer+or+merck)', 'sponsor_name:(PFIZER OR MERCK)'],
    ['drug/shortages', 'status:(current+or+resolved)', 'status:(Current OR Resolved)'],
    ['device/510k', 'product_code:(dxn+and+mnh)', 'product_code:(DXN AND MNH)'],
    ['device/510k', 'product_code:(dxn+or+mnh+or+lzg)', 'product_code:(DXN OR MNH OR LZG)'],
    ['device/510k', 'product_code:(dxn+or+not+mnh)', 'product_code:(DXN OR NOT MNH)'],
    ['device/510k', 'product_code:(dxn+and+not+mnh)', 'product_code:(DXN AND NOT MNH)'],
    // A space on one side of the word, where the other `+` reads as Lucene's required operator.
    ['device/510k', 'product_code:(dxn+or mnh)', 'product_code:(DXN OR MNH)'],
    ['device/510k', 'product_code:(dxn +or mnh)', 'product_code:(DXN  OR MNH)'],
    ['device/510k', 'product_code:(dxn +or+mnh)', 'product_code:(DXN  OR MNH)'],
    ['device/510k', 'product_code:(dxn or not+mnh)', 'product_code:(DXN OR NOT MNH)'],
    // `not` is a stored product code, and Oregon is `OR`.
    ['device/510k', 'product_code:(not+or+dxn)', 'product_code:("NOT" OR DXN)'],
    ['device/510k', 'product_code:(dxn+or+or)', 'product_code:(DXN OR "OR")'],
    ['device/510k', 'product_code:((dxn+or+mnh)+and+lzg)', 'product_code:((DXN OR MNH) AND LZG)'],
    [
      'device/510k',
      'applicant:"abbott"+and+product_code:(dxn+or+mnh)',
      'applicant:"abbott" AND product_code:(DXN OR MNH)',
    ],
    // The `/` of a value opens no regular expression.
    [
      'drug/shortages',
      'therapeutic_category:(Analgesia/Addiction+or+Oncology)',
      'therapeutic_category:("Analgesia/Addiction" OR Oncology)',
    ],
    [
      'device/pma',
      'pma_number:(p980040/s001+or+p970004/s002)',
      'pma_number:("P980040/S001" OR "P970004/S002")',
    ],
    // A `+` that ends a word belongs to it.
    ['device/covid19serology', 'group:(hiv++or+negative)', 'group:(HIV+ OR Negative)'],
    // A field that stores nearly every value in uppercase takes both forms of `or`.
    [
      'drug/drugsfda',
      'products.brand_name.exact:(lipitor+or+crestor)',
      'products.brand_name.exact:(LIPITOR OR CRESTOR)',
    ],
    ['drug/drugsfda', 'sponsor_name:(PFIZER+or+MERCK)', 'sponsor_name:(PFIZER OR MERCK)'],
  ])('%s sends %s as %s', (endpoint, search, expected) => {
    expect(sent(search, endpoint)).toBe(expected);
  });

  it.each([
    // 22 records; as loose words openFDA answers 1.
    [
      'drug/drugsfda',
      'sponsor_name:(vistapharm+llc+or+esperion+theraps+inc)',
      'sponsor_name:("VISTAPHARM LLC" OR "ESPERION THERAPS INC")',
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(novo+nordisk+inc+or+pfizer)',
      'sponsor_name:("NOVO NORDISK INC" OR PFIZER)',
    ],
    // 171,104 reports; as loose words 70,764.
    [
      'drug/event',
      'patient.drug.openfda.generic_name.exact:(fluconazole+or+levothyroxine+sodium+anhydrous)',
      'patient.drug.openfda.generic_name.exact:(FLUCONAZOLE OR "LEVOTHYROXINE SODIUM ANHYDROUS")',
    ],
    [
      'drug/orangebook',
      'products.route.exact:(urethral+or+topical,+vaginal)',
      'products.route.exact:(URETHRAL OR "TOPICAL, VAGINAL")',
    ],
    [
      'drug/shortages',
      'status:(current+or+to+be+discontinued)',
      'status:(Current OR "To Be Discontinued")',
    ],
    ['drug/drugsfda', 'sponsor_name:(back+to+basics)', 'sponsor_name:("BACK TO BASICS")'],
    // The one stored value that opens with `not`.
    [
      'device/event',
      'patient.sequence_number_outcome:(death+or+not+applicable)',
      'patient.sequence_number_outcome:(Death OR "Not Applicable")',
    ],
    [
      'other/nsde',
      'dosage_form:(tablet+or+not+applicable)',
      'dosage_form:(TABLET OR "NOT APPLICABLE")',
    ],
    // A phrase would read the `*` as text.
    [
      'drug/orangebook',
      'products.application_name.exact:(novo+nord*+or+pfizer)',
      'products.application_name.exact:(NOVO\\ NORD* OR PFIZER)',
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(NOVO+NORD*+or+PFIZER)',
      'sponsor_name:(NOVO\\ NORD* OR PFIZER)',
    ],
    [
      'drug/orangebook',
      'products.application_name.exact:(smith/kline+beech*+or+pfizer)',
      'products.application_name.exact:(SMITH\\/KLINE\\ BEECH* OR PFIZER)',
    ],
    ['device/510k', 'product_code:(dxn+or+-mnh+lzg)', 'product_code:(DXN OR -"MNH LZG")'],
  ])('sends the words of one value as that value: %s %s', (endpoint, search, expected) => {
    expect(sent(search, endpoint)).toBe(expected);
  });

  it.each([
    // 44, 23, and 30 records, where the two names apart match none, none, and 174.
    ['drug/drugsfda', 'sponsor_name:(smith+and+nephew)', 'sponsor_name:("SMITH AND NEPHEW")'],
    [
      'drug/drugsfda',
      'openfda.generic_name.exact:(carbidopa+and+levodopa)',
      'openfda.generic_name.exact:("CARBIDOPA AND LEVODOPA")',
    ],
    [
      'drug/orangebook',
      'products.brand_name.exact:(telmisartan+and+hydrochlorothiazide)',
      'products.brand_name.exact:("TELMISARTAN AND HYDROCHLOROTHIAZIDE")',
    ],
    [
      'drug/orangebook',
      'products.brand_name.exact:(TELMISARTAN+and+HYDROCHLOROTHIAZIDE)',
      'products.brand_name.exact:("TELMISARTAN AND HYDROCHLOROTHIAZIDE")',
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(eli+lilly+and+co+or+pfizer)',
      'sponsor_name:("ELI LILLY AND CO" OR PFIZER)',
    ],
    [
      'drug/drugsfda',
      'sponsor_name:(smith+and+nephew+and+not+pfizer)',
      'sponsor_name:("SMITH AND NEPHEW" AND NOT PFIZER)',
    ],
  ])('reads and as text where a stored value holds it: %s %s', (endpoint, search, expected) => {
    expect(sent(search, endpoint)).toBe(expected);
  });

  it.each([
    [
      'drug/drugsfda',
      'openfda.route.exact:(oral+and+topical)',
      'openfda.route.exact:(ORAL AND TOPICAL)',
    ],
    [
      'drug/orangebook',
      'products.route.exact:(oral+and+topical,+vaginal)',
      'products.route.exact:(ORAL AND "TOPICAL, VAGINAL")',
    ],
  ])(
    'reads and as an operator where no stored value holds it: %s %s',
    (endpoint, search, expected) => {
      expect(sent(search, endpoint)).toBe(expected);
    },
  );

  it.each([
    ['device/510k', 'product_code:dxn+or+mnh', 'product_code:(DXN OR MNH)'],
    ['device/510k', '-product_code:dxn+or+mnh', '-product_code:(DXN OR MNH)'],
    [
      'device/510k',
      'product_code:dxn+or+mnh AND device_name:pump',
      'product_code:(DXN OR MNH) AND device_name:pump',
    ],
    ['drug/drugsfda', 'sponsor_name:eli+lilly+and+co', 'sponsor_name:"ELI LILLY AND CO"'],
    ['drug/shortages', 'status:to+be+discontinued', 'status:"To Be Discontinued"'],
    [
      'drug/event',
      'primarysource.reportercountry.exact:antigua+and+barbuda',
      'primarysource.reportercountry.exact:"ANTIGUA AND BARBUDA"',
    ],
    [
      'drug/drugsfda',
      'openfda.route.exact:intra-articular+or+rectal',
      'openfda.route.exact:("INTRA-ARTICULAR" OR RECTAL)',
    ],
    ['drug/drugsfda', 'sponsor_name:NOVO+NORD*+to+X', 'sponsor_name:NOVO\\ NORD*\\ TO\\ X'],
    // The word joins two clauses, not two values.
    [
      'device/510k',
      'product_code:dxn+or+decision_date:20240101',
      'product_code:DXN OR decision_date:20240101',
    ],
  ])('keeps every value of a clause with its field: %s %s', (endpoint, search, expected) => {
    const prepared = prepareSearch(endpoint, search, ctx);
    expect(prepared.search).toBe(expected);
    expect(prepared.searchNotice).toBeUndefined();
  });

  /*
   * openFDA gives `AND` and `OR` no precedence, so `(LZG OR DXN AND MNH)` requires DXN and
   * MNH and ignores LZG: 0 records, where the 85 of LZG are the answer.
   */
  it.each([
    ['device/510k', 'product_code:(lzg or dxn+and+mnh)', 'product_code:(LZG OR (DXN AND MNH))'],
    ['device/510k', 'product_code:(lzg+OR+dxn+and+mnh)', 'product_code:(LZG OR (DXN AND MNH))'],
    ['device/510k', 'product_code:(dxn+and+mnh lzg)', 'product_code:((DXN AND MNH) LZG)'],
    [
      'drug/drugsfda',
      'sponsor_name:(pfizer or merck+and+not+novartis)',
      'sponsor_name:(PFIZER OR (MERCK AND NOT NOVARTIS))',
    ],
  ])(
    'keeps values joined by and as one operand beside another: %s %s',
    (endpoint, search, expected) => {
      const prepared = prepareSearch(endpoint, search, ctx);
      expect(prepared.search).toBe(expected);
      expect(prepared.searchNotice).toBeUndefined();
      expect(sent(expected, endpoint)).toBe(expected);
    },
  );

  // Each has a second reading, so it goes as openFDA reads the form typed with spaces.
  it.each([
    ['product_code:(lzg AND dxn+or+mnh)', 'product_code:(LZG AND DXN OR MNH)'],
    ['product_code:(lzg AND NOT dxn+and+mnh)', 'product_code:(LZG AND NOT DXN AND MNH)'],
  ])('adds no group where the operators can be read two ways: %s', (search, expected) => {
    expect(sent(search, 'device/510k')).toBe(expected);
  });

  it('reads an operator word at the end of a term as the form typed with spaces', () => {
    for (const [plus, spaced] of [
      ['product_code:dxn+or mnh', 'product_code:dxn or mnh'],
      ['product_code:(dxn+and mnh)', 'product_code:(dxn and mnh)'],
    ] as const) {
      expect(prepareSearch('device/510k', plus, ctx), plus).toEqual(
        prepareSearch('device/510k', spaced, ctx),
      );
    }
  });

  /*
   * `(NOT PFIZER OR MERCK)` is every sponsor but Pfizer to openFDA, and `("NOT" PFIZER)`
   * is Pfizer alone. Neither may stand in for what the caller typed.
   */
  it.each([
    ['sponsor_name:(not+pfizer)', 'sponsor_name:("NOT PFIZER")'],
    ['sponsor_name:not+pfizer', 'sponsor_name:"NOT PFIZER"'],
    ['sponsor_name:(not+pfizer+or+merck)', 'sponsor_name:("NOT PFIZER OR MERCK")'],
  ])('sends a term that opens with not as one value: %s', (search, expected) => {
    expect(sent(search, 'drug/drugsfda')).toBe(expected);
  });

  it.each([
    ['a field searched by word', 'food/enforcement', 'product_description:(salt+and+vinegar)'],
    [
      'a field that stores values in any case',
      'other/nsde',
      'proprietary_name:(oxycodone+and+acetaminophen)',
    ],
    ['a .exact form stored in any case', 'device/510k', 'applicant.exact:(smith+and+nephew)'],
    [
      'a mixed-case value where some are stored so',
      'drug/drugsfda',
      'products.brand_name.exact:(Tylenol+and+Codeine)',
    ],
    ['a value whose letter case is open', 'drug/drugsfda', 'sponsor_name:(Pfizer+or+merck)'],
    ['a wildcard whose letter case is open', 'drug/drugsfda', 'sponsor_name:(pfizer+or+merc*)'],
    ['an uncataloged path', 'device/510k', 'unknown_code:(dxn+or+mnh)'],
    ['a quoted phrase', 'device/510k', 'product_code:"DXN+OR+MNH"'],
    ['an escaped plus', 'device/510k', 'product_code:(DXN\\+OR\\+MNH)'],
    ['a regular expression', 'device/510k', 'product_code:/D+or+M/'],
    ['a range', 'drug/drugsfda', 'application_number:[a+or+b TO c]'],
    ['a word that only starts with one', 'drug/drugsfda', 'sponsor_name:(NOVO+ORION)'],
    ['a value that ends in a plus', 'device/covid19serology', 'group:(HIV+)'],
    ['a value with no such word', 'drug/drugsfda', 'sponsor_name:(NOVO+NORDISK)'],
  ])('leaves %s as written: %s %s', (_name, endpoint, search) => {
    expect(sent(search, endpoint)).toBe(search);
  });

  // The separator step already reads a `+` beside an uppercase operator as a space.
  it.each([
    ['product_code:DXN+AND+medtronic', 'product_code:DXN AND medtronic'],
    ['product_code:(DXN+OR+MNH)', 'product_code:(DXN OR MNH)'],
  ])('leaves uppercase operators to the separator step: %s', (search, expected) => {
    expect(sent(search, 'device/510k')).toBe(expected);
  });

  it('joins two values on every cataloged field that settles its letter case', () => {
    let ruled = 0;
    let kept = 0;
    for (const endpoint of getCatalogedEndpoints()) {
      for (const field of (getFieldGroups(endpoint) ?? []).flatMap((group) => group.fields)) {
        for (const form of [field.path, `${field.path}.exact`]) {
          const entry = caseSensitiveField(endpoint, form);
          // A `+` before `(` is literal, so a value holding one is no plain word.
          const values = entry?.storedValues?.filter((value) => !value.includes('(')) ?? [];
          if (entry?.storedValues && values.length === 0) continue;
          const [a = 'a1 b2', b = entry?.storedValues ? a : 'c3'] = values;
          const plus = `${form}:(${`${a} or ${b}`.toLowerCase().replaceAll(' ', '+')})`;
          if (!entry || (!entry.storedCase && !entry.storedValues)) {
            kept += 1;
            expect(sent(plus, endpoint)).toBe(plus);
            continue;
          }
          ruled += 1;
          const stored = [a, b].map((value) => {
            const cased = entry.storedValues
              ? value
              : entry.storedCase === 'lower'
                ? value
                : value.toUpperCase();
            return /[\s/-]/.test(cased) ? `"${cased}"` : cased;
          });
          expect(sent(plus, endpoint)).toBe(`${form}:(${stored.join(' OR ')})`);
        }
      }
    }
    expect(ruled).toBeGreaterThan(100);
    expect(kept).toBeGreaterThan(200);
  });

  /** Every sequence of `length` tokens, joined by `+`. */
  const sequences = (tokens: string[], length: number): string[][] =>
    length === 0
      ? [[]]
      : sequences(tokens, length - 1).flatMap((head) => tokens.map((token) => [...head, token]));
  const operatorWords = ['and', 'or', 'not', 'to', 'dxn', 'MNH*', '"lzg"'];
  const plusSequences = [
    ...sequences(operatorWords, 4),
    ...sequences([...operatorWords, 'OR', 'a/b', 'a-b', '\\+', 'hiv+'], 3),
    // Two slashes with a wildcard between their words are a regular expression.
  ].filter((parts) => !parts.includes('MNH*') || parts.filter((part) => part === 'a/b').length < 2);

  // Synchronous throughout: a time limit could not stop it and would only measure how busy the machine is.
  it.each([
    ['device/510k', 'product_code'],
    ['drug/drugsfda', 'sponsor_name'],
    ['drug/orangebook', 'products.brand_name.exact'],
    ['drug/shortages', 'status'],
    ['food/event', 'reactions.exact'],
  ])('settles in one pass over tokens joined by +: %s %s', { timeout: 0 }, (endpoint, path) => {
    const moved: string[] = [];
    let ran = 0;
    for (const parts of plusSequences) {
      for (const search of [`${path}:(${parts.join('+')})`, `${path}:${parts.join('+')}`]) {
        let once: string;
        try {
          once = prepareSearch(endpoint, search, ctx).search;
        } catch {
          continue;
        }
        ran += 1;
        const twice = prepareSearch(endpoint, once, ctx).search;
        if (twice !== once) moved.push(`${search} → ${once} → ${twice}`);
      }
    }
    expect(moved).toEqual([]);
    expect(ran).toBeGreaterThan(plusSequences.length);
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

  // The slash of a term beside `+or+` hides the range until the `+` is read as a space. HTTP 500 → 24.
  it('is capitalized after a term whose + hid it', () => {
    const search = "product_code:dxn+or+mnh/x AND decision_date:['20200101' to 20201231]";
    const ctx = createMockContext({ errors: [malformedSearchError] });
    expect(prepareSearch('device/510k', search, ctx)).toEqual({
      search: 'product_code:(DXN OR "MNH/X") AND decision_date:["20200101" TO 20201231]',
      searchNotice: 'Read single quotes as double quotes: `"20200101"`.',
    });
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
    // The space before `'y'` is escaped there too, after a quote that closed nothing.
    "f:'x' z\\ 'y'",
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
      'reason_for_recall holds "...", a value with no letter or digit. This field is searched by word, so the value matches nothing, and the search can run without the clause. To fix it, remove the clause, search for a word, or write reason_for_recall:* for any value.',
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
  const STORES_AND_TOKENS = [
    'and',
    'or',
    'not',
    'AND',
    'OR',
    'smith',
    'bristol-myers',
    'sponsor_name:(',
    ')',
    '"pfizer"',
  ];
  /** `reactions.exact` on food/event joins its values at `and` (#178). */
  const JOINED_TOKENS = [
    'and',
    'not',
    'AND',
    'or',
    '-pain',
    'nausea',
    'vomit*',
    'non-cardiac',
    '"chills"',
    'reactions.exact:(',
    '(',
    ')',
  ];
  /** A field matched by its whole value whose letter case is open, so an operator word can stay a word (#187). */
  const OPEN_CASE_TOKENS = [
    'and',
    'or',
    'not',
    'AND',
    '-pain',
    'cream',
    'Anti-Itch',
    'a/b',
    'oint*',
    '"x"',
    'proprietary_name:(',
    ')',
  ];
  const STORED_VALUES_TOKENS = [
    'to',
    'be',
    'discontinued',
    'or',
    'not',
    'OR',
    'current',
    'status:(',
    ')',
  ];

  // Synchronous throughout: a time limit could not stop it and would only measure how busy the machine is.
  it.each([
    ['drug/event', TOKENS],
    ['device/510k', CASED_TOKENS],
    ['drug/drugsfda', STORES_AND_TOKENS],
    ['drug/shortages', STORED_VALUES_TOKENS],
    ['food/event', JOINED_TOKENS],
    ['other/nsde', OPEN_CASE_TOKENS],
  ])('over every sequence of four boundary tokens on %s', { timeout: 0 }, (endpoint, tokens) => {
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

  /*
   * The same for the two queries a notice on `and` offers (#178), over every sequence of
   * five tokens inside one group: each goes out unchanged, and neither they nor the query
   * as sent are read two ways again.
   */
  it('over both one-reading queries of every group of five tokens on food/event', {
    timeout: 0,
  }, () => {
    const tokens = ['and', 'not', 'or', '-pain', 'nausea', 'vomit*', 'non-cardiac'];
    const say = (search: string) => {
      try {
        return prepareSearch('food/event', search, ctx);
      } catch {
        return;
      }
    };
    const failed: string[] = [];
    let offered = 0;
    for (let n = 0; n < tokens.length ** 5; n += 1) {
      const parts: string[] = [];
      for (let i = 0, rest = n; i < 5; i += 1, rest = Math.floor(rest / tokens.length)) {
        parts.push(tokens[rest % tokens.length] as string);
      }
      if (!parts.includes('and')) continue;
      const search = `reactions.exact:(${parts.join(' ')})`;
      const once = say(search);
      const forms = BOTH_READINGS.exec(once?.searchNotice ?? '')?.slice(2);
      if (!once || !forms) continue;
      offered += 1;
      for (const query of [once.search, ...forms]) {
        const again = say(query);
        if (again?.search !== query || again.searchNotice?.includes('Read `and`')) {
          failed.push(`${search} → ${query} → ${again?.search}`);
        }
      }
      if (new Set([once.search, ...forms]).size < 3) failed.push(`${search} offers what it sends`);
    }
    expect(failed).toEqual([]);
    expect(offered).toBeGreaterThan(2_000);
  });

  /*
   * Where `and` is all there is to read, the query as sent and the two offered bring no
   * notice of any kind the second time.
   */
  it.each([
    [['nausea', 'vomit*', 'non-cardiac', 'abdominal pain', 'pain, severe']],
    [['nausea', 'vomit*', 'non-cardiac', '"chills"', 'NOT rash', '-pain']],
  ])('with nothing left to say, over up to four of %j joined by and', { timeout: 0 }, (values) => {
    const failed: string[] = [];
    let offered = 0;
    let groups = values;
    for (let length = 2; length <= 4; length += 1) {
      groups = groups.flatMap((group) => values.map((value) => `${group} and ${value}`));
      for (const group of groups) {
        const once = prepareSearch('food/event', `reactions.exact:(${group})`, ctx);
        const forms = BOTH_READINGS.exec(once.searchNotice ?? '')?.slice(2);
        if (!forms) continue;
        offered += 1;
        for (const query of [once.search, ...forms]) {
          const again = prepareSearch('food/event', query, ctx);
          if (again.search !== query || again.searchNotice !== undefined) {
            failed.push(`${group} → ${query} → ${again.search} ${again.searchNotice}`);
          }
        }
      }
    }
    expect(failed).toEqual([]);
    expect(offered).toBeGreaterThan(700);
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
    ['one long run of backslashes before a quote', (n) => `${'\\\\'.repeat(n / 2 - 2)} 'a'`],
    ['backslashes before each quote', (n) => "\\\\'a ".repeat(n / 5)],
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
    // Line-break shapes.
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ];

  /** #172 whole-value / `storesAnd` group shapes, run on `drug/drugsfda` where `sponsor_name` is cataloged. */
  const wholeValueShapes: [string, (n: number) => string][] = [
    ['whole-value runs beside OR', (n) => `sponsor_name:(${'a b OR '.repeat(n / 7)}c)`],
    ['whole-value runs beside AND', (n) => `sponsor_name:(${'a b AND '.repeat(n / 8)}c)`],
    ['whole-value mixed AND/OR', (n) => `sponsor_name:(${'a AND '.repeat(n / 6)}b OR c)`],
  ];

  /** The `+` step reads a term only on a field matched as stored, which `product_code` on 510(k) is. */
  const plusShapes: [string, (n: number) => string][] = [
    ['one term of operator words', (n) => `product_code:${'a+or+'.repeat(n / 5)}b`],
    ['one term of nothing but operator words', (n) => `product_code:(${'or+'.repeat(n / 3)}a)`],
    ['many short terms', (n) => 'product_code:a+or+b '.repeat(n / 20)],
    ['a run of + before the word', (n) => `product_code:(a${'+'.repeat(n)}or+b)`],
    ['escaped + throughout', (n) => `product_code:(${'\\+'.repeat(n / 2)}+or+b)`],
    ['one long word', (n) => `product_code:(${'a'.repeat(n)}+or+b)`],
    ['slashes inside words', (n) => `product_code:(${'a/'.repeat(n / 2)}b+or+c)`],
    ['slashes that open nothing', (n) => `product_code:(a+or+b ${'/ '.repeat(n / 2)})`],
    ['nested groups', (n) => `product_code:${'(a+or+'.repeat(n / 6)}b${')'.repeat(n / 6)}`],
    ['one long line ending in a break', (n) => `product_code:(${'a+or+'.repeat(n / 5)}b)\ny`],
    ['breaks throughout', (n) => `product_code:(${'a+or\r\n'.repeat(n / 6)}b)`],
  ];

  it.each(wholeValueShapes)('prepareSearch on drug/drugsfda stays linear on %s', (_name, build) => {
    const run = (search: string) => prepareSearch('drug/drugsfda', search, ctx);
    const small = build(SIZES[0]!);
    expect(run(small).searchNotice).toBeDefined();
    for (const size of SIZES.slice(1)) {
      const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
      expect(tSize / t5k, `${size} characters`).toBeLessThan((4 * size) / SIZES[0]!);
    }
  });

  /** #178 names joined by `and`, on `food/event` where `reactions.exact` lists several. */
  const joinedShapes: [string, (n: number) => string][] = [
    ['one group of names', (n) => `reactions.exact:(${'a and '.repeat(n / 6)}b)`],
    ['names of several words', (n) => `reactions.exact:(${'a b and '.repeat(n / 8)}c)`],
    ['one long name', (n) => `reactions.exact:(${'a '.repeat(n / 2)}and b)`],
    ['one long word', (n) => `reactions.exact:(${'a'.repeat(n)} and b)`],
    ['a wildcard in each name', (n) => `reactions.exact:(${'a b* and '.repeat(n / 9)}c)`],
    ['hyphenated names', (n) => `reactions.exact:(${'a-b c and '.repeat(n / 10)}d)`],
    [
      'one hyphenated chain ending in a wildcard',
      (n) => `reactions.exact:(not ${'a-'.repeat(n / 2)}a* and b)`,
    ],
    [
      'not before each hyphenated name',
      (n) => `reactions.exact:(${'a and not b-c and '.repeat(n / 18)}c and d)`,
    ],
    ['nothing but and', (n) => `reactions.exact:(${'and '.repeat(n / 4)})`],
    ['many short groups', (n) => 'reactions.exact:(a and b) '.repeat(n / 26)],
    [
      'many names in one group',
      (n) => `reactions.exact:(${'nausea and pain or '.repeat(n / 19)}rash)`,
    ],
    [
      'the shape sent, beside a name',
      (n) => `reactions.exact:(${'("A AND B" OR (A AND B)) OR '.repeat(n / 28)}c and d)`,
    ],
    [
      'names in nested groups',
      (n) => `reactions.exact:${'(a b and c d and e f and '.repeat(n / 26)}g${')'.repeat(n / 26)}`,
    ],
    ['names in URL form', (n) => `reactions.exact:(${'a+b+and+'.repeat(n / 8)}c)`],
    ['many terms in URL form', (n) => 'reactions.exact:a+and+b '.repeat(n / 24)],
    ['slashes in URL form', (n) => `reactions.exact:(${'a/'.repeat(n / 2)}b*+and+c)`],
    ['one long line ending in a break', (n) => `reactions.exact:(${'a and '.repeat(n / 6)}b)\ny`],
    ['breaks throughout', (n) => `reactions.exact:(${'a and\r\n'.repeat(n / 7)}b)`],
  ];

  it.each(joinedShapes)('prepareSearch on food/event stays linear on %s', (_name, build) => {
    const run = (search: string) => prepareSearch('food/event', search, ctx);
    const small = build(SIZES[0]!);
    expect(run(small).searchNotice).toContain('Read `and` in `reactions.exact`');
    for (const size of SIZES.slice(1)) {
      const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
      expect(tSize / t5k, `${size} characters`).toBeLessThan((4 * size) / SIZES[0]!);
    }
  });

  /** #187 hyphenated and slashed words in values of several words, on fields matched by their whole value. */
  const hyphenatedShapes: [string, string, (n: number) => string][] = [
    ['one long value', 'food/event', (n) => `reactions.exact:(${'a-b c '.repeat(n / 6)}d)`],
    ['values beside OR', 'food/event', (n) => `reactions.exact:(${'a-b c OR '.repeat(n / 9)}d)`],
    ['many short groups', 'food/event', (n) => 'reactions.exact:(a-b c) '.repeat(n / 24)],
    [
      'values in nested groups',
      'food/event',
      (n) => `reactions.exact:${'(a-b c OR '.repeat(n / 11)}d${')'.repeat(n / 11)}`,
    ],
    [
      'one hyphenated chain ending in a wildcard',
      'food/event',
      (n) => `reactions.exact:(a-b c ${'a-'.repeat(n / 2)}a*)`,
    ],
    ['slashes and a *', 'food/event', (n) => `reactions.exact:(${'a/b c '.repeat(n / 6)}d*)`],
    [
      'operator words left open',
      'other/nsde',
      (n) => `proprietary_name:(a-b c OR ${'d e and '.repeat(n / 8)}f-g h)`,
    ],
    [
      'operator words between hyphenated ones',
      'other/nsde',
      (n) => `proprietary_name:(${'a-b c or '.repeat(n / 9)}d-e f)`,
    ],
    [
      'one long line ending in a break',
      'food/event',
      (n) => `reactions.exact:(${'a-b c '.repeat(n / 6)}d)\ny`,
    ],
    ['breaks throughout', 'food/event', (n) => `reactions.exact:(${'a-b\r\nc '.repeat(n / 7)}d)`],
  ];

  it.each(hyphenatedShapes)('a value of several words stays linear on %s', (...shape) => {
    const [, endpoint, build] = shape;
    const run = (search: string) => prepareSearch(endpoint, search, ctx);
    const small = build(SIZES[0]!);
    expect(run(small).search).toMatch(/"a-b c|a-b\\ c|a\\\/b\\ c/i);
    for (const size of SIZES.slice(1)) {
      const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
      expect(tSize / t5k, `${size} characters`).toBeLessThan((4 * size) / SIZES[0]!);
    }
  });

  it.each(plusShapes)('readOperatorPluses stays linear on %s', (_name, build) => {
    const small = build(SIZES[0]!);
    expect(readOperatorPluses('device/510k', small)).not.toBe(small);
    let ratio = 0;
    for (const size of SIZES.slice(1)) {
      const { t5k, t320k: tSize } = linearTiming(
        (search: string) => readOperatorPluses('device/510k', search),
        small,
        build(size),
      );
      expect(tSize, `${size} characters`).toBeLessThan(500_000);
      ratio = tSize / t5k;
    }
    expect(ratio).toBeLessThan(256);
  });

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
