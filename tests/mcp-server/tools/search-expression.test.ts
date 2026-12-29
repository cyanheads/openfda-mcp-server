/**
 * @fileoverview The shared `search` input: which `+` it reads as a space (#75),
 * the whitespace it reads as a space and the characters its guard refuses
 * (#103), the hyphenated terms it quotes (#101), every Lucene form it keeps as
 * written, the schema contract it keeps, and the empty-result hint for a `+`
 * inside a quoted phrase. Totals in the comments are api.fda.gov's answers for
 * the string as sent before and after. Also the linear-time bound on every
 * scanner over caller-sized text. Per-tool wiring is asserted where each tool
 * is tested.
 * @module tests/mcp-server/tools/search-expression.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import {
  assertSearchDelimitersBalanced,
  findSearchDelimiterFault,
  foldSmartPunctuation,
  malformedSearchError,
  normalizeSearch,
  phrasePlusHint,
  prepareSearch,
  SEARCH_REFUSED_CHARACTER,
  SEARCH_WHITESPACE,
  searchInput,
  smartPunctuationNotice,
  wholeValueHint,
} from '@/mcp-server/tools/search-expression.js';
import { linearTiming } from '../../helpers/cpu-timing.js';

const parse = (search: string) => normalizeSearch('drug/event', search).search;

describe('slash terms and regular expressions (#142)', () => {
  it.each([
    ['x/a-b', '"x/a-b"'],
    ['a/b/c', '"a/b/c"'],
    // A decimal beside the slash: 33 recalls hold `0.5mg/mL`.
    ['x:0.5mg/mL', 'x:"0.5mg/mL"'],
    ['x:50mg/1.25mL+AND+y:.5mg/mL', 'x:"50mg/1.25mL" AND y:".5mg/mL"'],
    ['x:A9.5/D3.5/L9.5', 'x:"A9.5/D3.5/L9.5"'],
    ['x:a-1.5/b', 'x:"a-1.5/b"'],
    ['x:1.5-2.5', 'x:1.5-2.5'],
    ['a/b+AND+c/d', '"a/b" AND "c/d"'],
    ['a/b+x:c/d', '"a/b" x:"c/d"'],
    ['+a/b+x:y', '+"a/b"+x:y'],
    ['+x:a/b+y:c/d', '+x:"a/b"+y:"c/d"'],
    ['(+a/b OR (-b/c AND d-e/f))', '(+"a/b" OR (-"b/c" AND "d-e/f"))'],
    ['x:/a"b/+AND+c/d', 'x:/a"b/ AND "c/d"'],
    ['x:/a +b/ AND a:"b"+c:d', 'x:/a +b/ AND a:"b" c:d'],
    ['x:/a\\/b+AND+z/ AND a/b', 'x:/a\\/b+AND+z/ AND "a/b"'],
    ['+/a/ AND x:"b"+c:d', '+/a/ AND x:"b"+c:d'],
    ['x:[a/b+TO+c/d}', 'x:[a/b TO c/d}'],
    ['x:/abc[/ AND d/e', 'x:/abc[/ AND "d/e"'],
    ['x:a*/b/c', 'x:a*/b/c'],
    ['a/b/c*', 'a/b/c*'],
  ])('sends %j as %j', (search, sent) => {
    expect(parse(search)).toBe(sent);
    expect(findSearchDelimiterFault(sent)).toBeUndefined();
  });
  it.each(['x:/foo', 'x:/foo\\/', 'a/b*', 'x:a*/b', 'x:a/b.', 'x:a/1..5'])(
    'rejects an open slash in %j',
    (search) => {
      expect(findSearchDelimiterFault(parse(search))).toBe('unterminated_regexp');
    },
  );
  it('keeps a refused character at its original position before checking any slash', () => {
    const search = 'a/b+AND+receivedate:1/2/2024 AND x:/foo;';
    expect(guard(parse(search))?.message).toContain('";" at position 40,');
  });
  it('finds a phrase-plus hint only outside regexps', () => {
    expect(phrasePlusHint('x:/a"b+c"/', 0)).toBeUndefined();
    expect(phrasePlusHint('x:/a"b+c"/ y:"d+e"', 0)).toContain('"d e"');
  });
});

describe('explicit slash syntax', () => {
  it.each(['a\\/b', '"a/b+c"', 'a:/b\\/c/', 'a:/b\\\\/', 'a:[a/b TO c/d}', 'a:b/c/d*'])(
    'preserves %j',
    (search) => {
      expect(parse(search)).toBe(search);
      expect(guard(parse(search))).toBeUndefined();
    },
  );
});

/** The character at a code point, so no non-ASCII character is written raw into this file. */
const cp = (codePoint: number) => String.fromCodePoint(codePoint);

/** The guard's verdict on `search`: the thrown error, or `undefined` when it passes. */
function guard(search: string): McpError | undefined {
  const ctx = createMockContext({ errors: [malformedSearchError] });
  try {
    assertSearchDelimitersBalanced(search, ctx);
  } catch (error) {
    return error as McpError;
  }
  return;
}

