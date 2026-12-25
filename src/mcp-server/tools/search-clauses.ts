/**
 * @fileoverview Reads a caller's openFDA `search` string in Lucene's classic
 * query grammar — the grammar openFDA's query parser applies — to report which
 * fields it names, where each field clause's value sits in the string, and
 * which AND-ed clauses under one array of objects openFDA can satisfy from
 * different elements — with the notice and per-element SQL filter for them.
 * One linear scan builds the clause tree; every export derives from it, and
 * none throws, whatever the input.
 * @module mcp-server/tools/search-clauses
 */

import type { Comparison } from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';

/* --- public shapes --- */

/** A half-open `[start, end)` character range into the search string as given. */
export interface SourceSpan {
  readonly end: number;
  readonly start: number;
}

/** One bound of a range value. A quoted bound's span covers the characters between its quotes. */
interface RangeBound {
  readonly quoted: boolean;
  readonly span: SourceSpan;
}

/**
 * A field clause's value as written. For a quoted phrase the span covers the
 * characters between the quotes (to the end of the string when the phrase is
 * never closed). A range lists its bounds in order, `TO` left out; a comparator
 * (`>=5`) is a range with one bound, `open` naming the side without one. A
 * `field:( … )` group spans the text inside its parentheses.
 */
type ClauseValue =
  | { readonly kind: 'term'; readonly quoted: boolean; readonly span: SourceSpan }
  | {
      readonly bounds: readonly RangeBound[];
      readonly kind: 'range';
      readonly lowerInclusive: boolean;
      readonly open?: 'lower' | 'upper';
      readonly upperInclusive: boolean;
    }
  | { readonly kind: 'regexp'; readonly span: SourceSpan }
  | { readonly kind: 'group'; readonly span: SourceSpan };

/** One `field:value` clause: the field path exactly as written (`.exact` kept) and its value. */
export interface FieldClause {
  readonly field: string;
  readonly value: ClauseValue;
}

/* --- clause tree --- */

/** The modifier written before an operand: `+` marks it required; `-`, `!`, or `NOT` prohibits it. */
type Modifier = 'required' | 'prohibited' | undefined;

/** The conjunction written before an operand (`AND`/`&&` or `OR`/`||`), if any. */
type Connector = 'and' | 'or' | undefined;

export interface Operand {
  readonly connector: Connector;
  readonly modifier: Modifier;
  readonly node: QueryNode;
  /** The operand as written, its `field:` and delimiters included and its connector and modifier left out. */
  readonly span: SourceSpan;
}

/**
 * A clause on a field: an explicit `field:value`, or a bare value inside a
 * `field:( … )` group, which Lucene reads against that group's field.
 */
interface ClauseNode {
  /** True for an explicit `field:value`, false for a value read against its group's field. */
  readonly explicit: boolean;
  /** The field path as written, `.exact` kept. */
  readonly field: string;
  readonly kind: 'clause';
  /** The field the clause tests: `.exact` stripped, `_exists_`/`_missing_` resolved to their value. */
  readonly leaf: string;
  readonly value: ClauseValue;
}

/** A parenthesized group. `field` is set on a `field:( … )` group and inherited by groups inside it. */
export interface GroupNode {
  /** The characters between its parentheses, or the whole string for the root. */
  readonly content: SourceSpan;
  readonly depth: number;
  readonly field: string | undefined;
  readonly kind: 'group';
  readonly operands: Operand[];
}

/** A value on the default field (no `field:` prefix): it names no field, and openFDA looks for it in every one. */
interface BareNode {
  readonly kind: 'bare';
  readonly value: ClauseValue;
}

type QueryNode = ClauseNode | GroupNode | BareNode;

export interface ParsedSearch {
  /** Every clause node in source order, bare values inside `field:( … )` groups included. */
  readonly clauseNodes: readonly ClauseNode[];
  /** The explicit `field:` clauses in source order — what {@link scanFieldClauses} returns. */
  readonly fieldClauses: readonly FieldClause[];
  /** Every group in source order, a group before the ones inside it, the root first. */
  readonly groups: readonly GroupNode[];
  readonly root: GroupNode;
}

/* --- scanner --- */

const IDEOGRAPHIC_SPACE = String.fromCharCode(0x3000);

/** Lucene's whitespace: space, tab, line feed, carriage return, and the ideographic space. */
function isSpace(char: string | undefined): boolean {
  return (
    char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === IDEOGRAPHIC_SPACE
  );
}

/** Characters that end a term. `+`, `-`, `*`, and `?` continue one once it has started. */
const TERM_STOPS = '!():^[]"{}~/';

function endsTerm(char: string): boolean {
  return isSpace(char) || TERM_STOPS.includes(char);
}

/** Whether a term can start at `char`: not a stop character and not a `+` or `-` modifier. */
function startsTerm(char: string | undefined): boolean {
  return char !== undefined && char !== '+' && char !== '-' && !endsTerm(char);
}

