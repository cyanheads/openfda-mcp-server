/**
 * @fileoverview Tests for the `search` clause scanner: the field paths a search
 * names, and the source spans of each field clause's value.
 * @module tests/mcp-server/tools/search-clauses.test
 */

import { describe, expect, it } from 'vitest';
import {
  type FieldClause,
  fieldPathsNamed,
  parseSearch,
  scanFieldClauses,
} from '@/mcp-server/tools/search-clauses.js';
import { normalizeSearch } from '@/mcp-server/tools/search-expression.js';
import { itStaysLinear } from '../../helpers/search-shapes.js';

describe('fieldPathsNamed', () => {
  it.each([
    ['no search text', '', []],
    ['one clause', 'animal.species:"Dog"', ['animal.species']],
    [
      'two clauses joined by AND',
      'drug.active_ingredients.name:"Fluralaner" AND serious_ae:"true"',
      ['drug.active_ingredients.name', 'serious_ae'],
    ],
    ['a repeated field once', 'a.b:x OR a.b:y', ['a.b']],
    [
      'a trailing .exact dropped',
      'patient.reaction.reactionmeddrapt.exact:"NAUSEA"',
      ['patient.reaction.reactionmeddrapt'],
    ],
    ['.exact and the bare path as one', 'a.b.exact:"X" AND a.b:y', ['a.b']],
    ['an _exists_ value', '_exists_:drug.route', ['drug.route']],
    ['a _missing_ value', '_missing_:outcome.medical_status', ['outcome.medical_status']],
    ['a quoted _exists_ value', '_exists_:"drug.route"', ['drug.route']],
    ['an _exists_ value with .exact', '_exists_:a.b.exact', ['a.b']],
    ['a bare term (default field) naming nothing', 'aspirin', []],
    ['a bare phrase naming nothing', '"aspirin tablets"', []],
    ['a field: inside a quoted phrase', 'a:"b:c d:e"', ['a']],
    ['a field: inside a range', 'a:[b:c TO d:e]', ['a']],
    ['a field: inside a regular expression', 'a:/b:c/', ['a']],
    ['an escaped colon inside a term', 'a\\:b:c', ['a\\:b']],
    ['whitespace around the colon', 'a.b : "x" AND c.d: y', ['a.b', 'c.d']],
    ['modifiers before fields', '+a:x -b:y !c:z NOT d:w', ['a', 'b', 'c', 'd']],
    ['a field group', 'a.b:(x OR y) AND c:z', ['a.b', 'c']],
    ['an explicit field inside a field group', 'a:(b:x)', ['b']],
    ['an _exists_ field group', '_exists_:(a.b OR c.d)', ['a.b', 'c.d']],
    [
      'groups nested three deep',
      '(a:1 AND (b:2 OR (c:3 AND d.exact:4))) AND e:5',
      ['a', 'b', 'c', 'd', 'e'],
    ],
    ['a boost and a fuzzy suffix', 'a:x^2 AND b:"y z"~3 AND c:w', ['a', 'b', 'c']],
    ['operator words as terms when glued', 'ANDROID:x AND ORACLE:y', ['ANDROID', 'ORACLE']],
    ['&& and || connectors', 'a:x && b:y || c:z', ['a', 'b', 'c']],
    ['a field with no value', 'a: AND b:y', ['b']],
    ['an unclosed group', '(a:x AND (b:y', ['a', 'b']],
    ['an unclosed phrase', 'a:x AND b:"y c:z', ['a', 'b']],
    ['an unclosed range', 'a:[1 TO b:2', ['a']],
    ['stray closers', ') a:x ] b:y } c:z', ['a', 'b', 'c']],
    ['a trailing backslash', 'a:x\\', ['a']],
  ] as const)('names %s', (_label, search, expected) => {
    expect(fieldPathsNamed(search)).toEqual(expected);
  });

  // Handlers read the string after the pipeline has spaced openFDA's URL-form `+`.
  it('reads the URL-form + separators as the handler receives them', () => {
    const { search } = normalizeSearch('drug/event', 'a.b:"x"+AND+c.d:[1+TO+2]+e:f');
    expect(fieldPathsNamed(search)).toEqual(['a.b', 'c.d', 'e']);
  });
});

