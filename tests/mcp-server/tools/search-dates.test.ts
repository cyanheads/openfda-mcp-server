/**
 * @fileoverview Tests for the search date rewrite: the value table for
 * one date value, the day each position of a query compares against, the dates
 * that fail because they do not exist, and the timing bounds. Totals in the
 * comments are api.fda.gov's on 2026-12-21.
 * @module tests/mcp-server/tools/search-dates.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { getCatalogedEndpoints, getFieldGroups } from '@/mcp-server/tools/field-catalog.js';
import {
  canonicalSearchDate,
  rewriteSearchDates,
  uncatalogedSlashDateHint,
} from '@/mcp-server/tools/search-dates.js';
import {
  malformedSearchError,
  normalizeSearch,
  prepareSearch,
} from '@/mcp-server/tools/search-expression.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

const ctx = createMockContext({ errors: [malformedSearchError] });

/** What the server sends for `search`. */
const sent = (search: string, endpoint = 'drug/event') =>
  prepareSearch(endpoint, search, ctx).search;

/** The message `search` fails with, or `undefined` when it is sent. */
function rejection(search: string, endpoint = 'drug/event'): string | undefined {
  try {
    prepareSearch(endpoint, search, ctx);
  } catch (error) {
    expect((error as { data?: unknown }).data).toMatchObject({ reason: 'malformed_search' });
    return (error as Error).message;
  }
  return;
}

describe('canonicalSearchDate', () => {
  it.each([
    ['YYYYMMDD', '20261120', '2026-11-20'],
    ['YYYYMMDD on the first of a month', '20260101', '2026-01-01'],
    ['MM/DD/YYYY, the stored form', '11/20/2026', '2026-11-20'],
    ['M/D/YYYY', '1/5/2026', '2026-01-05'],
    ['M/DD/YYYY', '1/15/2026', '2026-01-15'],
    ['MM/D/YYYY', '12/5/2026', '2026-12-05'],
    ['YYYY-M-D', '2026-1-5', '2026-01-05'],
    ['YYYY-MM-D', '2026-11-5', '2026-11-05'],
    ['YYYY-M-DD', '2026-1-20', '2026-01-20'],
    ['YYYY/MM/DD', '2026/11/20', '2026-11-20'],
    ['YYYY/M/D', '2026/1/5', '2026-01-05'],
    ['29 February in a leap year', '20240229', '2024-02-29'],
    ['29 February in a century divisible by 400', '2/29/2000', '2000-02-29'],
    ['31 December', '2026-12-31', '2026-12-31'],
  ])('rewrites %s', (_name, value, expected) => {
    expect(canonicalSearchDate(value)).toBe(expected);
  });

  it('leaves an already-correct YYYY-MM-DD value as written', () => {
    expect(canonicalSearchDate('2026-11-20')).toBe('2026-11-20');
  });

  it.each([
    ['month 13', '20261301'],
    ['month 13 written M/D/YYYY (never read day-first)', '13/01/2026'],
    ['month 0', '2026-0-10'],
    ['day 0', '20260100'],
    ['30 February', '20260230'],
    ['29 February outside a leap year', '2/29/2025'],
    ['29 February in a century not divisible by 400', '19000229'],
    ['31 April', '2026-04-31'],
    ['epoch milliseconds', '1795132800000'],
    ['an eight-digit value that is no date', '99999999'],
    ['a date-time', '2026-11-20T00:00:00'],
    ['date math', 'now-30d'],
    ['now', 'now'],
    ['an open range bound', '*'],
    ['a two-digit year', '11/20/26'],
    ['a slashed month alone', '2026/11'],
    ['mixed separators', '2026/11-20'],
    ['month 13 written YYYY/M/D (never read day-first)', '2026/13/01'],
    ['a three-digit month', '2026-011-20'],
    ['a seven-digit value', '2026112'],
    ['a wildcard', '2026112*'],
    ['a leading space', ' 20261120'],
    ['an escaped slash', '11\\/20\\/2026'],
    ['date math anchored on a date', '2026-11-20||+1d'],
    ['an empty value', ''],
    ['non-ASCII digits', '２０２６１１２０'],
  ])('leaves %s as written', (_name, value) => {
    expect(canonicalSearchDate(value)).toBe(value);
  });

  it.each([
    ['a long digit run ending in a line break', (n: number) => `${'2'.repeat(n - 1)}\n`],
    ['line breaks throughout', (n: number) => '  \r\n'.repeat(n / 4)],
    ['repeated date-shaped runs', (n: number) => '2026-1-1/'.repeat(Math.ceil(n / 9))],
  ])('stays linear on %s', { timeout: 0 }, (_name, build) => {
    const { t5k, t320k } = linearTiming(canonicalSearchDate, build(5_000), build(320_000));
    expect(t320k / t5k).toBeLessThan(256);
    expect(t320k).toBeLessThan(500_000);
  });
});

