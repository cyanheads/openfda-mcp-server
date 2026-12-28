/**
 * @fileoverview Answers a prepared `search` and `sort` over a file dataset. It
 * folds the clause tree `parseSearch` builds, combining a group's clauses as
 * `occursOf` reads them, so a query means here what it means on openFDA. What
 * openFDA answers with zero matches where the query cannot be right (a field the
 * dataset lacks, a value a field cannot hold) is an error here.
 * @module services/fda-files/file-search
 */

import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { catalogField, type FieldEntry, getFieldGroups } from '@/mcp-server/tools/field-catalog.js';
import {
  type ClauseNode,
  foldGroups,
  type GroupNode,
  type Operand,
  occursOf,
  parseSearch,
  type QueryNode,
  type SourceSpan,
} from '@/mcp-server/tools/search-clauses.js';
import { dayNamed, isDay } from './days.js';
import type { FileTable, HeldValue } from './file-table.js';
import { RecordSet } from './record-set.js';
import { fold, wholePattern, wordPatterns } from './words.js';

type TermValue = Extract<ClauseNode['value'], { kind: 'term' }>;
type RangeValue = Extract<ClauseNode['value'], { kind: 'range' }>;

/** Every field path of the dataset, in catalog order. */
const fieldPaths = (endpoint: string): string[] =>
  (getFieldGroups(endpoint) ?? []).flatMap(({ fields }) => fields.map(({ path }) => path));

/** A value that asks for any value at all. */
const isAnyValue = ({ quoted }: TermValue, text: string) => !quoted && /^\*+$/.test(text);

/* --- search --- */

/**
 * Longest `search` one of these datasets takes, about what openFDA takes on its
 * own. A search runs here without a pause, so its length bounds how long it holds
 * up every other call.
 */
export const MAX_SEARCH_LENGTH = 8_000;

/** The indexes of the records `search` matches, in file order. */
export function matchingRecords(table: FileTable, search: string | undefined): number[] {
  if (search === undefined) return RecordSet.all(table.records.length).toIndexes();
  if (search.length > MAX_SEARCH_LENGTH) {
    throw validationError(
      `search is ${search.length} characters long, and ${table.endpoint} takes at most ${MAX_SEARCH_LENGTH}.`,
      {
        reason: 'query_too_long',
        endpoint: table.endpoint,
        recovery: {
          hint: 'Shorten search, write a field once before a list of values, as field:(a OR b), or split the list across several calls.',
        },
      },
    );
  }
  return new Evaluation(table, search).matches()?.toIndexes() ?? [];
}

/** One search over one table. A clause with nothing to look for answers `undefined` and drops out of its group. */
class Evaluation {
  readonly #now = Date.now();
  readonly #paths: readonly string[];
  readonly #search: string;
  readonly #table: FileTable;
  /** What a word of a `field.exact:( … )` group stands for, where that is not the word alone. */
  readonly #joined = new Map<QueryNode, string | undefined>();

  constructor(table: FileTable, search: string) {
    this.#paths = fieldPaths(table.endpoint);
    this.#table = table;
    this.#search = search;
  }

