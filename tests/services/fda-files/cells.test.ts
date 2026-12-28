/**
 * @fileoverview How a cell of one of FDA's CSV files becomes a record value, and
 * the one value it must never become: a guess.
 * @module tests/services/fda-files/cells.test
 */

import { describe, expect, it } from 'vitest';
import { dateCell, flagCell, textCell, toRecord } from '@/services/fda-files/cells.js';

describe('textCell', () => {
  it.each([
    ['  Alpha  ', 'Alpha'],
    ['Elucid\r\n Bioimaging,\t Inc.', 'Elucid Bioimaging, Inc.'],
    ['0', '0'],
    ['', undefined],
    [' \t ', undefined],
  ])('%j reads as %j', (cell, text) => {
    expect(textCell(cell)).toBe(text);
  });
});

describe('dateCell', () => {
  it.each([
    ['November 13, 2026', '2026-11-13'],
    ['May 1, 2020', '2020-05-01'],
    ['Sept. 5, 2019', '2019-09-05'],
    ['january  2,2024', '2024-01-02'],
    ['09/30/2026', '2026-09-30'],
    [' 1/5/2025 ', '2025-01-05'],
    ['February 29, 2024', '2024-02-29'],
    ['', undefined],
    // Not a date: FDA's text stays.
    ['Date TBD', 'Date TBD'],
    ['Not Eligible', 'Not Eligible'],
    ['February 30, 2024', 'February 30, 2024'],
    ['02/29/2025', '02/29/2025'],
    ['13/01/2025', '13/01/2025'],
    ['Mayor 1, 2020', 'Mayor 1, 2020'],
    ['2026', '2026'],
  ])('%j reads as %j', (cell, date) => {
    expect(dateCell(cell)).toBe(date);
  });
});

describe('flagCell', () => {
  it.each([
    ['1', true],
    ['Yes', true],
    ['0', false],
    [' no ', false],
    ['', undefined],
    ['2', undefined],
    ['true', undefined],
  ])('%j reads as %j', (cell, flag) => {
    expect(flagCell(cell)).toBe(flag);
  });
});

describe('toRecord', () => {
  it('keeps false, and leaves out what is absent and a list of nothing', () => {
    const record = toRecord({ a: 'x', b: undefined, c: false, d: [], e: [toRecord({ f: 'y' })] });
    expect(Object.entries(record)).toEqual([
      ['a', 'x'],
      ['c', false],
      ['e', [{ f: 'y' }]],
    ]);
  });
});
