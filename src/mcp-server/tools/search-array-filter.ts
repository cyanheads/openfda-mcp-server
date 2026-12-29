/**
 * @fileoverview The SQL condition that ties a search's clauses to one element of
 * an array of objects: the query's boolean structure, translated clause by clause
 * into an EXISTS over the staged table's JSON column. `search-array-ties.ts`
 * decides which clauses need one.
 * @module mcp-server/tools/search-array-filter
 */

import type { Comparison } from '@/mcp-server/tools/field-catalog.js';
import {
  type ClauseNode,
  type Fragments,
  foldGroups,
  type GroupNode,
  joinFragments,
  type Occur,
  type Operand,
  occursOf,
  type QueryNode,
  unescaped,
} from '@/mcp-server/tools/search-clauses.js';
import { type WordPattern, wordPatterns } from '@/services/fda-files/words.js';

/** Whether `path` is `array` itself or sits under it. */
export function within(path: string, array: string): boolean {
  return path === array || path.startsWith(`${array}.`);
}

/** The deepest listed array a field sits strictly under, if any. */
function deepestArray(leaf: string, arrayPaths: readonly string[]): string | undefined {
  let deepest: string | undefined;
  for (const array of arrayPaths) {
    if (leaf.startsWith(`${array}.`) && (!deepest || array.length > deepest.length)) {
      deepest = array;
    }
  }
  return deepest;
}

/** One array level of the filter: the JSON array its EXISTS unnests and the alias of its element. */
interface ArrayLevel {
  readonly alias: string;
  /** The enclosing level's path; absent on the top array. */
  readonly parent?: string;
  readonly path: string;
  readonly source: string;
}

/** A SQL condition. `enclosed` when it can be negated without parentheses (an EXISTS, or a parenthesized list). */
interface Condition {
  readonly enclosed: boolean;
  readonly sql: Fragments;
}

/**
 * A node's translation at one array level. `parts` are conditions on that
 * level's element, all of which must hold; none when nothing in the node can be
 * stated per element. `leaf` is set on a clause.
 */
interface Translation {
  readonly leaf?: string;
  readonly level: string;
  /** Whether the node holds a clause whose field the notice names. */
  readonly named: boolean;
  readonly parts: readonly Condition[];
}

const joined = (conditions: readonly Condition[], operator: string): Fragments[] =>
  conditions.flatMap((condition, index) =>
    index === 0 ? [condition.sql] : [operator, condition.sql],
  );

const all = (conditions: readonly Condition[]): Condition =>
  conditions.length === 1
    ? (conditions[0] as Condition)
    : { enclosed: true, sql: ['(', joined(conditions, ' AND '), ')'] };
const any = (conditions: readonly Condition[]): Condition =>
  conditions.length === 1
    ? (conditions[0] as Condition)
    : { enclosed: true, sql: ['(', joined(conditions, ' OR '), ')'] };
/** Keeps an element that lacks the field: SQL's `NOT` of the null its comparison gives would drop it. */
const not = (condition: Condition): Condition => ({
  enclosed: false,
  sql: condition.enclosed ? [condition.sql, ' IS NOT TRUE'] : ['(', condition.sql, ') IS NOT TRUE'],
});
const plain = (sql: string): Condition => ({ enclosed: false, sql });

const sqlString = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** An unquoted term as a LIKE pattern: `*` and `?` are Lucene's wildcards, and an escaped one is literal. */
function likePattern(term: string): string {
  let pattern = '';
  for (let i = 0; i < term.length; i += 1) {
    const char = term[i] as string;
    if (char === '\\' && i + 1 < term.length) {
      i += 1;
      pattern += term[i];
    } else pattern += char === '*' ? '%' : char === '?' ? '_' : char;
  }
  return pattern;
}

/**
 * A LIKE pattern holding `pattern`'s words in order, whatever stands around and
 * between them: openFDA compares words, so `"stretcher wheeled"` matches a stored
 * `STRETCHER, WHEELED`.
 */
const wordsPattern = (pattern: string) =>
  `%${pattern}%`.replace(/[^A-Za-z0-9%_]+/g, '%').replace(/%{2,}/g, '%');