  matches(): RecordSet | undefined {
    const { groups, root } = parseSearch(this.#search);
    for (const group of groups) {
      this.#rejectOpenedValue(group);
      if (group.field?.endsWith('.exact')) this.#joinWords(group);
    }
    return foldGroups<undefined, RecordSet | undefined>(root, undefined, {
      enter: () => undefined,
      exit: (group, _context, results) => this.#combine(group, results),
      leaf: ({ node }) => this.#leaf(node),
    });
  }

  /**
   * Refuse `license_type:351(k)`. The grammar reads it as the word `351` or a `k`
   * in any field, which matches every record, where the caller wrote one value.
   */
  #rejectOpenedValue({ operands }: GroupNode): void {
    operands.forEach(({ node, span }, i) => {
      const next = operands[i + 1];
      if (node.kind === 'group' || node.value.kind !== 'term' || node.value.quoted) return;
      if (next?.node.kind !== 'group' || next.span.start !== span.end) return;
      const value = this.#search.slice(node.value.span.start, next.span.end);
      const clause =
        node.kind === 'clause' && node.explicit ? `${node.field}:"${value}"` : `"${value}"`;
      throw this.#error(
        `An unquoted ( opens a group, so ${value} is not read as one value. Put it in double quotes: ${clause}.`,
      );
    });
  }

  /**
   * Unquoted words side by side in a `field.exact:( … )` group are one value,
   * unless an operator stands beside them. The first word takes the value.
   */
  #joinWords({ operands }: GroupNode): void {
    const spaced = (operand: Operand | undefined) =>
      operand === undefined || (operand.connector ?? operand.modifier) === undefined;
    const isWord = (operand: Operand | undefined) =>
      operand?.node.kind === 'clause' &&
      !operand.node.explicit &&
      operand.node.value.kind === 'term' &&
      !operand.node.value.quoted;
    for (let first = 0, end = 0; first < operands.length; first = end) {
      end = first + 1;
      if (!isWord(operands[first])) continue;
      while (end < operands.length && isWord(operands[end]) && spaced(operands[end])) end += 1;
      if (end === first + 1 || !spaced(operands[first]) || !spaced(operands[end])) continue;
      const run = operands.slice(first, end);
      for (const { node } of run) this.#joined.set(node, undefined);
      this.#joined.set((run[0] as Operand).node, run.map(({ span }) => this.#text(span)).join(' '));
    }
  }

  /** A group's records. With nothing required, one optional clause must match; with only exclusions, the rest match. */
  #combine(
    { operands }: GroupNode,
    results: readonly (RecordSet | undefined)[],
  ): RecordSet | undefined {
    const occurs = occursOf(operands);
    let required: RecordSet | undefined;
    let optional: RecordSet | undefined;
    let excluded: RecordSet | undefined;
    results.forEach((result, i) => {
      if (!result) return;
      if (occurs[i] === 'must') {
        if (required) required.keep(result);
        else required = result.copy();
      } else if (occurs[i] === 'should') {
        if (optional) optional.join(result);
        else optional = result.copy();
      } else if (excluded) excluded.join(result);
      else excluded = result.copy();
    });
    const matched = required ?? optional ?? (excluded && this.#all());
    if (excluded) matched?.drop(excluded);
    return matched;
  }

  #leaf(node: QueryNode): RecordSet | undefined {
    if (node.kind === 'group') return; // `foldGroups` hands a group to `exit`.
    if (node.kind === 'clause') return this.#clause(node);
    const { value } = node;
    if (value.kind === 'regexp') throw this.#noRegexp('field');
    if (value.kind !== 'term') {
      throw this.#error('A range needs a field before it, as field:[20260101 TO 20261231].');
    }
    const text = this.#text(value.span);
    return isAnyValue(value, text) ? this.#all() : this.#anywhere(text, value.quoted);
  }

  /** A value with no field: its words on any text field, or its day on any date field. */
  #anywhere(text: string, quoted: boolean): RecordSet | undefined {
    const patterns = wordPatterns(text, quoted);
    if (patterns.length === 0) return;
    const readable = this.#table.column(
      ...this.#paths.filter((path) => this.#field(path).type !== 'boolean'),
    );
    return this.#setOf(readable.matchingDayOrWords(dayNamed(text, this.#now), patterns));
  }

  #clause(node: ClauseNode): RecordSet | undefined {
    const { field: written, leaf, value } = node;
    if (written === '_exists_' || written === '_missing_') {
      const holding = this.#holding(leaf);
      if (written === '_exists_') return holding;
      const missing = this.#all();
      missing.drop(holding);
      return missing;
    }
    if (value.kind === 'term') return this.#term(node, value);
    const field = this.#field(leaf);
    if (value.kind === 'regexp') throw this.#noRegexp(leaf);
    return value.kind === 'range' ? this.#range(field, value) : undefined;
  }

  #term(node: ClauseNode, value: TermValue): RecordSet | undefined {
    if (this.#joined.has(node) && this.#joined.get(node) === undefined) return;
    const { field: written, leaf } = node;
    const { quoted } = value;
    const text = this.#joined.get(node) ?? this.#text(value.span);
    if (isAnyValue(value, text)) return written === '*' ? this.#all() : this.#holding(leaf);

    const { fewValues, type } = this.#field(leaf);
    const column = this.#table.column(leaf);
    if (type === 'boolean') {
      const flag = text.toLowerCase();
      if (flag !== 'true' && flag !== 'false') {
        throw this.#error(`${leaf} is true or false, and the search has "${text}".`);
      }
      return this.#setOf(column.held.filter((held) => held.value === (flag === 'true')));
    }
    if (type === 'date') {
      const day = dayNamed(text, this.#now);
      const dates = column.matchingDayOrWords(day, wordPatterns(text, quoted));
      if (!day && dates.length === 0) throw this.#notADate(leaf, text);
      return this.#setOf(dates);
    }
    const isWhole = written.endsWith('.exact');
    const patterns = isWhole ? [] : wordPatterns(text, quoted);
    if (!isWhole && patterns.length === 0) return;
    const found = isWhole
      ? column.matchingWhole(wholePattern(text, quoted))
      : column.matchingWords(patterns);
    if (fewValues && found.length === 0) {
      const values = column.held.map(({ value }) => `"${value}"`).join(', ');
      throw this.#error(`No record has "${text}" in ${leaf}. Its values: ${values}.`);
    }
    return this.#setOf(found);
  }

  #range({ path, type }: FieldEntry, value: RangeValue): RecordSet {
    if (type !== 'date') {
      throw this.#error(
        `${path} is not a date, and a range works only on a date field. Write ${path}: with a word, a phrase in double quotes, or * for any run of characters.`,
      );
    }
    if (value.bounds.length !== (value.open ? 1 : 2)) {
      throw this.#error(
        `A range on ${path} takes two bounds, as ${path}:[20260101 TO 20261231], with * for an open end.`,
      );
    }
    /** A bound's day, or `undefined` where the range is open. */
    const dayAt = (bound: RangeValue['bounds'][number] | undefined): string | undefined => {
      if (!bound) return;
      const text = this.#text(bound.span);
      const day = dayNamed(text, this.#now);
      if (!day && (text !== '*' || bound.quoted)) throw this.#notADate(path, text);
      return day;
    };
    const [first, second] = value.bounds;
    const lower = dayAt(value.open === 'lower' ? undefined : first);
    const upper = dayAt(value.open === 'lower' ? first : second);
    const inRange = (day: string) =>
      (!lower || (value.lowerInclusive ? day >= lower : day > lower)) &&
      (!upper || (value.upperInclusive ? day <= upper : day < upper));
    return this.#setOf(
      this.#table.column(path).held.filter((held) => isDay(held.value) && inRange(held.value)),
    );
  }

  /** The records that carry a field, or a list that holds fields. */
  #holding(path: string): RecordSet {
    const paths = this.#paths.filter((known) => known === path || known.startsWith(`${path}.`));
    if (paths.length === 0) throw this.#unknownField(path);
    const found = this.#none();
    for (const known of paths) this.#addTo(found, this.#table.column(known).held);
    return found;
  }

  #field(path: string): FieldEntry {
    const field = catalogField(this.#table.endpoint, path);
    if (!field) throw this.#unknownField(path);
    return field;
  }

  #text({ end, start }: SourceSpan): string {
    return this.#search.slice(start, end);
  }

  #all = () => RecordSet.all(this.#table.records.length);

  #none = () => new RecordSet(this.#table.records.length);

  #setOf(values: readonly HeldValue[]): RecordSet {
    return this.#addTo(this.#none(), values);
  }

  #addTo(set: RecordSet, values: readonly HeldValue[]): RecordSet {
    for (const { records } of values) set.add(records);
    return set;
  }

  #error(message: string): McpError {
    return validationError(message, { reason: 'query_error', endpoint: this.#table.endpoint });
  }

  #unknownField(path: string): McpError {
    return this.#error(
      `${this.#table.endpoint} has no field "${path}" to search. Its fields: ${this.#paths.join(', ')}.`,
    );
  }

  #noRegexp(path: string): McpError {
    return this.#error(
      `${this.#table.endpoint} takes no regular expression. Write * for any run of characters in a word, as ${path}:abc*.`,
    );
  }

  #notADate(path: string, text: string): McpError {
    const undated = this.#table
      .column(path)
      .held.flatMap(({ value }) => (isDay(value) ? [] : [`"${value}"`]));
    const kept = undated.length > 0 ? `, or a text FDA wrote there (${undated.join(', ')})` : '';
    return this.#error(
      `${path} holds dates, and "${text}" is not one. Write a day as ${path}:20261113, a month as ${path}:202611, a year as ${path}:2026, a range as ${path}:[20260101 TO *]${kept}.`,
    );
  }
}

