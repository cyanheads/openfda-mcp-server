/**
 * @fileoverview Caller-authored Lucene searches: the pipeline every `search`
 * tool runs before a request ({@link prepareSearch}). It rewrites what has one
 * reading, rejects what openFDA cannot answer, and returns the string to send
 * with the notice on how openFDA reads it.
 * @module mcp-server/tools/search-expression
 */

import type { TypedFail } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';
import { blankAsUnset, nonBlankString } from '@/mcp-server/tools/schema-utils.js';
import {
  delimiterAt,
  joinedTermEnd,
  listed,
  parseSearch,
  startsField,
  UPPERCASE_OPERATORS,
} from '@/mcp-server/tools/search-clauses.js';
import { impossibleDate, rewriteSearchDates } from '@/mcp-server/tools/search-dates.js';
import { rewriteLetterCase } from '@/mcp-server/tools/search-letter-case.js';
import { searchReadingNotice, unsearchableValue } from '@/mcp-server/tools/search-reading.js';
import {
  capitalizeOperators,
  joinComparators,
  readOperatorPluses,
  readRanges,
  readSingleQuotes,
} from '@/mcp-server/tools/search-rewrites.js';

/* --- characters openFDA refuses --- */

/**
 * Whitespace: every character `\s` matches, the set `nonBlankString()` treats as
 * blank. openFDA answers HTTP 400 `Search not supported` to a query holding any
 * of them but the space itself — a tab, a line break, a no-break space — where
 * Lucene reads each as a separator, so {@link searchExpression} turns each into a
 * space. Matches one character and carries no `g` flag, so `test()` keeps no
 * state between calls; a caller replacing every match builds its global form
 * from `.source`.
 */
export const SEARCH_WHITESPACE = /\s/u;

/**
 * Every other character openFDA refuses anywhere in a `search`, inside a quoted
 * phrase and after a backslash alike (HTTP 400 `Search not supported`): the
 * ASCII marks `` ! # $ ; ? ^ ` | ~ ``, and every character outside printable ASCII
 * (U+0020–U+007E) that is not {@link SEARCH_WHITESPACE}, so the two never
 * overlap. Matches one code point, with no `g` flag, as above.
 *
 * {@link assertSearchDelimitersBalanced} rejects a caller's `search` holding one
 * rather than rewriting it: outside a phrase `!`, `|`, `?`, `^`, and `~` are
 * Lucene operators, and `;` sits inside a term, so a space in its place would
 * change the query's structure.
 */