/** In a DuckDB pattern: what ends a word, and what `*` stands for within one. */
const WORD_END = String.raw`[^\pL\pN]`;
const REST_OF_WORD = String.raw`[\pL\pN.,]*`;

/**
 * The condition that `value` holds a term's words whole and in a row, as the search over an FDA data file reads it:
 * `NDA` leaves out `ANDA`, which a substring match would not.
 */
function holdsWords(value: string, term: string, quoted: boolean): string {
  const word = (pattern: WordPattern) =>
    [pattern]
      .flat()
      .map((part) => part.replaceAll('.', String.raw`\.`))
      .join(REST_OF_WORD);
  const readings = wordPatterns(term, quoted).map((words) => words.map(word).join(`${WORD_END}+`));
  const pattern = `(^|${WORD_END})(${readings.join('|')})(${WORD_END}|$)`;
  return `regexp_matches(${value}, ${sqlString(pattern)}, 'i')`;
}

const NUMBER = /^-?\d+(?:\.\d+)?$/;

/** openFDA reads this as the same day as `YYYYMMDD`, the form nearly every date inside an array is stored in. */
const DASHED_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY = /^\d{8}$/;

/**
 * A stored date as `YYYYMMDD` text, which sorts by day. Animal reports store
 * some without the day or month (`2022-01`, `2022`), and openFDA reads each as
 * the first day it covers.
 */
const storedDay = (value: string) => `rpad(replace(${value}, '-', ''), 8, '01')`;

/**
 * The condition one clause puts on an element at `level`, or undefined when it
 * cannot be stated per element — a regular expression, a range with a bound
 * that is neither a number nor a day, a value on a date field that is no day
 * (date math, an epoch time, a date-time), or a wildcard field name.
 *
 * Each condition is at least as wide as openFDA's own match, so a required
 * clause never drops an element openFDA would match, and a prohibited one drops
 * whatever the wider condition matches. Every term or phrase is a
 * case-insensitive substring match (`ILIKE`) on its words ({@link wordsPattern}),
 * because a stored value can hold more words than the query, punctuate them
 * another way, or be a list of strings. A value on an `.exact` form or a field
 * openFDA matches whole (`comparison`) compares as written,
 * in any case, since openFDA ignores case on some `.exact` fields
 * (`patient.reaction.reactionmeddrapt.exact`). A value that can stand in no list
 * compares from end to end, and a word on an FDA data file as a whole word
 * ({@link holdsWords}). A day or a range of days on a
 * date field compares by day, any other range numerically, and
 * `_exists_`/`_missing_` test for a value. A `%` or `_` in a value stays as
 * written, so it matches as a SQL wildcard, wider than the literal character.
 */
