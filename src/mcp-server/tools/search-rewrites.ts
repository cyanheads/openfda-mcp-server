/**
 * @fileoverview Rewrites of a caller's openFDA `search` that have one reading:
 * single quotes for double, `to` for `TO` in a range, a comparator split from
 * its value, an unquoted hyphenated or slashed term, and lowercase `and`, `or`,
 * and `not`. openFDA reads each as loose words searched in every field or as part
 * of a value, or refuses it. Anything with a second reading is left as written;
 * `search-reading.ts` words the notice for it, and `search-plus.ts` reads the `+`.
 * The exception is {@link joinNames}, which sends both readings and reports them.
 * @module mcp-server/tools/search-rewrites
 */

import {
  caseSensitiveField,
  isCatalogedDatePath,
  storesLowercaseWords,
} from '@/mcp-server/tools/field-catalog.js';
import {
  closerOf,
  delimiterAt,
  isEscaped,
  joinedTermAt,
  joinedTermEnd,
  type Operand,
  type ParsedSearch,
  parseSearch,
  type SourceSpan,
  startsField,
} from '@/mcp-server/tools/search-clauses.js';

/** `search` with each span in `edits`, disjoint and in any order, replaced by its text. */
export function splice(
  search: string,
  edits: readonly { span: SourceSpan; text: string }[],
): string {
  let out = '';
  let copiedTo = 0;
  for (const { span, text } of edits.toSorted((a, b) => a.span.start - b.span.start)) {
    out += search.slice(copiedTo, span.start) + text;
    copiedTo = span.end;
  }
  return out + search.slice(copiedTo);
}

/** The text of an operand that is an unquoted word, a `field:word` clause included. */
function unquotedText(search: string, { node }: Operand): string | undefined {
  if (node.kind === 'group' || node.value.kind !== 'term' || node.value.quoted) return;
  return search.slice(node.value.span.start, node.value.span.end);
}

const isExplicitClause = ({ node }: Operand) => node.kind === 'clause' && node.explicit;

const LOWERCASE_OPERATOR = /^(?:and|or|not)$/i;

/** An operator word in any case, on an operand that is that word alone and carries no `field:`. */
export function operatorWord(search: string, operand: Operand): 'and' | 'or' | 'not' | undefined {
  if (isExplicitClause(operand)) return;
  const word = unquotedText(search, operand);
  if (word === undefined || !LOWERCASE_OPERATOR.test(word)) return;
  return word.toLowerCase() as 'and' | 'or' | 'not';
}

/* --- single quotes --- */

