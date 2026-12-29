/**
 * @fileoverview What a search and a sort over a file dataset match, run through
 * the real `prepareSearch` over the widgets in `tests/helpers/fda-files.ts`: word
 * splitting, wildcards, whole values, dates, flags, lists, the operators as
 * `occursOf` reads them, and the queries that are errors rather than zero matches.
 * @module tests/services/fda-files/file-search.test
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/mcp-server/tools/field-catalog-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/mcp-server/tools/field-catalog-files.js')>();
  const { WIDGETS, WIDGET_FIELDS } = await import('../../helpers/fda-files.js');
  return { FILE_FIELD_CATALOG: { ...actual.FILE_FIELD_CATALOG, [WIDGETS]: WIDGET_FIELDS } };
});

import { malformedSearchError, prepareSearch } from '@/mcp-server/tools/search-expression.js';
import {
  MAX_SEARCH_LENGTH,
  matchingRecords,
  sortRecords,
} from '@/services/fda-files/file-search.js';
import { FileTable } from '@/services/fda-files/file-table.js';
import { wordPatterns, wordsOf } from '@/services/fda-files/words.js';
import { linearTiming } from '../../helpers/cpu-timing.js';
import { stubFileSite, WIDGET_SITE, WIDGETS, widgets } from '../../helpers/fda-files.js';

let table: FileTable;

beforeAll(async () => {
  stubFileSite(WIDGET_SITE);
  table = new FileTable(WIDGETS, await widgets.load(new AbortController().signal));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const idsOf = (indexes: readonly number[]) =>
  indexes.map((i) => table.records[i]?.widget_id).join(' ');
const ctx = createMockContext({ errors: [malformedSearchError] as const });

/** The IDs a caller's `search` matches, in file order. */
const matched = (search: string) =>
  idsOf(matchingRecords(table, prepareSearch(WIDGETS, search, ctx).search));
const sorted = (sort: string) => idsOf(sortRecords(table, matchingRecords(table, undefined), sort));

function failureOf(run: () => unknown): McpError {
  try {
    run();
  } catch (error) {
    if (error instanceof McpError) return error;
    throw error;
  }
  throw new Error('The search did not fail');
}

const ALL = 'W1 W2 W3 W4 W5 W6 W7';

