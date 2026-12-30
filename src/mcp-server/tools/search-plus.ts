/**
 * @fileoverview The `+` in a caller's openFDA `search`. openFDA documents queries
 * in URL form, where `+` is a space, while Lucene reads one as its required
 * operator and a stored value can hold one. {@link spaceSeparatorPluses} settles
 * every `+` its position decides, on any endpoint, and {@link readOperatorPluses}
 * those beside a lowercase operator word on a field the catalog knows.
 * @module mcp-server/tools/search-plus
 */

import {
  caseSensitiveField,
  type FieldEntry,
  isWholeValue,
  storesLowercaseWords,
} from '@/mcp-server/tools/field-catalog.js';
import {
  delimiterAt,
  isEscaped,
  joinedTermAt,
  joinedTermEnd,
  parseSearch,
  type QueryNode,
  type SourceSpan,
  startsField,
  UPPERCASE_OPERATORS,
} from '@/mcp-server/tools/search-clauses.js';
import {
  escapedTerm,
  splice,
  urlFormDatesWhole,
  wholeValue,
} from '@/mcp-server/tools/search-rewrites.js';

/* --- `+` in a separator position --- */

/** The longest of {@link UPPERCASE_OPERATORS} plus one, so `AND` is told apart from `BAND` or `ANDROID`. */
const OPERATOR_SCAN = 4;