describe('scanFieldClauses', () => {
  /** The text each value span covers, so the spans read back as the caller wrote them. */
  const spanned = (search: string, clauses: FieldClause[]) =>
    clauses.map(({ field, value }) => {
      if (value.kind === 'range') {
        return {
          field,
          bounds: value.bounds.map((b) => [search.slice(b.span.start, b.span.end), b.quoted]),
          lowerInclusive: value.lowerInclusive,
          upperInclusive: value.upperInclusive,
        };
      }
      const text = search.slice(value.span.start, value.span.end);
      return value.kind === 'term'
        ? { field, kind: value.kind, text, quoted: value.quoted }
        : { field, kind: value.kind, text };
    });

  it('reads slash terms before regexp syntax without swallowing following clauses', () => {
    const search = 'x:a/b AND (y:1/2/2024 OR z:/a"b/)';
    expect(spanned(search, scanFieldClauses(search))).toEqual([
      { field: 'x', kind: 'term', text: 'a/b', quoted: false },
      { field: 'y', kind: 'term', text: '1/2/2024', quoted: false },
      { field: 'z', kind: 'regexp', text: 'a"b' },
    ]);
  });

  it('reports a bare term value with its offsets', () => {
    expect(scanFieldClauses('update_date:20261120')).toEqual([
      {
        field: 'update_date',
        value: { kind: 'term', quoted: false, span: { start: 12, end: 20 } },
      },
    ]);
  });

  it('reports a quoted value by the characters between its quotes', () => {
    expect(scanFieldClauses('update_date:"2026-11-20"')).toEqual([
      { field: 'update_date', value: { kind: 'term', quoted: true, span: { start: 13, end: 23 } } },
    ]);
  });

  it('reports each range bound with its offsets, TO left out', () => {
    expect(scanFieldClauses('d:[20260101 TO 20261231]')).toEqual([
      {
        field: 'd',
        value: {
          kind: 'range',
          bounds: [
            { quoted: false, span: { start: 3, end: 11 } },
            { quoted: false, span: { start: 15, end: 23 } },
          ],
          lowerInclusive: true,
          upperInclusive: true,
        },
      },
    ]);
  });

  it.each([
    [
      'an exclusive range',
      'd:{1 TO 9}',
      [
        ['1', false],
        ['9', false],
      ],
      false,
      false,
    ],
    [
      'a half-open range',
      'd:[1 TO 9}',
      [
        ['1', false],
        ['9', false],
      ],
      true,
      false,
    ],
    [
      'quoted bounds',
      'd:["2026-01-01" TO "2026 12 31"]',
      [
        ['2026-01-01', true],
        ['2026 12 31', true],
      ],
      true,
      true,
    ],
    [
      'an open upper bound',
      'd:[20260101 TO *]',
      [
        ['20260101', false],
        ['*', false],
      ],
      true,
      true,
    ],
    [
      'a range without TO',
      'd:[1 9]',
      [
        ['1', false],
        ['9', false],
      ],
      true,
      true,
    ],
    [
      'extra spaces inside',
      'd:[  1   TO   9  ]',
      [
        ['1', false],
        ['9', false],
      ],
      true,
      true,
    ],
    [
      'an escaped closer inside a bound',
      'd:[a\\]b TO c]',
      [
        ['a\\]b', false],
        ['c', false],
      ],
      true,
      true,
    ],
    [
      'an unclosed range',
      'd:[1 TO 9',
      [
        ['1', false],
        ['9', false],
      ],
      true,
      true,
    ],
    [
      'an unclosed quoted bound',
      'd:["1 TO 9]',
      [
        ['"1', false],
        ['9', false],
      ],
      true,
      true,
    ],
  ] as const)('reads %s', (_label, search, bounds, lowerInclusive, upperInclusive) => {
    expect(spanned(search, scanFieldClauses(search))).toEqual([
      { field: 'd', bounds, lowerInclusive, upperInclusive },
    ]);
  });

  // `drug.number_of_defective_items:>1` and `{1 TO *]` both match 2,399 animal reports.
  it.each([
    ['d:>5', '5', { lowerInclusive: false, upperInclusive: true, open: 'upper' }],
    ['d:>=2024-01-05', '2024-01-05', { lowerInclusive: true, upperInclusive: true, open: 'upper' }],
    ['d:<m', 'm', { lowerInclusive: true, upperInclusive: false, open: 'lower' }],
    ['d:<=-5', '-5', { lowerInclusive: true, upperInclusive: true, open: 'lower' }],
  ])('reads %s as a range open on one side', (search, bound, sides) => {
    expect(scanFieldClauses(search)).toEqual([
      {
        field: 'd',
        value: {
          kind: 'range',
          bounds: [
            {
              quoted: false,
              span: { start: search.length - bound.length, end: search.length },
            },
          ],
          ...sides,
        },
      },
    ]);
  });

  it('reads a comparator inside a field group against the group field', () => {
    const search = 'd:(>=5 AND (<9 OR 7))';
    expect(
      parseSearch(search).clauseNodes.map(({ field, value }) => [
        field,
        value.kind,
        value.kind === 'range' && value.open,
      ]),
    ).toEqual([
      ['d', 'range', 'upper'],
      ['d', 'range', 'lower'],
      ['d', 'term', false],
    ]);
  });

  it.each([
    ['a comparator alone', 'd:>=', '>='],
    ['a comparator before punctuation, which openFDA answers with every record', 'd:>...', '>...'],
    ['a comparator before a wildcard, which openFDA matches as a prefix', 'd:>2024*', '>2024*'],
    ['a comparator inside quotes', 'd:">=5"', '>=5'],
  ])('reads %s as a term', (_label, search, text) => {
    expect(spanned(search, scanFieldClauses(search))).toMatchObject([{ kind: 'term', text }]);
  });

  it('reads a comparator with no field as a word', () => {
    expect(parseSearch('>5').root.operands[0]?.node).toMatchObject({
      kind: 'bare',
      value: { kind: 'term' },
    });
  });

  it('lists clauses in source order across nested groups, values as written', () => {
    const search =
      'a.b:"x \\" y" AND (c:[1 TO 2] OR (d.exact:e* AND NOT f:/g.h/)) AND _exists_:i.j';
    expect(spanned(search, scanFieldClauses(search))).toEqual([
      { field: 'a.b', kind: 'term', text: 'x \\" y', quoted: true },
      {
        field: 'c',
        bounds: [
          ['1', false],
          ['2', false],
        ],
        lowerInclusive: true,
        upperInclusive: true,
      },
      { field: 'd.exact', kind: 'term', text: 'e*', quoted: false },
      { field: 'f', kind: 'regexp', text: 'g.h' },
      { field: '_exists_', kind: 'term', text: 'i.j', quoted: false },
    ]);
  });

  it('reports a field group as one clause spanning its contents, explicit fields inside listed', () => {
    const search = 'update_date:(20260101 OR b:"c") AND e:f';
    expect(spanned(search, scanFieldClauses(search))).toEqual([
      { field: 'update_date', kind: 'group', text: '20260101 OR b:"c"' },
      { field: 'b', kind: 'term', text: 'c', quoted: true },
      { field: 'e', kind: 'term', text: 'f', quoted: false },
    ]);
  });

  it('runs an unclosed field group and an unclosed phrase to the end of the string', () => {
    const search = 'a:(x AND b:"y z';
    expect(spanned(search, scanFieldClauses(search))).toEqual([
      { field: 'a', kind: 'group', text: 'x AND b:"y z' },
      { field: 'b', kind: 'term', text: 'y z', quoted: true },
    ]);
  });

  it('finds nothing in a string without field clauses', () => {
    expect(scanFieldClauses('aspirin "two words" [1 TO 2] (x OR y)')).toEqual([]);
  });

  // The consumer's use: rewrite values in place from the spans, right to left.
  it('supports rewriting every value in place, right to left', () => {
    const search = 'd:20260101 AND (d:"20260102" OR d:[20260103 TO 20260104}) AND e:20260105';
    const edits: { span: { start: number; end: number }; text: string }[] = [];
    for (const { field, value } of scanFieldClauses(search)) {
      if (field !== 'd') continue;
      const spans = value.kind === 'range' ? value.bounds.map((b) => b.span) : [];
      if (value.kind === 'term') spans.push(value.span);
      for (const span of spans) {
        const v = search.slice(span.start, span.end);
        edits.push({ span, text: `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}` });
      }
    }
    let out = search;
    for (const { span, text } of edits.sort((x, y) => y.span.start - x.span.start)) {
      out = out.slice(0, span.start) + text + out.slice(span.end);
    }
    expect(out).toBe(
      'd:2026-01-01 AND (d:"2026-01-02" OR d:[2026-01-03 TO 2026-01-04}) AND e:20260105',
    );
  });
});

describe('search clause scanner timing', { timeout: 0 }, () => {
  itStaysLinear('fieldPathsNamed', fieldPathsNamed);
  itStaysLinear('scanFieldClauses', scanFieldClauses);
});