describe('slash dates on cataloged fields (#143)', () => {
  it.each([
    ['receivedate:"1/2/2024"', 'receivedate:"2024-01-02"'],
    ['+receivedate:1/2/2024+x:a/b', '+receivedate:"2024-01-02"+x:"a/b"'],
    ['-receivedate : 01/2/2024', '-receivedate : "2024-01-02"'],
    ['receivedate:[* TO 2/29/2000}', 'receivedate:[* TO 2000-02-29}'],
    ['receivedate:{"1/2/2024" TO *]', 'receivedate:{"2024-01-02" TO *]'],
    ['receivedate:[2/29/1900 TO "3/01/1900"]', 'receivedate:[2/29/1900 TO "1900-03-01"]'],
    ['receivedate:(1/2/2024 OR (3/4/2024))', 'receivedate:("2024-01-02" OR ("2024-03-04"))'],
    [
      '((x:a/b OR y:c/d) AND receivedate:1/2/2024)',
      '((x:"a/b" OR y:"c/d") AND receivedate:"2024-01-02")',
    ],
    ['receivedate:2/30/2024', 'receivedate:"2/30/2024"'],
    ['receivedate.exact:1/2/2024', 'receivedate.exact:"1/2/2024"'],
    ['RECEIVEDATE:1/2/2024', 'RECEIVEDATE:"1/2/2024"'],
    ['receiptdate:1/2/2024', 'receiptdate:"2024-01-02"'],
    ['uncataloged_date_field:1/2/2024', 'uncataloged_date_field:"1/2/2024"'],
    ['receivedate:2024-1-2', 'receivedate:"2024-1-2"'],
  ])('sends %j as %j', (search, expected) => {
    expect(normalizeSearch('drug/event', search).search).toBe(expected);
  });

  it.each([
    ['drug/event', 'receivedate:[now-30d/d TO now]'],
    ['drug/event', 'receivedate:[20240101 TO 2024-1-2]'],
    ['drug/event', 'receivedate:20240102'],
    ['drug/event', 'receivedate:/1\\/2\\/2024/'],
    ['drug/event', 'receivedate:1\\/2\\/2024'],
    ['drug/event', 'receivedate:"1/2/2024+1d"'],
    ['drug/event', 'x:/receivedate:1\\/2\\/2024/'],
    ['drug/event', 'x:"receivedate:1/2/2024"'],
    ['drug/event', 'receivedate:"2/30/2024"'],
    ['cosmetic/event', 'event_date:"1/2/2024"'],
    ['device/event', 'receivedate:"1/2/2024"'],
    ['other/unknown', 'receivedate:"1/2/2024"'],
  ])('leaves %s %j alone', (endpoint, search) => {
    expect(normalizeSearch(endpoint, search).search).toBe(search);
  });
});