/** Characters that end a word operator: whitespace, `+`, a quote, or a group or range delimiter. */
const OPERATOR_BOUNDARY = /[\s+"()[\]{}]/;

/** Characters that cannot end a term: whitespace and Lucene's syntax characters. `*` is a wildcard, part of the term, and so is `?` in Lucene, though openFDA refuses it. */
const NON_TERM_CHAR = /[\s+\-!(){}[\]^"~:\\/&|]/;

const UPPERCASE = /[A-Z]/;

/** A lowercase `and`, `or`, or `not` between two `+`, and one `not` after it. */
const LOWERCASE_AFTER_PLUS = /\+(?:and|or|not)\+(?:not\+)?/iy;

/** The same word before a `+`, with the character before its own `+`. */
const LOWERCASE_BEFORE_PLUS = /(.?)\+(and|or|not)$/is;

/**
 * Whether the `+` at `index` sets off a lowercase operator word that can only be
 * an operator: `x+and+b:y`, where a clause, group, or quoted value follows, or
 * `"x"+and+y`, where one ends before it. Between two plain words it can be text
 * (`Salt+and+Vinegar`), and every `+` stays until {@link readOperatorPluses} knows
 * the endpoint.
 */
function touchesLowercaseOperator(search: string, index: number): boolean {
  const opensOperand = (at: number) => /["([{/]/.test(search[at] ?? '') || startsField(search, at);
  LOWERCASE_AFTER_PLUS.lastIndex = index;
  if (LOWERCASE_AFTER_PLUS.test(search) && opensOperand(LOWERCASE_AFTER_PLUS.lastIndex)) {
    return true;
  }
  const before = LOWERCASE_BEFORE_PLUS.exec(search.slice(Math.max(0, index - 5), index));
  if (!before) return false;
  const [text, previous = '', word = ''] = before;
  const closed =
    '")]}'.includes(previous) && previous !== '' && !isEscaped(search, index - text.length);
  return opensOperand(index + 1) || (closed && word.toLowerCase() !== 'not');
}

/** What can open a clause after a required-operator `+`: a field or term, a phrase, a group, or a range. */
const CLAUSE_START = /[A-Za-z0-9_"/([{]/;

/** An unambiguous spaced + will attach once the surrounding URL separators are known. */
function requiredPlus(search: string, at: number): boolean {
  if (CLAUSE_START.test(search[at + 1] ?? '')) return true;
  let start = at + 1;
  while (search[start] === ' ') start++;
  return startsField(search, start) || /["(/]/.test(search[start] ?? '');
}

/**
 * Whether the unescaped, unquoted `+` at `index` sits in a separator position —
 * one of the places openFDA's URL-form examples write a space. A `\)` or `\"`
 * before the `+` is a term character rather than a closer. In a query that
 * `requiredStyle` marks as using `+` as the required operator, only the
 * word-operator position counts: a `+` beside `AND`, `OR`, `NOT`, or `TO` has no
 * clause of its own to mark.
 */
function isSeparatorPlus(search: string, index: number, requiredStyle: boolean): boolean {
  const prev = search[index - 1];
  const prevEscaped = isEscaped(search, index - 1);

  // Touching a standalone word operator, on either side. An escaped letter has a
  // backslash before it, which is no boundary, so the only escape to rule out is
  // on the boundary character itself (`\(AND+`).
  let start = index;
  while (start > 0 && index - start < OPERATOR_SCAN && UPPERCASE.test(search[start - 1] ?? '')) {
    start -= 1;
  }
  if (
    UPPERCASE_OPERATORS.has(search.slice(start, index)) &&
    (start === 0 ||
      (!isEscaped(search, start - 1) && OPERATOR_BOUNDARY.test(search[start - 1] ?? '')))
  ) {
    return true;
  }
  let end = index + 1;
  while (end < search.length && end - index <= OPERATOR_SCAN && UPPERCASE.test(search[end] ?? '')) {
    end += 1;
  }
  if (
    UPPERCASE_OPERATORS.has(search.slice(index + 1, end)) &&
    (end === search.length || OPERATOR_BOUNDARY.test(search[end] ?? ''))
  ) {
    return true;
  }
  if (touchesLowercaseOperator(search, index)) return true;

  if (requiredStyle) return false;

  // After a closing quote, paren, or bracket. Outside a phrase, an unescaped `"`
  // just before this `+` can only have closed one.
  if (prev !== undefined && !prevEscaped && '")]}'.includes(prev)) return true;

  // Between a term and the next clause's `field:` prefix (`ca+serious:1`). The
  // scan stops at the first non-path character, and a `+` is one, so no stretch
  // of the query is scanned for two different `+`.
  if (prev === undefined || (!prevEscaped && NON_TERM_CHAR.test(prev))) return false;
  return startsField(search, index + 1);
}

/**
 * Turn each `+` that openFDA's URL-form syntax uses as a space into a space,
 * leaving every other `+` as sent.
 *
 * openFDA documents `search` in URL form, where `+` is an encoded space
 * (`a:x+AND+b:y`, `[20040101+TO+20081231]`, `a:x+b:y`). The service sends the
 * value form-encoded, so a `+` reaches openFDA as a literal plus: `+AND+` matches
 * nothing, `+TO+` fails to parse, and `"a"+b:"c"` becomes Lucene's required
 * operator and drops the first clause. A literal plus is also real data and real
 * syntax — `brand_name.exact:"Bausch + Lomb"`, `device_name.exact:Knee+`, and a
 * leading `+field:` required clause all answer correctly as sent — so only an
 * unescaped `+` outside a quoted phrase, in a separator position, is rewritten:
 *
 * - touching a standalone `AND`, `OR`, `NOT`, or `TO` (uppercase, as Lucene reads
 *   them; inside a range too), or a lowercase `and`, `or`, or `not` that can only
 *   be an operator ({@link touchesLowercaseOperator});
 * - right after a closing `"`, `)`, `]`, or `}`, or the `/` that ends a regular expression;
 * - right before a `field:` prefix when the character before the `+` ends a term.
 *
 * The last two positions are also where Lucene's required operator goes, so they
 * are read as separators only in a query that does not otherwise use that
 * operator: `+a:"x"+b:"y"` keeps its AND, answered
 * as sent, where reading the middle `+` as a space would make `b` optional.
 *
 * A `+` before `(` after a bare term stays literal, and a keyword-shaped literal
 * value ending in an operator word (`brand_name.exact:x+AND`) reads as a separator:
 * neither occurs in the data, and a caller can always write a space or `\+`.
 *
 * Collect candidates first: a required clause anywhere can disambiguate an
 * earlier plus. Slash terms, and slash dates after a comparator, must be
 * recognized here too, or their slashes could hide a separator inside an
 * apparent regexp.
 */
export function spaceSeparatorPluses(search: string): string {
  if (!search.includes('+')) return search;
  const scanned = urlFormDatesWhole(search);
  const separator = (index: number) => isSeparatorPlus(search, index, false);
  const candidates: { index: number; afterRegexp: boolean }[] = [];
  let regexpEnd: number | undefined;
  let required = false;
  let range = false;
  let quoted = false;
  for (let i = 0; i < search.length; i += 1) {
    const char = scanned[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (range && (char === ']' || char === '}')) {
      range = false;
      quoted = false;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (!range && (char === '[' || char === '{')) range = true;
    if (!range && char === '/') {
      i = delimiterAt(scanned, i + 1, search.length, '/');
      regexpEnd = i;
      continue;
    }
    if (char === '+') {
      if (
        !range &&
        (i === 0 || (/[\s(]/.test(search[i - 1] ?? '') && !isEscaped(search, i - 1))) &&
        requiredPlus(search, i)
      ) {
        required = true;
      }
      candidates.push({ index: i, afterRegexp: regexpEnd === i - 1 });
    }
    if (!range) {
      const term = joinedTermAt(search, i, separator);
      if (term) i = term.end - 1;
    }
  }
  let out = '';
  let copiedTo = 0;
  for (const { afterRegexp, index } of candidates) {
    if (!(afterRegexp && !required) && !isSeparatorPlus(search, index, required)) continue;
    out += `${search.slice(copiedTo, index)} `;
    copiedTo = index + 1;
  }
  return out + search.slice(copiedTo);
}

/* --- `+` around operator words --- */

/** A slash between two letters or digits, which is part of a value and opens no regular expression. */
const SLASH_IN_WORD = /(?<=[A-Za-z0-9])\/(?=[A-Za-z0-9])/g;

/**
 * In a list of joined values, a comma beside an operator is punctuation.
 * Leaving it outside the quotes still gives AND a comma as its left operand.
 * A comma between ordinary words can be stored text and stays in the value.
 */
export function readJoinedLists(endpoint: string, search: string): string {
  if (!search.includes(',') || !/[-/]/.test(search)) return search;
  const edits: { span: SourceSpan; text: string }[] = [];
  // Mask word slashes before parsing so 10+mg/1 cannot hide the next value in a regexp.
  for (const { field, operands, content } of parseSearch(search.replace(SLASH_IN_WORD, '-'))
    .groups) {
    if (!field || !isWholeValue(endpoint, field)) continue;
    const strength =
      field === 'active_ingredients.strength' || field === 'products.active_ingredients.strength';
    const storesAnd = caseSensitiveField(endpoint, field)?.storesAnd;
    const openCase = !strength && storesLowercaseWords(endpoint, field);
    let start = content.start;
    const read = (end: number) => {
      const text = search.slice(start, end);
      if (!text.includes(',') && !strength) return;
      const words = [...text.matchAll(/(?:\\.|[^\\+, ])+/gs)];
      const betweenValues = start !== content.start && end !== content.end;
      if (!betweenValues && !words.some(([word]) => joinedTermEnd(word, 0) === word.length)) return;
      const operators = words.map(([word], i) => {
        if ((i === 0 && start === content.start) || (i === words.length - 1 && end === content.end))
          return false;
        if (!/^(and|or|not)$/i.test(word)) return false;
        return word === word.toUpperCase() || (!openCase && !(storesAnd && /^and$/i.test(word)));
      });
      const list = operators.includes(true);
      let from = 0;
      for (let i = 0; i <= words.length; i++) {
        const word = words[i];
        const to = word?.index ?? text.length;
        const gap = text.slice(from, to);
        const prev = words[i - 1]?.[0];
        const next = word?.[0];
        let replacement = gap;
        if ((operators[i] || operators[i - 1]) && gap.includes(',')) replacement = ' ';
        else if (list && (i === 0 || i === words.length) && gap.includes(','))
          replacement = gap.replaceAll(',', '').trim();
        else if (
          strength &&
          next &&
          prev &&
          gap === '+' &&
          /^(?:\d*\.)?\d+$/.test(prev) &&
          next.includes('/')
        )
          replacement = ' ';
        else if (
          strength &&
          gap === ',+' &&
          next &&
          /^[.\d]/.test(next) &&
          words[i + 1]?.[0].includes('/')
        )
          replacement = ', ';
        if (replacement !== gap)
          edits.push({ span: { start: start + from, end: start + to }, text: replacement });
        if (!word) break;
        from = to + word[0].length;
        if (
          operators[i] &&
          word[0] !== word[0].toUpperCase() &&
          (gap.includes(',') || text[from] === ',' || gap === '+' || text[from] === '+')
        ) {
          edits.push({
            span: { start: start + to, end: start + from },
            text: word[0].toUpperCase(),
          });
        }
      }
    };
    for (const { node, span } of operands) {
      if (
        node.kind === 'clause' &&
        !node.explicit &&
        node.value.kind === 'term' &&
        !node.value.quoted
      )
        continue;
      read(span.start);
      start = span.end;
    }
    read(content.end);
  }
  return splice(search, edits);
}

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
 * it can be part of a name on the field, and `not` right after either. `to` is text. Of two
 * in a row the last with a word after it is the operator, as in
 * {@link operatorIndexes}. A term that opens with a `not` that follows no operator
 * has no one reading, so it is all text.
 */
function wordRoles(
  words: readonly string[],
  field: FieldEntry,
  afterOperator: boolean,
): WordRole[] {
  const roles = words.map((): WordRole => 'text');
  const last = words.length - 1;
  const is = (at: number, ...names: string[]) => names.includes(words[at]?.toLowerCase() ?? '');
  /** `Not Applicable` is the one value these fields store that opens with the word. */
  const negates = (at: number) =>
    is(at, 'not') && !(is(at + 1, 'applicable') && (at + 1 === last || is(at + 2, 'and', 'or')));
  /** Whether the `and` at `at` can be part of a name. Where it can also join two, a sign after it rules the name out. */
  const isInName = (at: number) =>
    field.storesAnd === true &&
    !negates(at + 1) &&
    !(field.andJoins && /^[+-]/.test(words[at + 1] as string));
  if (last > 0 && negates(0) && !afterOperator && !is(1, 'and', 'or')) return roles;

  for (let i = last; i >= 0; i -= 1) {
    if (!is(i, 'and', 'or')) continue;
    if (i === 0 || i === last || roles[i + 1] === 'operator') roles[i] = 'loose';
    else if (is(i, 'or') || !isInName(i)) roles[i] = 'operator';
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

/** A value's words, any sign before the first apart from them: it stays outside the quotes or group they get. */
function splitSign([first = '', ...rest]: readonly string[]): { sign: string; words: string[] } {
  const sign = /^[+-]*/.exec(first)?.[0] ?? '';
  return { sign, words: [first.slice(sign.length), ...rest] };
}

/** Words as one value ({@link wholeValue}), after its sign. */
function asOneValue(value: readonly string[]): string {
  if (value.length === 1) return value[0] as string;
  const { sign, words } = splitSign(value);
  return sign + wholeValue(words);
}

/**
 * A value's words as typed with spaces, in a group of their own unless they are
 * `alone` in one. A slash that would open a regular expression, outside a hyphenated
 * or slashed term, is escaped.
 */
function asSpaced(value: readonly string[], alone: boolean): string {
  const { sign, words } = splitSign(value);
  const text = words
    .map((word) =>
      word.includes('/') && joinedTermEnd(word, 0) !== word.length ? escapedTerm([word]) : word,
    )
    .join(' ');
  return sign + (alone ? text : `(${text})`);
}

/**
 * Where a term stands: right after its `field:`, or in a group `alone`, `beside`
 * another operand, or beside one and `modified` by a sign or `NOT` before it.
 */
type Place = 'alone' | 'beside' | 'clause' | 'modified';

/**
 * One unquoted term with the `+` around its operator words read as spaces and the
 * words of each value kept together, or `undefined` when it holds no such word or
 * a value whose letter case is open. Several values need a group of their own in a
 * `clause`, to stay with the field, and `beside` another operand when `AND` joins
 * them, or openFDA would ignore that operand. A `modified` term gets none: `NOT
 * a+and+b` can exclude `a` alone or the two together. A value whose `and`
 * {@link joinNames} reads both ways goes out {@link asSpaced} for it to read.
 */
function readPlusTerm(
  term: string,
  field: FieldEntry,
  afterOperator: boolean,
  place: Place,
): string | undefined {
  const words = (term.match(PLUS_WORD) ?? [])
    .map((word) => word.replace(RESERVED_WORD, '$1'))
    .filter((word) => /[^+]/.test(word));
  const isReserved = words.map((word) => RESERVED_WORD.test(word));
  if (!isReserved.includes(true)) return;

  const roles = wordRoles(words, field, afterOperator);
  const pieces: string[] = [];
  let value: string[] = [];
  for (const [i, word] of words.entries()) {
    if (roles[i] === 'text') {
      value.push(word);
      if (i < words.length - 1 && roles[i + 1] === 'text') continue;
      if (!settlesCase(field, value)) return;
      const text =
        field.andJoins && value.some((part) => /^and$/i.test(part))
          ? asSpaced(value, place === 'alone' && value.length === words.length)
          : asOneValue(value);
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
  const places = new Map<QueryNode, Place>();
  for (const { operands } of groups) {
    if (operands.length < 2) continue;
    for (const { modifier, node } of operands) {
      places.set(node, modifier === undefined ? 'beside' : 'modified');
    }
  }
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
      const place = explicit ? 'clause' : (places.get(node) ?? 'alone');
      const text = readPlusTerm(search.slice(start, end), field, afterOperator, place);
      if (text !== undefined) edits.push({ span: { start, end }, text });
    }
    from = value.span.start;
  }
  return splice(search, edits);
}