/** The caller identifies a term start. The entire run must end on a clause boundary. */
const JOINED_TERM = /[A-Za-z0-9]+(?:[-/][A-Za-z0-9]+)+/y;

/** A plus can introduce a field clause with or without URL-style spacing. */
export function startsField(search: string, start: number): boolean {
  if (!/[A-Za-z_]/.test(search[start] ?? '')) return false;
  let end = start + 1;
  while (end < search.length && /[A-Za-z0-9_.]/.test(search[end] ?? '')) end += 1;
  return search[end] === ':';
}

/** A slash term followed by a required field clause needs quoting even when the plus stays. */
export function joinedTermEnd(
  search: string,
  start: number,
  separator?: (index: number) => boolean,
): number | undefined {
  JOINED_TERM.lastIndex = start;
  if (!JOINED_TERM.test(search)) return;
  const end = JOINED_TERM.lastIndex;
  if (end === search.length || /[\s()]/.test(search[end] ?? '')) return end;
  if (
    search[end] === '+' &&
    search.slice(start, end).includes('/') &&
    startsField(search, end + 1)
  ) {
    return end;
  }
  if (search[end] === '+' && separator?.(end)) return end;
  return;
}

/** End of a term before quoting. A backslash takes the next character into the term. */
function termEnd(search: string, from: number): number {
  // Never retry a partial run after a regexp closer inside it.
  const joined = search[from - 1] === '/' ? undefined : joinedTermEnd(search, from);
  if (joined !== undefined) return joined;
  let i = from;
  while (i < search.length) {
    const char = search[i] as string;
    if (char === '\\') i += 2;
    else if (endsTerm(char)) break;
    else i += 1;
  }
  return Math.min(i, search.length);
}

/** Words Lucene reads as operators when bare and uppercase. */
export const UPPERCASE_OPERATORS: ReadonlySet<string> = new Set(['AND', 'OR', 'NOT', 'TO']);

/** Lucene lexes these as operators wherever they stand alone, even right after a `field:`. */
const OPERATOR_WORDS = new Set(['AND', '&&', 'OR', '||', 'NOT']);

/**
 * Index of the first unescaped character in `stops` at or after `from`, or
 * `limit` when there is none before it.
 */
export function delimiterAt(search: string, from: number, limit: number, stops: string): number {
  let i = from;
  while (i < limit && !stops.includes(search[i] as string)) i += search[i] === '\\' ? 2 : 1;
  return Math.min(i, limit);
}

/** A phrase, range, or regular expression opened at `at`, read to its closer. */
interface Delimited {
  readonly next: number;
  readonly value: ClauseValue;
}

function readPhrase(search: string, at: number): Delimited {
  const close = delimiterAt(search, at + 1, search.length, '"');
  return {
    value: { kind: 'term', quoted: true, span: { start: at + 1, end: close } },
    next: Math.min(close + 1, search.length),
  };
}

function readRegexp(search: string, at: number): Delimited {
  const close = delimiterAt(search, at + 1, search.length, '/');
  return {
    value: { kind: 'regexp', span: { start: at + 1, end: close } },
    next: Math.min(close + 1, search.length),
  };
}

/**
 * A range runs to the first unescaped `]` or `}`, the same extent the delimiter
 * guard gives it. Inside, bounds are separated by whitespace; a bound opening
 * with a quote that closes inside the range is quoted, and a standalone `TO` is
 * the separator, not a bound.
 */
function readRange(search: string, at: number): Delimited {
  const close = delimiterAt(search, at + 1, search.length, ']}');
  const bounds: RangeBound[] = [];
  let i = at + 1;
  while (i < close) {
    if (isSpace(search[i])) {
      i += 1;
      continue;
    }
    if (search[i] === '"') {
      const quoteEnd = delimiterAt(search, i + 1, close, '"');
      if (quoteEnd < close) {
        bounds.push({ quoted: true, span: { start: i + 1, end: quoteEnd } });
        i = quoteEnd + 1;
        continue;
      }
    }
    let end = i;
    while (end < close && !isSpace(search[end])) end += search[end] === '\\' ? 2 : 1;
    end = Math.min(end, close);
    if (search.slice(i, end) !== 'TO') bounds.push({ quoted: false, span: { start: i, end } });
    i = end;
  }
  return {
    value: {
      kind: 'range',
      bounds,
      lowerInclusive: search[at] === '[',
      upperInclusive: search[close] !== '}',
    },
    next: Math.min(close + 1, search.length),
  };
}

/**
 * An unquoted value on a field. openFDA reads `>5`, `>=5`, `<5`, and `<=5` as a
 * range with one bound. A comparator stays a term with nothing to compare after
 * it, or with a wildcard, which openFDA matches as a prefix.
 */