describe('rewriteSearchDates', () => {
  it.each([
    ['a bare term, sent quoted', 'update_date:20261120', 'update_date:"2026-11-20"'],
    ['a quoted term, quotes kept', 'update_date:"11/20/2026"', 'update_date:"2026-11-20"'],
    ['a quoted YYYYMMDD term', 'update_date:"20261120"', 'update_date:"2026-11-20"'],
    ['a bare slash-form term', 'update_date:11/20/2026', 'update_date:"2026-11-20"'],
    [
      'a bare slash-form term followed by another clause',
      'update_date:11/20/2026 AND status:"Current"',
      'update_date:"2026-11-20" AND status:"Current"',
    ],
    [
      'a bare slash-form term closing a group',
      '(update_date:1/5/2026) OR status:"Current"',
      '(update_date:"2026-01-05") OR status:"Current"',
    ],
    [
      'a field clause inside a group',
      'status:"Current" AND (update_date:20261120 OR change_date:20261104)',
      'status:"Current" AND (update_date:"2026-11-20" OR change_date:"2026-11-04")',
    ],
    ['a bare YYYY-M-D term', 'update_date:2026-1-5', 'update_date:"2026-01-05"'],
    ['a quoted YYYY-M-D term', 'update_date:"2026-1-5"', 'update_date:"2026-01-05"'],
    [
      'the lower bound of an open range',
      'initial_posting_date:[20260101 TO *]',
      'initial_posting_date:[2026-01-01 TO *]',
    ],
    [
      'the upper bound of an open range',
      'initial_posting_date:[* TO 20251231]',
      'initial_posting_date:[* TO 2025-12-31]',
    ],
    [
      'both bounds of an inclusive range',
      'initial_posting_date:[20260101 TO 20261231]',
      'initial_posting_date:[2026-01-01 TO 2026-12-31]',
    ],
    [
      'both bounds of an exclusive range',
      'initial_posting_date:{12/31/2025 TO 2027-1-1}',
      'initial_posting_date:{2025-12-31 TO 2027-01-01}',
    ],
    [
      'a range with mixed brackets',
      'update_date:[20260101 TO 20261231}',
      'update_date:[2026-01-01 TO 2026-12-31}',
    ],
    [
      'quoted range bounds, quotes kept',
      'initial_posting_date:["01/01/2026" TO "12/31/2026"]',
      'initial_posting_date:["2026-01-01" TO "2026-12-31"]',
    ],
    ['discontinued_date', 'discontinued_date:20260224', 'discontinued_date:"2026-02-24"'],
    ['change_date', 'change_date:[11/1/2026 TO *]', 'change_date:[2026-11-01 TO *]'],
    ['a prohibited clause', '-update_date:20261120', '-update_date:"2026-11-20"'],
    [
      'a required clause',
      '+update_date:20261120 +status:Current',
      '+update_date:"2026-11-20" +status:Current',
    ],
    ['a NOT clause', 'NOT update_date:11/20/2026', 'NOT update_date:"2026-11-20"'],
    ['whitespace around the colon', 'update_date : 20261120', 'update_date : "2026-11-20"'],
    [
      'every clause of a compound query',
      'update_date:[20260101 TO *] AND discontinued_date:2/24/2026 OR change_date:"11/4/2026"',
      'update_date:[2026-01-01 TO *] AND discontinued_date:"2026-02-24" OR change_date:"2026-11-04"',
    ],
    [
      // 0 → 4
      'values inside a field group, nested ones too',
      'update_date:(20261120 OR ("11/19/2026" OR [20260101 TO 2026-1-5]))',
      'update_date:("2026-11-20" OR ("2026-11-19" OR [2026-01-01 TO 2026-01-05]))',
    ],
    // 1,611, every record, → 1,603
    ['a date after a comparator', 'update_date:>=20260101', 'update_date:>=2026-01-01'],
    ['a slash date after a comparator', 'update_date:<1/5/2026', 'update_date:<2026-01-05'],
    [
      'slash dates after comparators inside a field group',
      'update_date:(>=1/5/2026 AND <=01/31/2026)',
      'update_date:(>=2026-01-05 AND <=2026-01-31)',
    ],
  ])('rewrites %s', (_name, search, expected) => {
    expect(rewriteSearchDates('drug/shortages', search)).toBe(expected);
  });

  it.each([
    ['an already-correct quoted term', 'update_date:"2026-11-20"'],
    ['an already-correct bare term', 'update_date:2026-11-20'],
    ['an already-correct range', 'initial_posting_date:[2026-01-01 TO 2026-12-31]'],
    ['a regexp on a date field', 'update_date:/20.*/'],
    ['a slash run that is no date', 'update_date:13/45/2026'],
    ['a slash run followed by a boost', 'update_date:11/20/2026^2'],
    ['a slash run longer than a date', 'update_date:11/20/20261'],
    ['a slash run with a trailing slash', 'update_date:11/20/2026/'],
    ['escaped slashes', 'update_date:11\\/20\\/2026'],
    ['date math', 'update_date:[now-30d TO now]'],
    ['epoch milliseconds', 'update_date:1795132800000'],
    ['a date-time', 'update_date:"2026-11-20T00:00:00"'],
    ['a date-shaped value on another field', 'generic_name:20261120 AND package_ndc:11/20/2026'],
    ["a date token inside another field's phrase", 'generic_name:"update_date:20261120"'],
    ['a .exact path', 'update_date.exact:20261120'],
    ['an _exists_ clause', '_exists_:update_date'],
    ['a field named like an Object member', 'constructor:20261120'],
    ['a bare value with no field', '20261120'],
    ['a query with no date field', 'status:"Current" AND therapeutic_category:"Oncology"'],
  ])('leaves %s as written', (_name, search) => {
    expect(rewriteSearchDates('drug/shortages', search)).toBe(search);
  });

  // The guard rejects such a query before any request and names the character's position in it.
  it.each([
    ['after a date', 'update_date:20261120 AND generic_name:a;b'],
    ['before a date', 'generic_name:a;b AND update_date:11/20/2026'],
    ['inside a range on a date field', 'update_date:[20260101 TO 2026~1231]'],
    ['outside ASCII', 'update_date:20261120 AND generic_name:café'],
  ])('leaves a query holding a character openFDA refuses as written: %s', (_name, search) => {
    expect(normalizeSearch('drug/shortages', search).search).toBe(search);
  });

  it('rewrites inside an unclosed phrase without throwing, for the delimiter guard to reject', () => {
    expect(rewriteSearchDates('drug/shortages', 'update_date:"20261120')).toBe(
      'update_date:"2026-11-20',
    );
  });

  const clauses = (clause: string, separator: string) => (n: number) =>
    `${`${clause}${separator}`.repeat(Math.ceil(n / (clause.length + separator.length)))}`;

  it.each([
    [
      'one long line of slash-form terms ending in a break',
      (n: number) => `${clauses('update_date:11/20/2026', ' OR ')(n)}\n`,
    ],
    [
      'range clauses with breaks throughout',
      clauses('update_date:[20260101 TO 20261231]', '  \r\n'),
    ],
    ['quoted terms with breaks throughout', clauses('change_date:"1/5/2026"', '  \r\n')],
    ['clauses on other fields', clauses('generic_name:20261120', ' AND ')],
    ['unterminated slash runs', (n: number) => `update_date:${'1/'.repeat(n / 2)}`],
  ])('stays linear on %s', { timeout: 0 }, (_name, build) => {
    const { t5k, t320k } = linearTiming(
      (value: string) => rewriteSearchDates('drug/shortages', value),
      build(5_000),
      build(320_000),
    );
    expect(t320k / t5k).toBeLessThan(256);
    expect(t320k).toBeLessThan(500_000);
  });
});