describe('normalizeSearch reads a URL-form + as a space in separator positions', () => {
  it.each([
    // The three calls the issue reproduces: 0 → 435,387; parse_exception → 218,980;
    // 696,420 (occurcountry alone) → 1,404,130.
    [
      'patient.drug.medicinalproduct:"aspirin"+AND+serious:"1"',
      'patient.drug.medicinalproduct:"aspirin" AND serious:"1"',
    ],
    [
      'patient.drug.medicinalproduct:"aspirin" AND receivedate:[20180101+TO+20231231]',
      'patient.drug.medicinalproduct:"aspirin" AND receivedate:[20180101 TO 20231231]',
    ],
    [
      'patient.reaction.reactionmeddrapt:"fatigue"+occurcountry:"ca"',
      'patient.reaction.reactionmeddrapt:"fatigue" occurcountry:"ca"',
    ],
    // parse_exception → 11,906,128.
    ['occurcountry:ca+serious:1', 'occurcountry:ca serious:1'],
  ])('%j → %j', (search, normalized) => {
    expect(parse(search)).toBe(normalized);
  });

  describe('touching a standalone word operator', () => {
    it.each([
      ['a:"x"+OR+b:"y"', 'a:"x" OR b:"y"'],
      ['a:"x"+AND+NOT+b:"y"', 'a:"x" AND NOT b:"y"'],
      ['a:x+AND+b:y', 'a:x AND b:y'],
      ['NOT+a:x', 'NOT a:x'],
      ['+NOT+a:x', ' NOT a:x'],
      ['x+OR+(y)', 'x OR (y)'],
      ['a:(x+OR+y)', 'a:(x OR y)'],
      ['a:ORANGE+NOT+b:y', 'a:ORANGE NOT b:y'],
      ['a:x+AND', 'a:x AND'],
      // Inside a range, either closer.
      ['receivedate:{20180101+TO+20231231}', 'receivedate:{20180101 TO 20231231}'],
      ['receivedate:[20180101+TO+20231231}', 'receivedate:[20180101 TO 20231231}'],
      // A literal plus before the operator stays; only the separator goes.
      ['device_name.exact:Knee++AND+x:y', 'device_name.exact:Knee+ AND x:y'],
      ['device_name.exact:Knee\\++AND+x:y', 'device_name.exact:Knee\\+ AND x:y'],
    ])('%j → %j', (search, normalized) => {
      expect(parse(search)).toBe(normalized);
    });
  });

  describe('right after a closing quote, paren, or bracket', () => {
    it.each([
      // 11,882,971 (serious alone) → 12,065,512, the union.
      [
        'patient.drug.medicinalproduct:"aspirin"+serious:"1"',
        'patient.drug.medicinalproduct:"aspirin" serious:"1"',
      ],
      // 696,420 (occurcountry alone) → 2,013,414.
      [
        '(patient.reaction.reactionmeddrapt:"fatigue" OR patient.reaction.reactionmeddrapt:"nausea")+occurcountry:"ca"',
        '(patient.reaction.reactionmeddrapt:"fatigue" OR patient.reaction.reactionmeddrapt:"nausea") occurcountry:"ca"',
      ],
      ['a:"x"+(b OR c)', 'a:"x" (b OR c)'],
      ['a:"x"+[1 TO 2]', 'a:"x" [1 TO 2]'],
      ['a:[1 TO 2]+b:y', 'a:[1 TO 2] b:y'],
      ['a:{1 TO 2}+b:y', 'a:{1 TO 2} b:y'],
      ['(a:x)+(b:y)', '(a:x) (b:y)'],
      ['"a"+"b"', '"a" "b"'],
      ['a:"AND"+x', 'a:"AND" x'],
      ['a:"x"+', 'a:"x" '],
    ])('%j → %j', (search, normalized) => {
      expect(parse(search)).toBe(normalized);
    });
  });

  describe('between a term and the next field: prefix', () => {
    it.each([
      ['a.b:x+c.d.exact:"y"', 'a.b:x c.d.exact:"y"'],
      ['a:x+_exists_:y', 'a:x _exists_:y'],
      ['_exists_:y+_missing_:z', '_exists_:y _missing_:z'],
      ['a:1.5+b:y', 'a:1.5 b:y'],
      ['a:x*+b:y', 'a:x* b:y'],
      ['a:x?+b:y', 'a:x? b:y'],
      // An escaped character ends a term like any other.
      ['a:x\\)+b:y', 'a:x\\) b:y'],
      ['a:x\\"+b:y', 'a:x\\" b:y'],
      ['a:x\\ +b:y', 'a:x\\  b:y'],
      // Before a clause a lowercase `and` can only be an operator (#154).
      ['a:x+and+b:y', 'a:x AND b:y'],
    ])('%j → %j', (search, normalized) => {
      expect(parse(search)).toBe(normalized);
    });
  });

  // A `+` after an expression is as much a separator as one after a phrase: on drug/enforcement
  // `recalling_firm:/pfiz.*/+classification:"Class III"` answers 1,726, Class III alone, and spaced 1,847.
  describe('right after a regular expression', () => {
    it.each([
      ['a:/x.*/+b:"y"', 'a:/x.*/ b:"y"'],
      ['a:/x.*/+(b OR c)', 'a:/x.*/ (b OR c)'],
      ['(a:/x\\/y/)+b:y', '(a:/x\\/y/) b:y'],
      ['a:/x/+b:/y/+c:z', 'a:/x/ b:/y/ c:z'],
    ])('%j → %j', (search, normalized) => {
      expect(parse(search)).toBe(normalized);
    });

    it.each(['+a:/x/+b:y', 'a:[x/+y TO z]', 'a:/x+y/', 'a:x\\/+(b)'])(
      'leaves %j as sent',
      (search) => {
        expect(parse(search)).toBe(search);
      },
    );
  });

  /*
   * The slash of a month after a comparator opens no regular expression, so it hides no `+` after it.
   * drug/enforcement answers `(report_date:>=20240101)+classification:"Class III"` with 1,726, Class III
   * alone, and the union, spaced, with 3,824.
   */
  describe('after a slash date that follows a comparator', () => {
    it.each([
      ['receivedate:>=01/2024+AND+serious:1', 'receivedate:>=20240101 AND serious:1'],
      ['receivedate:<2024/02+serious:1', 'receivedate:<20240201 serious:1'],
      ['(receivedate:>=01/2024)+serious:1', '(receivedate:>=20240101) serious:1'],
      ['receivedate:>=1/15/2024+AND+serious:1', 'receivedate:>=2024-01-15 AND serious:1'],
      [
        'receivedate:>=01/2024+AND+receiptdate:<=06/2024+AND+serious:1',
        'receivedate:>=20240101 AND receiptdate:<=20240630 AND serious:1',
      ],
      [
        "receivedate:>=01/2024+AND+companynumb:'a b'+serious:1",
        'receivedate:>=20240101 AND companynumb:"a b" serious:1',
      ],
    ])('%j → %j', (search, normalized) => {
      expect(parse(search)).toBe(normalized);
    });
  });

  it('rewrites every separator in one query', () => {
    expect(parse('a:"x"+AND+b:[1+TO+2]+c:y+OR+d:z')).toBe('a:"x" AND b:[1 TO 2] c:y OR d:z');
  });
});

describe('normalizeSearch leaves every other + as sent', () => {
  it.each([
    // Phrase-internal: real data on device/udi (2,326 and 1,703 records as sent).
    'brand_name.exact:"Bausch + Lomb"',
    'brand_name.exact:"EVO/EVO+VISIAN Implantable Collamer Lens"',
    'brand_name:"Bausch + Lomb"',
    'classification:"Class+I"',
    'reason_for_recall:"undeclared+allergen"',
    'patient.reaction.reactionmeddrapt.exact:"INJECTION+SITE+PAIN"',
    'a:"x+AND+y"',
    'a:"x\\"+y"',
    '"+"',
    // In-term and escaped literals: device/510k `Knee+` (6 records as sent).
    'device_name.exact:Knee+',
    'device_name.exact:Knee\\+',
    'device_name.exact:Knee+ AND decision_date:[20200101 TO 20201231]',
    'brand_name.exact:Candulor\\ NFC+',
    'a:"x"\\+b:y',
    // Lucene's required operator: 435,387 (AND) as sent.
    '+patient.drug.medicinalproduct:"aspirin" +serious:"1"',
    '+a:x +b:y',
    'a:x +b:y',
    // Not a separator position.
    'a:x+(b OR c)',
    'a:x+[1 TO 2]',
    'a:(x+y)',
    'a:x+b',
    'a:x+b c:d',
    'a:x+1b:y',
    'receivedate:[2018+0101 TO 20231231]',
    'a:x+ b:y',
    'a:x+-b:y',
    'a:x+!b:y',
    'a:x~+b:y',
    'a:x&&+b:y',
    'a:x+&&+b:y',
    'a:x+||+b:y',
    'a:/re+gex/',
    'a:x+',
    '+',
    // Between two plain words a lowercase operator can be text.
    'a:x+or+b',
    'a:x+ANDROID',
    'a:BAND+b',
    'a:x+TOTAL',
  ])('%j', (search) => {
    expect(parse(search)).toBe(search);
  });

  /*
   * A query that already marks a clause required with a leading `+` is written in
   * Lucene's syntax, where a `+` before the next clause is that operator too:
   * `+…"aspirin"+serious:"1"` answers 435,387 (AND) as sent, and reading the
   * middle `+` as a space would make `serious` optional — 617,928, aspirin alone.
   */
  describe('in a query that uses + as the required operator', () => {
    it.each([
      '+patient.drug.medicinalproduct:"aspirin"+serious:"1"',
      '+a:x+b:y',
      '(+a:"x")+b:"y"',
      'a:x +b:"y"+c:z',
      '+[1 TO 2]+b:y',
    ])('%j stays as sent', (search) => {
      expect(parse(search)).toBe(search);
    });

    it('still reads a + beside a word operator as a space', () => {
      expect(parse('+a:"x"+AND+b:"y"')).toBe('+a:"x" AND b:"y"');
      expect(parse('+a:x AND c:[1+TO+2]')).toBe('+a:x AND c:[1 TO 2]');
    });

    it('does not read a + after escaped whitespace as the operator', () => {
      expect(parse('a:x\\ +b:y AND c:"z"+d:w')).toBe('a:x\\  b:y AND c:"z" d:w');
    });
  });
});

/*
 * Every Lucene form openFDA answers today reaches it meaning what it meant, and
 * none of them trips the guard: quoted phrases, ranges, prefixes, `_exists_`,
 * the required operator, a `-` NOT after whitespace, backslash escapes, and a
 * hyphen anywhere a term is not whole letters and digits.
 */
describe('normalizeSearch keeps every Lucene form openFDA accepts', () => {
  it.each([
    'brand_name:"tylenol extra"',
    'brand_name:"0003-0894"',
    'product_ndc:"0003-0894" AND brand_name:eliquis',
    'report_date:[20200101 TO 20201231]',
    'report_date:{20200101 TO 20201231}',
    'update_date:[2026-11-20 TO 2026-11-20]',
    'recalling_firm:pfiz*',
    'recall_number:D-0123*',
    '_exists_:recall_number',
    '+brand_name:eliquis +dosage_form:tablet',
    // 2 of brand_name:eliquis's 15 — a `-` after whitespace is NOT.
    'brand_name:eliquis -dosage_form:tablet',
    'NOT dosage_form:tablet',
    'reason_for_recall:foo\\(bar',
    'a\\-b',
    '1.5-mg',
    'brand_name:tylenol && brand_name:extra',
    'brand_name:(eliquis OR xarelto)',
    'K213456',
  ])('%j reaches openFDA as written, past the guard', (search) => {
    expect(parse(search)).toBe(search);
    expect(findSearchDelimiterFault(search)).toBeUndefined();
  });

  // Each answers 29 inside "tylenol X extra", as the phrase without it does.
  it.each([..."%&'()*+,-./:<=>@[]_{}".split(''), '\\"', '\\\\'])(
    'passes %j inside a phrase',
    (char) => {
      expect(findSearchDelimiterFault(`brand_name:"tylenol ${char} extra"`)).toBeUndefined();
    },
  );
});

