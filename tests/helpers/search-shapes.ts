/**
 * @fileoverview The worst shapes a caller's `search` can take for the clause
 * scanner and what is built on it, each a string of `n` characters, and the check
 * that a function stays linear over them.
 * @module tests/helpers/search-shapes
 */

import { expect, it } from 'vitest';
import { linearTiming } from './cpu-timing.js';

const SIZES = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];

const SHAPES: [string, (n: number) => string][] = [
  ['a run of unclosed openers', (n) => '('.repeat(n)],
  ['groups nested and closed', (n) => `${'('.repeat(n / 8)}a:b${')'.repeat(n / 8)}`],
  ['a run of field-group openers', (n) => 'a:('.repeat(n / 3)],
  ['many short clauses', (n) => 'a.b:c '.repeat(n / 6)],
  ['many short clauses joined by AND', (n) => 'a:b AND '.repeat(n / 8)],
  ['a term before a long whitespace run', (n) => `a${' '.repeat(n - 2)}b`],
  ['terms each before whitespace', (n) => 'a '.repeat(n / 2)],
  ['an unclosed phrase', (n) => `a:"${'x'.repeat(n - 3)}`],
  ['phrases back to back', (n) => 'a:"b"'.repeat(n / 5)],
  ['an unclosed range of quotes', (n) => `a:[${'"x '.repeat(n / 3)}`],
  ['ranges back to back', (n) => 'a:[1 TO 2]'.repeat(n / 10)],
  ['an unclosed regular expression', (n) => `a:/${'x'.repeat(n - 3)}`],
  ['repeated backslashes', (n) => '\\'.repeat(n)],
  ['stray closers', (n) => ')]}:'.repeat(n / 4)],
  ['modifiers and operators', (n) => '+-!NOT AND OR && || '.repeat(n / 20)],
  ['comparator clauses', (n) => 'a:>=5 '.repeat(n / 6)],
  ['one long comparator of punctuation', (n) => `a:>${'.'.repeat(n - 3)}`],
  ['one long comparator of escapes', (n) => `a:>5${'\\\\'.repeat(n / 2 - 2)}*`],
  ['comparators in a field group', (n) => `a:(${'>5 '.repeat(n / 3)})`],
  ['one long line ending in a break', (n) => `${'a:b '.repeat(n / 4)}\ny`],
  ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
  // Clauses under one array, which the detector pairs and the filter translates.
  ['thousands of conjoined array clauses', (n) => 'drug.a:1 AND drug.b:2 AND '.repeat(n / 26)],
  [
    'thousands of array clauses on distinct fields',
    (n) => Array.from({ length: n / 16 }, (_, i) => `drug.f${i}:1 AND `).join(''),
  ],
  [
    'array clauses nested and closed',
    (n) => `${'(drug.a:1 AND '.repeat(n / 15)}drug.b:2${')'.repeat(n / 15)}`,
  ],
  ['array clauses under unclosed openers', (n) => '(drug.a:1 AND drug.b:2 '.repeat(n / 23)],
  [
    'nested-array clauses',
    (n) => 'drug.active_ingredients.name:x AND drug.route:y AND '.repeat(n / 52),
  ],
  ['OR-joined array clauses', (n) => 'drug.a:1 OR drug.b:2 OR '.repeat(n / 24)],
  ['required and prohibited array clauses', (n) => '+drug.a:1 -drug.b:2 '.repeat(n / 20)],
  ['array clauses in OR groups', (n) => '(drug.a:1 OR drug.b:2) AND '.repeat(n / 27)],
  // Words side by side that are one value on a field matched whole.
  ['words of one value', (n) => `drug.b:2 AND drug.a.exact:(${'x '.repeat(n / 2)})`],
  ['words between operators', (n) => `drug.b:2 AND drug.a.exact:(${'x y OR '.repeat(n / 7)}z)`],
];

/**
 * One case per shape: `run` is timed from 5k characters, doubling to 320k, with
 * the absolute bound checked at every size and the full-span ratio at the end, on
 * this thread's CPU time.
 */
export function itStaysLinear(name: string, run: (search: string) => unknown): void {
  it.each(SHAPES)(`${name} stays linear on %s`, (_name, build) => {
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
