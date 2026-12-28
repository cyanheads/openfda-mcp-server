/**
 * @fileoverview Which day a value names. The search pipeline reads the same
 * spellings before a file's own search does, so the two readings are compared.
 * @module tests/services/fda-files/days.test
 */

import { describe, expect, it } from 'vitest';
import { canonicalSearchDate } from '@/mcp-server/tools/search-dates.js';
import { calendarDay, dayNamed, monthNumber } from '@/services/fda-files/days.js';

describe('calendarDay', () => {
  it.each([
    ['20261113', '2026-11-13'],
    ['2026-11-13', '2026-11-13'],
    ['2026-1-5', '2026-01-05'],
    ['2026/1/5', '2026-01-05'],
    ['1/5/2026', '2026-01-05'],
    ['20240229', '2024-02-29'],
    ['20260229', undefined],
    ['20261301', undefined],
    ['20260100', undefined],
    ['2026-1/5', undefined],
    ['2026', undefined],
    ['202611', undefined],
    ['1/2026', undefined],
    ['x20261113', undefined],
    ['', undefined],
  ])('%j is %j, as the search pipeline reads it', (text, day) => {
    expect(calendarDay(text)).toBe(day);
    // The pipeline returns a value that names no day as it came.
    expect(canonicalSearchDate(text)).toBe(day ?? text);
  });
});

describe('dayNamed', () => {
  const NOW = Date.UTC(2026, 2, 31, 23, 59);

  it.each([
    ['20261113', '2026-11-13'],
    ['1794528000000', '2026-11-13'],
    ['1794614399999', '2026-11-13'],
    ['now', '2026-03-31'],
    ['now/d', '2026-03-31'],
    ['now-1d', '2026-03-30'],
    ['now-24h', '2026-03-30'],
    ['now+1m', '2026-04-01'],
    ['now-2w', '2026-03-17'],
    // No February 31.
    ['now-1M', '2026-02-28'],
    ['now-1y', '2025-03-31'],
    ['now-2y-1M', '2024-02-29'],
    ['now+9999y', undefined],
    ['now-1M/M', undefined],
    ['now-1', undefined],
    ['nowhere', undefined],
    ['2026', undefined],
    ['12345', undefined],
  ])('%j is %j', (text, day) => {
    expect(dayNamed(text, NOW)).toBe(day);
  });
});

describe('monthNumber', () => {
  it.each([
    ['January', 1],
    ['DECEMBER', 12],
    ['mar', 3],
    ['may', 5],
    ['Sept', 9],
    ['ma', undefined],
    ['', undefined],
    ['Report', undefined],
  ])('%j is %j', (name, month) => {
    expect(monthNumber(name)).toBe(month);
  });
});