export const SEARCH_REFUSED_CHARACTER = /[!#$;?^`|~]|[^\s\x20-\x7e]/u;

/** {@link SEARCH_WHITESPACE} in the global form `replace()` needs. */
const EVERY_WHITESPACE = new RegExp(SEARCH_WHITESPACE.source, 'gu');

/** What to write instead of a refused ASCII mark that has a working spelling. */
const REFUSED_CHARACTER_ADVICE = new Map([
  ['!', 'Remove it; to exclude a clause, write NOT before it.'],
  ['|', 'Remove it; to join alternatives, write OR between them.'],
  ['?', 'Remove it; for a wildcard, write * (it matches any run of characters).'],
  ['^', 'Remove it; openFDA has no ^ boost operator.'],
  ['~', 'Remove it; openFDA has no ~ fuzzy or proximity operator.'],
]);

/** A combining mark, as canonical decomposition splits it from its letter. */
const COMBINING_MARK = /\p{Mn}/gu;

/** One or more ASCII letters and nothing else. */
const ASCII_LETTERS = /^[A-Za-z]+$/;

/**
 * `text` with each canonical diacritic dropped: it is decomposed (NFD) and its
 * combining marks removed, so `é` → `e`, `Å` → `A`, and a lone combining mark
 * → nothing. Canonical decomposition only, so a character with none (`™`, `®`,
 * `ø`, a CJK character) is unchanged.
 */
export function foldDiacritics(text: string): string {
  return text.normalize('NFD').replace(COMBINING_MARK, '');
}

/** Code points folded to ASCII by {@link foldSmartPunctuation}. */
const SMART_PUNCTUATION = /[\u2010-\u2015\u2018\u2019\u201C\u201D\u2212]/;

/** Smart single quotation marks (curly apostrophes / single quotes). */
const SMART_SINGLE_QUOTE = /[\u2018\u2019]/;

/** Unicode dashes and minus sign that can stand for ASCII `-`. */
const SMART_DASH = /[\u2010-\u2015\u2212]/;

/** Printable ASCII (U+0020–U+007E), used to keep refused-character advice ASCII-only. */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/** Any Unicode letter, for distinguishing a mid-word apostrophe from a single quote. */
const UNICODE_LETTER = /\p{L}/u;

/** Any Unicode letter or ASCII digit, for distinguishing an in-term dash from punctuation. */
const UNICODE_LETTER_OR_DIGIT = /[0-9\p{L}]/u;

/** One typographic code point folded to its ASCII equivalent. */
export interface SmartPunctuationFold {
  codePoint: string;
  to: '"' | "'" | '-';
}

/** Format a single Unicode code point as `U+XXXX`. */
function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** The Unicode character immediately before UTF-16 index `i`, surrogate-pair safe. */
function prevUnicodeChar(text: string, i: number): string {
  if (i <= 0) return '';
  const prev = text.charCodeAt(i - 1);
  if (prev >= 0xdc00 && prev <= 0xdfff && i >= 2) {
    const lead = text.charCodeAt(i - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) return text.slice(i - 2, i);
  }
  return text[i - 1] ?? '';
}

/** The Unicode character immediately after UTF-16 index `i`, surrogate-pair safe. */
function nextUnicodeChar(text: string, i: number): string {
  if (i + 1 >= text.length) return '';
  const next = text.charCodeAt(i + 1);
  if (next >= 0xd800 && next <= 0xdbff && i + 2 < text.length) {
    const trail = text.charCodeAt(i + 2);
    if (trail >= 0xdc00 && trail <= 0xdfff) return text.slice(i + 1, i + 3);
  }
  return text[i + 1] ?? '';
}

/**
 * Fold typographic smart punctuation to the ASCII character it stands for where
 * its position allows one reading, keeping UTF-16 string length 1-for-1 so
 * error positions in later checks stay exact:
 *
 * - U+201C, U+201D → `"` always (curly double quotes)
 * - U+2018, U+2019 → `'` between two letters (apostrophe, e.g. `Children’s`)
 * - U+2010–U+2015, U+2212 → `-` between two letters or digits (e.g. `D–0140–2027`)
 *
 * Occurrences in other positions (single-quoted phrases, clause-leading dashes,
 * spaced dashes) are left untouched for the caller's handler to refuse or space.
 */
export function foldSmartPunctuation(text: string): {
  folds: SmartPunctuationFold[];
  text: string;
} {
  if (!SMART_PUNCTUATION.test(text)) return { folds: [], text };
  const folds: SmartPunctuationFold[] = [];
  const seen = new Set<number>();
  let out = '';
  let copiedTo = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let to: '"' | "'" | '-' | undefined;
    if (code === 0x201c || code === 0x201d) {
      to = '"';
    } else if (code === 0x2018 || code === 0x2019) {
      if (
        UNICODE_LETTER.test(prevUnicodeChar(text, i)) &&
        UNICODE_LETTER.test(nextUnicodeChar(text, i))
      ) {
        to = "'";
      }
    } else if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212) {
      if (
        UNICODE_LETTER_OR_DIGIT.test(prevUnicodeChar(text, i)) &&
        UNICODE_LETTER_OR_DIGIT.test(nextUnicodeChar(text, i))
      ) {
        to = '-';
      }
    }
    if (to === undefined) continue;
    if (!seen.has(code)) {
      seen.add(code);
      folds.push({ codePoint: formatCodePoint(code), to });
    }
    out += text.slice(copiedTo, i) + to;
    copiedTo = i + 1;
  }

  return { folds, text: copiedTo === 0 ? text : out + text.slice(copiedTo) };
}

/**
 * Notice naming every typographic code point folded to ASCII, in order of first
 * appearance, or `undefined` when nothing was folded. Uses only ASCII code-point
 * labels so non-ASCII characters never enter notices.
 */
export function smartPunctuationNotice(folds: readonly SmartPunctuationFold[]): string | undefined {
  if (folds.length === 0) return;
  const list = folds.map((fold) => `${fold.codePoint} -> ${fold.to}`).join(', ');
  return `Folded smart punctuation to ASCII (${list}).`;
}