function readFieldTerm(search: string, span: SourceSpan): ClauseValue {
  const { start, end } = span;
  const isLower = search[start] === '>';
  if (
    !(isLower || search[start] === '<') ||
    !/[A-Za-z0-9]/.test(search.slice(start, end)) ||
    delimiterAt(search, start, end, '*?') < end
  ) {
    return { kind: 'term', quoted: false, span };
  }
  const inclusive = search[start + 1] === '=';
  return {
    kind: 'range',
    bounds: [{ quoted: false, span: { start: start + (inclusive ? 2 : 1), end } }],
    lowerInclusive: !isLower || inclusive,
    open: isLower ? 'upper' : 'lower',
    upperInclusive: isLower || inclusive,
  };
}

/** The phrase, range, or regular expression opened at `at`, if one opens there. */
function readDelimited(search: string, at: number): Delimited | undefined {
  const char = search[at];
  if (char === '"') return readPhrase(search, at);
  if (char === '[' || char === '{') return readRange(search, at);
  if (char === '/') return readRegexp(search, at);
  return;
}

const EXISTENCE_FIELDS = new Set(['_exists_', '_missing_']);

/** The field a clause tests: `_exists_`/`_missing_` read their value as the field, and `.exact` is dropped. */
function leafOf(search: string, field: string, value: ClauseValue): string {
  const named =
    EXISTENCE_FIELDS.has(field) && value.kind === 'term'
      ? search.slice(value.span.start, value.span.end)
      : field;
  return named.endsWith('.exact') ? named.slice(0, -'.exact'.length) : named;
}

/** An open group during the scan, with the conjunction and modifier pending for its next operand. */
interface Frame {
  connector: Connector;
  /** The group's content and operand spans, closed when its `)` is reached. */
  readonly content: { end: number; start: number };
  readonly group: GroupNode;
  modifier: Modifier;
  readonly span: { end: number; start: number };
}

/**
 * Scan `search` once, left to right, into its clause tree. Iterative — an
 * explicit stack holds open groups — so neither nesting depth nor a run of
 * unclosed `(` reaches the call stack. Each character is read a bounded number
 * of times: a term, phrase, range, or expression is consumed once, and the
 * whitespace looked past for a `:` after a term is the only text read twice.
 * Unbalanced input still yields a tree: a stray `)`, `]`, `}`, or `:` is
 * skipped, and an unclosed phrase, range, or group runs to the end.
 */
export function parseSearch(search: string): ParsedSearch {
  const whole = { start: 0, end: search.length };
  const root: GroupNode = {
    kind: 'group',
    content: whole,
    depth: 0,
    field: undefined,
    operands: [],
  };
  const stack: Frame[] = [
    { group: root, connector: undefined, content: whole, modifier: undefined, span: whole },
  ];
  const groups: GroupNode[] = [root];
  const fieldClauses: FieldClause[] = [];
  const clauseNodes: ClauseNode[] = [];

  const push = (frame: Frame, node: QueryNode, span: SourceSpan) => {
    const { connector, modifier } = frame;
    frame.group.operands.push({ connector, modifier, node, span });
    frame.connector = undefined;
    frame.modifier = undefined;
  };
  const pushClause = (
    frame: Frame,
    field: string,
    explicit: boolean,
    value: ClauseValue,
    span: SourceSpan,
  ) => {
    const node: ClauseNode = {
      kind: 'clause',
      explicit,
      field,
      leaf: leafOf(search, field, value),
      value,
    };
    clauseNodes.push(node);
    push(frame, node, span);
  };
  /** A value with no `field:` of its own, read against its group's field where it has one. */
  const pushValue = (frame: Frame, value: ClauseValue, span: SourceSpan) => {
    const { field } = frame.group;
    if (field === undefined) push(frame, { kind: 'bare', value }, span);
    else pushClause(frame, field, false, value, span);
  };
  /** Open the group whose operand starts at `start` and whose content starts at `contentStart`. */
  const openGroup = (
    frame: Frame,
    field: string | undefined,
    start: number,
    contentStart: number,
  ) => {
    const content = { start: contentStart, end: search.length };
    const span = { start, end: search.length };
    const group: GroupNode = { kind: 'group', content, depth: stack.length, field, operands: [] };
    groups.push(group);
    push(frame, group, span);
    stack.push({ group, connector: undefined, content, modifier: undefined, span });
    return content;
  };

  let i = 0;
  while (i < search.length) {
    const char = search[i] as string;
    const frame = stack[stack.length - 1] as Frame;
    if (isSpace(char)) {
      i += 1;
      continue;
    }

    const delimited = readDelimited(search, i);
    if (delimited) {
      pushValue(frame, delimited.value, { start: i, end: delimited.next });
      i = delimited.next;
      continue;
    }

    switch (char) {
      case '(':
        openGroup(frame, frame.group.field, i, i + 1);
        i += 1;
        continue;
      case ')': {
        if (stack.length > 1) {
          const closed = stack.pop() as Frame;
          closed.content.end = i;
          closed.span.end = i + 1;
        }
        i += 1;
        continue;
      }
      case '+':
        frame.modifier = 'required';
        i += 1;
        continue;
      case '-':
      case '!':
        frame.modifier = 'prohibited';
        i += 1;
        continue;
      case '^':
      case '~': {
        // A boost or fuzzy suffix and its number qualify the previous operand.
        i += 1;
        while (i < search.length && '0123456789.'.includes(search[i] as string)) i += 1;
        continue;
      }
    }
    if (!startsTerm(char)) {
      i += 1; // A stray `]`, `}`, or `:`.
      continue;
    }

    const end = termEnd(search, i);
    const text = search.slice(i, end);
    if (text === 'AND' || text === '&&') frame.connector = 'and';
    else if (text === 'OR' || text === '||') frame.connector = 'or';
    else if (text === 'NOT') frame.modifier = 'prohibited';
    else {
      let colon = end;
      while (isSpace(search[colon])) colon += 1;
      if (search[colon] !== ':') {
        const span = { start: i, end };
        const value: ClauseValue =
          frame.group.field === undefined
            ? { kind: 'term', quoted: false, span }
            : readFieldTerm(search, span);
        pushValue(frame, value, span);
        i = end;
        continue;
      }
      let at = colon + 1;
      while (isSpace(search[at])) at += 1;
      const value = readDelimited(search, at);
      if (value) {
        fieldClauses.push({ field: text, value: value.value });
        pushClause(frame, text, true, value.value, { start: i, end: value.next });
        i = value.next;
      } else if (search[at] === '(') {
        const span = openGroup(frame, text, i, at + 1);
        fieldClauses.push({ field: text, value: { kind: 'group', span } });
        i = at + 1;
      } else {
        // `field:` with no value after it — or an operator word, which Lucene lexes as one — names nothing.
        const valueEnd = startsTerm(search[at]) ? termEnd(search, at) : at;
        if (valueEnd === at || OPERATOR_WORDS.has(search.slice(at, valueEnd))) {
          i = at;
          continue;
        }
        const term = readFieldTerm(search, { start: at, end: valueEnd });
        fieldClauses.push({ field: text, value: term });
        pushClause(frame, text, true, term, { start: i, end: valueEnd });
        i = valueEnd;
      }
      continue;
    }
    i = end;
  }
  return { root, groups, fieldClauses, clauseNodes };
}