/*
 * openFDA answers HTTP 400 `Search not supported` to a query holding any
 * character outside printable ASCII or any of `! # $ ; ? ^ ` | ~`, inside a
 * phrase, escaped, or bare (#103). Whitespace among them is read as the space it
 * stands for; the rest fail locally as malformed_search.
 */
describe('the refused-character classes (#103)', () => {
  /** ECMAScript's WhiteSpace and LineTerminator code points — what `\s` matches. */
  const WHITESPACE = new Set([
    0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
    0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
  ]);
  const REFUSED_ASCII = new Set([...'!#$;?^`|~'].map((char) => char.codePointAt(0)));

  it('split every code point into accepted, whitespace, or refused, with no overlap', () => {
    const misread: string[] = [];
    const codePoints = [
      ...Array.from({ length: 0x10000 }, (_, n) => n),
      0x10000,
      0x1f600,
      0x10ffff,
    ];
    for (const codePoint of codePoints) {
      const char = cp(codePoint);
      const whitespace = WHITESPACE.has(codePoint);
      const refused =
        !whitespace && (codePoint < 0x20 || codePoint > 0x7e || REFUSED_ASCII.has(codePoint));
      if (
        SEARCH_WHITESPACE.test(char) !== whitespace ||
        SEARCH_REFUSED_CHARACTER.test(char) !== refused
      ) {
        misread.push(codePoint.toString(16));
      }
    }
    expect(misread).toEqual([]);
  });

  it('carry no global flag, so test() and exec() keep no state between calls', () => {
    expect(SEARCH_WHITESPACE.flags).not.toContain('g');
    expect(SEARCH_REFUSED_CHARACTER.flags).not.toContain('g');
  });
});

describe('normalizeSearch reads whitespace openFDA refuses as a space (#103)', () => {
  // Each refused as written; spaced, 49 on drug/ndc.
  it.each([
    ['a tab', '\t'],
    ['a line feed', '\n'],
    ['a carriage return', '\r'],
    ['a vertical tab', '\v'],
    ['a form feed', '\f'],
    ['a no-break space', cp(0xa0)],
    ['an ideographic space', cp(0x3000)],
    ['a line separator', cp(0x2028)],
    ['a zero-width no-break space', cp(0xfeff)],
  ])('%s between clauses', (_label, whitespace) => {
    expect(parse(`brand_name:tylenol${whitespace}AND${whitespace}brand_name:extra`)).toBe(
      'brand_name:tylenol AND brand_name:extra',
    );
  });

  it('turns each such character into one space, so a CRLF is two', () => {
    expect(parse('a:x\r\nb:y')).toBe('a:x  b:y');
  });

  it('reads them inside a phrase and after a backslash too', () => {
    expect(parse('brand_name:"tylenol\textra"')).toBe('brand_name:"tylenol extra"');
    expect(parse('a\\\tb')).toBe('a\\ b');
  });

  it('reads them before the + rule, which then sees a space beside the +', () => {
    expect(parse('a:x\t+b:y')).toBe('a:x +b:y');
    expect(parse('a:x+\tb:y')).toBe('a:x+ b:y');
  });

  it('leaves nothing for the guard to refuse', () => {
    const run = ['\t', '\n', '\r', '\v', '\f', cp(0xa0), cp(0x2029), cp(0x3000)].join('');
    expect(guard(parse(`a:x${run}b:y`))).toBeUndefined();
  });

  it('still rejects a value of only such whitespace as blank', () => {
    expect(searchInput().safeParse(`${cp(0xa0)}\t${cp(0x3000)}`).success).toBe(false);
  });
});

describe('the guard refuses each character openFDA refuses (#103)', () => {
  // Each answers 400 `Search not supported` from openFDA.
  it.each([
    ['brand_name:"Tylenol; Extra"', '";" at position 20'],
    ['brand_name:"Tylenol\\; Extra"', '";" at position 21'],
    ['brand_name:tyl?nol', '"?" at position 15'],
    ['!brand_name:tylenol', '"!" at position 1'],
    ['brand_name:tylenol || brand_name:extra', '"|" at position 20'],
    [`brand_name:"Ozempic${cp(0xae)}"`, 'U+00AE at position 20'],
  ])('%j fails as malformed_search naming %s', (search, named) => {
    const error = guard(search);
    expect(error).toBeInstanceOf(McpError);
    expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error?.data).toMatchObject({ reason: 'malformed_search' });
    expect(error?.message).toContain(named);
  });

  it.each([...'!#$;?^`|~'])('refuses %j bare, inside a phrase, and escaped', (char) => {
    expect(guard(`a:x${char}y`)?.message).toContain(`"${char}" at position 4,`);
    expect(guard(`a:"x ${char} y"`)?.message).toContain(`"${char}" at position 6,`);
    expect(guard(`a:x\\${char}y`)?.message).toContain(`"${char}" at position 5,`);
  });

  it.each([
    [0xae, 'U+00AE'],
    [0x2122, 'U+2122'],
    [0xe9, 'U+00E9'],
    [0xb5, 'U+00B5'],
    [0x01, 'U+0001'],
    [0x7f, 'U+007F'],
    [0x202e, 'U+202E'],
    [0x1f600, 'U+1F600'],
  ])('names code point %i as %s and never echoes the character itself', (codePoint, name) => {
    const message = guard(`a:"x${cp(codePoint)}"`)?.message;
    expect(message).toContain(`${name} at position 5,`);
    expect(message).not.toContain(cp(codePoint));
  });

  it.each([
    ['!', 'Remove it; to exclude a clause, write NOT before it.'],
    ['|', 'Remove it; to join alternatives, write OR between them.'],
    ['?', 'Remove it; for a wildcard, write * (it matches any run of characters).'],
    ['^', 'Remove it; there is no ^ boost operator.'],
    ['~', 'Remove it; there is no ~ fuzzy or proximity operator.'],
    [';', 'Remove it or put a space in its place.'],
    ['#', 'Remove it or put a space in its place.'],
    ['$', 'Remove it or put a space in its place.'],
    ['`', 'Remove it or put a space in its place.'],
  ])('tells the caller what to write instead of %j', (char, advice) => {
    expect(guard(`a:x${char}y`)?.message).toBe(
      `Search query holds "${char}" at position 4, a character no search takes, quoted or escaped. ${advice}`,
    );
  });

  it('says a non-ASCII character has no place in a query at all', () => {
    expect(guard(`brand_name:"Ozempic${cp(0xae)}"`)?.message).toBe(
      'Search query holds U+00AE at position 20, a character no search takes, quoted or escaped. A search takes only printable ASCII: remove it or put a space in its place.',
    );
  });

  /*
   * openFDA stores most accented names unaccented: openfda.brand_name:"Neoral"
   * answers 1 on drug/label, while "N oral" and "Noral" answer 0. Some keep the
   * accent: device_name:ProtegeAI answers 2 on device/510k, prot*g*ai 7. A
   * character whose canonical decomposition, combining marks dropped, is ASCII
   * letters gets both spellings as its advice; the guard still rejects the query.
   */
  it.each([
    [0xe9, 'U+00E9', 'e'],
    [0xc5, 'U+00C5', 'A'],
    [0xf1, 'U+00F1', 'n'],
    [0x212a, 'U+212A', 'K'],
  ])('names the plain letter for code point %i (%s)', (codePoint, name, letter) => {
    const error = guard(`openfda.brand_name:"N${cp(codePoint)}oral"`);
    expect(error?.data).toMatchObject({ reason: 'malformed_search' });
    expect(error?.message).toBe(
      `Search query holds ${name} at position 22, a character no search takes, quoted or escaped. A search takes only printable ASCII: write "${letter}" in its place. Some names keep the accent: * in the letter's place, outside quotes, finds those too.`,
    );
  });

  it.each([
    [0xae, 'U+00AE'],
    [0xf8, 'U+00F8'],
    [0x200b, 'U+200B'],
    [0x963f, 'U+963F'],
    // Folds to "=", which is no letter.
    [0x2260, 'U+2260'],
    // A combining mark alone folds to nothing.
    [0x301, 'U+0301'],
  ])('keeps the remove-or-space advice for code point %i (%s)', (codePoint, name) => {
    expect(guard(`a:"x${cp(codePoint)}"`)?.message).toBe(
      `Search query holds ${name} at position 5, a character no search takes, quoted or escaped. A search takes only printable ASCII: remove it or put a space in its place.`,
    );
  });

  it('reports the first refused character', () => {
    expect(guard(`a:x;y${cp(0xae)}!`)?.message).toContain('";" at position 4,');
  });

  // openFDA's character gate answers before its parser does.
  it('reports a refused character ahead of a delimiter fault', () => {
    expect(guard('brand_name:"Tylenol; Extra')?.message).toContain('";" at position 20,');
    expect(guard('(a:x;y')?.message).toContain('";" at position 5,');
  });

  it('still reports a delimiter fault when no character is refused', () => {
    expect(guard('brand_name:"Tylenol Extra')?.message).toMatch(/unterminated double quote/);
  });

  // Each answers 29 inside "tylenol X extra"; && answers 49, as AND does.
  it.each([..."%&'()*+,-./:<=>@[]_{}".split(''), '\\"', '\\\\'])(
    'passes %j inside a phrase',
    (char) => {
      expect(guard(`brand_name:"tylenol ${char} extra"`)).toBeUndefined();
    },
  );

  it.each([
    'brand_name:tylenol && brand_name:extra',
    'brand_name:tyl*nol',
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  ])('passes %j', (search) => {
    expect(guard(search)).toBeUndefined();
  });

  it('advertises the refused characters and values in its when and recovery', () => {
    expect(malformedSearchError.when).toMatch(/character no search takes/);
    expect(malformedSearchError.when).toContain('a date that does not exist');
    expect(malformedSearchError.recovery).toMatch(/character or value the message names/);
  });
});

