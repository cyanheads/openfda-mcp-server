/**
 * @fileoverview A file dataset held in memory, with each field's distinct values
 * and their words indexed the first time a search or sort reads the field.
 * @module services/fda-files/file-table
 */

import { isDay } from './days.js';
import type { FileContents, FileRecord, FileValue } from './types.js';
import { type Glob, matchesGlob, type WordPattern, wholeText, wordsOf } from './words.js';

/** One distinct value of a field, and the records that hold it in file order. */
export interface HeldValue {
  readonly records: readonly number[];
  readonly value: FileValue;
}

/** The words of a field's values. Numbers are positions in the column's `held`. */
interface WordIndex {
  /** The words of each value. */
  readonly texts: readonly (readonly string[])[];
  /** The values holding each word. */
  readonly valuesOf: ReadonlyMap<string, readonly number[]>;
}

/** Add `item` to the list under `key`, once when it comes in a row. */
function append<K>(lists: Map<K, number[]>, key: K, item: number): void {
  const list = lists.get(key);
  if (!list) lists.set(key, [item]);
  else if (list[list.length - 1] !== item) list.push(item);
}

/** Whether the words match `pattern` in a row somewhere. */
function holdsInRow(words: readonly string[], pattern: readonly WordPattern[]): boolean {
  for (let start = 0; start + pattern.length <= words.length; start += 1) {
    if (pattern.every((part, i) => matchesWord(part, words[start + i] as string))) return true;
  }
  return false;
}

const matchesWord = (pattern: WordPattern, word: string) =>
  typeof pattern === 'string' ? pattern === word : matchesGlob(pattern, word);

/** Every value at a dotted path, through any list on the way. */
function valuesAt(value: FileRecord[string] | undefined, path: readonly string[]): FileValue[] {
  if (value === undefined) return [];
  if (typeof value !== 'object') return path.length === 0 ? [value] : [];
  const [key, ...rest] = path;
  if (key === undefined) return [];
  return value.flatMap((entry) => valuesAt(entry[key], rest));
}

/** One field of every record, or several read as one. */
export class FieldColumn {
  readonly held: readonly HeldValue[];
  #whole: ReadonlyMap<string, readonly number[]> | undefined;
  #words: WordIndex | undefined;

  constructor(records: readonly FileRecord[], paths: readonly string[]) {
    const holders = new Map<FileValue, number[]>();
    const segments = paths.map((path) => path.split('.'));
    records.forEach((record, i) => {
      for (const path of segments) {
        for (const value of valuesAt([record], path)) append(holders, value, i);
      }
    });
    this.held = [...holders].map(([value, held]) => ({ value, records: held }));
  }

  /** The values that are `day`, and the texts, days left out, holding the words of any one of `readings` in a row. */
  matchingDayOrWords(
    day: string | undefined,
    readings: readonly (readonly WordPattern[])[],
  ): HeldValue[] {
    const texts = this.matchingWords(readings).filter(({ value }) => !isDay(value));
    return day ? [...texts, ...this.matchingWhole([day])] : texts;
  }

  /** The values holding the words of any one of `readings` in a row. */
  matchingWords(readings: readonly (readonly WordPattern[])[]): HeldValue[] {
    const found = new Set(readings.flatMap((pattern) => this.#matching(pattern)));
    return [...found].map((at) => this.held[at] as HeldValue);
  }

  /** The values that read as `pattern` from end to end. */
  matchingWhole(pattern: Glob): HeldValue[] {
    this.#whole ??= this.#indexWhole();
    const found =
      pattern.length === 1
        ? (this.#whole.get(pattern[0] as string) ?? [])
        : [...this.#whole].flatMap(([text, at]) => (matchesGlob(pattern, text) ? at : []));
    return found.map((at) => this.held[at] as HeldValue);
  }

  #matching(pattern: readonly WordPattern[]): readonly number[] {
    this.#words ??= this.#indexWords();
    const { texts, valuesOf } = this.#words;
    const [only] = pattern;
    if (pattern.length === 1 && typeof only === 'object') {
      return [...valuesOf].flatMap(([word, at]) => (matchesGlob(only, word) ? at : []));
    }
    // The literal word fewest values hold leaves the least to read.
    let candidates: readonly number[] | undefined;
    for (const word of pattern) {
      if (typeof word !== 'string') continue;
      const holders = valuesOf.get(word) ?? [];
      if (!candidates || holders.length < candidates.length) candidates = holders;
    }
    if (pattern.length === 1) return candidates ?? [];
    return (candidates ?? texts.map((_, at) => at)).filter((at) =>
      holdsInRow(texts[at] as readonly string[], pattern),
    );
  }

  #indexWords(): WordIndex {
    const valuesOf = new Map<string, number[]>();
    const texts = this.held.map(({ value }, at) => {
      const words = wordsOf(String(value));
      for (const word of words) append(valuesOf, word, at);
      return words;
    });
    return { texts, valuesOf };
  }

  #indexWhole(): ReadonlyMap<string, readonly number[]> {
    const valuesOf = new Map<string, number[]>();
    for (const [at, { value }] of this.held.entries()) {
      append(valuesOf, wholeText(String(value)), at);
    }
    return valuesOf;
  }
}

/** Every caller shares it: treat it as read-only. */
export class FileTable {
  readonly endpoint: string;
  readonly lastUpdated: string;
  readonly records: readonly FileRecord[];
  readonly #columns = new Map<string, FieldColumn>();

  constructor(endpoint: string, { lastUpdated, records }: FileContents) {
    this.endpoint = endpoint;
    this.lastUpdated = lastUpdated;
    this.records = records;
  }

  /** The column of a cataloged field path, or of several read as one. */
  column(...paths: readonly string[]): FieldColumn {
    const key = paths.join();
    let column = this.#columns.get(key);
    if (!column) {
      column = new FieldColumn(this.records, paths);
      this.#columns.set(key, column);
    }
    return column;
  }
}
