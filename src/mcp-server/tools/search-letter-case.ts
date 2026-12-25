/**
 * @fileoverview Letter case on search values, for the fields openFDA matches only
 * as stored: sends a value in its stored case where the field catalog settles
 * that case, and names what it does not settle when a search matches nothing.
 * @module mcp-server/tools/search-letter-case
 */

import { caseSensitiveField, type FieldEntry } from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';
import {
  type ParsedSearch,
  parseSearch,
  type SourceSpan,
  UPPERCASE_OPERATORS,
} from '@/mcp-server/tools/search-clauses.js';

/** A value with each backslash escape resolved to the character it escapes. */
const unescaped = (text: string) => text.replace(/\\(.)/gsu, '$1');

/** `written` in the letter case of `stored`, which it equals otherwise; escapes stay. */
function inCaseOf(written: string, stored: string): string {
  let at = 0;
  return written.replace(
    /(\\?)(.)/gs,
    (_match, backslash: string) => `${backslash}${stored[at++]}`,
  );
}

/** One term in its stored letter case, or as written where the catalog does not settle that case. */
function storedForm(written: string, quoted: boolean, field: FieldEntry): string {
  if (field.storedValues) {
    const value = unescaped(written);
    const stored = field.storedValues.find(
      (candidate) =>
        candidate.length === value.length && candidate.toLowerCase() === value.toLowerCase(),
    );
    return stored === undefined ? written : inCaseOf(written, stored);
  }
  if (field.storedCase === 'lower') return written.toLowerCase();
  if (field.storedCase === 'never-lower') {
    // A wildcard's lowercase letters can match part of a mixed-case value.
    const wildcard = !quoted && written.replace(/\\./gs, '').includes('*');
    if (wildcard || /[A-Z]/.test(written)) return written;
  }
  return field.storedCase === undefined ? written : written.toUpperCase();
}

/**
 * Where each word starts that is part of a longer unquoted value holding an
 * uppercase letter. openFDA reads words side by side in a `field:( … )` group as
 * one value, so the `ll` of `(ANGIOTENSIN ll ACETATE)` is not a lowercase value.
 */
function mixedCaseWords(search: string, { groups }: ParsedSearch): ReadonlySet<number> {
  const starts = new Set<number>();
  for (const { field, operands } of groups) {
    if (field === undefined) continue;
    let words: SourceSpan[] = [];
    const endValue = () => {
      if (words.some(({ start, end }) => /[A-Z]/.test(search.slice(start, end)))) {
        for (const { start } of words) starts.add(start);
      }
      words = [];
    };
    for (const { connector, modifier, node } of operands) {
      const isWord =
        node.kind === 'clause' &&
        !node.explicit &&
        node.value.kind === 'term' &&
        !node.value.quoted;
      if (!isWord || connector !== undefined || modifier !== undefined) endValue();
      if (isWord && node.value.kind === 'term') words.push(node.value.span);
    }
    endValue();
  }
  return starts;
}

/**
 * Send each term on a field that matches only as stored in its stored letter
 * case, where the catalog settles it. Only a value that can match nothing as
 * written changes. Ranges, regular expressions, and existence clauses go out as
 * written: `application_number:<nda` matches every application, `<NDA` only some.
 * One parse and one pass, and a second call changes nothing.
 */
export function rewriteLetterCase(endpoint: string, search: string): string {
  const pieces: string[] = [];
  let copiedTo = 0;
  const parsed = parseSearch(search);
  let mixed: ReadonlySet<number> | undefined;
  for (const { field: path, value } of parsed.clauseNodes) {
    if (value.kind !== 'term') continue;
    const field = caseSensitiveField(endpoint, path);
    if (!field) continue;
    if (field.storedCase === 'never-lower') {
      mixed ??= mixedCaseWords(search, parsed);
      if (mixed.has(value.span.start)) continue;
    }
    const { quoted, span } = value;
    const written = search.slice(span.start, span.end);
    const stored = storedForm(written, quoted, field);
    if (stored === written) continue;
    const reserved = !quoted && UPPERCASE_OPERATORS.has(stored);
    pieces.push(search.slice(copiedTo, span.start), reserved ? `"${stored}"` : stored);
    copiedTo = span.end;
  }
  if (pieces.length === 0) return search;
  pieces.push(search.slice(copiedTo));
  return pieces.join('');
}