describe('words', () => {
  it.each([
    // Any letter case, with or without accents.
    ['name:ALPHA', 'W1 W2 W3'],
    ['name:"protege BETA"', 'W4'],
    // Every mark ends a word.
    ['name:"Alpha-atto"', 'W1'],
    ['name:Alpha-atto', 'W1'],
    ['name:"alpha atto"', 'W1'],
    ['name:atto', 'W1'],
    ['maker:Reddy', 'W1'],
    ['maker:"Dr. Reddy\'s"', 'W1'],
    ['maker:viz', 'W3 W6'],
    ['maker:"viz ai"', 'W3 W6'],
    ['maker:"Viz.ai"', 'W3 W6'],
    ['kind:"351(k)"', 'W1 W2'],
    ['kind:351\\(k\\)', 'W1 W2'],
    ['kind:Disc', 'W6 W7'],
    // Except a period or comma inside a number.
    ['strength:8ML', 'W2'],
    ['strength:"0.8ML"', 'W1'],
    ['strength:"40MG/0.8ML"', 'W1'],
    ['strength:"10,000BAU/ML"', 'W4'],
    ['strength:5', 'W7'],
    ['strength:0.5', 'W6'],
    // A phrase is its words in a row, in order.
    ['maker:"Smith Nephew"', 'W2'],
    ['maker:"Nephew Smith"', 'W7'],
    ['maker:"Smith & Nephew"', 'W2'],
    ['maker:"Smith Inc"', ''],
    // A value never runs over into the next entry of a list.
    ['parts.label:"spring right"', ''],
    ['parts.label:"left spring"', 'W1'],
    ['parts.label:gear', 'W1 W4'],
  ])('%s matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });
});

describe('wildcards', () => {
  it.each([
    ['name:alph*', 'W1 W2 W3'],
    ['name:*mma', 'W6'],
    ['name:g*m*a', 'W6'],
    ['name:a*', 'W1 W2 W3 W5'],
    ['name:alpha*', 'W1 W2 W3'],
    // The pieces around a hyphen are words in a row.
    ['name:alpha-a*', 'W1'],
    ['name:alpha-*', 'W1 W2'],
    ['name:*-atto', 'W1'],
    // A period beside a wildcard can stand inside a number or between words.
    ['strength:0.*', 'W1 W6'],
    ['strength:*.8ML', 'W1'],
    ['strength:*,000*', 'W3 W4'],
    ['name:v3.*', 'W6 W7'],
    ['maker:viz.*', 'W3 W6'],
    // The ends cannot share characters.
    ['name:del*elta', ''],
    // Inside quotes, or escaped, it is text.
    ['name:"alph*"', ''],
    ['kind:"Disc*"', 'W6 W7'],
    ['kind.exact:"Disc*"', 'W6'],
    ['kind.exact:Disc\\*', 'W6'],
    ['kind.exact:Disc*', 'W6 W7'],
    // Alone, any value.
    ['strength:*', 'W1 W2 W3 W4 W6 W7'],
    ['parts.label:*', 'W1 W3 W4'],
    ['parts:*', 'W1 W3 W4'],
    ['*', ALL],
    ['*:*', ALL],
  ])('%s matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });
});

describe('.exact', () => {
  it.each([
    ['name.exact:"alpha"', 'W3'],
    ['name.exact:alpha', 'W3'],
    ['name.exact:"protege beta"', 'W4'],
    ['maker.exact:"viz ai"', 'W6'],
    ['maker.exact:"viz  ai"', 'W6'],
    ['name.exact:"N/A"', 'W5'],
    ['maker.exact:*inc.', 'W4'],
    ['maker.exact:smith*', 'W2 W4'],
    ['made_date.exact:20261113', 'W1 W3'],
    // Words side by side in a group are one value, as openFDA reads them.
    ['maker.exact:(Smith & Nephew)', 'W2'],
    ['maker.exact:(Smith and Nephew)', ''],
    ['maker.exact:("Viz.ai" OR "Viz Ai")', 'W3 W6'],
    ['maker.exact:(Smith & Nephew)  AND kind:351', 'W2'],
    ['maker.exact:(Smith  &  Nephew)', 'W2'],
    ['maker.exact:(Smith \\& Nephew)', 'W2'],
    ['maker.exact:(Smith & Neph*)', 'W2'],
    ['maker.exact:(Smith & Nephew NOT Viz.ai)', 'W2'],
    ['maker.exact:(Smith & Nephew "Viz.ai")', 'W2 W3'],
    ['NOT maker.exact:(Smith & Nephew)', 'W1 W3 W4 W5 W6 W7'],
    // An operator beside them takes the nearest word.
    ['maker.exact:(Smith & Nephew OR Viz.ai)', 'W3'],
    ['maker.exact:(Viz.ai OR Smith & Nephew)', 'W3'],
    ['maker.exact:(Nephew Smith Viz.ai OR W)', 'W3 W7'],
    ['maker.exact:(W OR Viz.ai Nephew Smith)', 'W3 W7'],
  ])('%s matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });
});

describe('dates', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ...['20261113', '2026-11-13', '"2026-11-13"', '11/13/2026', '2026/11/13', '1794528000000'].map(
      (day) => [`made_date:${day}`, 'W1 W3'],
    ),
    ['made_date:2025-1-5', 'W2'],
    ['made_date:2026', 'W1 W3 W7'],
    ['made_date:202611', 'W1 W3'],
    ['made_date:2026-02', 'W7'],
    ['made_date:[20250105 TO 20260228]', 'W2 W7'],
    ['made_date:{20250105 TO 20260228}', ''],
    ['made_date:[20250105 TO 20260228}', 'W2'],
    ['made_date:{20250105 TO 20260228]', 'W7'],
    ['made_date:[2026-01-01 TO *]', 'W1 W3 W7'],
    ['made_date:[* TO 01/05/2025]', 'W2 W4'],
    ['made_date:[2024 TO 2025]', 'W2 W4'],
    ['made_date:>=20260228', 'W1 W3 W7'],
    ['made_date:> 20260228', 'W1 W3'],
    ['made_date:<=2025-01-05', 'W2 W4'],
    ['made_date:<20250105', 'W4'],
    ['made_date:[20270101 TO *]', ''],
    // A text FDA wrote in place of a date is found by its words, and is in no range.
    ['made_date:"Date TBD"', 'W6'],
    ['made_date:tbd', 'W6'],
    ['made_date:[* TO *]', 'W1 W2 W3 W4 W7'],
    ['parts.added_date:[2024 TO *]', 'W1'],
  ])('%s matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });

  it.each([
    // 2026-12-31 less a month is 30 November, not 1 December.
    ['made_date:[now-10M TO now]', 'W1 W3 W7'],
    ['made_date:[now-1M-17d TO now]', 'W1 W3'],
    ['made_date:[now-1M-16d TO now]', ''],
    ['made_date:[now-2y+5d TO now-1y]', 'W2'],
    ['made_date:<now-2y', 'W4'],
  ])('%s counts back from today and matches %s', (search, expected) => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 31, 12) });
    expect(matched(search)).toBe(expected);
  });
});