/*
 * openFDA reads a year or month alone as its first day, and a day past the end of
 * its month as something else in each position. Each row gives what is sent in a
 * term, where the first day of the interval is compared (`[`, `>=`, `}`, `<`), and
 * where the last one is (`]`, `<=`, `{`, `>`); `null` fails before any request.
 */
describe('a date in every position (#155)', () => {
  const FORMS: [form: string, term: string | null, first: string | null, last: string | null][] = [
    ['2024', '[20240101 TO 20241231]', '20240101', '20241231'],
    ['202402', '[20240201 TO 20240229]', '20240201', '20240229'],
    ['2024-02', '[20240201 TO 20240229]', '20240201', '20240229'],
    ['2024-2', '[20240201 TO 20240229]', '20240201', '20240229'],
    ['2023-02', '[20230201 TO 20230228]', '20230201', '20230228'],
    ['190002', '[19000201 TO 19000228]', '19000201', '19000228'],
    ['200002', '[20000201 TO 20000229]', '20000201', '20000229'],
    ['202404', '[20240401 TO 20240430]', '20240401', '20240430'],
    ['2024-12', '[20241201 TO 20241231]', '20241201', '20241231'],
    // A day that exists keeps its spelling, a slash date excepted.
    ['20240229', '20240229', '20240229', '20240229'],
    ['20000229', '20000229', '20000229', '20000229'],
    ['2024-02-29', '"2024-02-29"', '2024-02-29', '2024-02-29'],
    ['2024-1-5', '"2024-1-5"', '2024-1-5', '2024-1-5'],
    ['2/29/2024', '"2024-02-29"', '2024-02-29', '2024-02-29'],
    // A day past the end of its month: the month's last day, where that is compared.
    ['20240231', null, null, '20240229'],
    ['20230229', null, null, '20230228'],
    ['19000229', null, null, '19000228'],
    ['20240431', null, null, '20240430'],
    ['2024-02-30', null, null, '20240229'],
    ['2/31/2024', null, null, '20240229'],
    // No such month or day.
    ['20241301', null, null, null],
    ['20240001', null, null, null],
    ['20240100', null, null, null],
    ['20240132', null, null, null],
    ['99999999', null, null, null],
    ['202413', null, null, null],
    ['202400', null, null, null],
    ['2024-13', null, null, null],
    ['2024-0', null, null, null],
    ['2024-1-32', null, null, null],
    ['13/01/2024', null, null, null],
    ['01/00/2024', null, null, null],
  ];
  const outcome = (search: string) => (rejection(search) === undefined ? sent(search) : null);
  const filled = (template: string, value: string | null) =>
    value === null ? null : `receivedate:${template.replace('@', value)}`;

  describe.each(FORMS)('%s', (form, term, first, last) => {
    const unquoted = term?.replace(/^"(.*)"$/, '$1') ?? null;

    it('as a term', () => {
      expect(outcome(`receivedate:${form}`)).toBe(filled('@', term));
      expect(outcome(`receivedate:(${form})`)).toBe(filled('(@)', term));
      expect(outcome(`receivedate:(x OR (${form}))`)).toBe(filled('(x OR (@))', term));
      const quoted = term?.startsWith('[') ? term : unquoted && `"${unquoted}"`;
      expect(outcome(`receivedate:"${form}"`)).toBe(filled('@', quoted));
      expect(outcome(`receivedate:("${form}")`)).toBe(filled('(@)', quoted));
    });

    it.each(['[@ TO *]', '["@" TO *]', '>=@', '{* TO @}', '[* TO @}', '<@', '([@ TO *])', '(<@)'])(
      'where the first day is compared: %s',
      (template) => {
        expect(outcome(filled(template, form) as string)).toBe(filled(template, first));
      },
    );

    it.each(['[* TO @]', '[* TO "@"]', '<=@', '{@ TO *}', '{@ TO *]', '>@', '([* TO @])', '(>@)'])(
      'where the last day is compared: %s',
      (template) => {
        expect(outcome(filled(template, form) as string)).toBe(filled(template, last));
      },
    );
  });

  it.each([
    ['receivedate:[2024 TO 2025]', 'receivedate:[20240101 TO 20251231]'], // 1,320,781 → 2,626,900
    ['receivedate:{2023 TO 2025}', 'receivedate:{20231231 TO 20250101}'],
    ['receivedate:[2024 TO 2025}', 'receivedate:[20240101 TO 20250101}'],
    ['receivedate:[2024 TO 20240615]', 'receivedate:[20240101 TO 20240615]'],
    ['receivedate:[2024-01 TO 2024-03]', 'receivedate:[20240101 TO 20240331]'], // 227,187 → 325,806
    // 1,508 → 1,319,106
    ['receivedate:(>=2024 AND <=2024)', 'receivedate:(>=20240101 AND <=20241231)'],
    [
      'receivedate:(2024 or 2025-01)',
      'receivedate:([20240101 TO 20241231] OR [20250101 TO 20250131])',
    ],
    ['receivedate:> 2024', 'receivedate:>20241231'],
    ["receivedate:'2024'", 'receivedate:[20240101 TO 20241231]'],
    ['receivedate:[2024+to+2025]', 'receivedate:[20240101 TO 20251231]'],
    [
      'NOT receivedate:2024 -receivedate:2023 +receiptdate:2022',
      'NOT receivedate:[20240101 TO 20241231] -receivedate:[20230101 TO 20231231] +receiptdate:[20220101 TO 20221231]',
    ],
    // The range ends the value, so the word after it is no part of one.
    ['receivedate:2024 and aspirin', 'receivedate:[20240101 TO 20241231] AND aspirin'],
  ])('sends %s as %s', (search, expected) => {
    expect(sent(search)).toBe(expected);
  });

  it.each([
    ['2024*', '[20240101 TO 20241231]'], // 0 → 1,319,106
    ['"2024*"', '[20240101 TO 20241231]'],
    ['202402*', '[20240201 TO 20240229]'],
    ['2024-02*', '[20240201 TO 20240229]'],
    ['(2024* OR 2025*)', '([20240101 TO 20241231] OR [20250101 TO 20251231])'],
  ])('reads a wildcard after a year or month as all of it: %s', (value, expected) => {
    expect(sent(`receivedate:${value}`)).toBe(`receivedate:${expected}`);
  });

  it('follows the same rules in the dashed form on drug/shortages', () => {
    const shortage = (search: string) => sent(search, 'drug/shortages');
    // 0 → 1,603, and 0 → 121
    expect(shortage('update_date:2026')).toBe('update_date:[2026-01-01 TO 2026-12-31]');
    expect(shortage('update_date:2026-11')).toBe('update_date:[2026-11-01 TO 2026-11-30]');
    expect(shortage('update_date:>2026')).toBe('update_date:>2026-12-31');
    expect(shortage('update_date:[20260201 TO 20260231]')).toBe(
      'update_date:[2026-02-01 TO 2026-02-28]',
    );
    expect(rejection('update_date:20260231', 'drug/shortages')).toBe(
      'update_date holds "20260231", a date that does not exist: February 2026 ends on 2026-02-28. To fix it, write that day or another date that exists.',
    );
    expect(rejection('update_date:>=2026-13', 'drug/shortages')).toBe(
      'update_date holds "2026-13", which is not a date: there is no month 13. To fix it, write a day as YYYY-MM-DD or a whole month as YYYY-MM.',
    );
  });

  it('covers every date field the catalog lists', () => {
    const fields = getCatalogedEndpoints().flatMap((endpoint) =>
      (getFieldGroups(endpoint) ?? [])
        .flatMap((group) => group.fields)
        .filter((field) => field.type === 'date')
        .map(({ path }) => [endpoint, path] as const),
    );
    expect(fields).toHaveLength(66);
    for (const [endpoint, path] of fields) {
      expect(sent(`${path}:2024`, endpoint)).toBe(
        endpoint === 'drug/shortages'
          ? `${path}:[2024-01-01 TO 2024-12-31]`
          : `${path}:[20240101 TO 20241231]`,
      );
      expect(rejection(`${path}:20240231`, endpoint)).toContain(`${path} holds "20240231"`);
    }
  });
});