/* --- exports --- */

/**
 * The dotted field paths a `search` names, distinct, in order of first
 * appearance: each `field:` prefix outside a quoted phrase or a range, with a
 * trailing `.exact` dropped, and the field an `_exists_:` or `_missing_:` clause
 * names in its value. A `field:( … )` group names its field once. A value
 * without a field prefix names nothing.
 */
export function fieldPathsNamed(search: string): string[] {
  return [...new Set(parseSearch(search).clauseNodes.map((node) => node.leaf))];
}

/**
 * Every explicit `field:value` clause in `search`, in source order, with the
 * span of its value in the string as given — offsets a caller can rewrite from
 * in place, right to left. `field` is the path as written (`.exact` kept;
 * `_exists_`/`_missing_` appear as written, their value naming the field). A
 * `field:( … )` group is one clause of kind `group`, spanning the text inside
 * its parentheses; the values inside it are not listed separately, but explicit
 * `field:` clauses inside any group are.
 */
export function scanFieldClauses(search: string): FieldClause[] {
  return [...parseSearch(search).fieldClauses];
}

/* --- clauses tied to one array element --- */

/**
 * Fold the group tree under `root` bottom-up without recursion. `enter` gives a
 * subgroup operand the context its group is read in, from its parent's; `leaf`
 * reads a clause or bare operand in its group's context; `exit` combines a
 * group's operand results, which arrive aligned with `group.operands`.
 */
export function foldGroups<C, R>(
  root: GroupNode,
  rootContext: C,
  visit: {
    enter: (operand: Operand, group: GroupNode, parent: C) => C;
    exit: (group: GroupNode, context: C, results: readonly R[]) => R;
    leaf: (operand: Operand, context: C) => R;
  },
): R {
  interface Step {
    readonly context: C;
    readonly group: GroupNode;
    readonly results: R[];
  }
  const stack: Step[] = [{ group: root, context: rootContext, results: [] }];
  for (;;) {
    const step = stack[stack.length - 1] as Step;
    const next = step.group.operands[step.results.length];
    if (next === undefined) {
      const result = visit.exit(step.group, step.context, step.results);
      stack.pop();
      const parent = stack[stack.length - 1];
      if (!parent) return result;
      parent.results.push(result);
    } else if (next.node.kind === 'group') {
      const context = visit.enter(next, next.node, step.context);
      stack.push({ group: next.node, context, results: [] });
    } else {
      step.results.push(visit.leaf(next, step.context));
    }
  }
}