describe('smart punctuation folding and contextual refusal (#147)', () => {
  it('folds curly double quotes always, before + separator normalization', () => {
    const query = `patient.reaction.reactionmeddrapt:${cp(0x201c)}liver injury${cp(0x201d)}+AND+serious:1`;
    expect(parse(query)).toBe('patient.reaction.reactionmeddrapt:"liver injury" AND serious:1');

    // A + inside curly quotes is kept as literal data, just like straight quotes.
    const plusInside = `brand_name.exact:${cp(0x201c)}Bausch + Lomb${cp(0x201d)}+AND+a:b`;
    expect(parse(plusInside)).toBe('brand_name.exact:"Bausch + Lomb" AND a:b');

    // A + right after a closing curly quote reads as a separator.
    const plusAfter = `a:${cp(0x201c)}x${cp(0x201d)}+b:y`;
    expect(parse(plusAfter)).toBe('a:"x" b:y');
  });

  it('folds curly apostrophes only between two letters', () => {
    expect(foldSmartPunctuation(`Children${cp(0x2019)}s Motrin`)).toEqual({
      text: "Children's Motrin",
      folds: [{ codePoint: 'U+2019', to: "'" }],
    });
    expect(foldSmartPunctuation(`O${cp(0x2018)}Brien`)).toEqual({
      text: "O'Brien",
      folds: [{ codePoint: 'U+2018', to: "'" }],
    });
    // Accented letter adjacent to curly apostrophe still counts as a letter.
    expect(foldSmartPunctuation(`Caf${cp(0xe9)}${cp(0x2019)}s`).text).toBe(`Caf${cp(0xe9)}'s`);

    // Not between two letters: stays untouched for the refused-character guard.
    for (const raw of [
      `reactionmeddrapt:${cp(0x2018)}liver injury${cp(0x2019)}`,
      `${cp(0x2019)}s`,
      `s${cp(0x2019)}`,
      `1${cp(0x2019)}2`,
      `a${cp(0x2019)} b`,
    ]) {
      expect(foldSmartPunctuation(raw)).toEqual({ text: raw, folds: [] });
    }
  });

  it.each([0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212])(
    'folds dash code point %i to "-" between letters or digits and quotes joined terms',
    (codePoint) => {
      const dash = cp(codePoint);
      const query = `recall_number:D${dash}0140${dash}2027`;
      expect(parse(query)).toBe('recall_number:"D-0140-2027"');
      const folded = foldSmartPunctuation(query);
      expect(folded.text).toBe('recall_number:D-0140-2027');
      expect(folded.folds).toHaveLength(1);
      expect(folded.folds[0]?.to).toBe('-');
    },
  );

  it('leaves dashes outside letter/digit boundaries unfolded', () => {
    for (const raw of [
      `${cp(0x2013)}serious:1`,
      `reason_for_recall:aspirin ${cp(0x2013)} ibuprofen`,
      `recall_number:D${cp(0x2013)}`,
      `recall_number:${cp(0x2013)}0140`,
      `a${cp(0x2013)}${cp(0x2013)}b`,
    ]) {
      expect(foldSmartPunctuation(raw)).toEqual({ text: raw, folds: [] });
    }
  });

  it('deduplicates folded code points in order of appearance and stays silent on ASCII', () => {
    const query = `a:${cp(0x201c)}x${cp(0x201d)} AND b:D${cp(0x2013)}0140${cp(0x2013)}2027 AND c:${cp(0x201c)}y${cp(0x201d)}`;
    const { folds } = foldSmartPunctuation(query);
    expect(smartPunctuationNotice(folds)).toBe(
      'Folded smart punctuation to ASCII (U+201C -> ", U+201D -> ", U+2013 -> -).',
    );
    expect(
      smartPunctuationNotice(foldSmartPunctuation('a:"x" AND b:D-0140-2027').folds),
    ).toBeUndefined();
  });

  it('refuses single-quoted phrases with straight double-quote advice', () => {
    const query = `reactionmeddrapt:${cp(0x2018)}liver injury${cp(0x2019)}`;
    const error = guard(parse(query));
    expect(error?.data).toMatchObject({ reason: 'malformed_search' });
    expect(error?.message).toContain('U+2018 at position 18,');
    expect(error?.message).toContain(
      'use straight double quotes for a phrase, e.g. "liver injury".',
    );

    // Unclosed single quote falls back to generic double-quote phrase advice.
    const unclosed = guard(parse(`reactionmeddrapt:${cp(0x2018)}liver`));
    expect(unclosed?.message).toContain('use straight double quotes ("...") for a phrase');
  });

  it('refuses clause-leading dashes with NOT advice and spaced dashes with dash/NOT advice', () => {
    const leading = guard(parse(`${cp(0x2013)}serious:1`));
    expect(leading?.data).toMatchObject({ reason: 'malformed_search' });
    expect(leading?.message).toContain('U+2013 at position 1,');
    expect(leading?.message).toContain('write NOT serious:1');

    const grouped = guard(parse(`(${cp(0x2013)}serious:1)`));
    expect(grouped?.message).toContain('U+2013 at position 2,');
    expect(grouped?.message).toContain('write NOT serious:1');

    const spaced = guard(parse(`reason_for_recall:aspirin ${cp(0x2013)} ibuprofen`));
    expect(spaced?.data).toMatchObject({ reason: 'malformed_search' });
    expect(spaced?.message).toContain('U+2013 at position 27,');
    expect(spaced?.message).toContain('write "-" inside a term or NOT before a clause');
  });

  it('preserves the 1-based position of a refused character after a fold', () => {
    const afterQuotes = `a:${cp(0x201c)}x${cp(0x201d)} AND b:${cp(0xe9)}`;
    const err1 = guard(parse(afterQuotes));
    expect(err1?.message).toContain(`U+00E9 at position ${afterQuotes.indexOf(cp(0xe9)) + 1},`);
    expect(err1?.message).toContain('write "e" in its place.');

    const afterDash = `recall_number:D${cp(0x2013)}0140${cp(0x2013)}2027 AND x:${cp(0xe9)}`;
    const err2 = guard(parse(afterDash));
    expect(err2?.message).toContain(`U+00E9 at position ${afterDash.indexOf(cp(0xe9)) + 1},`);

    const afterQuotesSingle = `a:${cp(0x201c)}x${cp(0x201d)} AND b:${cp(0x2018)}y${cp(0x2019)}`;
    const err3 = guard(parse(afterQuotesSingle));
    expect(err3?.message).toContain(
      `U+2018 at position ${afterQuotesSingle.indexOf(cp(0x2018)) + 1},`,
    );
    expect(err3?.message).toContain('"y"');
  });

  it('returns search and searchNotice from prepareSearch and stays silent on ASCII', () => {
    const ctx = createMockContext({ errors: [malformedSearchError] });
    const folded = prepareSearch(
      'drug/event',
      `patient.reaction.reactionmeddrapt:${cp(0x201c)}liver injury${cp(0x201d)}`,
      ctx,
    );
    expect(folded.search).toBe('patient.reaction.reactionmeddrapt:"liver injury"');
    expect(folded.searchNotice).toBe(
      'Folded smart punctuation to ASCII (U+201C -> ", U+201D -> ").',
    );

    const ascii = prepareSearch(
      'drug/event',
      'patient.reaction.reactionmeddrapt:"liver injury"',
      ctx,
    );
    expect(ascii.search).toBe('patient.reaction.reactionmeddrapt:"liver injury"');
    expect(ascii.searchNotice).toBeUndefined();
  });
});