/** A prefix before a final `*` in the letter case of the listed values it opens, where they agree on one. */
function prefixAsListed(written: string, storedValues: readonly string[]): string | undefined {
  const prefix = /^[^*\\]+(?=\*$)/.exec(written)?.[0].toLowerCase();
  if (prefix === undefined) return;
  const opened = storedValues.filter((value) => value.toLowerCase().startsWith(prefix));
  const [form, ...others] = new Set(opened.map((value) => value.slice(0, prefix.length)));
  return form === undefined || others.length > 0 ? undefined : `${form}*`;
}

/**
 * The words of one value in its stored letter case, or as written where the
 * catalog does not settle that case. A `never-lower` field stores nearly every
 * value in uppercase and a few in mixed case, so words that hold both cases stay
 * as written with `keepMixed`. A lowercase tail alone does not count:
 * {@link rewriteLetterCase} may have changed the first word only.
 */
export function wordsAsStored(
  endpoint: string,
  path: string,
  words: readonly string[],
  keepMixed: boolean,
): readonly string[] {
  const field = caseSensitiveField(endpoint, path);
  if (!field) return words;
  if (field.storedValues) {
    const written = words.join(' ');
    const stored = prefixAsListed(written, field.storedValues) ?? storedForm(written, true, field);
    let next = 0;
    return words.map(({ length }) => {
      const start = next;
      next += length + 1;
      return stored.slice(start, start + length);
    });
  }
  const isMixed = () => words.some((word, i) => (i === 0 ? /[a-z]/ : /[A-Z]/).test(word));
  if (!field.storedCase || (field.storedCase === 'never-lower' && keepMixed && isMixed())) {
    return words;
  }
  return words.map((word) =>
    field.storedCase === 'lower' ? word.toLowerCase() : word.toUpperCase(),
  );
}

/** Whether the clause's letter case can be why it matched nothing. */
function caseUnsettled(texts: readonly string[], isTerm: boolean, field: FieldEntry): boolean {
  if (isTerm && texts.every((text) => field.storedValues?.includes(unescaped(text)))) return false;
  const unstored =
    field.storedCase === 'upper' ? /[a-z]/ : field.storedCase === 'lower' ? /[A-Z]/ : /[A-Za-z]/;
  return texts.some((text) => unstored.test(text));
}

/** How the clause does match, completing "matches only …". */
function matchingCase(field: FieldEntry, isRegexp: boolean): string {
  const settled =
    field.storedCase === 'upper'
      ? 'in uppercase'
      : field.storedCase === 'lower'
        ? 'in lowercase'
        : undefined;
  const stored = settled ?? 'in the letter case openFDA stores';
  // The bare path reads a regular expression against lowercased words, so not in any case.
  if (field.caseSensitive === 'exact' && !isRegexp) {
    return `${stored}; drop .exact to match any case`;
  }
  return settled ?? `${stored}, which openfda_count_values shows`;
}

const LIST = new Intl.ListFormat('en');

/**
 * The empty-result hint naming each clause on a field that matches only as
 * stored whose letter case {@link rewriteLetterCase} left open, and how it does
 * match, or `undefined` when the search matched or holds no such clause. Pass the
 * search as sent. A value inside a `field:( … )` group is named with its field.
 */
export function letterCaseHint(
  endpoint: string,
  search: string | undefined,
  total: number,
): string | undefined {
  if (search === undefined || total > 0) return;
  const clausesByCase = new Map<string, Set<string>>();
  for (const { node, span } of parseSearch(search).groups.flatMap((group) => group.operands)) {
    if (node.kind !== 'clause' || node.value.kind === 'group') continue;
    const field = caseSensitiveField(endpoint, node.field);
    if (!field) continue;
    const { value } = node;
    const spans = value.kind === 'range' ? value.bounds.map((bound) => bound.span) : [value.span];
    const texts = spans.map(({ start, end }) => search.slice(start, end));
    if (!caseUnsettled(texts, value.kind === 'term', field)) continue;

    const written = search.slice(span.start, span.end);
    const how = matchingCase(field, value.kind === 'regexp');
    const clauses = clausesByCase.get(how) ?? new Set();
    clauses.add(codeLiteral(node.explicit ? written : `${node.field}:${written}`));
    clausesByCase.set(how, clauses);
  }
  if (clausesByCase.size === 0) return;
  return [...clausesByCase]
    .map(
      ([how, clauses]) =>
        `${LIST.format(clauses)} ${clauses.size === 1 ? 'matches' : 'match'} only ${how}.`,
    )
    .join(' ');
}