/** Extract a printable-ASCII clause token immediately after a leading smart dash, if safe to echo. */
function extractExclusionClause(rest: string): string | undefined {
  if (rest.length === 0 || /[\s)]/.test(rest[0] ?? '')) return undefined;
  let i = 0;
  let inQuote = false;
  while (i < rest.length && i <= 80) {
    const ch = rest[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      i += 1;
      continue;
    }
    if (!inQuote && (ch === undefined || /[\s)]/.test(ch))) break;
    i += 1;
  }
  if (inQuote || i === 0 || i > 80) return undefined;
  const clause = rest.slice(0, i);
  if (
    !/^[A-Za-z0-9_"]/.test(clause) ||
    !PRINTABLE_ASCII.test(clause) ||
    SEARCH_REFUSED_CHARACTER.test(clause)
  ) {
    return undefined;
  }
  return clause;
}

/**
 * The `malformed_search` message for a refused `character` at `index`. A
 * printable ASCII mark is quoted as itself; any other character is named only by
 * its code point, so an invisible or direction-changing one never lands in the
 * message. The position counts from 1, and is exact in the caller's text:
 * everything before the first refused character is printable ASCII or
 * whitespace (including any 1-for-1 smart-punctuation folds), one UTF-16 unit
 * each, and {@link searchExpression} keeps a query holding one at its own length.
 *
 * A character whose canonical decomposition, combining marks dropped, is ASCII
 * letters (`é` → `e`, `Å` → `A`) is advised as that spelling: openFDA stores such
 * names unaccented, so a space or nothing in its place matches no record.
 * Unfolded smart single quotes advise straight double quotes for a phrase, and
 * unfolded smart dashes advise `NOT <clause>` or `-` inside a term. Every other
 * character keeps the remove-or-space advice.
 */
