/**
 * @fileoverview Reads a caller's openFDA `search` string in Lucene's classic
 * query grammar — the grammar openFDA's query parser applies — to report which
 * fields it names, where each field clause's value sits in the string, and how
 * its groups hold their operands. One linear scan builds the clause tree; every
 * export derives from it, and none throws, whatever the input.
 * @module mcp-server/tools/search-clauses
 */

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
export interface ClauseNode {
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

export type QueryNode = ClauseNode | GroupNode | BareNode;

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
const JOINED_TERM =
  /\.?[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*(?:[-/]\.?[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)+/y;

/** A plus can introduce a field clause with or without URL-style spacing. */
export function startsField(search: string, start: number): boolean {
  if (!/[A-Za-z_]/.test(search[start] ?? '')) return false;
  let end = start + 1;
  while (end < search.length && /[A-Za-z0-9_.]/.test(search[end] ?? '')) end += 1;
  return search[end] === ':';
}

/**
 * The end of a hyphenated or slashed term, or `undefined` where none starts. A term can
 * hold a decimal only beside a slash (`50mg/1.25mL`), which left unquoted opens a regular
 * expression. A slash term followed by a required field clause needs quoting even when
 * the plus stays.
 */
export function joinedTermEnd(
  search: string,
  start: number,
  separator?: (index: number) => boolean,
): number | undefined {
  JOINED_TERM.lastIndex = start;
  if (!JOINED_TERM.test(search)) return;
  const end = JOINED_TERM.lastIndex;
  const term = search.slice(start, end);
  if (term.includes('.') && !term.includes('/')) return;
  if (search.startsWith('\\,', end)) return end + 2;
  if (end === search.length || TERM_BOUNDARY.test(search[end] ?? '')) return end;
  if (search[end] === '+' && term.includes('/') && startsField(search, end + 1)) return end;
  if (search[end] === '+' && separator?.(end)) return end;
  return;
}

/** A comma bounds a joined word for quoting, but remains part of its stored value. */
const TERM_BOUNDARY = /[\s(),]/;

/**
 * The hyphenated or slashed term opening at `i`, without the modifier before it.
 * With a `separator`, a `+` it accepts bounds the term as a space does.
 */
export function joinedTermAt(
  search: string,
  i: number,
  separator?: (index: number) => boolean,
): SourceSpan | undefined {
  const previous = search[i - 1];
  const escaped = isEscaped(search, i - 1);
  const bounded =
    i === 0 ||
    (!escaped &&
      (TERM_BOUNDARY.test(previous ?? '') || (separator !== undefined && previous === '+')));
  if (!bounded && (previous !== ':' || escaped)) return;
  const start = bounded && (search[i] === '-' || search[i] === '+') ? i + 1 : i;
  const end = joinedTermEnd(search, start, separator);
  return end === undefined ? undefined : { start, end };
}

/** End of a term before quoting. A backslash takes the next character into the term. */
function termEnd(search: string, from: number): number {
  // Never retry a partial run after a regexp closer inside it.
  const joined = search[from - 1] === '/' ? undefined : joinedTermEnd(search, from);
  if (joined !== undefined && search[joined] !== ',') return joined;
  let i = joined ?? from;
  while (i < search.length) {
    const char = search[i] as string;
    if (char === '\\') i += 2;
    else if (char === ',') i = joinedTermEnd(search, i + 1) ?? i + 1;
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

/** What closes each character that opens a phrase, a range, or a regular expression. A range takes either closer. */
const CLOSERS = new Map([
  ['"', '"'],
  ['[', ']}'],
  ['{', ']}'],
  ['/', '/'],
]);

/**
 * Index of the character that closes the phrase, range, or regular expression
 * opened at `at`, the end of the string when none does, or `undefined` when
 * nothing opens there. Every scan that skips one asks here, so no two of them
 * can read the same query apart.
 */
export function closerOf(search: string, at: number): number | undefined {
  const closers = CLOSERS.get(search[at] ?? '');
  return closers === undefined ? undefined : delimiterAt(search, at + 1, search.length, closers);
}

/** Whether a backslash escapes the character at `at`: an odd run of them stands before it, in every context. */
export function isEscaped(search: string, at: number): boolean {
  let start = at;
  while (search[start - 1] === '\\') start -= 1;
  return (at - start) % 2 === 1;
}

/** A value with each backslash escape resolved to the character it escapes. */
export const unescaped = (text: string) => text.replace(/\\(.)/gsu, '$1');

/**
 * The range opened at `at` and closed at `close`. Its bounds are separated by
 * whitespace; one opening with a quote that closes inside the range is quoted,
 * and a standalone `TO` is the separator, not a bound.
 */
function readRange(search: string, at: number, close: number): ClauseValue {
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
    kind: 'range',
    bounds,
    lowerInclusive: search[at] === '[',
    upperInclusive: search[close] !== '}',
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

/** The phrase, range, or regular expression opened at `at`, if one opens there, and where the scan goes on. */
function readDelimited(
  search: string,
  at: number,
): { readonly next: number; readonly value: ClauseValue } | undefined {
  const close = closerOf(search, at);
  if (close === undefined) return;
  const next = Math.min(close + 1, search.length);
  const span = { start: at + 1, end: close };
  if (search[at] === '"') return { next, value: { kind: 'term', quoted: true, span } };
  if (search[at] === '/') return { next, value: { kind: 'regexp', span } };
  return { next, value: readRange(search, at, close) };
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

    // Lucene reads a sign followed by whitespace as a term of its own.
    if ((char === '+' || char === '-') && isSpace(search[i + 1])) {
      const span = { start: i, end: i + 1 };
      pushValue(frame, { kind: 'term', quoted: false, span }, span);
      i += 1;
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

/* --- groups --- */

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

/**
 * Which unquoted words side by side in a `field:( … )` group are one value: none
 * on a field searched by word, `literal` ones on a field openFDA matches whole,
 * and `every` one, a word holding a `*` included, on an FDA data file.
 */
export type JoinedWords = 'every' | 'literal' | 'none';

/**
 * The tree under `root` with each run of unquoted words that is one value made one
 * clause. Its span is the run as written, the whitespace between words included.
 *
 * The split is Lucene's: `AND` or `OR` takes the word on each side of it, and a
 * `+`, `-`, or `NOT` the word after it, so `(a b c OR d)` is `a b`, `c`, and `d`.
 * openFDA answers it so: `sponsor_name:(WATSON LABS PFIZER OR LILLY)` has the
 * total of the three names (2026-12-28).
 */
export function joinValueWords(
  search: string,
  root: GroupNode,
  joinedWords: (field: string) => JoinedWords,
): GroupNode {
  return foldGroups<undefined, QueryNode>(root, undefined, {
    enter: () => undefined,
    exit: (group, _context, nodes) => {
      const operands = group.operands.map((operand, i) => ({
        ...operand,
        node: nodes[i] as QueryNode,
      }));
      const joins = group.field === undefined ? 'none' : joinedWords(group.field);
      return {
        ...group,
        operands: joins === 'none' ? operands : joinRuns(search, operands, joins === 'every'),
      };
    },
    leaf: ({ node }) => node,
  }) as GroupNode;
}

/** A group's operands with each run of words that is one value as one operand. */
function joinRuns(search: string, operands: readonly Operand[], wildcards: boolean): Operand[] {
  /** Whether an operand is a word that only a space joins to the one before it. */
  const isWord = (operand: Operand | undefined): boolean =>
    operand?.node.kind === 'clause' &&
    !operand.node.explicit &&
    operand.connector === undefined &&
    operand.modifier === undefined &&
    operand.node.value.kind === 'term' &&
    !operand.node.value.quoted &&
    (wildcards ||
      delimiterAt(search, operand.span.start, operand.span.end, '*?') === operand.span.end);

  const joined: Operand[] = [];
  for (let first = 0, end = 0; first < operands.length; first = end) {
    const operand = operands[first] as Operand;
    end = first + 1;
    if (isWord(operand)) while (isWord(operands[end])) end += 1;
    // The operator after a run takes its last word.
    if (end > first + 1 && operands[end]?.connector) end -= 1;
    if (end === first + 1) {
      joined.push(operand);
      continue;
    }
    const span = { start: operand.span.start, end: (operands[end - 1] as Operand).span.end };
    const value: ClauseValue = { kind: 'term', quoted: false, span };
    joined.push({ ...operand, node: { ...(operand.node as ClauseNode), value }, span });
  }
  return joined;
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

/** A prohibited operand is always applied. A single optional operand beside only exclusions must match. */
export function heldOnEveryMatch(occurs: readonly Occur[]): boolean[] {
  const loneOptional =
    !occurs.includes('must') && occurs.filter((occur) => occur === 'should').length === 1;
  return occurs.map((occur) => occur !== 'should' || loneOptional);
}

/**
 * How each group affects the match. A missing entry only affects ranking, as
 * does everything below it. Each exclusion reverses the polarity of its subtree.
 */
export function groupRoles({ groups, root }: ParsedSearch) {
  const roles = new Map<GroupNode, { excluded: boolean; held: boolean }>([
    [root, { excluded: false, held: true }],
  ]);
  for (const group of groups) {
    const parent = roles.get(group);
    if (!parent || !group.operands.some(({ node }) => node.kind === 'group')) continue;
    const occurs = occursOf(group.operands);
    const held = heldOnEveryMatch(occurs);
    const required = occurs.includes('must');
    group.operands.forEach(({ node }, i) => {
      if (node.kind !== 'group' || (required && occurs[i] === 'should')) return;
      // Failing a conjunction need not fail each member. Only a lone condition
      // can be inverted through a required exclusion (NOT (NOT (...))).
      roles.set(node, {
        excluded: parent.excluded !== (occurs[i] === 'must_not'),
        held: parent.held && (parent.excluded ? occurs.length === 1 : held[i] === true),
      });
    });
  }
  return roles;
}

/* --- text about operands --- */

/** The longest group a notice repeats in full. */
const LONGEST_NAMED_GROUP = 80;

/** An operand's own text, a long group cut short. */
export function shortText(search: string, { node, span }: Operand): string {
  const text = search.slice(span.start, span.end);
  return node.kind === 'group' && text.length > LONGEST_NAMED_GROUP
    ? `${text.slice(0, LONGEST_NAMED_GROUP / 2)}…)`
    : text;
}

/**
 * Text as nested fragments, joined once by {@link joinFragments}: each group
 * wraps its operands' text without copying it, so a deeply nested query costs
 * no more to render than a flat one.
 */
export type Fragments = string | readonly Fragments[];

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
