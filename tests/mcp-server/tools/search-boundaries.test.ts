/**
 * @fileoverview Literal punctuation, clause modifiers and whole-value advice.
 * @module tests/mcp-server/tools/search-boundaries.test
 */

import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { lookupNdcTool } from '@/mcp-server/tools/definitions/lookup-ndc.tool.js';
import { occursOf, parseSearch } from '@/mcp-server/tools/search-clauses.js';
import {
  malformedSearchError,
  prepareSearch,
  wholeValueHint,
} from '@/mcp-server/tools/search-expression.js';
import { initOpenFdaService } from '@/services/openfda/openfda-service.js';
import { textOfResult } from '../../helpers/content.js';

const ctx = createMockContext({ errors: [malformedSearchError] });
const label = 'openfda.route.exact:(ORAL TOPICAL)';
const reaction = 'reactions.exact:(non-cardiac chest pain)';
const strength = 'active_ingredients.strength';

describe('spaced modifiers (#196)', () => {
  it.each(['NOT+ -', 'NOT+ +', 'NOT+ - -', '+NOT+ -', '+NOT+ +'])(
    'reads a separator before the stacked sign in %s',
    (stack) => {
      const raw = `x:a ${stack} y:b`;
      const { search, searchNotice } = prepareSearch('drug/ndc', raw, ctx);
      expect(search.endsWith(' y:b')).toBe(true);
      expect(searchNotice).toContain('one modifier');
    },
  );
  it.each([
    'NOT -',
    'NOT +',
    '- -',
    '+ +',
    '+ -',
    '- +',
    '--',
    '+-',
    '-+',
    '++',
    '+NOT+-',
    '+NOT++',
    '+AND++ -',
    '+AND+- +',
  ])('leaves stacked modifiers alone: %s', (stack) => {
    const prefix = 'recalling_firm:pfizer';
    const value = 'classification:"Class I"';
    const raw =
      prefix +
      (stack.startsWith('+NOT') || stack.startsWith('+AND') ? '' : ' ') +
      stack +
      ' ' +
      value;
    const read = prepareSearch('drug/enforcement', raw, ctx);
    expect(read.search).toBe(raw.replace('+NOT+', ' NOT ').replace('+AND+', ' AND '));
    expect(read.searchNotice).toContain('one modifier');
    expect(read.searchNotice).not.toContain('attach the sign');
  });
  it.each([
    ['- ', 'classification:"Class I"'],
    ['AND -  ', '(classification:"Class I")'],
    ['+ ', '"aspirin"'],
    ['AND + ', '/aspirin/'],
    ['- ', "'aspirin'"],
    ['+ ', 'classification:"Class I"'],
  ])('attaches %s before %s', (sign, operand) => {
    const prefix = 'recalling_firm:pfizer ';
    const read = (s: string) => prepareSearch('drug/enforcement', prefix + s + operand, ctx);
    expect(read(sign)).toEqual(read(sign.trimEnd()));
  });
  it('preserves required style across URL separators', () => {
    expect(prepareSearch('drug/ndc', '+ brand_name:x+generic_name:y', ctx).search).toBe(
      '+brand_name:x+generic_name:y',
    );
  });
  it.each([
    ['x:a+AND+- y:b', 'x:a AND -y:b'],
    ['x:a+AND++ y:b', 'x:a AND +y:b'],
    ['x:a+OR+- (y:b)', 'x:a OR -(y:b)'],
    ['x:a - y : b', 'x:a -y : b'],
    ['x:a -\t\r\n"y:z"', 'x:a -"y:z"'],
    ['x:a +\n/y:z/', 'x:a +/y:z/'],
  ])('attaches the spaced sign in %s', (raw, sent) => {
    expect(prepareSearch('drug/ndc', raw, ctx)).toEqual(prepareSearch('drug/ndc', sent, ctx));
  });
  it.each(['-', '+'])('leaves %s between words literal and explains it', (sign) => {
    const raw = `product_description:(vitamin ${sign} mineral)`;
    const { search, searchNotice } = prepareSearch('drug/enforcement', raw, ctx);
    expect(search).toBe(raw);
    expect(searchNotice).toContain(sign === '-' ? 'exclude' : 'require');
    expect(occursOf(parseSearch(raw).groups[1]!.operands).at(-1)).toBe('should');
  });
});