/*
 * An unquoted term of letters and digits joined by hyphens is one Lucene term,
 * which openFDA's analyzer splits into its parts and ORs (#101):
 * `recall_number:D-0123-2024` answers the 18,148 of `recall_number:(D OR 0123 OR
 * 2024)`, quoted it answers 1. Outside phrases, ranges, and regexps such a whole
 * term, bare or a `field:` value, is sent quoted, with a leading `-` or `+`
 * operator kept outside the quotes. Totals are api.fda.gov's (2026-11-22), as
 * written → quoted.
 */
describe('normalizeSearch quotes an unquoted hyphenated term (#101)', () => {
  it.each([
    ['0003-0894', '"0003-0894"'], // drug/ndc 259 → 1
    ['0003-0894-21', '"0003-0894-21"'], // drug/ndc 2,260 → 1
    ['69339-364', '"69339-364"'], // drug/ndc 85 → 1
    ['0003-0894 AND brand_name:eliquis', '"0003-0894" AND brand_name:eliquis'], // 5 → 1
    ['D-0123-2024', '"D-0123-2024"'], // drug/enforcement 18,149 → 1
    ['recall_number:D-0123-2024', 'recall_number:"D-0123-2024"'], // 18,148 → 1
    ['extended-release', '"extended-release"'], // drug/label 54,686 → 13,312
    ['COVID-19', '"COVID-19"'], // drug/label 55,269 → 4,963
    // Keyword and date fields answer the same either way.
    ['product_ndc:0003-0894', 'product_ndc:"0003-0894"'], // 1 → 1
    ['packaging.package_ndc:0003-0894-21', 'packaging.package_ndc:"0003-0894-21"'], // 1 → 1
    ['update_date:2026-11-20', 'update_date:"2026-11-20"'], // drug/shortages 32 → 32
  ])('%j → %j', (search, quoted) => {
    expect(parse(search)).toBe(quoted);
  });

  describe('keeps a leading - or + operator outside the quotes', () => {
    it.each([
      ['-0003-0894', '-"0003-0894"'],
      // 14 of brand_name:eliquis's 15.
      ['-0003-0894 AND brand_name:eliquis', '-"0003-0894" AND brand_name:eliquis'],
      ['+0003-0894 +brand_name:eliquis', '+"0003-0894" +brand_name:eliquis'],
      ['brand_name:eliquis -0003-0894', 'brand_name:eliquis -"0003-0894"'],
      ['-recall_number:D-0123-2024', '-recall_number:"D-0123-2024"'],
      ['(-a-b)', '(-"a-b")'],
      ['(x)-a-b', '(x)-"a-b"'],
    ])('%j → %j', (search, quoted) => {
      expect(parse(search)).toBe(quoted);
    });
  });

  describe('at every term boundary', () => {
    it.each([
      ['(0003-0894)', '("0003-0894")'],
      ['brand_name:(a-b OR c-d)', 'brand_name:("a-b" OR "c-d")'],
      ['a-b c-d', '"a-b" "c-d"'],
      ['(x)a-b', '(x)"a-b"'],
      ['a-b(x)', '"a-b"(x)'],
      ['NOT a-b', 'NOT "a-b"'],
      ['a:"x" b-c', 'a:"x" "b-c"'],
      ['a:[1 TO 2] b-c', 'a:[1 TO 2] "b-c"'],
      ['a:/x/ b-c', 'a:/x/ "b-c"'],
      ['field.exact:A1-b2-C3', 'field.exact:"A1-b2-C3"'],
      // After the + and whitespace rules, which run first.
      ['0003-0894+AND+brand_name:eliquis', '"0003-0894" AND brand_name:eliquis'],
      ['0003-0894\tAND brand_name:eliquis', '"0003-0894" AND brand_name:eliquis'],
      ['recall_number:D-0123-2024+status:ongoing', 'recall_number:"D-0123-2024" status:ongoing'],
    ])('%j → %j', (search, quoted) => {
      expect(parse(search)).toBe(quoted);
    });
  });

  it.each([
    // Quoted phrases, ranges, and regexps, where a hyphen is the caller's data.
    'brand_name:"0003-0894"',
    '"x a-b',
    'update_date:[2026-11-20 TO 2026-12-01]',
    'update_date:{2026-11-20 TO 2026-12-01}',
    // A bound with whitespace after it, which the term boundary alone would quote.
    'update_date:[ 2026-11-20 TO 2026-12-01 ]',
    'update_date:{ 2026-11-20 TO 2026-12-01 }',
    'update_date:[2026-11-20 TO 2026-12-01 ]',
    'a:[1 TO 2\\] b-c]',
    'brand_name:/x a-b y/',
    'brand_name:/a-b/',
    'brand_name:/x\\/ a-b/',
    // A term holding any other character.
    'recall_number:D-0123*',
    '1.5-mg',
    'a\\-b',
    'a-b\\ c',
    'a_b-c',
    'a-b_c',
    'a.b-c',
    'a-b.c',
    'a-b*',
    'a-b"c"',
    'a--b',
    'a-b-',
    '-a',
    'a-',
    '--a-b',
    // Not a whole term: a field name, an escaped boundary, a prefix after a colon.
    'a-b:c',
    'x\\ a-b',
    'x\\(a-b',
    'a\\:b-c',
    'field:-a-b',
    'field:+a-b',
    'x&&a-b',
    // A `-` after whitespace is NOT; 2 of brand_name:eliquis's 15.
    'brand_name:eliquis -dosage_form:tablet',
  ])('leaves %j as written', (search) => {
    expect(parse(search)).toBe(search);
  });

  // The guard rejects the query anyway; its message counts the caller's own text.
  it('leaves a query holding a refused character unquoted, so the guard names its position as written', () => {
    const search = '0003-0894 AND brand_name:tyl;nol';
    expect(parse(search)).toBe(search);
    expect(guard(parse(search))?.message).toContain('";" at position 29,');
  });

  it.each(['a-b "c', 'a-b (c', 'a-b [1 TO 2', 'a-b)', 'a-b]', 'a-b\\', '(a-b', 'a-b) c-d'])(
    'leaves the delimiter verdict on %j unchanged',
    (search) => {
      expect(findSearchDelimiterFault(parse(search))).toBe(findSearchDelimiterFault(search));
    },
  );

  it('balances every quote it adds', () => {
    expect(findSearchDelimiterFault(parse('a-b c:d-e (-f-g OR +h-i)'))).toBeUndefined();
  });
});

/*
 * #156 — where the letter-case step sits in the pipeline. The values it rewrites
 * and the ones it leaves alone are tabled in search-letter-case.test.ts.
 */