describe('the rejection of a date that does not exist (#155)', () => {
  it.each([
    [
      'receivedate:20240231',
      'receivedate holds "20240231", a date that does not exist: February 2024 ends on 20240229. To fix it, write that day or another date that exists.',
    ],
    [
      'serious:1 AND receivedate:(20240101 OR >=2023-02-29)',
      'receivedate holds "2023-02-29", a date that does not exist: February 2023 ends on 20230228. To fix it, write that day or another date that exists.',
    ],
    [
      'receivedate:["4/31/2024" TO *]',
      'receivedate holds "4/31/2024", a date that does not exist: April 2024 ends on 20240430. To fix it, write that day or another date that exists.',
    ],
    [
      'receivedate:[20241301 TO *]',
      'receivedate holds "20241301", which is not a date: there is no month 13. To fix it, write a day as YYYYMMDD or a whole month as YYYYMM.',
    ],
    [
      'receivedate:202413*',
      'receivedate holds "202413*", which is not a date: there is no month 13. To fix it, write a day as YYYYMMDD or a whole month as YYYYMM.',
    ],
    [
      'receivedate:<=01/32/2024',
      'receivedate holds "01/32/2024", which is not a date: there is no day 32. To fix it, write a day as YYYYMMDD or a whole month as YYYYMM.',
    ],
  ])('says what is wrong with %s and what to write', (search, message) => {
    expect(rejection(search)).toBe(message);
  });

  it('names the first of several', () => {
    expect(rejection('receivedate:20240231 AND receiptdate:20241301')).toContain('"20240231"');
    expect(rejection('receiptdate:20241301 AND receivedate:20240231')).toContain('"20241301"');
  });

  it('comes after the delimiter check and before the one for a value with no letter or digit', () => {
    expect(rejection('receivedate:20240231 AND (serious:1')).toContain('leaves a group open');
    expect(
      rejection('recalling_firm:"..." AND report_date:20240231', 'food/enforcement'),
    ).toContain('report_date holds "20240231"');
  });

  // A range in place of the unclosed phrase would hide the fault.
  it('leaves an unclosed phrase holding a year to the delimiter check', () => {
    expect(rejection('receivedate:"2024')).toContain('unterminated double quote');
    expect(rejection('receivedate:[2024 TO 2025')).toContain('leaves a range open');
  });
});