function refusedCharacterMessage(character: string, index: number, search: string): string {
  const printable = character >= ' ' && character <= '~';
  const name = printable ? `"${character}"` : formatCodePoint(character.codePointAt(0) ?? 0);
  const plain = foldDiacritics(character);
  let advice: string;
  if (printable) {
    advice = REFUSED_CHARACTER_ADVICE.get(character) ?? 'Remove it or put a space in its place.';
  } else if (ASCII_LETTERS.test(plain)) {
    advice = `openFDA accepts only printable ASCII in a query: write "${plain}" in its place.`;
  } else if (SMART_SINGLE_QUOTE.test(character)) {
    const rest = search.slice(index + 1);
    const closeOffset = rest.search(SMART_SINGLE_QUOTE);
    const span = closeOffset > 0 && closeOffset <= 80 ? rest.slice(0, closeOffset) : undefined;
    advice =
      span !== undefined &&
      PRINTABLE_ASCII.test(span) &&
      !span.includes('"') &&
      !SEARCH_REFUSED_CHARACTER.test(span)
        ? `openFDA accepts only printable ASCII in a query: use straight double quotes for a phrase, e.g. "${span}".`
        : 'openFDA accepts only printable ASCII in a query: use straight double quotes ("...") for a phrase, or remove it.';
  } else if (SMART_DASH.test(character)) {
    const atClauseStart = index === 0 || /[\s(]/.test(search[index - 1] ?? '');
    const clause = atClauseStart ? extractExclusionClause(search.slice(index + 1)) : undefined;
    advice =
      clause !== undefined
        ? `openFDA accepts only printable ASCII in a query: to exclude a clause, write NOT ${clause} (or use "-" inside a term).`
        : 'openFDA accepts only printable ASCII in a query: write "-" inside a term or NOT before a clause to exclude it.';
  } else {
    advice =
      'openFDA accepts only printable ASCII in a query: remove it or put a space in its place.';
  }
  return `Search query holds ${name} at position ${index + 1}, a character openFDA refuses anywhere in a query, quoted or escaped. ${advice}`;
}

/* --- search delimiter balance --- */

/**
 * Shared `search` description clause, appended to every tool's own `search`
 * prose. It states the one `+` rule a caller has to know: {@link searchExpression}
 * reads a separator `+` as a space, but never touches one inside a quoted
 * phrase, where it is data and a URL-style phrase silently matches nothing. The
 * separator positions themselves need no statement, since the rewrite applies
 * them, and the delimiter rule none, since {@link assertSearchDelimitersBalanced}
 * rejects a fault before the request and {@link malformedSearchError} states it.
 */
export const SEARCH_SYNTAX_NOTE =
  'Between clauses, "+" means a space. Quotes and /regular expressions/ keep it.';

/** The delimiter faults {@link findSearchDelimiterFault} can detect. */
export type SearchDelimiterFault =
  | 'unterminated_quote'
  | 'unterminated_regexp'
  | 'unopened_paren'
  | 'unclosed_paren'
  | 'unopened_range'
  | 'unclosed_range'
  | 'dangling_escape';

/**
 * Report the first delimiter fault in an openFDA `search` query, or `undefined`
 * when every delimiter it opens is closed.
 *
 * Four Lucene contexts, because a delimiter's meaning depends on the one it sits
 * in — every boundary below is the upstream's own answer, not an assumption:
 *
 * - **Normal.** `"` opens a phrase, `[` or `{` opens a range, `(`/`)` group. A
 *   `]`/`}` with no opener and a `)` with no `(` are both refused upstream, as is
 *   a bare `[` or `]` inside a term (`reason_for_recall:foo[bar` answers
 *   `parse_exception`, since openFDA reads `[` as a range opener wherever it
 *   appears unquoted).
 * - **Inside a regexp** only an unescaped slash ends the expression.
 * - **Inside a phrase** every other delimiter is literal data.
 *   `product_description:"Packaged as a) 4 FL OZ"` carries one `)` and no `(` and
 *   matches a real `drug/enforcement` record.
 * - **Inside a range** the same holds, which a paren or quote count alone gets
 *   wrong: `report_date:[(20200101 TO 20201231]` and
 *   `report_date:["20200101 TO 20201231]` are both answered rather than refused.
 *
 * A backslash escapes the next character in every context, ranges included —
 * openFDA answers `Term can not end with escape character` when one consumes a
 * range's closing bracket. With no next character there is nothing to escape,
 * which is `dangling_escape`.
 *
 * Field names, boolean structure, wildcards, and `+`/`-` prefixes are left to
 * openFDA to arbitrate. The characters openFDA refuses outright are
 * {@link assertSearchDelimitersBalanced}'s own check, made before this one.
 */
export function findSearchDelimiterFault(search: string): SearchDelimiterFault | undefined {
  let inPhrase = false;
  let inRange = false;
  let depth = 0;

  for (let i = 0; i < search.length; i += 1) {
    const char = search[i];
    if (char === '\\') {
      if (i + 1 >= search.length) return 'dangling_escape';
      i += 1; // The escaped character is literal — never a delimiter.
      continue;
    }
    if (inPhrase) {
      if (char === '"') inPhrase = false;
      continue;
    }
    if (inRange) {
      // A range accepts either closer, so `[X TO Y}` and `{X TO Y]` both close.
      if (char === ']' || char === '}') inRange = false;
      continue;
    }
    if (char === '/') {
      i = delimiterAt(search, i + 1, search.length, '/');
      if (i === search.length) return 'unterminated_regexp';
    } else if (char === '"') inPhrase = true;
    else if (char === '[' || char === '{') inRange = true;
    else if (char === ']' || char === '}') return 'unopened_range';
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return 'unopened_paren';
    }
  }

  if (inPhrase) return 'unterminated_quote';
  if (inRange) return 'unclosed_range';
  if (depth > 0) return 'unclosed_paren';
  return;
}

const SEARCH_FAULT_MESSAGE: Record<SearchDelimiterFault, string> = {
  unterminated_regexp:
    'Search query has an unterminated regular expression. Close it with / or quote the whole term to search for a literal slash.',
  unterminated_quote:
    'Search query has an unterminated double quote — a phrase is opened and never closed. Close it, or write a literal quote inside a phrase as \\".',
  unopened_paren:
    'Search query closes a group that was never opened — a ")" appears with no preceding "(". Remove it, or write a literal paren as \\).',
  unclosed_paren:
    'Search query leaves a group open — a "(" is never closed. Close it, or write a literal paren as \\(.',
  unopened_range:
    'Search query closes a range that was never opened — a "]" or "}" appears with no preceding "[" or "{". Remove it, or write a literal bracket as \\].',
  unclosed_range:
    'Search query leaves a range open — a "[" or "{" is never closed by "]" or "}". Close it, or write a literal bracket as \\[ (openFDA reads an unquoted bracket as a range, even mid-term).',
  dangling_escape:
    'Search query ends on a backslash, which escapes the character after it and has nothing left to escape. Remove it, or write a literal backslash as \\\\.',
};