function clauseCondition(
  search: string,
  node: ClauseNode,
  level: ArrayLevel,
  comparison: (path: string) => Comparison,
): Condition | undefined {
  const path = node.leaf.slice(level.path.length + 1).split('.');
  if (path.some((key) => key.includes('*') || key.includes('?'))) return;
  const parents = path.slice(0, -1).map((key) => `->${sqlString(key)}`);
  const value = `${level.alias}${parents.join('')}->>${sqlString(path[path.length - 1] as string)}`;

  if (node.field === '_exists_') return plain(`${value} IS NOT NULL`);
  if (node.field === '_missing_') return plain(`${value} IS NULL`);
  const clause = node.value;
  const undashed = (text: string) => (DASHED_DAY.test(text) ? text.replaceAll('-', '') : text);
  const compared = comparison(node.field);
  const date = compared === 'day';
  if (clause.kind === 'term') {
    const text = search.slice(clause.span.start, clause.span.end);
    const day = undashed(text);
    if (date && DAY.test(day)) return plain(`${storedDay(value)} = '${day}'`);
    if (date && text !== '*') return;
    const pattern = clause.quoted ? unescaped(text) : likePattern(text.replace(/\s+/g, ' '));
    if (compared === 'row') return plain(holdsWords(value, text, clause.quoted));
    if (compared === 'whole') return plain(`${value} ILIKE ${sqlString(pattern)}`);
    return plain(
      `${value} ILIKE ${sqlString(compared === 'words' ? wordsPattern(pattern) : `%${pattern}%`)}`,
    );
  }
  if (clause.kind !== 'range' || clause.bounds.length !== (clause.open ? 1 : 2)) return;
  const bounds = clause.bounds.map(({ quoted, span }) => {
    const text = search.slice(span.start, span.end);
    return !quoted && text === '*' ? undefined : unescaped(undashed(text));
  });
  const [lower, upper] = clause.open === 'lower' ? [undefined, ...bounds] : bounds;
  const every = (form: RegExp) =>
    [lower, upper].every((bound) => bound === undefined || form.test(bound));
  const byDay = date && every(DAY);
  if (date ? !byDay : !every(NUMBER)) return;
  const stored = byDay ? storedDay(value) : `TRY_CAST(${value} AS DOUBLE)`;
  const literal = (bound: string) => (byDay ? `'${bound}'` : bound);
  const sides = [
    lower === undefined
      ? undefined
      : `${stored} ${clause.lowerInclusive ? '>=' : '>'} ${literal(lower)}`,
    upper === undefined
      ? undefined
      : `${stored} ${clause.upperInclusive ? '<=' : '<'} ${literal(upper)}`,
  ].flatMap((side) => (side === undefined ? [] : [plain(side)]));
  return sides.length > 0 ? all(sides) : plain(`${value} IS NOT NULL`);
}

/**
 * The array levels under `top`, keyed by path. The top array is unnested from
 * its column (`t.drug`), or from inside an object column
 * (`json_extract(t.patient, '$.drug')`); a nested array from its parent's
 * element (`d->'active_ingredients'`). Each element alias is the initial of the
 * array's last key, numbered when the table alias `t` or an enclosing level
 * already holds it.
 */
function arrayLevels(top: string, arrayPaths: readonly string[]): Map<string, ArrayLevel> {
  const levels = new Map<string, ArrayLevel>();
  const nested = arrayPaths
    .filter((path) => within(path, top))
    .sort((a, b) => a.split('.').length - b.split('.').length);
  for (const path of nested) {
    const parent = [...levels.values()]
      .filter((level) => path.startsWith(`${level.path}.`))
      .sort((a, b) => b.path.length - a.path.length)[0];
    const keys = (parent ? path.slice(parent.path.length + 1) : path).split('.');
    let source: string;
    if (parent) source = `${parent.alias}${keys.map((key) => `->${sqlString(key)}`).join('')}`;
    else {
      const [column, ...rest] = keys as [string, ...string[]];
      const ref = /^[A-Za-z_][A-Za-z0-9_]*$/.test(column)
        ? `t.${column}`
        : `t."${column.replaceAll('"', '""')}"`;
      source =
        rest.length === 0 ? ref : `json_extract(${ref}, ${sqlString(`$.${rest.join('.')}`)})`;
    }
    const taken = new Set(['t']);
    for (const level of levels.values())
      if (path.startsWith(`${level.path}.`)) taken.add(level.alias);
    const last = keys[keys.length - 1] as string;
    const initial = /^[a-z]/i.test(last) ? last.charAt(0).toLowerCase() : 'e';
    let alias = initial;
    for (let n = 2; taken.has(alias); n += 1) alias = `${initial}${n}`;
    levels.set(path, { alias, path, source, ...(parent ? { parent: parent.path } : {}) });
  }
  return levels;
}

function existsOver(level: ArrayLevel, condition: Fragments): Condition {
  return {
    enclosed: true,
    sql: [
      `EXISTS (SELECT 1 FROM (SELECT unnest(from_json(${level.source}, '["json"]')) AS ${level.alias}) WHERE `,
      condition,
      ')',
    ],
  };
}