/* --- sort --- */

/** One key of a sort: each record's value to compare, absent where the record has none. */
interface SortKey {
  readonly descending: boolean;
  readonly values: ReadonlyMap<number, string>;
}

/**
 * Order `records` by a `sort` expression. A record without the field, or with a
 * text where the field holds dates, comes last in either direction, and ties
 * keep file order. Several values in one record count as its lowest when
 * ascending and its highest when descending.
 */
export function sortRecords(
  table: FileTable,
  records: readonly number[],
  sort: string | undefined,
): readonly number[] {
  if (sort === undefined) return records;
  const keys = new Map<string, SortKey>();
  for (const segment of sort.split(',')) {
    const [written = '', direction] = segment.trim().split(':');
    const path = written.replace(/\.exact$/, '');
    // A field named again settles no tie.
    if (!keys.has(path)) keys.set(path, sortKey(table, path, direction === 'desc'));
  }
  return records.toSorted((a, b) => {
    for (const { descending, values } of keys.values()) {
      const [left, right] = [values.get(a), values.get(b)];
      if (left === right) continue;
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return left < right === descending ? 1 : -1;
    }
    return 0;
  });
}

function sortKey(table: FileTable, path: string, descending: boolean): SortKey {
  const { endpoint } = table;
  const field = catalogField(endpoint, path);
  if (!field) {
    throw validationError(
      `${endpoint} has no field "${path}" to sort by. Its fields: ${fieldPaths(endpoint).join(', ')}.`,
      { reason: 'not_sortable', endpoint },
    );
  }
  const values = new Map<number, string>();
  for (const { records, value } of table.column(path).held) {
    if (field.type === 'date' && !isDay(value)) continue;
    const key = fold(String(value));
    for (const record of records) {
      const kept = values.get(record);
      if (kept === undefined || key < kept !== descending) values.set(record, key);
    }
  }
  return { descending, values };
}