describe('flags, existence, and lists', () => {
  it.each([
    ['recalled:true', 'W3 W4'],
    ['recalled:FALSE', 'W1 W2 W6 W7'],
    ['recalled:"True"', 'W3 W4'],
    ['recalled:(true OR false)', 'W1 W2 W3 W4 W6 W7'],
    ['_exists_:maker', 'W1 W2 W3 W4 W6 W7'],
    ['_missing_:maker', 'W5'],
    ['_exists_:maker.exact', 'W1 W2 W3 W4 W6 W7'],
    ['_exists_:made_date', 'W1 W2 W3 W4 W6 W7'],
    ['_exists_:parts', 'W1 W3 W4'],
    ['_missing_:parts', 'W2 W5 W6 W7'],
    ['_exists_:parts.added_date', 'W1 W3'],
    // One entry has the label and another the date.
    ['parts.label:left AND parts.added_date:2024', 'W1'],
  ])('%s matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });
});

describe('operators', () => {
  it.each([
    ['name:alpha AND recalled:false', 'W1 W2'],
    ['name:alpha and recalled:false', 'W1 W2'],
    ['name:gamma OR name:delta', 'W6 W7'],
    ['name:gamma name:delta', 'W6 W7'],
    ['name:alpha AND NOT recalled:true', 'W1 W2'],
    ['NOT name:alpha', 'W4 W5 W6 W7'],
    ['(NOT name:alpha)', 'W4 W5 W6 W7'],
    ['recalled:false AND (NOT name:alpha)', 'W6 W7'],
    ['name:alpha NOT recalled:true', 'W1 W2'],
    ['+name:alpha -recalled:true', 'W1 W2'],
    ['+name:alpha maker:viz', 'W1 W2 W3'],
    // AND and OR have no precedence: the OR operand is ignored beside a required one.
    ['name:alpha AND recalled:false OR name:delta', 'W1 W2'],
    ['name:alpha AND (recalled:true OR kind:biosimilar)', 'W2 W3'],
    ['name:(alpha OR gamma)', 'W1 W2 W3 W6'],
    ['name:(alpha NOT atto)', 'W2 W3'],
    ['name:((alpha AND bwwd) OR gamma)', 'W2 W6'],
    ['maker:(Smith AND Nephew)', 'W2 W7'],
    // A mark with no word in it drops out, as in openFDA's analyzer.
    ['maker:(Smith AND & AND Nephew)', 'W2 W7'],
    ['maker:(Smith NOT &)', 'W2 W4 W7'],
    ['&', ''],
    ['& AND name:gamma', 'W6'],
  ])('%s matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });

  it.each([
    ['nephew', 'W2 W7'],
    ['"left spring"', 'W1'],
    ['smith OR gamma', 'W2 W4 W6 W7'],
    ['alp*', 'W1 W2 W3'],
    ['2026-11-13', 'W1 W3'],
    ['tbd', 'W6'],
    // Not the year inside a date, nor a flag.
    ['2026', ''],
    ['true', ''],
  ])('%s, with no field, is looked for in every one and matches %s', (search, expected) => {
    expect(matched(search)).toBe(expected);
  });
});

describe('a query that cannot be right', () => {
  const FIELDS =
    'Its fields: widget_id, name, maker, strength, kind, made_date, recalled, parts.label, parts.added_date.';

  it.each([
    ['brand:alpha', `test/widgets has no field "brand" to search. ${FIELDS}`],
    ['brand:*', `test/widgets has no field "brand" to search. ${FIELDS}`],
    ['brand:(alpha OR beta)', `test/widgets has no field "brand" to search. ${FIELDS}`],
    ['name:alpha OR brand:[1 TO 2]', `test/widgets has no field "brand" to search. ${FIELDS}`],
    ['_exists_:brand', `test/widgets has no field "brand" to search. ${FIELDS}`],
    ['_missing_:brand', `test/widgets has no field "brand" to search. ${FIELDS}`],
    ['parts:spring', `test/widgets has no field "parts" to search. ${FIELDS}`],
    ['parts.name:spring', `test/widgets has no field "parts.name" to search. ${FIELDS}`],
    ['constructor:x', `test/widgets has no field "constructor" to search. ${FIELDS}`],
    [
      'name:/alph.*/',
      'test/widgets takes no regular expression. Write * for any run of characters in a word, as name:abc*.',
    ],
    [
      '/alph.*/',
      'test/widgets takes no regular expression. Write * for any run of characters in a word, as field:abc*.',
    ],
    [
      'strength:>5',
      'strength is not a date, and a range works only on a date field. Write strength: with a word, a phrase in double quotes, or * for any run of characters.',
    ],
    ['[a TO b]', 'A range needs a field before it, as field:[20260101 TO 20261231].'],
    [
      'made_date:[20260101]',
      'A range on made_date takes two bounds, as made_date:[20260101 TO 20261231], with * for an open end.',
    ],
    ['recalled:1', 'recalled is true or false, and the search has "1".'],
    ['recalled:tru*', 'recalled is true or false, and the search has "tru*".'],
    [
      'kind:351(k)',
      'An unquoted ( opens a group, so 351(k) is not read as one value. Put it in double quotes: kind:"351(k)".',
    ],
    [
      'kind:(Disc OR 351(k))',
      'An unquoted ( opens a group, so 351(k) is not read as one value. Put it in double quotes: "351(k)".',
    ],
  ])('%s is a query_error', (search, message) => {
    const error = failureOf(() => matched(search));
    expect(error.message).toBe(message);
    expect(error.data).toMatchObject({ reason: 'query_error', endpoint: WIDGETS });
  });

  it.each([
    'made_date:"November 13, 2026"',
    'made_date:soon',
    'made_date:[soon TO *]',
    'made_date:["*" TO 20260101]',
    'made_date:20261*',
    'parts.added_date:"Date TBD"',
  ])('%s holds no date FDA wrote', (search) => {
    const error = failureOf(() => matched(search));
    expect(error.data).toMatchObject({ reason: 'query_error' });
    expect(error.message).toMatch(/ holds dates, and ".+" is not one\. Write a day as /);
  });

  it('names the texts a date field does hold', () => {
    expect(failureOf(() => matched('made_date:soon')).message).toMatch(
      /, or a text FDA wrote there \("Date TBD"\)\.$/,
    );
  });

  it('refuses a search longer than openFDA takes, and says how to split it', () => {
    const list = (length: number) =>
      `name:(${'a '.repeat(length)}`.slice(0, length - 1).concat(')');
    expect(matchingRecords(table, list(MAX_SEARCH_LENGTH))).toEqual(
      matchingRecords(table, 'name:a'),
    );
    const error = failureOf(() => matchingRecords(table, list(MAX_SEARCH_LENGTH + 1)));
    expect(error.message).toBe(
      'search is 8001 characters long, and test/widgets takes at most 8000.',
    );
    expect(error.data).toMatchObject({
      reason: 'query_too_long',
      recovery: { hint: expect.stringContaining('field:(a OR b)') },
    });
  });
});

describe('sort', () => {
  it.each([
    // The text in W6 is no date, and W5 has none.
    ['made_date:desc', 'W1 W3 W7 W2 W4 W5 W6'],
    ['made_date:asc', 'W4 W2 W7 W1 W3 W5 W6'],
    ['made_date', 'W4 W2 W7 W1 W3 W5 W6'],
    ['name:asc', 'W3 W1 W2 W7 W6 W5 W4'],
    ['name.exact:desc', 'W4 W5 W6 W7 W2 W1 W3'],
    ['recalled:desc', 'W3 W4 W1 W2 W6 W7 W5'],
    ['made_date:desc,name:asc', 'W3 W1 W7 W2 W4 W6 W5'],
    ['made_date:desc, name:asc, made_date:asc', 'W3 W1 W7 W2 W4 W6 W5'],
    // W1 holds two: its newest when descending, its oldest when ascending.
    ['parts.added_date:desc', 'W1 W3 W2 W4 W5 W6 W7'],
    ['parts.added_date:asc', 'W1 W3 W2 W4 W5 W6 W7'],
    ['parts.label:asc', 'W4 W1 W3 W2 W5 W6 W7'],
    ['parts.label:desc', 'W3 W1 W4 W2 W5 W6 W7'],
  ])('%s gives %s', (sort, expected) => {
    expect(sorted(sort)).toBe(expected);
  });

  it.each(['brand:asc', 'name:asc,parts:desc'])('%s is not_sortable', (sort) => {
    const error = failureOf(() => sorted(sort));
    expect(error.data).toMatchObject({ reason: 'not_sortable', endpoint: WIDGETS });
    expect(error.message).toMatch(/^test\/widgets has no field "(brand|parts)" to sort by\. Its/);
  });
});

/*
 * A search is synchronous over caller text, so splitting it into words must stay
 * linear on any shape, and the longest one allowed must finish quickly.
 */
describe('cost', () => {
  const SHAPES: [string, (length: number) => string][] = [
    ['one digit run', (n) => '1'.repeat(n)],
    ['a number of commas', (n) => '1,'.repeat(n / 2)],
    ['wildcards and periods', (n) => '*.'.repeat(n / 2)],
    ['letters and wildcards', (n) => 'a*'.repeat(n / 2)],
    ['escapes', (n) => '\\*'.repeat(n / 2)],
    ['one line, then a break', (n) => `${'x y '.repeat(n / 4)}\ny`],
    ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  ];

  it.each(SHAPES)(
    'splits %s in linear time',
    (_shape, make) => {
      const { t5k, t320k } = linearTiming(
        (text: string) => [wordsOf(text), wordPatterns(text, false), wordPatterns(text, true)],
        make(5_000),
        make(320_000),
      );
      expect(t320k / t5k).toBeLessThan(256);
      expect(t320k).toBeLessThan(500_000);
    },
    0,
  );

  it.each<[string, string]>([
    ['deep nesting', '('],
    ['loose words', 'a '],
    ['wildcard words', 'a*b '],
    ['wildcard phrases', '*-* '],
    ['one long phrase', '"a'],
    ['whole-value wildcards', 'name.exact:a*b '],
    ['repeated ranges', 'made_date:[2026-01-01 TO *] '],
  ])(
    'answers the longest search of %s',
    (_shape, unit) => {
      const longest = unit.repeat(MAX_SEARCH_LENGTH / unit.length);
      const start = process.threadCpuUsage();
      matchingRecords(table, longest);
      const { system, user } = process.threadCpuUsage(start);
      expect(user + system).toBeLessThan(1_000_000);
    },
    0,
  );
});