describe('letter case, after every other rewrite (#156)', () => {
  const ctx = createMockContext({ errors: [malformedSearchError] });
  const sent = (endpoint: string, search: string) => prepareSearch(endpoint, search, ctx).search;

  it.each([
    ['drug/shortages', 'status:"current"', 'status:"Current"'],
    ['drug/shortages', "status:'to be discontinued'", 'status:"To Be Discontinued"'],
    [
      'drug/shortages',
      'status:"current" and update_date:2026',
      'status:"Current" AND update_date:[2026-01-01 TO 2026-12-31]',
    ],
    ['drug/drugsfda', 'application_number:nda-021436', 'application_number:"NDA-021436"'],
    // `not` is a stored product code, `or` joins two of them.
    ['device/510k', 'product_code:(not or dxn)', 'product_code:("NOT" OR DXN)'],
    ['device/510k', 'product_code:(dxn OR not)', 'product_code:(DXN OR "NOT")'],
    // The rewrite quotes `or`, which settles the `and` after it as an operator.
    ['device/510k', 'product_code:or and catheter', 'product_code:"OR" AND catheter'],
    // #172 — multi-word storedValues and storesAnd groups settle in one pass.
    [
      'drug/shortages',
      'status:(To Be Discontinued OR Current)',
      'status:("To Be Discontinued" OR Current)',
    ],
    ['drug/shortages', 'status:(to be discontinued)', 'status:("To Be Discontinued")'],
    [
      'device/event',
      'patient.sequence_number_outcome:(death or not applicable)',
      'patient.sequence_number_outcome:(Death OR "Not Applicable")',
    ],
    ['drug/drugsfda', 'sponsor_name:(smith and nephew)', 'sponsor_name:("SMITH AND NEPHEW")'],
    ['drug/drugsfda', 'sponsor_name:(eli lilly and co)', 'sponsor_name:("ELI LILLY AND CO")'],
    [
      'drug/orangebook',
      'products.brand_name.exact:(telmisartan and hydrochlorothiazide)',
      'products.brand_name.exact:("TELMISARTAN AND HYDROCHLOROTHIAZIDE")',
    ],
    // #177 — a listed value in an inner group, with a longer one after it: 33,599 → 33,605,
    // 390,614 → 390,744, and 17 → 33.
    [
      'cosmetic/event',
      'report_type:((non-expedited (periodic)) OR expedited (15-day))',
      'report_type:(("Non-Expedited (Periodic)") OR "Expedited (15-Day)")',
    ],
    [
      'cosmetic/event',
      'report_type:(expedited (15-day) OR (non-expedited (periodic)) OR expedited (15-day))',
      'report_type:("Expedited (15-Day)" OR ("Non-Expedited (Periodic)") OR "Expedited (15-Day)")',
    ],
    [
      'device/event',
      'patient.sequence_number_outcome:((death or not applicable) OR life threatening)',
      'patient.sequence_number_outcome:((Death OR "Not Applicable") OR "Life Threatening")',
    ],
    [
      'drug/shortages',
      'therapeutic_category:(((medical imaging) OR inborn errors) OR total parenteral nutrition)',
      'therapeutic_category:((("Medical Imaging") OR "Inborn Errors") OR "Total Parenteral Nutrition")',
    ],
  ])('on %s sends %j as %j, and the same again', (endpoint, search, expected) => {
    expect(sent(endpoint, search)).toBe(expected);
    expect(sent(endpoint, expected)).toBe(expected);
  });

  it('keeps refused-character position exact ahead of group rewrites (#172)', () => {
    const search = 'status:(to be discontinued) AND generic_name:a;b';
    const { search: normalized } = normalizeSearch('drug/shortages', search);
    expect(guard(normalized)?.message).toContain(`";" at position ${search.indexOf(';') + 1},`);
  });

  it.each([
    ['a value stored in lowercase', 'device/recall', 'product_code:"cac"'],
    ['a comparison', 'drug/drugsfda', 'application_number:>=nda021430'],
    ['a field that ignores case', 'drug/enforcement', 'classification:"class i"'],
    ['an uncataloged path', 'drug/shortages', 'status_code:"current"'],
  ])('leaves %s as written', (_what, endpoint, search) => {
    expect(sent(endpoint, search)).toBe(search);
  });
});

/*
 * #184 — `search-barcodes.test.ts` tables what each barcode goes out as. These hold
 * where the step stands: ahead of the refused-character check and of every step
 * that would read a scan's characters as syntax.
 */
describe('a barcode on identifiers.id, before every other rewrite (#184)', () => {
  const ctx = createMockContext({ errors: [malformedSearchError] });
  const GS = String.fromCharCode(0x1d);
  const STENT = 'identifiers.id:"08717648227325"';
  const prepared = (search: string) => prepareSearch('device/udi', search, ctx);

  it.each([
    ['identifiers.id:(01)08717648227325(17)280328', STENT],
    ['identifiers.id:"(01)08717648227325(17)280328"', STENT],
    [`identifiers.id:010871764822732510LOT-1${GS}17280328`, STENT],
    [`identifiers.id:"010871764822732510LOT-1${GS}17280328"`, STENT],
    ['identifiers.id:+B614AB20001/$$+722C00129/16D20220126C', 'identifiers.id:"B614AB20001"'],
    // Beside clauses the later steps rewrite.
    [
      'identifiers.id:+B614AB20001/$$+722C00129/16D+and+is_rx:TRUE',
      'identifiers.id:"B614AB20001" AND is_rx:true',
    ],
    [
      "identifiers.id:'(01)08717648227325' and mri_safety:'MR Conditional'",
      `${STENT} AND mri_safety:"MR Conditional"`,
    ],
    [
      'identifiers.id:(041167080450 or (01)08717648227325(17)280328) publish_date:2018',
      'identifiers.id:(("00041167080450" OR "041167080450") OR "08717648227325") publish_date:[20180101 TO 20181231]',
    ],
    [
      'identifiers.id:(01)08717648227325 AND catalog_number:1550325-12',
      `${STENT} AND catalog_number:"1550325-12"`,
    ],
  ])('sends %j as %j, says so, and changes nothing when sent again', (search, sent) => {
    const first = prepared(search);
    expect(first.search).toBe(sent);
    expect(first.searchNotice).toContain(
      'Sent each barcode on identifiers.id as device/udi stores it',
    );
    const again = prepared(sent);
    expect(again.search).toBe(sent);
    expect(again.searchNotice ?? '').not.toContain('barcode');
  });

  it.each([
    // The rewrite before it changes the length, and the position is still the caller's.
    ['identifiers.id:(01)08717648227325(17)280328 AND brand_name:"a$b"', '"$" at position 62'],
    ['brand_name:"a;b" AND identifiers.id:+B614AB20001/$$+7', '";" at position 14'],
    ['identifiers.id:(01)SKU$12(17)280328', '"$" at position 23'],
    // A secondary barcode names no device.
    ['identifiers.id:"+$$7G580I22120AXA"', '"$" at position 18'],
    // The same scan on another field is refused as before.
    ['catalog_number:"+B614AB20001/$$+7"', '"$" at position 30'],
  ])('refuses %j, naming the character where the caller wrote it', (search, named) => {
    expect(() => prepared(search)).toThrow(named);
  });

  it('gives the notice for a bare scan with no device number, sent whole', () => {
    const { search, searchNotice } = prepared('identifiers.id:(01)N/A(17)280328 AND is_rx:true');
    expect(search).toBe('identifiers.id:"(01)N/A(17)280328" AND is_rx:true');
    expect(searchNotice).toBe(
      'Found no device number in `"(01)N/A(17)280328"`, so it went out as one value.',
    );
  });

  it('leaves the same search alone on every other endpoint', () => {
    const search = 'identifiers.id:"(01)08717648227325(17)280328"';
    expect(prepareSearch('device/event', search, ctx)).toEqual({ search, searchNotice: undefined });
  });
});

describe('a blank search', () => {
  it.each(['', '   ', '\t\n'])('is rejected as input: %j', (search) => {
    expect(searchInput().safeParse(search).success).toBe(false);
  });

  it('never turns a non-blank value blank', () => {
    for (const search of ['+', '++', '+ +', '"a"+', '+AND+']) {
      expect(parse(search)).toMatch(/\S/);
    }
  });

  // The delimiter guard reads the normalized string; a `+` is never a delimiter,
  // so its verdict is the one the caller's text would get.
  it.each([
    'a:"x"+AND+b:"y',
    'a:(x+OR+y',
    'receivedate:[20180101+TO+20231231',
    'a:x+AND+b:y)',
    'a:x+AND+b:y\\',
    'a:"x"+AND+b:[1+TO+2]',
  ])('leaves the delimiter verdict on %j unchanged', (search) => {
    expect(findSearchDelimiterFault(parse(search))).toBe(findSearchDelimiterFault(search));
  });
});

/*
 * #187 — words side by side on a field matched by its whole value are one value, where
 * a caller can have meant a list, and hyphenated names side by side are a list, where
 * they can be one name. Each search is given as sent.
 */