// The slash of `>=01/2024` opens a regular expression in Lucene, which hid the clauses after it.
describe('a slash date after a comparator, beside other clauses', () => {
  it.each([
    [
      'receivedate:>=01/2024 AND receivedate:<=06/2024',
      'receivedate:>=20240101 AND receivedate:<=20240630',
    ],
    [
      'receivedate:>= 2024/1 AND receivedate:< 2024/7',
      'receivedate:>=20240101 AND receivedate:<20240701',
    ],
    [
      `receivedate:<1/2020 OR receivedate:['2024-01' to 2024-03]`,
      'receivedate:<20200101 OR receivedate:["20240101" TO 20240331]',
    ],
    ['receivedate:(>=01/2024 AND <"6/2024")', 'receivedate:(>=20240101 AND <20240601)'],
    ['receivedate:(<=1969/1 OR 03/2022)', 'receivedate:(<=19690131 OR [20220301 TO 20220331])'],
    [
      'receivedate:>1/2024 AND patient.drug.medicinalproduct:/asp.*/',
      'receivedate:>20240131 AND patient.drug.medicinalproduct:/asp.*/',
    ],
  ])('%s goes out as %s', (search, expected) => {
    expect(sent(search)).toBe(expected);
    expect(sent(expected)).toBe(expected);
  });

  it.each([
    'patient.drug.medicinalproduct:/a >1/',
    'patient.drug.medicinalproduct:"x >1/2024 y"',
    'serious:1 AND patient.drug.medicinalproduct:/a.*/ AND receivedate:>=20240101',
  ])('leaves %s as written', (search) => {
    expect(sent(search)).toBe(search);
  });
});