/** How Lucene's boolean query holds an operand: required, prohibited, or optional. */
export type Occur = 'must' | 'must_not' | 'should';

/**
 * Each operand's occur, as Lucene's classic parser assigns it with OR as the
 * default operator: `+` requires and `-`/`NOT` prohibits; `AND` requires the
 * operands on both sides of it, unless one is prohibited; anything else is
 * optional.
 */
export function occursOf(operands: readonly Pick<Operand, 'connector' | 'modifier'>[]): Occur[] {
  const occurs: Occur[] = [];
  for (const { connector, modifier } of operands) {
    if (connector === 'and' && occurs[occurs.length - 1] === 'should') {
      occurs[occurs.length - 1] = 'must';
    }
    occurs.push(
      modifier === 'prohibited'
        ? 'must_not'
        : modifier === 'required' || connector === 'and'
          ? 'must'
          : 'should',
    );
  }
  return occurs;
}

/**
 * Which operands of a group hold, or are excluded, on every match of it: each
 * required and prohibited one, and a lone optional one in a group with no
 * required operand, which must then match. Beside a required operand an
 * optional one never has to match. Read from {@link occursOf}, so an `OR` in
 * the group frees only the operands it leaves optional: Lucene reads
 * `a AND b OR c` as `+a +b c`, and openFDA answers it with the total of
 * `a AND b`. A prohibited operand is joined by its `-` or `NOT`, so `a -b`
 * ties both sides and `a b` neither.
 */
function heldOnEveryMatch(occurs: readonly Occur[]): boolean[] {
  const loneOptional =
    !occurs.includes('must') && occurs.filter((occur) => occur === 'should').length === 1;
  return occurs.map((occur) => occur !== 'should' || loneOptional);
}