/**
 * The `errors[]` entry every tool taking a caller-supplied `search` declares, so
 * the locally-rejected shape is advertised and distinguishable from the
 * `query_error` openFDA raises on field semantics. Spread into the contract.
 * Raised by {@link assertSearchDelimitersBalanced} and {@link prepareSearch},
 * below the handler body, hence `thrownBy: 'service'`.
 */
export const malformedSearchError = {
  reason: 'malformed_search',
  code: JsonRpcErrorCode.ValidationError,
  when: 'search has an unbalanced quote, group, range or regular expression, a trailing backslash, a character openFDA refuses, a date that does not exist, or a text-field clause with no letter or digit to search for.',
  recovery:
    'Close the unterminated quote, group, range, or regular expression, write a literal " ( ) [ ] or backslash escaped with a backslash, or replace the character or value the message names as the message says.',
  thrownBy: 'service',
} as const;

/** The slice of a handler's `ctx` {@link assertSearchDelimitersBalanced} needs. */
type MalformedSearchContext = {
  fail: TypedFail<'malformed_search'>;
};

/**
 * Reject a `search` query openFDA cannot answer, before the request is spent.
 *
 * First, a {@link SEARCH_REFUSED_CHARACTER}, checked ahead of the delimiters as
 * openFDA's own gate answers before its parser does. openFDA's reply is a 400
 * echoing the whole query HTML-escaped, never the character, and its recovery
 * would send the caller to field names and boolean operators; the message here
 * names the character, its position, and the syntax that works instead.
 *
 * Then the delimiters, through {@link findSearchDelimiterFault}. openFDA answers
 * most of those faults with a `token_mgr_error` or `parse_exception` whose column
 * index runs past the submitted string and whose echoed tail repeats clauses the
 * caller never sent, so the actual defect is never named.
 *
 * A trailing backslash is worse than an unnamed error and is why this guard
 * covers more than balance. The endpoints that scope a shared index append their
 * own clause, so the escape lands on that clause's leading space instead of the
 * end of input: on `drug/enforcement`, `recalling_firm:pfizer\` answers HTTP 200
 * with 18856 records against 155 for `recalling_firm:pfizer` — the appended
 * `product_type:drugs` scope is swallowed and the caller is silently served
 * another product type's recalls.
 *
 * A handler guard rather than a schema `.refine()` for the reason
 * `OPENFDA_MAX_SKIP` in `schema-utils.ts` documents: a schema rejection carries no
 * `structuredContent.error.data.reason` and none of the declared recovery text,
 * leaving the advertised {@link malformedSearchError} contract unreachable. The
 * check stays out of `OpenFdaService` too — the service forwards whatever string
 * it is given, and internally composed queries are not caller input.
 */
export function assertSearchDelimitersBalanced(
  search: string | undefined,
  ctx: MalformedSearchContext,
): void {
  if (search === undefined) return;
  const refused = SEARCH_REFUSED_CHARACTER.exec(search);
  if (refused) {
    throw ctx.fail('malformed_search', refusedCharacterMessage(refused[0], refused.index, search));
  }
  const fault = findSearchDelimiterFault(search);
  if (!fault) return;
  throw ctx.fail('malformed_search', SEARCH_FAULT_MESSAGE[fault]);
}