/**
 * Translate the firing group's subtree into conditions on one element of
 * `top`, keeping Lucene's boolean semantics ({@link occursOf}): required and
 * prohibited operands all hold, and optional ones count only in a group with
 * no required operand, where at least one must hold. A clause outside `top`
 * states nothing per element (the staged rows already met it). Leaving it out
 * relaxes a conjunction and tightens a disjunction, which then goes unstated
 * whole. Under a negation it is the other way round. So each step relaxes the
 * filter, and what it leaves out never costs a record that has one element
 * meeting every tied clause.
 *
 * Required and prohibited operands under a nested array go into one EXISTS
 * over it when that ties anything — two or more of them, one required, not all
 * the same field — one level of EXISTS per array level. A field named twice is
 * two elements (`active_ingredients.name:"A" AND active_ingredients.name:"B"`),
 * so those, like a lone operand, get an EXISTS each.
 *
 * `fields` lists the clauses' fields under `named`, the array the notice
 * names: `top` itself, or an array under it when `top` holds one entry per
 * record. A clause in `idle` (unmet or ignored clauses from `search-array-ties.ts`) states nothing and names no field.
 * `filter` is absent when no clause states anything about one element. Beside
 * one, `unstated` holds the outermost operands with such a clause that it leaves
 * out, in source order.
 */