/** What stands before a `'` that opens a value after a `+` or `-`: that sign as a modifier, or a URL-form separator. */
const SIGN_BEFORE_QUOTE = /(?:^|[\s("')\]}+])(?:(?:and|or|not)?\+|-)$/i;

/** Whether the `'` at `i` sits where a value or term can start, with text right after it. */
function opensQuote(search: string, i: number): boolean {
  if (!/[^\s']/.test(search[i + 1] ?? ' ')) return false;
  if (i === 0) return true;
  if (isEscaped(search, i - 1)) return false;
  return (
    /[\s(:]/.test(search[i - 1] as string) ||
    SIGN_BEFORE_QUOTE.test(search.slice(Math.max(0, i - 5), i))
  );
}

const OPERAND_OPENER = /["'([{/]/;
const CAPITAL_OPERATOR = /(?:AND|OR|NOT|&&)(?=[\s+"'()[{/]|$)/y;
/** A lowercase operator and one `not` after it, with the spaces or URL-form `+` that follow. */
const OPERATOR_PHRASE = /(and|or|not)(?:[\s+]+|(?=["'([{/]))(?:not(?:[\s+]+|(?=["'([{/])))?/iy;

const matchesAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/**
 * What follows a `'` that ends a word, from the character after it: `end` when
 * the value can only end there, `either` when what follows can start the next
 * value or belong to this one (`'Physicians' and Surgeons' Choice'`), and `word`
 * when a plain word goes on.
 */
function afterQuote(search: string, from: number): 'either' | 'end' | 'word' {
  if (from === search.length || search[from] === ')') return 'end';
  let at = search[from] === '+' ? from + 1 : from;
  while (search[at] === ' ') at += 1;
  if (at === from) return 'word';
  if (at === search.length || /[)+-]/.test(search[at] as string)) return 'end';
  const opensOperand = (index: number) =>
    OPERAND_OPENER.test(search[index] ?? '') || startsField(search, index);
  if (opensOperand(at) || matchesAt(CAPITAL_OPERATOR, search, at)) return 'end';
  const phrase = matchesAt(OPERATOR_PHRASE, search, at);
  let next = at + (phrase?.[0].length ?? 0);
  if (search[next] === '-') next += 1;
  if (opensOperand(next)) return 'end';
  // A hyphenated or slashed term goes out quoted, so it is a value and not a plain word.
  if (joinedTermEnd(search, next, () => true) !== undefined) return 'either';
  if (!phrase) return 'word';
  const operand = next < search.length && search[next] !== ')';
  if (!operand || phrase[1]?.toLowerCase() === 'not') return 'word';
  return matchesAt(CAPITAL_OPERATOR, search, next) ? 'word' : 'either';
}

/**
 * The `'` that closes the value opened at `open`, or the index to scan on from
 * when none does. It is the first that ends a word with no plain word after it,
 * so an apostrophe or a quoted word inside the value stays text. A `"`, the next
 * `field:`, or another opening quote once one could have closed ends the look,
 * which then settles for the first that may close it.
 */
function closingQuote(search: string, open: number): { close?: number; resume: number } {
  let possible: number | undefined;
  let couldClose = false;
  let i = open + 1;
  for (; i < search.length; i += 1) {
    const char = search[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === '"') break;
    const wordStart = /[\s(]/.test(search[i - 1] as string);
    if (char !== "'") {
      if (wordStart && startsField(search, i)) break;
      continue;
    }
    if (wordStart) {
      if (couldClose && !/[\s)]/.test(search[i + 1] ?? ' ')) break;
      continue;
    }
    if (i === open + 1 || !/[\s)+]/.test(search[i + 1] ?? ' ')) continue;
    const after = afterQuote(search, i + 1);
    if (after === 'end') return { close: i, resume: i + 1 };
    if (after === 'either') possible ??= i;
    couldClose = true;
  }
  if (possible === undefined) return { resume: i };
  return { close: possible, resume: possible + 1 };
}

/**
 * Turn the single quotes around a value or term into double quotes, one
 * character for one, and list each phrase as sent. Lucene has no single-quoted
 * phrase, so openFDA reads `field:'two words'` as two words, the second in every
 * field.
 */
export function readSingleQuotes(search: string): { phrases: string[]; search: string } {
  const phrases: string[] = [];
  if (!search.includes("'")) return { phrases, search };
  const edits: { span: SourceSpan; text: string }[] = [];
  let i = 0;
  while (i < search.length) {
    const char = search[i];
    // A slash inside a word is a joined term's, not a regular expression's.
    const inWord =
      char === '/' &&
      /[A-Za-z0-9]/.test(search[i - 1] ?? '') &&
      /[A-Za-z0-9]/.test(search[i + 1] ?? '');
    const closer = inWord ? undefined : closerOf(search, i);
    if (char === '\\') i += 2;
    else if (closer !== undefined) i = closer + 1;
    else if (char === "'" && opensQuote(search, i)) {
      const { close, resume } = closingQuote(search, i);
      if (close !== undefined) {
        const text = `"${search.slice(i + 1, close)}"`;
        phrases.push(text);
        edits.push({ span: { start: i, end: close + 1 }, text });
      }
      i = resume;
    } else i += 1;
  }
  return { phrases, search: splice(search, edits) };
}

/* --- ranges --- */

/** A range's tokens: a quoted bound whole, or a run of anything but whitespace. */
const RANGE_TOKEN = /"(?:\\.|[^"\\])*"|(?:\\.|[^\s\\])+/gs;
const SINGLE_QUOTED_BOUND = /(?<![^\s+])'([^'"\s\\]+)'(?![^\s+])/g;

/** Capitalize the `to` of a range's content when it is the middle one of exactly three tokens. */
function capitalizeTo(content: string): string {
  // A `+` beside the word is URL form for a space, read as one only where that makes the range.
  const spaced = content.replace(/[\s+](to)[\s+]/gi, ' $1 ');
  const tokens = [...spaced.matchAll(RANGE_TOKEN)];
  const middle = tokens[1];
  if (tokens.length !== 3 || !middle || !/^to$/i.test(middle[0]) || middle[0] === 'TO') {
    return content;
  }
  return `${spaced.slice(0, middle.index)}TO${spaced.slice(middle.index + 2)}`;
}

/**
 * Write each range the way openFDA reads one, one character for one: `TO`
 * between the bounds where it was written in another case (openFDA answers HTTP
 * 500), and double quotes on a single-quoted bound (it matches nothing), each
 * listed as sent.
 */
export function readRanges(search: string): { phrases: string[]; search: string } {
  const phrases: string[] = [];
  if (!/[[{]/.test(search)) return { phrases, search };
  const edits: { span: SourceSpan; text: string }[] = [];
  for (const { operands } of parseComparedDates(search).groups) {
    for (const { node, span } of operands) {
      // A comparator is a range with no brackets to read.
      if (node.kind === 'group' || node.value.kind !== 'range' || node.value.open) continue;
      const start = delimiterAt(search, span.start, span.end, '[{') + 1;
      const end = delimiterAt(search, start, span.end, ']}');
      const written = search.slice(start, end);
      const text = capitalizeTo(
        written.replace(SINGLE_QUOTED_BOUND, (_match, bound: string) => {
          phrases.push(`"${bound}"`);
          return `"${bound}"`;
        }),
      );
      if (text !== written) edits.push({ span: { start, end }, text });
    }
  }
  return { phrases, search: splice(search, edits) };
}

/* --- comparators --- */

const COMPARATOR = /^[<>]=?$/;
/** A word a comparator can take unquoted: something to compare, and nothing Lucene reads as syntax. */
const COMPARABLE = /^(?=.*[A-Za-z0-9])(?![<>=])[^\s*?"()[\]{}:/\\^~!]+$/;
/** The source of a pattern for a date or a month with slashes, the year first or last. */
export const SLASHED_DATE = String.raw`(?:\d{1,2}/(?:\d{1,2}/)?\d{4}|\d{4}/\d{1,2}(?:/\d{1,2})?)`;
const WHOLE_SLASHED_DATE = new RegExp(`^${SLASHED_DATE}$`);

/** A slash date after a comparator that stands where a value does, up to one of the characters in `ends` or the end. */
const comparedDate = (ends: string) =>
  new RegExp(`([\\s(:][<>]=?\\s*"?)(${SLASHED_DATE})(?=[${ends}]|$)`, 'g');
const COMPARED_DATE = comparedDate('"\\s)');
/** The same while a `+` can still stand for a space. */
const COMPARED_DATE_IN_URL_FORM = comparedDate('"\\s)+');

/**
 * `search` with `-` for each slash of a date after a comparator, one character
 * for one, so an offset in it is `search`'s own. As written, the slash of
 * `>=01/2024` opens a regular expression, as openFDA reads it, that hides
 * everything up to the next one from a scan.
 */
const comparedDatesWhole = (search: string, compared: RegExp) =>
  search.replace(
    compared,
    (_match, lead: string, date: string) => lead + date.replaceAll('/', '-'),
  );

/** {@link comparedDatesWhole} for the scan that decides which `+` is a space. */
export const urlFormDatesWhole = (search: string) =>
  comparedDatesWhole(search, COMPARED_DATE_IN_URL_FORM);

/** Parse `search` with each slash date after a comparator read whole. */
export const parseComparedDates = (search: string): ParsedSearch =>
  parseSearch(comparedDatesWhole(search, COMPARED_DATE));

/** A spaced sign is ambiguous beside another modifier. Attaching it after NOT can make openFDA refuse the search. */
export function spacedSign(search: string, operands: readonly Operand[], i: number) {
  const at = (operand: Operand | undefined) => {
    if (!operand || operand.span.end - operand.span.start !== 1) return;
    const char = search[operand.span.start];
    return char === '+' || char === '-' ? char : undefined;
  };
  const current = operands[i];
  const sign = at(current);
  if (!current || !sign) return;
  const prev = operands[i - 1];
  const next = operands[i + 1];
  if (
    current.modifier ||
    at(prev) ||
    at(next) ||
    next?.modifier ||
    (prev && operatorWord(search, prev) === 'not')
  )
    return 'stacked';
  return sign;
}

/** A sign between words can be literal. A clause, group, phrase or regex settles its meaning. */
export function joinSigns(search: string): string {
  if (!search.includes('- ') && !search.includes('+ ')) return search;
  const edits: { span: SourceSpan; text: string }[] = [];
  for (const { operands } of parseSearch(urlFormDatesWhole(search)).groups) {
    for (const [i, { span }] of operands.entries()) {
      const sign = spacedSign(search, operands, i);
      if (!sign || sign === 'stacked') continue;
      const next = operands[i + 1];
      if (!next || search.slice(span.end, next.span.start).trim() !== '') continue;
      if (
        isExplicitClause(next) ||
        next.node.kind === 'group' ||
        /["/]/.test(search[next.span.start] ?? '')
      ) {
        edits.push({ span: { start: span.end, end: next.span.start }, text: '' });
      }
    }
  }
  return splice(search, edits);
}

/**
 * Join a comparator to the value written after it: `field:> 5` and
 * `field:>"5"` become `field:>5`. openFDA reads the comparator alone as the
 * field's value and looks for the 5 in every field. A slash date joins only on a
 * cataloged date field, whose dates {@link isCatalogedDatePath} lists.
 */
export function joinComparators(endpoint: string, search: string): string {
  if (!/[<>]/.test(search)) return search;
  const edits: { span: SourceSpan; text: string }[] = [];
  for (const { operands } of parseComparedDates(search).groups) {
    operands.forEach((operand, index) => {
      const next = operands[index + 1];
      if (operand.node.kind !== 'clause' || !next || isExplicitClause(next)) return;
      if (next.connector !== undefined || next.modifier !== undefined) return;
      if (!COMPARATOR.test(unquotedText(search, operand) ?? '')) return;
      if (next.node.kind === 'group' || next.node.value.kind !== 'term') return;
      const text = search.slice(next.node.value.span.start, next.node.value.span.end);
      const comparable = COMPARABLE.test(text) && !LOWERCASE_OPERATOR.test(text);
      const date =
        WHOLE_SLASHED_DATE.test(text) && isCatalogedDatePath(endpoint, operand.node.field);
      if (comparable || date) {
        edits.push({ span: { start: operand.span.end, end: next.span.end }, text });
      }
    });
  }
  return splice(search, edits);
}

/* --- hyphenated and slashed terms --- */

/** Words as one unquoted term: spaces escaped, and each slash, which would open a regular expression. */
export const escapedTerm = (words: readonly string[]) =>
  words.map((word) => word.replace(/\\.|\//gs, (at) => (at === '/' ? '\\/' : at))).join('\\ ');

/** Words as one value: a phrase, or an {@link escapedTerm} where a phrase would read a `*` or an escape as text. */
export const wholeValue = (words: readonly string[]) =>
  words.some((word) => /[*\\]/.test(word)) ? escapedTerm(words) : `"${words.join(' ')}"`;

/** Whether an operand is one unquoted hyphenated or slashed term, which {@link quoteJoinedTerms} would quote. */
export function isJoinedTerm(search: string, { node }: Operand): boolean {
  if (node.kind === 'group' || node.value.kind !== 'term' || node.value.quoted) return false;
  const { start, end } = node.value.span;
  if (joinedTermEnd(search, start) === end) return true;
  const word = search.slice(start, end);
  return (
    word.includes(',') && word.split(',').some((part) => joinedTermEnd(part, 0) === part.length)
  );
}

/** Quoting a whole joined term prevents openFDA from splitting identifiers or reading slashes as regexp syntax. */
export function quoteJoinedTerms(search: string): string {
  if (!search.includes('-') && !search.includes('/')) return search;
  let out = '';
  let copiedTo = 0;
  for (let i = 0; i < search.length; i += 1) {
    const closer = closerOf(search, i);
    if (search[i] === '\\') i += 1;
    else if (closer !== undefined) i = closer;
    else {
      const term = joinedTermAt(search, i);
      if (!term) continue;
      out += `${search.slice(copiedTo, term.start)}"${search.slice(term.start, term.end)}"`;
      copiedTo = term.end;
      i = term.end - 1;
    }
  }
  return out + search.slice(copiedTo);
}

/* --- operator words --- */

/**
 * The indexes in one group's operands of the lowercase `and`, `or`, and `not`
 * that can only be operators.
 *
 * `and` and `or` are operators between two operands, unless both are unquoted
 * words, where the word can be part of a name (`recalling_firm:Johnson and
 * Johnson`). Once a value is quoted, or the next thing is a clause, it can't be.
 * Inside a `field:( … )` group whose field is searched by word, or whose letter
 * case is settled, the values are separate already (`separateOr`, `separateAnd`
 * except where `and` is part of a name), so there it always is one. `not` is an
 * operator before a clause, group, or quoted value, or right after `AND` or `OR`.
 * Before a plain word it stays a word: read as `NOT`, `product not sterile` would
 * return the opposite records.
 *
 * A hyphenated or slashed term counts as quoted already, since
 * {@link quoteJoinedTerms} will quote it. The one exception is an `and` beside it
 * that can be part of a name (`bristol-myers and squibb`), where the letter case
 * is settled and the words go out as one value.
 *
 * Read right to left, so the last of two operator words in a row (`wa or or`)
 * is the one that stays a value.
 */
function operatorIndexes(
  search: string,
  operands: readonly Operand[],
  separateOr: boolean,
  separateAnd: boolean,
): number[] {
  const words = operands.map((operand) =>
    operand.modifier === undefined ? operatorWord(search, operand) : undefined,
  );
  const operators = new Set<number>();
  /** The operand at `index` when it follows directly, with no `AND` or `OR` before it. */
  const operandAt = (index: number) => {
    const operand = operands[index];
    if (!operand || operand.connector !== undefined) return;
    return operators.has(index) && words[index] !== 'not' ? undefined : operand;
  };
  const isWord = (operand: Operand) => unquotedText(search, operand) !== undefined;
  /** Whether an `and` or `or` beside the operand can be part of its text. */
  const isOpen = (operand: Operand) =>
    isWord(operand) && (separateOr || !isJoinedTerm(search, operand));

  for (let i = operands.length - 1; i >= 0; i -= 1) {
    const word = words[i];
    const next = operandAt(i + 1);
    if (!word || !next) continue;
    const afterConnector = operands[i]?.connector !== undefined;
    if (word === 'not') {
      if (next.modifier !== undefined || operators.has(i + 1)) continue;
      const closed = isExplicitClause(next) || !isWord(next) || isJoinedTerm(search, next);
      if (afterConnector || closed) operators.add(i);
      continue;
    }
    const left = operands[i - 1];
    if (!left || afterConnector) continue;
    const negated = words[i + 1] === 'not' ? operandAt(i + 2) : undefined;
    const looksPastNot = negated !== undefined && negated.modifier === undefined;
    const right = looksPastNot ? negated : next;
    const separate = word === 'or' || looksPastNot ? separateOr : separateAnd;
    if (!separate && isOpen(left) && isOpen(right) && !isExplicitClause(right)) continue;
    operators.add(i);
    if (looksPastNot) operators.add(i + 1);
  }
  return [...operators];
}

/** An operator word in any case but uppercase, where it is an operator already. */
const OPEN_OPERATOR = /\b(?:a[Nn][Dd]|An[Dd]|ANd|o[Rr]|Or|n[Oo][Tt]|No[Tt]|NOt)\b/;

/**
 * Capitalize each `and`, `or`, and `not` that can only be an operator
 * ({@link operatorIndexes}). openFDA reads a lowercase one as a word searched in
 * every field. Run it again after a step that quotes a value, which can turn a word
 * left beside it into an operator.
 */
export function capitalizeOperators(endpoint: string, search: string): string {
  if (!OPEN_OPERATOR.test(search)) return search;
  const edits: { span: SourceSpan; text: string }[] = [];
  for (const { field, operands } of parseSearch(search).groups) {
    const separateOr = field !== undefined && !storesLowercaseWords(endpoint, field);
    const entry = separateOr ? caseSensitiveField(endpoint, field) : undefined;
    const separateAnd = separateOr && (!entry?.storesAnd || entry.andJoins === true);
    for (const index of operatorIndexes(search, operands, separateOr, separateAnd)) {
      const { span } = operands[index] as Operand;
      edits.push({ span, text: search.slice(span.start, span.end).toUpperCase() });
    }
  }
  return splice(search, edits);
}

/* --- `and` between two names --- */

/** A search with each `and` between two names read both ways, and one way at a time. */
export interface JoinedSearch {
  /** The search with each such `and` as `AND` only. */
  readonly asAnd: string;
  /** The search with each as part of a name only. */
  readonly asNames: string;
  /** The fields it stands on, each once. */
  readonly fields: readonly string[];
  /** The search that asks for both, a list of names as one name or as separate values. */
  readonly search: string;
  /**
   * The same, where each name of a list can also stand in a stored name with its
   * neighbours. Several times as long, and `undefined` when no list has three names
   * or the search is past {@link LONGEST_SEARCH} already.
   */
  readonly withNeighbours: string | undefined;
}

/**
 * The most names {@link joinNames} looks for inside one stored name, the whole list
 * aside. Few reports hold one of four names or more (3 a generic name, 322 a brand
 * name, 2026-12-28), and without a limit the search grows much faster than the list.
 */
const MOST_JOINED_NAMES = 3;

/**
 * The longest URL-encoded search a rewrite may grow one to. openFDA refuses a request
 * whose path and query pass 8,177 characters (2026-12-28), and the rest of this is
 * for the parameters sent beside the search.
 */
export const LONGEST_SEARCH = 7_000;

/** An `and` in any case but uppercase, where it is an operator already. */
const OPEN_AND = /\b(?:a[Nn][Dd]|An[Dd]|ANd)\b/;

/** Unquoted words side by side in a group, and the `and`s among them that can join two names. */
interface NameRun {
  readonly from: number;
  readonly joins: number[];
  to: number;
}

/**
 * The runs of names in one group's operands, and the indexes of its other operator
 * words. Each of those ends a run, as a quoted value or a clause does.
 */
function nameRuns(
  search: string,
  operands: readonly Operand[],
): { others: number[]; runs: NameRun[] } {
  const operators = new Set(operatorIndexes(search, operands, true, true));
  const isWord = (i: number) => {
    const operand = operands[i];
    return !!operand && !isExplicitClause(operand) && unquotedText(search, operand) !== undefined;
  };
  /** Whether the `and` at `i` could be a word of a name: `and -b` and `and not b` could not. */
  const isJoin = (i: number) =>
    operatorWord(search, operands[i] as Operand) === 'and' &&
    isWord(i - 1) &&
    isWord(i + 1) &&
    !operators.has(i + 1) &&
    operands[i + 1]?.modifier === undefined;

  const others: number[] = [];
  const runs: NameRun[] = [];
  let run: NameRun | undefined;
  operands.forEach(({ connector, modifier }, i) => {
    const isOperator = operators.has(i);
    const join = isOperator && isJoin(i);
    if (isOperator && !join) others.push(i);
    if (!isWord(i) || (isOperator && !join)) {
      run = undefined;
      return;
    }
    if (!run || connector !== undefined || modifier !== undefined) {
      run = { from: i, joins: [], to: i };
      runs.push(run);
    }
    run.to = i;
    if (join) run.joins.push(i);
  });
  return { others, runs };
}

/**
 * Read a lowercase `and` between two unquoted names both ways, on a field that
 * lists several values per record and stores names with `AND` in them (`andJoins`):
 * `(a b and c)` becomes `("a b and c" OR ("a b" AND c))`. Either reading alone can
 * match nothing where the other is the answer. The two are one operand, so they
 * take parentheses of their own beside another, and after a sign or `NOT`, which
 * then covers both. `undefined` when no `and` has two readings.
 *
 * Three names or more have readings between those two: a combination product beside
 * a third drug is stored as a pair and a value. `withNeighbours` asks for each name
 * on its own or inside a stored name made of it and its neighbours: `(A OR "A AND B")
 * AND (B OR "A AND B" OR "B AND C") AND (C OR "B AND C")`. That covers every split
 * into stored names of up to {@link MOST_JOINED_NAMES}, where listing the splits
 * doubles with each name.
 *
 * `asAnd` and `asNames` also send the group's other values of several words whole,
 * since openFDA would split them beside an operator.
 *
 * Run it before {@link quoteJoinedTerms}, while only a value the caller quoted is
 * quoted: a hyphenated word is still a word of its name (`non-cardiac chest pain
 * and nausea`).
 */
export function joinNames(endpoint: string, search: string): JoinedSearch | undefined {
  if (!OPEN_AND.test(search)) return;
  type Edits = { span: SourceSpan; text: string }[];
  const fields = new Set<string>();
  const both: Edits = [];
  const neighbours: Edits = [];
  const ands: Edits = [];
  const names: Edits = [];
  let hasList = false;
  for (const { content, field, operands } of parseSearch(search).groups) {
    if (field === undefined || !caseSensitiveField(endpoint, field)?.andJoins) continue;
    const { others, runs } = nameRuns(search, operands);
    if (runs.every((run) => run.joins.length === 0)) continue;

    // The same in every form. Left in lowercase, a `not` beside a name written as one term would be read as its first word.
    for (const at of others) {
      const { span } = operands[at] as Operand;
      const edit = { span, text: search.slice(span.start, span.end).toUpperCase() };
      for (const edits of [both, neighbours, ands, names]) edits.push(edit);
    }

    /** The words from one operand to another as one value. */
    const oneValue = (from: number, to: number) => {
      const words = operands
        .slice(from, to + 1)
        .map(({ span }) => search.slice(span.start, span.end));
      return words.length === 1 ? (words[0] as string) : wholeValue(words);
    };
    for (const { from, joins, to } of runs) {
      const first = operands[from] as Operand;
      const span = { start: first.span.start, end: (operands[to] as Operand).span.end };
      const name = oneValue(from, to);
      if (joins.length === 0) {
        ands.push({ span, text: name });
        names.push({ span, text: name });
        continue;
      }
      fields.add(field);
      const starts = [from, ...joins.map((at) => at + 1)];
      /** The names at `first` to `last` in the list as one stored name. */
      const stored = (first: number, last: number) =>
        oneValue(starts[first] as number, (joins[last] ?? to + 1) - 1);
      const values = starts.map((_, i) => stored(i, i));
      const joined = values.join(' AND ');
      const isAlone =
        to - from + 1 === operands.length &&
        first.connector === undefined &&
        first.modifier === undefined;
      const asOperand = (text: string) => ({ span, text: isAlone ? text : `(${text})` });
      const either = asOperand(`${name} OR (${joined})`);
      both.push(either);
      ands.push(asOperand(joined));
      if (values.length > 2 && search.length <= LONGEST_SEARCH) {
        hasList = true;
        const most = Math.min(MOST_JOINED_NAMES, values.length - 1);
        const present = values.map((value, i) => {
          const holding = [value];
          for (let size = 2; size <= most; size += 1) {
            const last = Math.min(i, values.length - size);
            for (let at = Math.max(0, i - size + 1); at <= last; at += 1) {
              holding.push(stored(at, at + size - 1));
            }
          }
          return `(${holding.join(' OR ')})`;
        });
        neighbours.push(asOperand(`${name} OR (${present.join(' AND ')})`));
      } else neighbours.push(either);
      // A phrase needs no group. A term without its own could run into what follows.
      const isWholeGroup = isAlone && name.startsWith('"');
      const group = { start: content.start - 1, end: content.end + 1 };
      names.push({ span: isWholeGroup ? group : span, text: name });
    }
  }
  if (fields.size === 0) return;
  return {
    asAnd: splice(search, ands),
    asNames: splice(search, names),
    fields: [...fields],
    search: splice(search, both),
    withNeighbours: hasList ? splice(search, neighbours) : undefined,
  };
}