describe('commas after joined terms (#197)', () => {
  it.each([
    '"10 mg/1", AND "20 mg/1"',
    '10 mg/1  ,   AND    20 mg/1',
    '"10 mg/1", and 20 mg/1',
    '10 mg/1, AND "20 mg/1"',
    '10 mg/1,AND 20 mg/1',
  ])('keeps an explicit conjunction in %s', (terms) => {
    const { search } = prepareSearch('drug/ndc', `${strength}:(${terms})`, ctx);
    expect(search.replaceAll(/ +/g, ' ')).toBe(
      'active_ingredients.strength:("10 mg/1" AND "20 mg/1")',
    );
  });
  it('preserves lowercase and and literal pluses in names', () => {
    const raw = 'brand_name.exact:(ALLEGRA-D, ALLERGY+and+CONGESTION)';
    expect(prepareSearch('drug/ndc', raw, ctx).search).toContain('ALLERGY+and+CONGESTION');
  });
  it('keeps escaped commas literal rather than forming a regexp', () => {
    const { search } = prepareSearch(
      'drug/ndc',
      String.raw`active_ingredients.strength:(10 mg/1\, OR 20 mg/1)`,
      ctx,
    );
    expect(search).toBe(String.raw`active_ingredients.strength:(10\ mg\/1\, OR "20 mg/1")`);
  });
  it.each([
    ' OR ',
    '+OR+',
    ' or ',
    '+or+',
    ' AND ',
    '+and+',
    ' NOT ',
    '+not+',
    ' AND NOT ',
    '+and+not+',
  ])('keeps the comma out of values beside %s', (join) => {
    const op = join.replaceAll('+', ' ').trim().toUpperCase();
    const read = (words: string) => prepareSearch('drug/ndc', `${strength}:(${words})`, ctx).search;
    const sent = `${strength}:("10 mg/1" ${op} "20 mg/1")`;
    expect(read(`10 mg/1,${join}20 mg/1`)).toBe(sent);
    expect(read(`,10 mg/1${join},20 mg/1,`)).toBe(sent);
    expect(read(`10+mg/1,${join}20+mg/1`)).toBe(sent);
    expect(prepareSearch('drug/ndc', `product_ndc:(0002-1433,${join}0002-1434)`, ctx).search).toBe(
      `product_ndc:("0002-1433" ${op} "0002-1434")`,
    );
  });
  it.each(['10 mg/1,', '10 mg/1 ,', ',10 mg/1', ', 10 mg/1', ',10+mg/1,'])(
    'offers the complete strength for %s',
    (raw) => {
      const { search } = prepareSearch('drug/ndc', `${strength}:(${raw})`, ctx);
      const hint = wholeValueHint('drug/ndc', search, 0);
      expect(hint).toContain('active_ingredients.strength:("10 mg/1")');
      expect(hint).not.toContain('10 OR');
    },
  );
  it.each(['10+mg/1,+20+mg/1', '10 mg/1,+20+mg/1', '10+mg/1,20+mg/1', '1.5+mg/1,+2.5+mg/1'])(
    'reads URL strength lists: %s',
    (terms) => {
      const { search } = prepareSearch('drug/ndc', `${strength}:(${terms})`, ctx);
      expect(search).toBe(`${strength}:("${terms.replaceAll('+', ' ')}")`);
      expect(wholeValueHint('drug/ndc', search, 0)).toContain('mg/1" OR "');
    },
  );
  it.each([', ', ',', ' , ', ' ,'])('keeps the comma %s and offers the list', (separator) => {
    const terms = `10 mg/1${separator}20 mg/1`;
    const { search } = prepareSearch('drug/ndc', `${strength}:(${terms})`, ctx);
    expect(search).toBe(`${strength}:("${terms}")`);
    expect(wholeValueHint('drug/ndc', search, 0)).toContain('("10 mg/1" OR "20 mg/1")');
  });
  it.each([
    ['a/b, c/d', '"a/b", "c/d"'],
    ['a/b,c/d', '"a/b","c/d"'],
    ['a-b, c-d', '"a-b", "c-d"'],
    ['a/b, /c,d/', '"a/b", /c,d/'],
    ['50mg/1.25mL,', '"50mg/1.25mL",'],
    ['a/b,c/d,e/f', '"a/b","c/d","e/f"'],
  ])('quotes %s without opening a regexp', (raw, sent) => {
    expect(prepareSearch('drug/ndc', `brand_name:(${raw})`, ctx).search).toBe(
      `brand_name:(${sent})`,
    );
  });
  it('preserves the complete Orange Book route', () => {
    const value = 'INTRA-ARTICULAR, INTRAMUSCULAR, INTRAVITREAL';
    const { search } = prepareSearch('drug/orangebook', `products.route.exact:(${value})`, ctx);
    expect([`products.route.exact:(${value})`, `products.route.exact:("${value}")`]).toContain(
      search,
    );
  });
});