export function tieFilter(
  search: string,
  group: GroupNode,
  idle: ReadonlySet<QueryNode>,
  top: string,
  named: string,
  arrayPaths: readonly string[],
  comparison: (path: string) => Comparison,
): { fields: string[]; filter?: string; unstated: Operand[] } {
  const levels = arrayLevels(top, arrayPaths);
  const inTop = [...levels.keys()];
  const levelOf = (path: string) => levels.get(path) as ArrayLevel;

  /** An operand's translation as its group combines it. */
  interface Item {
    readonly condition: Condition;
    readonly leaf?: string;
    readonly level: string;
    readonly occur: Occur;
  }

  /** The array directly under `level` on the way down to `deeper`. */
  const childToward = (level: string, deeper: string) => {
    let child = levelOf(deeper);
    while (child.parent !== level) child = levelOf(child.parent as string);
    return child.path;
  };

  /** A condition on an element at `item.level`, wrapped in one EXISTS per level up to `level`. */
  const lift = (item: Item, level: string): Condition => {
    let condition = item.condition;
    for (let at = levelOf(item.level); at.path !== level; at = levelOf(at.parent as string)) {
      condition = existsOver(at, condition.sql);
    }
    return condition;
  };

  /** Required and prohibited items on elements at `level` or below, as conditions on its element. */
  const combine = (level: string, items: readonly Item[]): Condition[] => {
    const parts: Condition[] = [];
    const children = new Map<string, Item[]>();
    for (const item of items) {
      if (item.level === level) {
        parts.push(item.occur === 'must' ? item.condition : not(item.condition));
        continue;
      }
      const child = childToward(level, item.level);
      const held = children.get(child);
      if (held) held.push(item);
      else children.set(child, [item]);
    }
    for (const [child, held] of children) {
      const leaves = new Set(held.map((item) => item.leaf));
      const oneField = leaves.size === 1 && !leaves.has(undefined);
      if (held.length > 1 && !oneField && held.some((item) => item.occur === 'must')) {
        parts.push(existsOver(levelOf(child), joined(combine(child, held), ' AND ')));
      } else {
        for (const item of held) {
          const lifted = lift(item, level);
          parts.push(item.occur === 'must' ? lifted : not(lifted));
        }
      }
    }
    return parts;
  };

  // The deepest array holding every clause of each subgroup, read bottom-up first.
  const commonArray = new Map<GroupNode, string | undefined>();
  foldGroups<undefined, string | undefined>(group, undefined, {
    enter: () => undefined,
    leaf: (operand) =>
      operand.node.kind === 'clause' ? deepestArray(operand.node.leaf, inTop) : undefined,
    exit: (node, _context, results) => {
      let common = results.length > 0 ? results[0] : undefined;
      for (const next of results.slice(1)) {
        if (common === undefined || next === undefined) common = undefined;
        else {
          const a: string = common;
          common = inTop
            .filter((array) => within(a, array) && within(next, array))
            .sort((x, y) => y.length - x.length)[0];
        }
      }
      commonArray.set(node, common);
      return common;
    },
  });

  const fields = new Set<string>();
  /** The operands with a named clause that each group's own conditions leave out. */
  const leftOut = new Map<GroupNode, ReadonlySet<Operand>>();
  /** The array level a group is read at, and whether the negations down to it exclude it. */
  interface Reading {
    readonly excluded: boolean;
    readonly level: ArrayLevel;
  }
  const outer: Reading = { excluded: false, level: levelOf(top) };
  const result = foldGroups<Reading, Translation>(group, outer, {
    // A subgroup whose clauses all sit under one deeper array is read at that array's level.
    enter: (operand, node, { excluded, level }) => {
      const common = commonArray.get(node);
      return {
        excluded: excluded !== (operand.modifier === 'prohibited'),
        level: common !== undefined && within(common, level.path) ? levelOf(common) : level,
      };
    },
    leaf: (operand, { level }) => {
      const node = operand.node;
      if (node.kind !== 'clause' || idle.has(node) || !node.leaf.startsWith(`${level.path}.`)) {
        return { level: level.path, named: false, parts: [] };
      }
      const isNamed = within(node.leaf, named);
      if (isNamed) fields.add(node.leaf);
      const own = levelOf(deepestArray(node.leaf, inTop) as string);
      if (node.field === '_missing_' && own.path !== level.path) {
        // An element misses a field of its nested array when no nested entry holds it, one without the array included.
        const held = clauseCondition(search, { ...node, field: '_exists_' }, own, comparison);
        const parts = held
          ? [not(lift({ condition: held, level: own.path, occur: 'must' }, level.path))]
          : [];
        return { level: level.path, leaf: node.leaf, named: isNamed, parts };
      }
      const condition = clauseCondition(search, node, own, comparison);
      return {
        level: own.path,
        leaf: node.leaf,
        named: isNamed,
        parts: condition ? [condition] : [],
      };
    },
    exit: (node, { excluded, level }, results) => {
      const occurs = occursOf(node.operands);
      const isNamed = results.some((translation) => translation.named);
      const held: Item[] = [];
      const optional: Condition[] = [];
      const unstated = new Set<Occur>();
      results.forEach((translation, index) => {
        const occur = occurs[index] as Occur;
        if (translation.parts.length === 0) {
          unstated.add(occur);
          return;
        }
        const item: Item = {
          condition: all(translation.parts),
          level: translation.level,
          occur,
          ...(translation.leaf ? { leaf: translation.leaf } : {}),
        };
        if (occur === 'should') optional.push(lift(item, level.path));
        else held.push(item);
      });
      const hasOptional = !occurs.includes('must') && occurs.includes('should');
      const dropsAlternatives = hasOptional && optional.length === 0;
      if (excluded && (unstated.has('must') || unstated.has('must_not') || dropsAlternatives)) {
        return { level: level.path, named: isNamed, parts: [] };
      }
      const parts = combine(level.path, held);
      const statesOptional =
        hasOptional && optional.length > 0 && (excluded || !unstated.has('should'));
      if (statesOptional) parts.push(any(optional));
      leftOut.set(
        node,
        new Set(
          node.operands.filter((_, index) => {
            const translation = results[index] as Translation;
            const isStated =
              translation.parts.length > 0 && (occurs[index] !== 'should' || statesOptional);
            return translation.named && !isStated;
          }),
        ),
      );
      return { level: level.path, named: isNamed, parts };
    },
  });

  if (result.parts.length === 0) return { fields: [...fields], unstated: [] };
  const unstated: Operand[] = [];
  const stated = [group];
  for (const next of stated) {
    const omitted = leftOut.get(next);
    for (const operand of next.operands) {
      if (omitted?.has(operand)) unstated.push(operand);
      else if (operand.node.kind === 'group') stated.push(operand.node);
    }
  }
  unstated.sort((a, b) => a.span.start - b.span.start);
  const condition = joined(result.parts, ' AND ');
  return {
    fields: [...fields],
    filter: joinFragments(existsOver(levelOf(top), condition).sql),
    unstated,
  };
}
