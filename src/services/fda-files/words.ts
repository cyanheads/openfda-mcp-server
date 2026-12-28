/**
 * @fileoverview How the search over a file dataset splits text into words, for
 * records and queries alike, and matches the `*` wildcard. Letter case and
 * accents never count. A word ends at every character that is not a letter or
 * digit, except a period or comma between two digits, so `0.8ML` is one word and
 * `syngo.CT` is two. The patterns below are fixed: caller text is only ever read
 * by them, never compiled into one.
 * @module services/fda-files/words
 */

import { foldDiacritics } from '@/mcp-server/tools/diacritics.js';
import { unescaped } from '@/mcp-server/tools/search-clauses.js';

const WORD = /[\p{L}\p{N}]+(?:(?<=\p{N})[.,](?=\p{N})[\p{L}\p{N}]+)*/gu;

/** {@link WORD} with `*` as part of a word. */
const WILDCARD_WORD = /[\p{L}\p{N}*]+(?:(?<=\p{N})[.,](?=\p{N})[\p{L}\p{N}*]+)*/gu;

/**
 * The same with a period or comma beside a `*` kept too: `0.*` can stand for
 * `0.8ML`, one word, where `v3.*` can stand for `v3.x`, two.
 */
const WILDCARD_NUMBER = /[\p{L}\p{N}*]+(?:(?<=[\p{N}*])[.,](?=[\p{N}*])[\p{L}\p{N}*]+)*/gu;

/** Text without its accents, in lowercase. */
export const fold = (text: string): string => foldDiacritics(text).toLowerCase();

/** The words of a text, folded. */
export const wordsOf = (text: string): string[] => fold(text).match(WORD) ?? [];

/** The literal parts around each `*`: one part is a value with no wildcard. */
export type Glob = readonly string[];

/** One word of a query: literal, or with wildcards. */
export type WordPattern = Glob | string;

/** The words a query term asks for in a row, in each way it can be split. Empty when it holds none. */
export function wordPatterns(term: string, quoted: boolean): WordPattern[][] {
  // Inside quotes `*` is text, and as text it separates words.
  const text = quoted
    ? unescaped(term)
    : term.replace(/\\(.)/gsu, (_match, char: string) => (char === '*' ? ' ' : char));
  if (quoted || !text.includes('*')) {
    const words = wordsOf(text);
    return words.length > 0 ? [words] : [];
  }
  const split = fold(text).match(WILDCARD_WORD) ?? [];
  const joined = fold(text).match(WILDCARD_NUMBER) ?? [];
  const readings = joined.length === split.length ? [split] : [split, joined];
  return readings.map((words) =>
    words.map((word) => (word.includes('*') ? word.split(/\*+/) : word)),
  );
}

/** A value to match whole: folded, a run of whitespace as one space. */
export const wholeText = (text: string): string => fold(text).replace(/\s+/g, ' ').trim();

/** A query term to match against {@link wholeText}, split at each `*` that is a wildcard. */
export function wholePattern(term: string, quoted: boolean): Glob {
  if (quoted) return [wholeText(unescaped(term))];
  const parts = [''];
  for (const [piece] of term.matchAll(/\\.|[^\\*]+|\*+|\\$/gsu)) {
    if (piece.startsWith('*')) parts.push('');
    else parts[parts.length - 1] += unescaped(piece);
  }
  return parts.map((part) => fold(part).replace(/\s+/g, ' '));
}

/** Whether `text` reads as `glob`, a run of any characters standing at each wildcard. */
export function matchesGlob(glob: Glob, text: string): boolean {
  const first = glob[0] as string;
  const last = glob[glob.length - 1] as string;
  if (glob.length === 1) return text === first;
  const end = text.length - last.length;
  if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let at = first.length;
  for (let i = 1; i < glob.length - 1; i += 1) {
    const part = glob[i] as string;
    const found = text.indexOf(part, at);
    if (found === -1 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}