describe('whole-value advice (#198)', () => {
  it.each([`NOT ((${label}))`, `-((${label}))`, `AND y:a OR ((${label}))`])(
    'omits a hint for %s',
    (suffix) => {
      expect(wholeValueHint('drug/label', `x:z ${suffix}`, 0)).toBeUndefined();
    },
  );
  it.each([
    `${reaction} NOT products.role:ZZQQ`,
    `((${reaction}) -x:b NOT y:c)`,
    `NOT (NOT ((${reaction})))`,
    `+x:a ((${reaction}))`,
    `x:a AND y:b OR ((${reaction}))`,
  ])('omits the list notice for %s', (raw) => {
    const { searchNotice } = prepareSearch('food/event', raw, ctx);
    expect(searchNotice ?? '').not.toContain('For separate values');
    if (raw.includes(' AND ')) expect(searchNotice).toContain('ignored');
  });
});

it.each(['film-coated tablet', 'extended-release tablet'])('keeps %s together (#201)', (value) => {
  const { search } = prepareSearch('drug/ndc', `dosage_form.exact:(${value})`, ctx);
  expect(search).toBe(`dosage_form.exact:("${value.toUpperCase()}")`);
  expect(wholeValueHint('drug/ndc', search, 0)).toContain(' OR TABLET');
});

it('echoes the search and advice on both surfaces, rejecting an unfinished regexp before I/O', async () => {
  initOpenFdaService();
  const http = createFetchMock([
    {
      match: () => true,
      respond: Response.json(
        { error: { code: 'NOT_FOUND', message: 'No matches found!' } },
        { status: 404 },
      ),
    },
  ]);
  http.install();
  try {
    const bad = await runToolContract(lookupNdcTool, { search: '- /unfinished' });
    expect(bad.structuredContent).toMatchObject({
      error: {
        data: { reason: 'malformed_search', recovery: { hint: malformedSearchError.recovery } },
      },
    });
    expect(textOfResult(bad)).toContain('malformed_search');
    expect(http.calls).toHaveLength(0);
    for (const [raw, hint] of [
      ['10+mg/1,+20+mg/1', '("10 mg/1" OR "20 mg/1")'],
      ['10 mg/1,', '("10 mg/1")'],
    ] as const) {
      const response = await runToolContract(lookupNdcTool, { search: `${strength}:(${raw})` });
      expect(response.structuredContent).toMatchObject({ notice: expect.stringContaining(hint) });
      expect(textOfResult(response)).toContain(hint);
    }
    const result = await runToolContract(lookupNdcTool, {
      search: `+ ${strength}:(10 mg/1,20 mg/1) - (dosage_form.exact:(film-coated tablet))`,
      limit: 5000,
    });
    const sent =
      '+active_ingredients.strength:("10 mg/1,20 mg/1") -(dosage_form.exact:("FILM-COATED TABLET"))';
    expect(result.structuredContent).toMatchObject({ effectiveQuery: sent, totalResults: 0 });
    expect(new URL(http.calls.at(-1)!.request.url).searchParams.get('search')).toBe(`(${sent})`);
    for (const surface of [
      JSON.stringify(result.structuredContent).replaceAll('\\"', '"'),
      textOfResult(result),
    ]) {
      expect(surface).toContain(sent);
      expect(surface).toContain('("10 mg/1" OR "20 mg/1")');
      // An excluded value keeps its list notice, but never the empty-result hint.
      expect(surface).toContain('-(dosage_form.exact:(("FILM-COATED" OR TABLET)))');
      expect(surface).not.toContain('dosage_form.exact:("FILM-COATED TABLET")` was matched');
      expect(surface).toContain('limit=5000');
    }
  } finally {
    http.restore();
  }
});