// openFDA answers these with none, or after a comparator with every report since its year.
describe('a slash date written year first, or without its day', () => {
  it.each([
    ['receivedate:2024/01/05', 'receivedate:"2024-01-05"'],
    ['receivedate:"2024/1/5"', 'receivedate:"2024-01-05"'],
    ['receivedate:[2024/01/01 TO "2024/01/05"]', 'receivedate:[2024-01-01 TO "2024-01-05"]'],
    ['receivedate:>=2024/01/05', 'receivedate:>=2024-01-05'],
    ['receivedate:> 2024/01/05', 'receivedate:>2024-01-05'],
    ['receivedate:(>=2024/01/05 AND <2024/02/01)', 'receivedate:(>=2024-01-05 AND <2024-02-01)'],
    ['receivedate:2024/01', 'receivedate:[20240101 TO 20240131]'],
    ['receivedate:"01/2024"', 'receivedate:[20240101 TO 20240131]'],
    ['receivedate:[01/2024 TO 2/2024]', 'receivedate:[20240101 TO 20240229]'],
    ['receivedate:>2024/01', 'receivedate:>20240131'],
    ['receivedate:>= 1/2024 AND serious:1', 'receivedate:>=20240101 AND serious:1'],
    ['receivedate:<=2024/02/31', 'receivedate:<=20240229'],
  ])('sends %s as %s', (search, expected) => {
    expect(sent(search)).toBe(expected);
    expect(sent(expected)).toBe(expected);
  });

  it('takes the dashed form on drug/shortages', () => {
    expect(sent('update_date:2026/1/5', 'drug/shortages')).toBe('update_date:"2026-01-05"');
    expect(sent('update_date:1/2026', 'drug/shortages')).toBe(
      'update_date:[2026-01-01 TO 2026-01-31]',
    );
  });

  it.each(['receivedate:2024/13/05', 'receivedate:>=2024/13/05', 'receivedate:13/2024'])(
    'rejects %s, month 13',
    (search) => {
      expect(rejection(search)).toContain('there is no month 13');
    },
  );

  it('is named by the hint on a field the catalog does not list', () => {
    expect(uncatalogedSlashDateHint('drug/event', 'custom_date:"2024/01/05"', 0)).toContain(
      'write it as YYYYMMDD (e.g. 20240105) or YYYY-MM-DD (e.g. 2024-01-05)',
    );
  });
});

describe('values that are no calendar date keep their spelling (#155)', () => {
  it.each([
    'receivedate:*',
    'receivedate:[* TO *]',
    'receivedate:1704067200000', // 1,508
    'receivedate:[1704067200000 TO 1735603200000]',
    'receivedate:>=1704067200000',
    'receivedate:[now-1y TO now]', // 1,067,817
    'receivedate:[now-1y/y TO now]',
    'receivedate:>=now-30d',
    'receivedate:"2024-01-05T00:00:00"',
    'receivedate:[2024-01-05T00:00:00 TO *]',
    'receivedate:"2024-W10"',
    'receivedate:[2024-W10 TO *]',
    'receivedate:"2024-060"',
    'receivedate:2024060',
    'receivedate:"2024/01-05"',
    'receivedate:"2024/01/05/06"',
    'custom_date:"2024/01/05"',
    'receivedate:20240',
    'receivedate:20240*',
    'receivedate:2024-1*',
    'receivedate:20240101*',
    'receivedate:>2024*',
    'receivedate:[2024* TO *]',
    'receivedate:">=2024"',
    'receivedate:"2024 2025"',
    'receivedate:/2024/',
    'receivedate:\\2024',
    'receivedate.exact:2024',
    'receivedate.exact:20240231',
    'receivedate.exact:[2024 TO 2025]',
    'custom_date:2024',
    'custom_date:>20240231',
    'custom_date:(20241301 OR 2024)',
    'serious:2024',
    'patient.patientweight:>100',
    'patient.patientweight:(>=100 AND <=2024)',
    '_exists_:receivedate',
    'x:"receivedate:2024"',
    '2024',
  ])('sends %s as written', (search) => {
    expect(sent(search)).toBe(search);
  });

  it.each([
    ['cosmetic/event', 'event_date:2024'],
    ['cosmetic/event', 'event_date:"20240231"'],
    ['drug/shortages', 'update_date:[now-30d TO now]'], // 994
    ['drug/shortages', 'update_date:1795132800000'],
  ])('sends %s %s as written', (endpoint, search) => {
    expect(sent(search, endpoint)).toBe(search);
  });
});