describe('wholeValueHint', () => {
  const NAME = 'patient.drug.openfda.generic_name.exact';
  const FIRM = 'recalling_firm.exact';
  const ctx = createMockContext({ errors: [malformedSearchError] });

  it.each([
    // 0 as sent, 73,754 as offered.
    ['drug/label', 'openfda.route.exact', '(ORAL TOPICAL)', '(ORAL OR TOPICAL)'],
    ['drug/label', 'openfda.route.exact', '("ORAL TOPICAL")', '(ORAL OR TOPICAL)'],
    // 0, then 12.
    ['food/enforcement', FIRM, '("Hy-Vee Kroger")', '("Hy-Vee" OR Kroger)'],
    ['drug/ndc', 'product_ndc', '(00021433 00021434)', '(00021433 OR 00021434)'],
    // Commas, `and`, and `or` mark where a value ends, so values of several words stay whole.
    ['drug/label', 'openfda.route.exact', '(ORAL, TOPICAL, RECTAL)', '(ORAL OR TOPICAL OR RECTAL)'],
    ['drug/drugsfda', 'sponsor_name', '("ELI LILLY AND PFIZER")', '("ELI LILLY" OR PFIZER)'],
    ['drug/enforcement', FIRM, '("Pfizer Labs or Merck")', '("Pfizer Labs" OR Merck)'],
    ['drug/enforcement', FIRM, '(Smith & Nephew, Inc.)', '(Smith OR Nephew OR "Inc.")'],
    // A comma after the last value marks nothing.
    ['drug/label', 'openfda.route.exact', '(ORAL TOPICAL,)', '(ORAL OR TOPICAL)'],
    ['drug/label', 'openfda.route.exact', '(ORAL ORAL TOPICAL)', '(ORAL OR TOPICAL)'],
    // A word Lucene reads as an operator is quoted.
    ['drug/drugsfda', 'sponsor_name', '("BACK TO BASICS")', '(BACK OR "TO" OR BASICS)'],
    // A `*` stays a wildcard outside quotes, and text inside them.
    ['drug/drugsfda', 'sponsor_name', '(BRISTOL-MYERS\\ SQU*)', '("BRISTOL-MYERS" OR SQU*)'],
    ['drug/enforcement', FIRM, '("Foo (USA) Bar*")', '(Foo OR "(USA)" OR "Bar*")'],
    ['drug/enforcement', FIRM, '("a\\"b c\\\\d")', '("a\\"b" OR "c\\\\d")'],
    ['drug/purplebook', 'applicant.exact', '(Amgen Pfizer)', '(Amgen OR Pfizer)'],
  ])('on %s, writes %s:%s as a list: %s', (endpoint, path, group, list) => {
    const hint = wholeValueHint(endpoint, `${path}:${group}`, 0);
    expect(hint).toBe(
      `\`${path}:${group}\` was matched as one value. For separate values, write \`${path}:${list}\`.`,
    );
    expect(prepareSearch(endpoint, `${path}:${list}`, ctx)).toEqual({ search: `${path}:${list}` });
  });

  // A lowercase `not` between words can be part of a value, so it is sent as one: 0 reports, and 85,775 as offered.
  it.each([
    [
      'risankizumab-rzaa not dupilumab',
      '("RISANKIZUMAB-RZAA NOT DUPILUMAB")',
      '("RISANKIZUMAB-RZAA" NOT DUPILUMAB)',
    ],
    [
      'insulin lispro not insulin aspart',
      '("INSULIN LISPRO NOT INSULIN ASPART")',
      '("INSULIN LISPRO" NOT "INSULIN ASPART")',
    ],
  ])('writes %s with the value after not left out', (typed, group, excluding) => {
    const { search } = prepareSearch('drug/event', `${NAME}:(${typed})`, ctx);
    expect(search).toBe(`${NAME}:${group}`);
    expect(wholeValueHint('drug/event', search, 0)).toBe(
      `\`${NAME}:${group}\` was matched as one value. To leave one value out, write \`${NAME}:${excluding}\`.`,
    );
    expect(prepareSearch('drug/event', `${NAME}:${excluding}`, ctx)).toEqual({
      search: `${NAME}:${excluding}`,
    });
  });

  // 0 as two values, 10,910 as the one name.
  it('writes hyphenated names side by side as one value', () => {
    const { search } = prepareSearch(
      'drug/event',
      `${NAME}:(fam-trastuzumab deruxtecan-nxki)`,
      ctx,
    );
    expect(wholeValueHint('drug/event', search, 0)).toBe(
      `\`${NAME}:("FAM-TRASTUZUMAB" "DERUXTECAN-NXKI")\` was matched as separate values. For one value, write \`${NAME}:"FAM-TRASTUZUMAB DERUXTECAN-NXKI"\`.`,
    );
  });

  it('names each group once, in order, the ones inside another included', () => {
    const search = `${FIRM}:(Acme Labs) AND (product_type:Food OR ${FIRM}:((Hy Vee) OR Kroger)) AND ${FIRM}:(Acme Labs)`;
    expect(wholeValueHint('food/enforcement', search, 0)).toBe(
      `\`${FIRM}:(Acme Labs)\` was matched as one value. For separate values, write \`${FIRM}:(Acme OR Labs)\`. \`${FIRM}:(Hy Vee)\` was matched as one value. For separate values, write \`${FIRM}:(Hy OR Vee)\`.`,
    );
  });

  it.each([
    ['a matched set', 'drug/label', 'openfda.route.exact:(ORAL TOPICAL)', 1],
    ['no search', 'drug/label', undefined, 0],
    ['a field searched by word', 'drug/label', 'openfda.route:(oral topical)', 0],
    ['a number', 'drug/event', 'patient.patientonsetage:(50 60)', 0],
    ['words with no field', 'drug/label', '(oral topical)', 0],
    ['one word', 'drug/label', 'openfda.route.exact:(ORAL)', 0],
    ['a value outside a group', 'drug/label', 'openfda.route.exact:"ORAL TOPICAL"', 0],
    ['a list already', 'drug/label', 'openfda.route.exact:(ORAL OR TOPICAL)', 0],
    // An excluded group can only leave records in.
    ['an excluded group', 'drug/label', 'text:x NOT openfda.route.exact:(ORAL TOPICAL)', 0],
    ['a signed group', 'drug/label', 'text:x -openfda.route.exact:(ORAL TOPICAL)', 0],
    // openFDA takes these words apart, or the notice on the word already gives both forms.
    ['a wildcard between words', 'drug/drugsfda', 'sponsor_name:(NOVO NORD*)', 0],
    ['an operator word', 'other/nsde', 'proprietary_name:(this or that)', 0],
    ['a value opening with not', 'food/event', 'reactions.exact:("NOT NAUSEA")', 0],
    ['a value ending in not', 'food/event', 'reactions.exact:("NAUSEA NOT")', 0],
    ['a value holding not twice', 'food/event', 'reactions.exact:("PAIN NOT NOT NAUSEA")', 0],
    // Known values, and identifiers no field stores side by side.
    ['a listed value', 'drug/shortages', 'status:("To Be Discontinued")', 0],
    ['identifiers', 'drug/ndc', 'product_ndc:("0002-1433" "0002-1434")', 0],
    ['uncataloged identifiers', 'drug/label', 'some.id.exact:("0002-1433" "0002-1434")', 0],
    ['names on a field of lone ones', 'drug/label', 'openfda.route.exact:("INTRA-A" "INTRA-B")', 0],
    ['a quoted value beside a word', 'drug/label', 'openfda.route.exact:("ORAL" TOPICAL)', 0],
    ['punctuation beside a word', 'food/enforcement', `${FIRM}:(Kroger &)`, 0],
  ] as const)('says nothing for %s', (_what, endpoint, search, total) => {
    expect(wholeValueHint(endpoint, search, total)).toBeUndefined();
  });
});