describe('working punctuation and grouping controls', () => {
  it.each([
    'active_ingredients.strength:("10 mg/1," OR "20 mg/1")',
    'active_ingredients.strength:(/10, OR 20/ OR /20, AND 30/)',
    'brand_name:("HIV+ test" OR "a,b")',
    'brand_name:(a+plus, b+plus)',
    String.raw`brand_name:(a\, OR b)`,
    'product_ndc:("0002-1433" OR "0002-1434")',
  ])('keeps explicit syntax in %s', (raw) => {
    expect(prepareSearch('drug/ndc', raw, ctx).search).toBe(raw);
  });
  it('still offers plain words separately after an edge comma', () => {
    expect(wholeValueHint('drug/label', 'openfda.route.exact:(ORAL TOPICAL,)', 0)).toContain(
      'ORAL OR TOPICAL',
    );
  });
  it.each([
    [
      'drug/ndc',
      'dosage_form.exact:(lotion/shampoo tablet)',
      'dosage_form.exact:("LOTION/SHAMPOO" TABLET)',
    ],
    [
      'drug/ndc',
      'dosage_form.exact:(tablet, film coated)',
      'dosage_form.exact:(TABLET, FILM COATED)',
    ],
    ['drug/ndc', 'route.exact:(oral intra-articular)', 'route.exact:(ORAL "INTRA-ARTICULAR")'],
    ['drug/ndc', 'product_ndc:(0002-1433 0002-1434)', 'product_ndc:("0002-1433" "0002-1434")'],
    ['drug/ndc', 'brand_name:/a,b - c+AND+d/', 'brand_name:/a,b - c+AND+d/'],
    ['drug/ndc', 'brand_name:"a/b, c/d - x"', 'brand_name:"a/b, c/d - x"'],
    ['drug/ndc', String.raw`brand_name:a\/b, c\/d`, String.raw`brand_name:a\/b, c\/d`],
    ['drug/ndc', 'brand_name:a/b+AND+c/d', 'brand_name:"a/b" AND "c/d"'],
    ['drug/ndc', 'brand_name:[a - b TO c]', 'brand_name:[a - b TO c]'],
    ['drug/ndc', String.raw`x:a \- y:b`, String.raw`x:a \- y:b`],
  ])('on %s preserves %s', (endpoint, raw, sent) => {
    expect(prepareSearch(endpoint, raw, ctx).search).toBe(sent);
  });
  it('keeps advice on double negatives, alternatives and excluded values', () => {
    expect(wholeValueHint('drug/label', `NOT (NOT (${label}))`, 0)).toContain('ORAL OR TOPICAL');
    for (const search of [
      `NOT (NOT (${reaction}) NOT x:b)`,
      `NOT (${reaction} AND x:b)`,
      `NOT (${reaction})`,
      `${reaction} OR products.role:SUSPECT`,
      'reactions.exact:(non-cardiac chest pain or nausea)',
    ]) {
      expect(prepareSearch('food/event', search, ctx).searchNotice).toContain(
        'For separate values',
      );
    }
  });
});