describe('the date step as a whole (#155)', () => {
  const VALUES = [
    '2024',
    '"2024-01"',
    '202401*',
    '20240105',
    '1/5/2024',
    '2024-1-5',
    '*',
    'now-1y',
  ];
  const BOUNDS = ['2024', '2024-01', '20240231', '1/5/2024', '"2024"', '*'];
  const searches = [
    ...VALUES.flatMap((value) => [
      `d:${value}`,
      `d:(${value} or x:1)`,
      `d:(${value} not ${value})`,
    ]),
    ...BOUNDS.flatMap((bound) => [
      `d:{${bound} TO 2025]`,
      `d:[2020 TO ${bound}]`,
      `d:<=${bound}`,
      `d:(>${bound} and foo)`,
    ]),
  ];

  it.each(['drug/event', 'drug/shortages'])(
    'changes nothing on a second pass over %s',
    (endpoint) => {
      const field = endpoint === 'drug/event' ? 'receivedate' : 'update_date';
      for (const search of searches) {
        const once = normalizeSearch(endpoint, search.replaceAll('d:', `${field}:`)).search;
        expect(normalizeSearch(endpoint, once).search, search).toBe(once);
      }
    },
  );

  const repeated = (text: string) => (n: number) => text.repeat(Math.ceil(n / text.length));

  it.each([
    ['years', repeated('receivedate:2024 ')],
    ['years in one field group', (n: number) => `receivedate:(${repeated('2024 ')(n)})`],
    ['slash dates after comparators', repeated('receivedate:>=1/5/2024 ')],
    ['slash runs after comparators', repeated('receivedate:>=1/5/2024/ ')],
    ['ranges of months', repeated('receivedate:[2024-01 TO 202402] ')],
    ['one long digit run', (n: number) => `receivedate:${'2'.repeat(n)}`],
    ['one long comparator', (n: number) => `receivedate:>${'2'.repeat(n)}`],
    ['nested field groups', repeated('receivedate:(2024 ')],
  ])('stays linear on %s', { timeout: 0 }, (_name, build) => {
    const run = (search: string) => {
      try {
        return prepareSearch('drug/event', search, ctx);
      } catch (error) {
        return error;
      }
    };
    const { t5k, t320k } = linearTiming(run, build(5_000), build(320_000));
    expect(t320k / t5k).toBeLessThan(256);
    expect(t320k).toBeLessThan(500_000);
  });
});

describe('uncatalogedSlashDateHint (#145)', () => {
  it('names an uncataloged path carrying a quoted M/D/YYYY date on a zero-match page', () => {
    const hint = uncatalogedSlashDateHint('drug/event', 'custom_date:"01/20/2024"', 0);
    expect(hint).toContain('`custom_date`');
    expect(hint).toContain('`01/20/2024`');
    expect(hint).toContain('YYYYMMDD (e.g. 20240120)');
    expect(hint).toContain('YYYY-MM-DD (e.g. 2024-01-20)');
  });

  it('also fires on a range bound with a slash date on an uncataloged path', () => {
    const hint = uncatalogedSlashDateHint('drug/event', 'custom_date:[1/5/2024 TO *]', 0);
    expect(hint).toContain('`custom_date`');
    expect(hint).toContain('20240105');
    expect(hint).toContain('2024-01-05');
  });

  it('stays silent when matches were found (total > 0)', () => {
    expect(uncatalogedSlashDateHint('drug/event', 'custom_date:"01/20/2024"', 1)).toBeUndefined();
  });

  it('stays silent on cataloged date fields and cataloged non-date fields', () => {
    expect(uncatalogedSlashDateHint('drug/event', 'receiptdate:"01/20/2024"', 0)).toBeUndefined();
    expect(
      uncatalogedSlashDateHint('cosmetic/event', 'event_date:"01/20/2024"', 0),
    ).toBeUndefined();
    expect(
      uncatalogedSlashDateHint('drug/event', 'patient.drug.medicinalproduct:"01/20/2024"', 0),
    ).toBeUndefined();
  });

  it('stays silent on non-calendar slash values and searches without slashes', () => {
    expect(uncatalogedSlashDateHint('drug/event', 'custom_date:"13/45/2024"', 0)).toBeUndefined();
    expect(uncatalogedSlashDateHint('drug/event', 'custom_date:"2/30/2024"', 0)).toBeUndefined();
    expect(uncatalogedSlashDateHint('drug/event', 'custom_date:"a/b"', 0)).toBeUndefined();
    expect(uncatalogedSlashDateHint('drug/event', 'custom_date:20240120', 0)).toBeUndefined();
    expect(uncatalogedSlashDateHint('drug/event', undefined, 0)).toBeUndefined();
  });

  it('stays linear on long inputs', { timeout: 0 }, () => {
    const build = (n: number) =>
      `${'custom_field:"a/b" AND '.repeat(Math.ceil(n / 23))}x:"1/2/2024"`;
    const { t5k, t320k } = linearTiming(
      (q) => uncatalogedSlashDateHint('drug/event', q, 0),
      build(5_000),
      build(320_000),
    );
    expect(t320k / t5k).toBeLessThan(256);
    expect(t320k).toBeLessThan(500_000);
  });
});
