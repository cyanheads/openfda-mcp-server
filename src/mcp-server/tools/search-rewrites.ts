/**
 * @fileoverview Rewrites of a caller's openFDA `search` that have one reading:
 * single quotes for double, `to` for `TO` in a range, a comparator split from
 * its value, lowercase `and`, `or`, and `not`, and the URL-form `+` beside one.
 * openFDA reads each as loose words searched in every field or as part of a
 * value, or refuses it. Anything with a second reading is left as written;
 * `search-reading.ts` words the notice for it.
 * @module mcp-server/tools/search-rewrites
 */

import {
  caseSensitiveField,
  type FieldEntry,
  isCatalogedDatePath,
  storesLowercaseWords,
} from '@/mcp-server/tools/field-catalog.js';
import {
  delimiterAt,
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
function opensQuote(search: string, i: number, escapedAt: number): boolean {
  if (!/[^\s']/.test(search[i + 1] ?? ' ')) return false;
  if (i === 0) return true;
  if (escapedAt === i - 1) return false;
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
  let escapedAt = -1;
  let i = 0;
  while (i < search.length) {
    const char = search[i];
    if (char === '\\') {
      escapedAt = i + 1;
      i += 2;
    } else if (char === '"') {
      i = delimiterAt(search, i + 1, search.length, '"') + 1;
    } else if (char === '[' || char === '{') {
      i = delimiterAt(search, i + 1, search.length, ']}') + 1;
    } else if (
      char === '/' &&
      !(/[A-Za-z0-9]/.test(search[i - 1] ?? '') && /[A-Za-z0-9]/.test(search[i + 1] ?? ''))
    ) {
      // A slash inside a word is a joined term's, not a regular expression's.
      i = delimiterAt(search, i + 1, search.length, '/') + 1;
    } else if (char === "'" && opensQuote(search, i, escapedAt)) {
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
/** A date or a month with slashes, the year first or last. */
const SLASHED_DATE = /^(?:\d{1,2}\/(?:\d{1,2}\/)?\d{4}|\d{4}\/\d{1,2}(?:\/\d{1,2})?)$/;

/** A slash date after a comparator that stands where a value does, up to where one can end. */
const COMPARED_SLASHED_DATE =
  /([\s(:][<>]=?\s*"?)(\d{1,2}\/(?:\d{1,2}\/)?\d{4}|\d{4}\/\d{1,2}(?:\/\d{1,2})?)(?=["\s)]|$)/g;

/**
 * Parse `search` with each slash date after a comparator read whole. As written,
 * the slash of `>=01/2024` opens a regular expression, as openFDA reads it, that
 * hides every clause up to the next one. The parse sees `-` for `/`, one
 * character for one, so its spans are `search`'s own.
 */
export function parseComparedDates(search: string): ParsedSearch {
  if (!search.includes('/')) return parseSearch(search);
  return parseSearch(
    search.replace(
      COMPARED_SLASHED_DATE,
      (_match, lead: string, date: string) => lead + date.replaceAll('/', '-'),
    ),
  );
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
      const date = SLASHED_DATE.test(text) && isCatalogedDatePath(endpoint, operand.node.field);
      if (comparable || date) {
        edits.push({ span: { start: operand.span.end, end: next.span.end }, text });
      }
    });
  }
  return splice(search, edits);
}

/* --- URL-form `+` around operator words --- */

/** A slash between two letters or digits, which is part of a value and opens no regular expression. */
const SLASH_IN_WORD = /(?<=[A-Za-z0-9])\/(?=[A-Za-z0-9])/g;

/** A word of a term that writes `+` for a space, with a `+` that ends it (`hiv++or+hcv`). */
const PLUS_WORD = /(?:\\.|[^+\\]|\+(?=\+|$))+/gs;

/** An operator word with every `+` after it, which can only be a space. */
const RESERVED_WORD = /^(and|or|not|to)\+*$/i;

/** An operator word before a term, in the same group. */
const OPERATOR_BEFORE = /(?:^|[\s("')\]}+])(?:and|or|&&) +$/i;

/** What a word of a term is: text of a value, an operator between two, or an operator word with a side outside the term. */
type WordRole = 'loose' | 'operator' | 'text';

/**
 * The role of each word of a term. `or` always sets two values apart, `and` unless
 * a stored value can hold it, and `not` right after either. `to` is text. Of two
 * in a row the last with a word after it is the operator, as in
 * {@link operatorIndexes}. A term that opens with a `not` that follows no operator
 * has no one reading, so it is all text.
 */
function wordRoles(
  words: readonly string[],
  storesAnd: boolean,
  afterOperator: boolean,
): WordRole[] {
  const roles = words.map((): WordRole => 'text');
  const last = words.length - 1;
  const is = (at: number, ...names: string[]) => names.includes(words[at]?.toLowerCase() ?? '');
  /** `Not Applicable` is the one value these fields store that opens with the word. */
  const negates = (at: number) =>
    is(at, 'not') && !(is(at + 1, 'applicable') && (at + 1 === last || is(at + 2, 'and', 'or')));
  if (last > 0 && negates(0) && !afterOperator && !is(1, 'and', 'or')) return roles;

  for (let i = last; i >= 0; i -= 1) {
    if (!is(i, 'and', 'or')) continue;
    if (i === 0 || i === last || roles[i + 1] === 'operator') roles[i] = 'loose';
    else if (is(i, 'or') || !storesAnd || negates(i + 1)) roles[i] = 'operator';
  }
  for (let i = 0; i <= last; i += 1) {
    if (!negates(i)) continue;
    if (i === last) roles[i] = 'loose';
    else if (i === 0 ? afterOperator : roles[i - 1] !== 'text') roles[i] = 'operator';
  }
  return roles;
}

/** Whether the catalog settles the letter case a value goes out in. */
function settlesCase(field: FieldEntry, words: readonly string[]): boolean {
  if (field.storedValues) {
    const value = words.join(' ').toLowerCase();
    return field.storedValues.some((stored) => stored.toLowerCase() === value);
  }
  if (field.storedCase !== 'never-lower') return field.storedCase !== undefined;
  // A mixed-case value and a lowercase wildcard go out as written, and most values are uppercase.
  const text = words.filter((word) => !RESERVED_WORD.test(word)).join(' ');
  return !/[a-z]/.test(text) || !/[A-Z*]/.test(text.replace(/\\./gs, ''));
}

/** Words as one unquoted term: spaces escaped, and each slash, which would open a regular expression. */
export const escapedTerm = (words: readonly string[]) =>
  words.map((word) => word.replace(/\\.|\//gs, (at) => (at === '/' ? '\\/' : at))).join('\\ ');

/** Words as one value: a phrase, or an escaped term where a phrase would read a `*` or an escape as text. */
function asOneValue(words: readonly string[]): string {
  const text = words.join(' ');
  if (words.length === 1) return text;
  if (/[*\\]/.test(text)) return escapedTerm(words);
  const sign = /^[+-]*/.exec(text)?.[0] ?? '';
  return `${sign}"${text.slice(sign.length)}"`;
}

/**
 * One unquoted term with the `+` around its operator words read as spaces and the
 * words of each value kept together, or `undefined` when it holds no such word or
 * a value whose letter case is open. Several values need a group of their own in a
 * `clause`, right after its `field:`, to stay with the field, and `beside` another
 * operand when `AND` joins them, or openFDA would ignore that operand.
 */
function readPlusTerm(
  term: string,
  field: FieldEntry,
  afterOperator: boolean,
  place: 'alone' | 'beside' | 'clause',
): string | undefined {
  const words = (term.match(PLUS_WORD) ?? [])
    .map((word) => word.replace(RESERVED_WORD, '$1'))
    .filter((word) => /[^+]/.test(word));
  const isReserved = words.map((word) => RESERVED_WORD.test(word));
  if (!isReserved.includes(true)) return;

  const roles = wordRoles(words, field.storesAnd === true, afterOperator);
  const pieces: string[] = [];
  let value: string[] = [];
  for (const [i, word] of words.entries()) {
    if (roles[i] === 'text') {
      value.push(word);
      if (i < words.length - 1 && roles[i + 1] === 'text') continue;
      if (!settlesCase(field, value)) return;
      const text = asOneValue(value);
      // Later steps leave a value that mixes cases, as `PAIN and FEVER` does.
      pieces.push(
        field.storedCase === 'never-lower' && value.length > 1 ? text.toUpperCase() : text,
      );
      value = [];
    } else pieces.push(roles[i] === 'operator' ? word.toUpperCase() : word);
  }
  // A `+` at either end is a space beside an operator word, and before another word its required operator.
  let before = '';
  if (term.startsWith('+')) before = isReserved[0] ? ' ' : '+';
  const after = term.endsWith('+') && isReserved.at(-1) ? ' ' : '';
  const text = pieces.join(' ');
  const needsGroup = place === 'clause' || (place === 'beside' && pieces.includes('AND'));
  const isGroup = needsGroup && pieces.length > 1 && !roles.includes('loose');
  return `${before}${isGroup ? `(${text})` : text}${after}`;
}

/**
 * Read the `+` around a lowercase operator word as openFDA's URL form means it, on
 * a field matched only as stored: `product_code:(dxn+or+mnh)` is two values, and
 * `sponsor_name:(eli+lilly+and+co)` one. The letter-case step would otherwise
 * capitalize the word inside the value, and the echoed query, sent again, would
 * read it as an operator. On every other field the word can be text
 * (`salt+and+vinegar`), so the term keeps its `+`.
 */
export function readOperatorPluses(endpoint: string, search: string): string {
  if (!/\+(?:and|or|not|to)\b|\b(?:and|or|not|to)\+/i.test(search)) return search;
  const edits: { span: SourceSpan; text: string }[] = [];
  // The parse sees `-` for a slash inside a word, so its spans are `search`'s own.
  const { clauseNodes, groups } = parseSearch(search.replace(SLASH_IN_WORD, '-'));
  // A negated term is left out: `NOT a+and+b` can exclude `a` alone or the two together.
  const beside = new Set(
    groups.flatMap(({ operands }) =>
      operands.length > 1
        ? operands.filter(({ modifier }) => modifier === undefined).map(({ node }) => node)
        : [],
    ),
  );
  let from = 0;
  for (const node of clauseNodes) {
    const { explicit, field: path, value } = node;
    if (value.kind !== 'term' || value.quoted) continue;
    const { end } = value.span;
    // Lucene reads a `+` right before a word in a group as its required operator, outside the term.
    const afterPlus = !explicit && search[value.span.start - 1] === '+';
    const start = value.span.start - (afterPlus ? 1 : 0);
    const field = caseSensitiveField(endpoint, path);
    if (field) {
      const afterOperator = !explicit && OPERATOR_BEFORE.test(search.slice(from, start));
      const place = explicit ? 'clause' : beside.has(node) ? 'beside' : 'alone';
      const text = readPlusTerm(search.slice(start, end), field, afterOperator, place);
      if (text !== undefined) edits.push({ span: { start, end }, text });
    }
    from = value.span.start;
  }
  return splice(search, edits);
}

/* --- operator words --- */

/**
 * The indexes in one group's operands of the lowercase `and`, `or`, and `not`
 * that can only be operators.
 *
 * `and` and `or` are operators between two operands, unless both are unquoted
 * words, where the word can be part of a name (`recalling_firm:Johnson and
 * Johnson`). Once a value is quoted, or the next thing is a clause, it can't be.
 * Inside a `field:( … )` group whose field is searched by word the values are
 * separate already (`separateValues`), so there it always is one. `not` is an
 * operator before a clause, group, or quoted value, or right after `AND` or `OR`. Before a plain word it stays a word: read as
 * `NOT`, `product not sterile` would return the opposite records.
 *
 * Read right to left, so the last of two operator words in a row (`wa or or`)
 * is the one that stays a value.
 */
function operatorIndexes(
  search: string,
  operands: readonly Operand[],
  separateValues: boolean,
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

  for (let i = operands.length - 1; i >= 0; i -= 1) {
    const word = words[i];
    const next = operandAt(i + 1);
    if (!word || !next) continue;
    const afterConnector = operands[i]?.connector !== undefined;
    if (word === 'not') {
      if (next.modifier !== undefined || operators.has(i + 1)) continue;
      if (afterConnector || isExplicitClause(next) || !isWord(next)) operators.add(i);
      continue;
    }
    const left = operands[i - 1];
    if (!left || afterConnector) continue;
    const negated = words[i + 1] === 'not' ? operandAt(i + 2) : undefined;
    const looksPastNot = negated !== undefined && negated.modifier === undefined;
    const right = looksPastNot ? negated : next;
    if (!separateValues && isWord(left) && isWord(right) && !isExplicitClause(right)) continue;
    operators.add(i);
    if (looksPastNot) operators.add(i + 1);
  }
  return [...operators];
}

/**
 * Capitalize each `and`, `or`, and `not` that can only be an operator
 * ({@link operatorIndexes}). openFDA reads a lowercase one as a word searched in
 * every field. Run it on the query with every value already in its final form: a
 * value quoted afterwards would turn a word left beside it into an operator on
 * the next pass.
 */
export function capitalizeOperators(endpoint: string, search: string): string {
  if (!/\b(?:and|or|not)\b/i.test(search)) return search;
  const edits: { span: SourceSpan; text: string }[] = [];
  for (const { field, operands } of parseSearch(search).groups) {
    const separateValues = field !== undefined && !storesLowercaseWords(endpoint, field);
    for (const index of operatorIndexes(search, operands, separateValues)) {
      const { span } = operands[index] as Operand;
      edits.push({ span, text: search.slice(span.start, span.end).toUpperCase() });
    }
  }
  return splice(search, edits);
}