describe('phrasePlusHint', () => {
  it('names the phrase and its spaced form when a phrase + search matched nothing', () => {
    // As sent: no matches. With spaces: 299,526.
    const hint = phrasePlusHint('patient.reaction.reactionmeddrapt.exact:"INJECTION+SITE+PAIN"', 0);
    expect(hint).toBe(
      'A "+" inside a quoted phrase is a literal plus sign, not a space, so `"INJECTION+SITE+PAIN"` can match only values spelled with one. If its words are meant to be separate, write them with spaces: `"INJECTION SITE PAIN"`.',
    );
  });

  it('names the first phrase that holds a +, past phrases that do not', () => {
    const hint = phrasePlusHint('a:"plain" AND b:"x+y" AND c:"p+q"', 0);
    expect(hint).toContain('`"x+y"`');
    expect(hint).toContain('`"x y"`');
    expect(hint).not.toContain('p+q');
  });

  it('keeps escapes in the spaced form and turns only unescaped + to spaces', () => {
    const hint = phrasePlusHint('a:"x\\+y+z\\"w"', 0);
    expect(hint).toContain('`"x\\+y+z\\"w"`');
    expect(hint).toContain('`"x\\+y z\\"w"`');
  });

  it('reads an unterminated phrase to the end', () => {
    expect(phrasePlusHint('a:"x+y', 0)).toContain('`"x y"`');
  });

  // #81 — the phrase is caller text inside a notice, so it rides as a code literal.
  it('wraps each phrase as a code literal sized past the backticks it holds', () => {
    const hint = phrasePlusHint('a:"*x*+`y`"', 0);
    expect(hint).toContain('so ``"*x*+`y`"`` can match');
    expect(hint).toContain('spaces: ``"*x* `y`"``.');
  });

  // The boundary: the same search with nothing matched gets the hint, with one record matched none.
  it('names the phrase at total 0, the boundary below a match of one', () => {
    expect(phrasePlusHint('a:"x+y"', 0)).toBe(
      'A "+" inside a quoted phrase is a literal plus sign, not a space, so `"x+y"` can match only values spelled with one. If its words are meant to be separate, write them with spaces: `"x y"`.',
    );
  });

  it.each([
    ['a matched set', 'a:"x+y"', 5],
    ['a matched set of one', 'a:"x+y"', 1],
    ['no search', undefined, 0],
    ['a + outside every phrase', 'a:x+b c:"d"', 0],
    ['an escaped + inside a phrase', 'a:"x\\+y"', 0],
    ['an escaped quote that opens no phrase', 'a:\\"x+y\\"', 0],
    ['no phrase at all', 'a:x', 0],
  ] as const)('says nothing for %s', (_label, search, total) => {
    expect(phrasePlusHint(search, total)).toBeUndefined();
  });
});

/*
 * Every scanner walks caller-sized text — the schema and handler rewrites, the
 * guard's character and delimiter checks, and the phrase-plus hint: each shape
 * is timed from 5k characters, doubling to 320k, with the absolute bound checked
 * at every size before the next and the full-span ratio checked at the end, on
 * this thread's CPU time.
 */
describe('search scanner timing', { timeout: 0 }, () => {
  const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const shapes: [string, (n: number) => string][] = [
    ['closers each followed by +', (n) => '"a"+'.repeat(n / 4)],
    ['term + pairs', (n) => 'a+'.repeat(n / 2)],
    ['slash terms with separators', (n) => 'a/b+AND+'.repeat(n / 8)],
    ['a slash run followed by a wildcard', (n) => `${'a/'.repeat(n / 2)}a*`],
    ['decimals with no slash', (n) => `x:${'1.'.repeat(n / 2)}`],
    ['a run of slashes and decimals followed by a wildcard', (n) => `${'1.5/'.repeat(n / 4)}a*`],
    ['unclosed regexp with escaped slashes', (n) => `/${'\\/'.repeat(n / 2)}`],
    ['nested groups and slash dates', (n) => '(receivedate:1/1/2000 '.repeat(n / 22)],
    ['slash dates after comparators in URL form', (n) => 'a:>=01/2024+'.repeat(n / 12)],
    ['a comparator before a long space', (n) => `a:>${' '.repeat(n - 4)}1`],
    ['regular expressions each followed by +', (n) => 'a:/b/+'.repeat(n / 6)],
    ['regexp delimiters with line breaks', (n) => '/"\n+(/ '.repeat(n / 7)],
    ['one + before a long field path with no colon', (n) => `a+${'b'.repeat(n - 2)}`],
    ['field prefixes after +', (n) => 'a+b:'.repeat(n / 4)],
    ['operator words between +', (n) => '+AND'.repeat(n / 4)],
    ['near-operator words between +', (n) => '+ANDX'.repeat(n / 5)],
    ['repeated backslashes', (n) => '\\'.repeat(n)],
    ['an unterminated phrase of +', (n) => `"${'+'.repeat(n - 1)}`],
    ['phrases without a +', (n) => '"ab"'.repeat(n / 4)],
    ['a long digit run', (n) => '1'.repeat(n)],
    ['digit + pairs', (n) => '1+'.repeat(n / 2)],
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['tabs and no-break spaces throughout', (n) => `a\t${cp(0xa0)}`.repeat(n / 3)],
    ['bounded hyphenated terms', (n) => 'a-b '.repeat(n / 4)],
    ['one hyphenated chain ending in a wildcard', (n) => `${'a-'.repeat(n / 2 - 1)}a*`],
    ['one long run ending in a hyphen', (n) => `${'a'.repeat(n - 1)}-`],
    ['prefix operators before no term', (n) => ' -(+'.repeat(n / 4)],
    ['field prefixes before unbounded hyphenated values', (n) => 'a:b-c'.repeat(n / 5)],
    ['an unterminated phrase of hyphenated terms', (n) => `"${'a-b '.repeat(n / 4)}`],
    ['an unterminated regexp of hyphenated terms', (n) => `/${'a-b '.repeat(n / 4)}`],
    ['an unclosed range of hyphenated terms', (n) => `[${'a-b '.repeat(n / 4)}`],
    ['escaped boundaries before hyphenated terms', (n) => '\\ a-b'.repeat(n / 5)],
    [
      'nested group openers, then hyphenated terms',
      (n) => `${'('.repeat(n / 2)}${'a-b)'.repeat(n / 8)}`,
    ],
    ['hyphenated terms, then one refused character', (n) => `${'a-b '.repeat(n / 4)};`],
    ['a long accepted run, then a non-ASCII character', (n) => `${'a'.repeat(n - 1)}${cp(0xae)}`],
    ['repeated curly-quoted phrases', (n) => `${cp(0x201c)}ab${cp(0x201d)} `.repeat(n / 5)],
    ['repeated apostrophes and en dashes', (n) => `a${cp(0x2019)}b${cp(0x2013)}1 `.repeat(n / 6)],
  ];
  const guardContext = createMockContext({ errors: [malformedSearchError] });
  const scanners: [string, (search: string) => unknown][] = [
    ['normalizeSearch', (search) => normalizeSearch('drug/event', search)],
    [
      'assertSearchDelimitersBalanced',
      (search) => {
        try {
          assertSearchDelimitersBalanced(search, guardContext);
        } catch (error) {
          return error;
        }
        return;
      },
    ],
    ['phrasePlusHint', (search) => phrasePlusHint(search, 0)],
  ];

  /** Groups {@link wholeValueHint} rewrites, on a path matched by its whole value. */
  const groupShapes: [string, (n: number) => string][] = [
    ['one long quoted value', (n) => `x.exact:("${'a '.repeat(n / 2)}b")`],
    ['one long unquoted value', (n) => `x.exact:(${'a '.repeat(n / 2)}b)`],
    ['words between commas and and', (n) => `x.exact:("${'a b, c and '.repeat(n / 11)}d")`],
    ['one word of commas', (n) => `x.exact:("a ${','.repeat(n)}b")`],
    ['escaped spaces', (n) => `x.exact:(${'a\\ '.repeat(n / 3)}b*)`],
    ['backslashes in a quoted value', (n) => `x.exact:("a ${'\\\\'.repeat(n / 2)} b")`],
    ['hyphenated names side by side', (n) => `x.exact:(${'"a-b" '.repeat(n / 6)}"c-d")`],
    ['one long hyphenated name', (n) => `x.exact:("a-b" "${'a-'.repeat(n / 2)}b")`],
    ['many short groups', (n) => 'x.exact:(a b) '.repeat(n / 14)],
    ['groups in groups', (n) => `x.exact:${'('.repeat(n / 2)}a b${')'.repeat(n / 2)}`],
  ];
  it.each(groupShapes)('wholeValueHint stays linear on %s', (_name, build) => {
    const run = (search: string) => wholeValueHint('drug/event', search, 0);
    const small = build(SIZES[0]!);
    expect(run(small)).toContain('`x.exact:(');
    for (const size of SIZES.slice(1)) {
      const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
      expect(tSize, `${size} characters`).toBeLessThan(500_000);
      expect(tSize / t5k, `${size} characters`).toBeLessThan((4 * size) / SIZES[0]!);
    }
  });

  for (const [scanner, run] of scanners) {
    it.each(shapes)(`${scanner} stays linear on %s`, (_name, build) => {
      const small = build(SIZES[0]!);
      let ratio = 0;
      for (const size of SIZES.slice(1)) {
        const { t5k, t320k: tSize } = linearTiming(run, small, build(size));
        expect(tSize, `${size} characters`).toBeLessThan(500_000);
        ratio = tSize / t5k;
      }
      expect(ratio).toBeLessThan(256);
    });
  }
});