/* --- search `+` separators --- */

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
function touchesLowercaseOperator(search: string, index: number, escapedAt: number): boolean {
  const opensOperand = (at: number) => /["([{/]/.test(search[at] ?? '') || startsField(search, at);
  LOWERCASE_AFTER_PLUS.lastIndex = index;
  if (LOWERCASE_AFTER_PLUS.test(search) && opensOperand(LOWERCASE_AFTER_PLUS.lastIndex)) {
    return true;
  }
  const before = LOWERCASE_BEFORE_PLUS.exec(search.slice(Math.max(0, index - 5), index));
  if (!before) return false;
  const [text, previous = '', word = ''] = before;
  const closed = '")]}'.includes(previous) && previous !== '' && escapedAt !== index - text.length;
  return opensOperand(index + 1) || (closed && word.toLowerCase() !== 'not');
}

/** What can open a clause after a required-operator `+`: a field or term, a phrase, a group, or a range. */
const CLAUSE_START = /[A-Za-z0-9_"/([{]/;

/** Return the whole joined term opening here. A leading modifier belongs to its clause. */
function joinedTermAt(search: string, i: number, escapedAt: number, spacing: boolean) {
  const previous = search[i - 1];
  const bounded =
    i === 0 ||
    (escapedAt !== i - 1 && (TERM_BOUNDARY.test(previous ?? '') || (spacing && previous === '+')));
  if (!bounded && (previous !== ':' || escapedAt === i - 1)) return;
  const start = bounded && (search[i] === '-' || search[i] === '+') ? i + 1 : i;
  const end = joinedTermEnd(
    search,
    start,
    spacing ? (index) => isSeparatorPlus(search, index, escapedAt, false) : undefined,
  );
  if (end === undefined) return;
  return { start, end };
}

/**
 * Whether the unescaped, unquoted `+` at `index` sits in a separator position —
 * one of the places openFDA's URL-form examples write a space. `escapedAt` is
 * the index of the most recent backslash-escaped character, so a `\)` or `\"`
 * before the `+` reads as a term character rather than a closer. In a query that
 * `requiredStyle` marks as using `+` as the required operator, only the
 * word-operator position counts: a `+` beside `AND`, `OR`, `NOT`, or `TO` has no
 * clause of its own to mark.
 */
function isSeparatorPlus(
  search: string,
  index: number,
  escapedAt: number,
  requiredStyle: boolean,
): boolean {
  const prev = search[index - 1];
  const prevEscaped = escapedAt === index - 1;

  // Touching a standalone word operator, on either side. An escaped letter has a
  // backslash before it, which is no boundary, so the only escape to rule out is
  // on the boundary character itself (`\(AND+`).
  let start = index;
  while (start > 0 && index - start < OPERATOR_SCAN && UPPERCASE.test(search[start - 1] ?? '')) {
    start -= 1;
  }
  if (
    UPPERCASE_OPERATORS.has(search.slice(start, index)) &&
    (start === 0 || (escapedAt !== start - 1 && OPERATOR_BOUNDARY.test(search[start - 1] ?? '')))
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
  if (touchesLowercaseOperator(search, index, escapedAt)) return true;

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
 * - right after a closing `"`, `)`, `]`, or `}`;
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
 * earlier plus. Slash terms must be recognized here too, or the slashes of
 * two terms could hide their separator inside an apparent regexp.
 */
function normalizeSearchSeparators(search: string): string {
  if (!search.includes('+')) return search;
  const candidates: { index: number; escapedAt: number }[] = [];
  let required = false;
  let escapedAt = -1;
  let range = false;
  let quoted = false;
  for (let i = 0; i < search.length; i += 1) {
    const char = search[i];
    if (char === '\\') {
      i += 1;
      escapedAt = i;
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
      i = delimiterAt(search, i + 1, search.length, '/');
      continue;
    }
    if (char === '+') {
      if (
        !range &&
        (i === 0 || (escapedAt !== i - 1 && /[\s(]/.test(search[i - 1] ?? ''))) &&
        CLAUSE_START.test(search[i + 1] ?? '')
      ) {
        required = true;
      }
      candidates.push({ index: i, escapedAt });
    }
    if (!range) {
      const term = joinedTermAt(search, i, escapedAt, true);
      if (term) i = term.end - 1;
    }
  }
  let out = '';
  let copiedTo = 0;
  for (const candidate of candidates) {
    const { index } = candidate;
    if (!isSeparatorPlus(search, index, candidate.escapedAt, required)) continue;
    out += `${search.slice(copiedTo, index)} `;
    copiedTo = index + 1;
  }
  return out + search.slice(copiedTo);
}

/* --- unquoted joined terms --- */

/** What ends a term on either side, besides the start or end of the query: whitespace or a group paren. */
const TERM_BOUNDARY = /[\s()]/;

/** Quoting a whole joined term prevents openFDA from splitting identifiers or reading slashes as regexp syntax. */
function quoteJoinedTerms(search: string): string {
  if (!search.includes('-') && !search.includes('/')) return search;
  let out = '';
  let copiedTo = 0;
  let escapedAt = -1;
  for (let i = 0; i < search.length; i += 1) {
    const char = search[i];
    if (char === '\\') {
      i += 1;
      escapedAt = i;
    } else if (char === '"' || char === '/') {
      i = delimiterAt(search, i + 1, search.length, char);
    } else if (char === '[' || char === '{') {
      i = delimiterAt(search, i + 1, search.length, ']}');
    } else {
      const term = joinedTermAt(search, i, escapedAt, false);
      if (!term) continue;
      out += `${search.slice(copiedTo, term.start)}"${search.slice(term.start, term.end)}"`;
      copiedTo = term.end;
      i = term.end - 1;
    }
  }
  return out + search.slice(copiedTo);
}

/** A `search` after the rewrites that keep its length, and what a notice says about them. */
interface PreprocessedSearch {
  folds: SmartPunctuationFold[];
  /** Each value whose single quotes were read as double quotes, as sent. */
  phrases: string[];
  search: string;
}

/**
 * Length-preserving pre-pass over a caller's `search`: spaces refused whitespace,
 * folds unambiguous smart punctuation to ASCII, reads single quotes around a
 * value as double quotes, turns URL-form `+` separators into spaces, and writes
 * each range's `TO` in capitals. Every rewrite is 1-for-1 in UTF-16 units so any
 * refused-character position reported later stays exact. The quotes come before
 * anything that reads a delimiter, since one inside a quoted value is text.
 */
function preprocessSearch(search: string): PreprocessedSearch {
  const { folds, text } = foldSmartPunctuation(search.replace(EVERY_WHITESPACE, ' '));
  const quoted = readSingleQuotes(text);
  const ranged = readRanges(normalizeSearchSeparators(quoted.search));
  return { folds, phrases: [...quoted.phrases, ...ranged.phrases], search: ranged.search };
}

/** Keep character positions intact until the endpoint is known. */
export function searchExpression() {
  return nonBlankString().overwrite((search) => preprocessSearch(search).search);
}

/**
 * Required `search` input for tools whose handler runs {@link prepareSearch},
 * keeping the caller's raw text intact so {@link prepareSearch} can report any
 * smart-punctuation folds without hidden state while advertising the same JSON
 * Schema as {@link searchExpression}.
 */
export function searchInput() {
  return nonBlankString();
}

/** Optional {@link searchInput} wrapped with {@link blankAsUnset}. */
export function optionalSearchInput(tool?: string) {
  return blankAsUnset(nonBlankString().optional(), { field: 'search', tool });
}

/**
 * The rewrites that can change the length, which must leave refused characters at
 * their original positions. The `+` beside an operator word comes first, since it
 * decides where a value ends. A comparator joins its value before the date step
 * reads it. The operator words come after the steps that quote a value, which
 * settles whether the `and` beside it is an operator, and before letter case,
 * which would quote the `or` in `product_code:(not or dxn)` as a value. Where
 * that step quotes a value, the operators are read again, so a second pass over
 * the result changes nothing.
 */
export function normalizeSearch(endpoint: string, search: string): string {
  if (SEARCH_REFUSED_CHARACTER.test(search)) return search;
  const spaced = readOperatorPluses(endpoint, search);
  // A value that now ends at a space can uncover a separator after it.
  const separated = spaced === search ? search : normalizeSearchSeparators(spaced);
  const joined = joinComparators(endpoint, separated);
  const dated = rewriteSearchDates(endpoint, joined);
  const read = capitalizeOperators(endpoint, quoteJoinedTerms(dated));
  const cased = rewriteLetterCase(endpoint, read);
  return cased === read ? read : capitalizeOperators(endpoint, cased);
}

/** Prepared `search` filter, and the notice on what was rewritten and how openFDA reads the result. */
export interface PreparedSearch<T extends string | undefined = string | undefined> {
  search: T;
  searchNotice?: string | undefined;
}

/** Notice naming each value whose single quotes were read as double quotes. */
function singleQuoteNotice(phrases: readonly string[]): string | undefined {
  if (phrases.length === 0) return;
  return `Read single quotes as double quotes: ${listed([...new Set(phrases)].map(codeLiteral))}.`;
}

/** The single caller filter for the service, cursor binding, staging, and notices. */
export function prepareSearch(
  endpoint: string,
  search: string,
  ctx: MalformedSearchContext,
): PreparedSearch<string>;
export function prepareSearch(
  endpoint: string,
  search: string | undefined,
  ctx: MalformedSearchContext,
): PreparedSearch<string | undefined>;
export function prepareSearch(
  endpoint: string,
  search: string | undefined,
  ctx: MalformedSearchContext,
): PreparedSearch {
  if (search === undefined) return { search: undefined };
  const { folds, phrases, search: pre } = preprocessSearch(search);
  const normalized = normalizeSearch(endpoint, pre);
  assertSearchDelimitersBalanced(normalized, ctx);
  const parsed = parseSearch(normalized);
  const fault =
    impossibleDate(endpoint, normalized, parsed) ?? unsearchableValue(endpoint, normalized, parsed);
  if (fault !== undefined) throw ctx.fail('malformed_search', fault);
  const notices = [
    smartPunctuationNotice(folds),
    singleQuoteNotice(phrases),
    searchReadingNotice(endpoint, normalized, parsed),
  ].filter((notice) => notice !== undefined);
  return {
    search: normalized,
    searchNotice: notices.length > 0 ? notices.join(' ') : undefined,
  };
}

/**
 * The empty-result hint for a search whose quoted phrase holds a `+`, or
 * `undefined` when there is nothing to say.
 *
 * {@link searchExpression} never rewrites inside a phrase, because a phrase `+`
 * can be real data (`brand_name.exact:"Bausch + Lomb"`). So a URL-style
 * `reactionmeddrapt.exact:"INJECTION+SITE+PAIN"` is sent as a literal-plus value
 * and matches nothing where the spaced phrase matches. The hint names the first
 * such phrase and its spaced form, so the caller can tell which one it meant,
 * each quoted as a {@link codeLiteral} since the hint lands on a notice.
 *
 * Wiring: pass the parsed `input.search` (already normalized) and the result's
 * `total`, and append the returned text to the tool's empty-result notice. It
 * returns text only when `total` is 0 — a page past the end of a matched set is
 * not a miss — and only for an unescaped `+` inside a quoted phrase; a `\+` was
 * written as a literal on purpose.
 */
export function phrasePlusHint(search: string | undefined, total: number): string | undefined {
  if (search === undefined || total > 0) return;
  const phrase = firstPhraseWithPlus(search);
  if (phrase === undefined) return;
  return `A "+" inside a quoted phrase is a literal plus sign, not a space, so ${codeLiteral(`"${phrase.text}"`)} can match only values spelled with one. If its words are meant to be separate, write them with spaces: ${codeLiteral(`"${phrase.spaced}"`)}.`;
}

/**
 * The body of the first quoted phrase holding an unescaped `+`, as written and
 * with each such `+` turned to a space. Same context rules as
 * {@link findSearchDelimiterFault}: a backslash escapes the next character, and
 * an unterminated phrase still counts — the delimiter guard rejects that query
 * before any result exists, so it never reaches a notice.
 */
function firstPhraseWithPlus(search: string): { spaced: string; text: string } | undefined {
  let phraseStart = -1;
  let spaced = '';
  let hasPlus = false;

  for (let i = 0; i < search.length; i += 1) {
    const char = search[i] ?? '';
    if (phraseStart === -1) {
      if (char === '\\') i += 1;
      else if (char === '/') i = delimiterAt(search, i + 1, search.length, '/');
      else if (char === '[' || char === '{') i = delimiterAt(search, i + 1, search.length, ']}');
      else if (char === '"') {
        phraseStart = i + 1;
        spaced = '';
        hasPlus = false;
      }
      continue;
    }
    if (char === '\\') {
      spaced += search.slice(i, i + 2);
      i += 1;
    } else if (char === '"') {
      if (hasPlus) return { text: search.slice(phraseStart, i), spaced };
      phraseStart = -1;
    } else if (char === '+') {
      spaced += ' ';
      hasPlus = true;
    } else spaced += char;
  }
  return phraseStart !== -1 && hasPlus ? { text: search.slice(phraseStart), spaced } : undefined;
}