/** Whether `path` is `array` itself or sits under it. */
function within(path: string, array: string): boolean {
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

/** Whether an even (0) or odd (1) number of negations stands over a clause or a group. */
type Parity = 0 | 1;

/**
 * For each array path, up to two distinct fields under it for each parity of
 * the negations over their clauses. Two per side is enough to find a pair on
 * different fields whenever one exists, so a group's summary stays bounded by
 * the number of array paths, whatever the size of its subtree.
 */
type Summary = Map<string, [string[], string[]]>;

function addLeaf(summary: Summary, array: string, parity: Parity, leaf: string): void {
  let sides = summary.get(array);
  if (!sides) {
    sides = [[], []];
    summary.set(array, sides);
  }
  const side = sides[parity];
  if (side.length < 2 && !side.includes(leaf)) side.push(leaf);
}

function mergeSummary(target: Summary, source: Summary): void {
  for (const [array, sides] of source) {
    for (const parity of [0, 1] as const) {
      for (const leaf of sides[parity]) addLeaf(target, array, parity, leaf);
    }
  }
}

/** A field from `earlier` and a different one from `later`, both at `parity`. */
function differentFields(
  earlier: [string[], string[]],
  later: [string[], string[]],
  parity: Parity,
): [string, string] | undefined {
  for (const first of earlier[parity]) {
    const second = later[parity].find((leaf) => leaf !== first);
    if (second !== undefined) return [first, second];
  }
  return;
}

/** A pair of fields under one array conjoined at `group`, their lowest common group. */
interface Tie {
  readonly array: string;
  /** Whether the negations over `group` exclude the records that meet it. */
  readonly excluded: boolean;
  readonly fields: readonly [string, string];
  readonly group: GroupNode;
}

/**
 * Every conjoined pair of clauses on different fields under one listed array,
 * at most one per array per group. A pair counts at its lowest common group
 * when both sides are operands that group holds on every match
 * ({@link heldOnEveryMatch}) and both clauses are positive within it, so as
 * many negations stand over them as over the group. openFDA reads a prohibited
 * clause, and `_missing_`, against every entry of the record at once, so the
 * entry meeting a positive clause meets those too and nothing can split. An
 * excluded group's pair splits as well: different entries that meet it drop the
 * record. The cross-operand check at each group compares bounded summaries
 * ({@link Summary}), so the walk is linear in the number of clauses times the
 * number of array paths.
 */
function findTies(root: GroupNode, arrayPaths: readonly string[]): Tie[] {
  const ties: Tie[] = [];

  const negated = (operand: Operand) => (operand.modifier === 'prohibited' ? 1 : 0);

  // A group's context is the parity of the negations over it, its own modifier included.
  foldGroups<Parity, Summary>(root, 0, {
    enter: (operand, _group, parent) => (parent ^ negated(operand)) as Parity,
    leaf: (operand, parity) => {
      const summary: Summary = new Map();
      const { node } = operand;
      if (node.kind !== 'clause') return summary;
      const own = (parity ^ negated(operand) ^ (node.field === '_missing_' ? 1 : 0)) as Parity;
      for (const array of arrayPaths) {
        if (node.leaf.startsWith(`${array}.`)) addLeaf(summary, array, own, node.leaf);
      }
      return summary;
    },
    exit: (group, parity, results) => {
      const held = heldOnEveryMatch(occursOf(group.operands));
      const seen: Summary = new Map();
      const total: Summary = new Map();
      const fired = new Set<string>();
      results.forEach((summary, index) => {
        if (held[index]) {
          for (const [array, later] of summary) {
            const earlier = seen.get(array);
            if (!earlier || fired.has(array)) continue;
            const fields = differentFields(earlier, later, parity);
            if (fields) {
              fired.add(array);
              ties.push({ array, excluded: parity === 1, fields, group });
            }
          }
          mergeSummary(seen, summary);
        }
        mergeSummary(total, summary);
      });
      return total;
    },
  });
  return ties;
}

/** The clauses under `node` when each asks for a value to be present: none prohibited, none `_missing_`. */
function positiveClauses(node: QueryNode): ClauseNode[] {
  const clauses: ClauseNode[] = [];
  const pending: QueryNode[] = [node];
  while (pending.length > 0) {
    const next = pending.pop() as QueryNode;
    if (next.kind === 'clause') {
      if (next.field === '_missing_') return [];
      clauses.push(next);
    } else if (next.kind === 'group') {
      for (const operand of next.operands) {
        if (operand.modifier === 'prohibited') return [];
        pending.push(operand.node);
      }
    }
  }
  return clauses;
}

/**
 * The clauses that no entry of a matched record meets, for a `tied` group every
 * match satisfies: those of each prohibited operand on the way from the root,
 * which openFDA tests against the whole record. The filter leaves them out,
 * since its wider comparison could only drop an entry openFDA let through. An
 * operand holding a negation of its own stays in, because an entry can fail it.
 */
function unmetClauses(root: GroupNode, tied: GroupNode): ReadonlySet<ClauseNode> {
  const unmet = new Set<ClauseNode>();
  const held = [root];
  for (const group of held) {
    const holds = heldOnEveryMatch(occursOf(group.operands));
    group.operands.forEach(({ modifier, node }, index) => {
      if (modifier === 'prohibited') for (const clause of positiveClauses(node)) unmet.add(clause);
      else if (holds[index] && node.kind === 'group') held.push(node);
    });
  }
  return held.includes(tied) ? unmet : new Set();
}

/**
 * The clauses in the groups under `group` that openFDA ignores: those of an
 * optional operand beside a required one, `c` in `a AND b OR c`. They decide no
 * match, so the filter and the notice leave them out.
 */
function ignoredClauses(group: GroupNode): ReadonlySet<ClauseNode> {
  const ignored = new Set<ClauseNode>();
  const pending: { inert: boolean; node: QueryNode }[] = [{ inert: false, node: group }];
  while (pending.length > 0) {
    const { inert, node } = pending.pop() as { inert: boolean; node: QueryNode };
    if (node.kind === 'clause' && inert) ignored.add(node);
    if (node.kind !== 'group') continue;
    const occurs = occursOf(node.operands);
    const required = occurs.includes('must');
    node.operands.forEach((operand, index) => {
      pending.push({
        inert: inert || (required && occurs[index] === 'should'),
        node: operand.node,
      });
    });
  }
  return ignored;
}

/* --- operands named in a notice --- */

/** The longest group a notice repeats in full. */
const LONGEST_NAMED_GROUP = 80;

/** An operand's own text, a long group cut short. */
export function shortText(search: string, { node, span }: Operand): string {
  const text = search.slice(span.start, span.end);
  return node.kind === 'group' && text.length > LONGEST_NAMED_GROUP
    ? `${text.slice(0, LONGEST_NAMED_GROUP / 2)}…)`
    : text;
}

/** An operand as a clause that stands alone: its `NOT`, and the field it takes from a `field:( … )` group. */
function standaloneText(search: string, operand: Operand): string {
  const { modifier, node, span } = operand;
  const inherits =
    node.kind === 'clause' ? !node.explicit : node.kind === 'group' && search[span.start] === '(';
  const field = inherits && node.kind !== 'bare' && node.field ? `${node.field}:` : '';
  return `${modifier === 'prohibited' ? 'NOT ' : ''}${field}${shortText(search, operand)}`;
}

/* --- the per-element SQL filter --- */

/** One array level of the filter: the JSON array its EXISTS unnests and the alias of its element. */
interface ArrayLevel {
  readonly alias: string;
  /** The enclosing level's path; absent on the top array. */
  readonly parent?: string;
  readonly path: string;
  readonly source: string;
}

/**
 * Text as nested fragments, joined once by {@link joinFragments}: each group
 * wraps its operands' text without copying it, so a deeply nested query costs
 * no more to render than a flat one.
 */
export type Fragments = string | readonly Fragments[];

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

export function joinFragments(text: Fragments): string {
  const out: string[] = [];
  const pending: Fragments[] = [text];
  while (pending.length > 0) {
    const next = pending.pop() as Fragments;
    if (typeof next === 'string') out.push(next);
    else for (let i = next.length - 1; i >= 0; i -= 1) pending.push(next[i] as Fragments);
  }
  return out.join('');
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

/** A query value with each backslash escape resolved to the character it escapes. */
const unescaped = (text: string) => text.replace(/\\(.)/gsu, '$1');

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
 * (`patient.reaction.reactionmeddrapt.exact`). A day or a range of days on a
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
  const compared = comparison(node.leaf);
  const date = compared === 'day';
  if (clause.kind === 'term') {
    const text = search.slice(clause.span.start, clause.span.end);
    const day = undashed(text);
    if (date && DAY.test(day)) return plain(`${storedDay(value)} = '${day}'`);
    if (date && text !== '*') return;
    const pattern = clause.quoted ? unescaped(text) : likePattern(text);
    const byWord = compared === 'words' && !node.field.endsWith('.exact');
    return plain(`${value} ILIKE ${sqlString(byWord ? wordsPattern(pattern) : `%${pattern}%`)}`);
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
 * record. A clause in `idle` ({@link unmetClauses}, {@link ignoredClauses}) states nothing and names no field.
 * `filter` is absent when no clause states anything about one element. Beside
 * one, `unstated` holds the outermost operands with such a clause that it leaves
 * out, in source order.
 */
function tieFilter(
  search: string,
  group: GroupNode,
  idle: ReadonlySet<ClauseNode>,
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

/** A search's clauses that one array's elements can split, and the filter that ties them. */
interface ConjoinedArrayClauses {
  /**
   * The array whose entries can split the clauses: the top array of the tie (a
   * listed path with no listed array above it), or, where that array holds one
   * entry per record, the shallowest array under it holding a pair.
   */
  readonly array: string;
  /** Present when the tied group is excluded, which drops records whose different entries meet it. */
  readonly excluded?: true;
  /** The fields under that array the tied group names, in source order. */
  readonly fields: readonly string[];
  /**
   * A SQL condition over a staged table aliased `t` — an EXISTS over the top
   * array's elements, one nested EXISTS per nested array level — that holds
   * when one element meets the tied clauses together. Absent when none of them
   * can be stated per element (two regular expressions), and for an excluded
   * group, whose negated condition, wider than openFDA's, would drop records that belong.
   */
  readonly filter?: string;
  /** The clauses and groups on those fields that `filter` leaves out, as written. Absent when it states them all. */
  readonly unstated?: readonly string[];
}

/**
 * The clauses of `search` that openFDA can satisfy from different elements of
 * one array of objects, since it tests each clause against the whole record.
 * `arrayPaths` lists the endpoint's arrays of objects as full dotted paths
 * (`drug`, `drug.active_ingredients`); a path whose parent is not listed sits
 * under a plain object (`patient.drug`). `singleEntryArrays` names those that
 * hold one entry on every record: clauses on such an array's own fields cannot
 * split, while an array listed under it still can. `comparison` tells how
 * openFDA compares a field's values, which the filter follows.
 *
 * A pair is two clauses on different fields (`.exact` dropped; `_exists_:`
 * counts on the field it names) under one listed array,
 * conjoined at their lowest common group: both are operands that group holds on
 * every match, as Lucene's OR-default parser reads it — required by `AND`, `&&`,
 * or `+` (so `a AND b OR c`, read `+a +b c`, ties `a` and `b`), or the lone
 * optional operand of a group with no required one. Both are positive in that
 * group: a clause under `NOT`/`-`, and `_missing_`, ties nothing. A pair in an
 * excluded group is reported as `excluded`, and only when the array has no other.
 * One entry per top array — or, under a single-entry top array, per shallowest
 * array below it holding a pair — built from its outermost group holding a
 * pair, in `arrayPaths` order. The filter always unnests from the top array's
 * column.
 */
export function findConjoinedArrayClauses(
  search: string,
  arrayPaths: readonly string[],
  singleEntryArrays: readonly string[] = [],
  comparison: (path: string) => Comparison = () => 'words',
): ConjoinedArrayClauses[] {
  const splittable = arrayPaths.filter((path) => !singleEntryArrays.includes(path));
  const { root } = parseSearch(search);
  const ties = findTies(root, splittable);
  const shallowest = (paths: readonly string[], array: string) =>
    paths.filter((path) => within(array, path)).sort((a, b) => a.length - b.length)[0] as string;
  const outermost = new Map<string, Tie>();
  for (const tie of ties) {
    const named = shallowest(splittable, tie.array);
    const held = outermost.get(named);
    const outer =
      !held ||
      (tie.excluded === held.excluded ? tie.group.depth < held.group.depth : held.excluded);
    if (outer) outermost.set(named, tie);
  }
  return splittable
    .filter((path) => outermost.has(path))
    .map((named) => {
      const { excluded, group } = outermost.get(named) as Tie;
      const { fields, filter, unstated } = tieFilter(
        search,
        group,
        new Set([...unmetClauses(excluded ? group : root, group), ...ignoredClauses(group)]),
        shallowest(arrayPaths, named),
        named,
        arrayPaths,
        comparison,
      );
      if (excluded) return { array: named, excluded, fields };
      return {
        array: named,
        fields,
        ...(filter === undefined ? {} : { filter }),
        ...(unstated.length === 0
          ? {}
          : { unstated: unstated.map((operand) => standaloneText(search, operand)) }),
      };
    });
}

/**
 * Where the notice sends the caller for the per-element answer: `restage` on a
 * search tool's inline page (call again with `stage: true`; `byCursor` when the
 * page was read by `cursor`, which a staged call refuses, so the notice says to
 * drop it), `staged` when the call staged (name its table), `search_tool` on
 * `openfda_count_values` (stage the search with the endpoint's search tool;
 * `selector` is the input that tool needs to reach the endpoint, written
 * `name: "value"`).
 */
export type ArrayTieRoute =
  | { readonly kind: 'restage'; readonly byCursor?: boolean | undefined }
  | { readonly kind: 'staged'; readonly table: string }
  | {
      readonly kind: 'search_tool';
      readonly tool: string;
      readonly selector?: string | undefined;
    };

/** The call that stages the search, as the notice words it. */
function stagingCall(route: Exclude<ArrayTieRoute, { kind: 'staged' }>): string {
  if (route.kind === 'search_tool') {
    return `stage this search with ${route.tool} (${route.selector ? `${route.selector}, ` : ''}stage: true)`;
  }
  return route.byCursor
    ? 'call again without cursor and with stage: true,'
    : 'call again with stage: true';
}

/** `a`, `a and b`, or `a, b, and c`. */
export const listed = (items: readonly string[]) =>
  items.length <= 2
    ? items.join(' and ')
    : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;

/**
 * The notice for a matched search whose conjoined clauses fall under one array
 * of objects ({@link findConjoinedArrayClauses}), or `undefined` when there is
 * nothing to say: no search, a total of 0 (every per-element match is also a
 * per-record one, so an empty result cannot be this mistake), or no such pair.
 * Names each array and its fields, and the staged route to a per-element
 * answer with its SQL condition, and what that leaves out. For an excluded group it says the group drops
 * more than one entry's matches. Caller text rides as code literals.
 *
 * Wiring: pass the parsed `input.search`, the result's total, the endpoint's
 * array paths, the route, the endpoint's single-entry arrays where the catalog
 * lists any, and how its fields compare; append the returned text to the tool's notices.
 */
export function arrayTieNotice(
  search: string | undefined,
  total: number,
  arrayPaths: readonly string[],
  route: ArrayTieRoute,
  singleEntryArrays: readonly string[] = [],
  comparison: (path: string) => Comparison = () => 'words',
): string | undefined {
  if (search === undefined || total === 0) return;
  const tied = findConjoinedArrayClauses(search, arrayPaths, singleEntryArrays, comparison);
  if (tied.length === 0) return;
  return tied
    .map(({ array, excluded, fields, filter, unstated = [] }) => {
      const where = `WHERE ${filter}`;
      const names = listed(fields.map((field) => codeLiteral(field)));
      const entries = `the ${codeLiteral(array)} entries`;
      if (excluded) {
        const stage = route.kind === 'staged' ? 'stage again' : stagingCall(route);
        return `openFDA matches each clause against the whole record, so the excluded group on ${names} can also drop records where different ${codeLiteral(array)} entries meet them. To drop only records where one entry meets them together, leave that group out of search, ${stage} and compare ${entries} in openfda_dataframe_query.`;
      }
      let next: string;
      if (filter === undefined) {
        const compare =
          route.kind === 'staged'
            ? `compare ${entries} of ${codeLiteral(route.table)}`
            : `${stagingCall(route)} and compare ${entries}`;
        next = `${compare} in openfda_dataframe_query; this search gives no ready SQL condition`;
      } else if (route.kind === 'staged') {
        next = `query the staged table in openfda_dataframe_query: ${codeLiteral(`SELECT * FROM ${route.table} t ${where}`)}`;
      } else {
        next = `${stagingCall(route)} and query the staged table, aliased t, in openfda_dataframe_query: ${codeLiteral(where)}`;
      }
      const omission =
        unstated.length === 0
          ? ''
          : ` That condition leaves out ${listed(unstated.map((clause) => codeLiteral(clause)))}, which it cannot state, so compare ${unstated.length === 1 ? 'it' : 'them'} separately.`;
      return `openFDA matches each clause against the whole record, so the clauses on ${names} can be met by different ${codeLiteral(array)} entries. For one entry meeting them together, ${next}.${omission}`;
    })
    .join(' ');
}
