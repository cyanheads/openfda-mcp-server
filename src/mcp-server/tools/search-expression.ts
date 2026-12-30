/**
 * @fileoverview Caller-authored Lucene searches: the pipeline every `search`
 * tool runs before a request ({@link prepareSearch}). It rewrites what has one
 * reading, rejects what openFDA cannot answer, and returns the string to send
 * with the notice on how openFDA reads it.
 * @module mcp-server/tools/search-expression
 */

import type { TypedFail } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { foldDiacritics } from '@/mcp-server/tools/diacritics.js';
import {
  caseSensitiveField,
  isWholeValue,
  joinedWordStandsAlone,
} from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral, listed } from '@/mcp-server/tools/format-utils.js';
import { blankSearchAsUnset, nonBlankString } from '@/mcp-server/tools/schema-utils.js';
import { barcodeNotice, readBarcodes } from '@/mcp-server/tools/search-barcodes.js';
import {
  closerOf,
  type GroupNode,
  groupRoles,
  isEscaped,
  joinedTermEnd,
  parseSearch,
  UPPERCASE_OPERATORS,
} from '@/mcp-server/tools/search-clauses.js';
import { impossibleDate, rewriteSearchDates } from '@/mcp-server/tools/search-dates.js';
import {
  findJoinedRuns,
  type JoinedRun,
  rewriteGroupStoredValues,
  rewriteLetterCase,
} from '@/mcp-server/tools/search-letter-case.js';
import {
  readJoinedLists,
  readOperatorPluses,
  spaceSeparatorPluses,
} from '@/mcp-server/tools/search-plus.js';
import {
  JOINED_WORDS,
  searchReadingNotice,
  unsearchableValue,
} from '@/mcp-server/tools/search-reading.js';
import {
  capitalizeOperators,
  type JoinedSearch,
  joinComparators,
  joinNames,
  joinSigns,
  LONGEST_SEARCH,
  operatorWord,
  quoteJoinedTerms,
  readRanges,
  readSingleQuotes,
  splice,
  wholeValue,
} from '@/mcp-server/tools/search-rewrites.js';

/* --- characters openFDA refuses --- */

/**
 * Whitespace: every character `\s` matches, the set `nonBlankString()` treats as
 * blank. openFDA answers HTTP 400 `Search not supported` to a query holding any
 * of them but the space itself — a tab, a line break, a no-break space — where
 * Lucene reads each as a separator, so {@link normalizeSearch} turns each into a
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
  ['^', 'Remove it; there is no ^ boost operator.'],
  ['~', 'Remove it; there is no ~ fuzzy or proximity operator.'],
]);

/** One or more ASCII letters and nothing else. */
const ASCII_LETTERS = /^[A-Za-z]+$/;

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
 * each, and {@link normalizeSearch} keeps a query holding one at its own length.
 *
 * A character whose canonical decomposition, combining marks dropped, is ASCII
 * letters (`é` → `e`, `Å` → `A`) is advised as that spelling: most such names are
 * stored unaccented, so a space or nothing in its place matches no record. openFDA
 * keeps the accent in some (`ProtégéAI` on `device/510k`), and the accent itself is
 * refused, so only `*` reaches those. Unfolded smart single quotes advise straight double quotes for a phrase, and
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
    advice = `A search takes only printable ASCII: write "${plain}" in its place. Some names keep the accent: * in the letter's place, outside quotes, finds those too.`;
  } else if (SMART_SINGLE_QUOTE.test(character)) {
    const rest = search.slice(index + 1);
    const closeOffset = rest.search(SMART_SINGLE_QUOTE);
    const span = closeOffset > 0 && closeOffset <= 80 ? rest.slice(0, closeOffset) : undefined;
    advice =
      span !== undefined &&
      PRINTABLE_ASCII.test(span) &&
      !span.includes('"') &&
      !SEARCH_REFUSED_CHARACTER.test(span)
        ? `A search takes only printable ASCII: use straight double quotes for a phrase, e.g. "${span}".`
        : 'A search takes only printable ASCII: use straight double quotes ("...") for a phrase, or remove it.';
  } else if (SMART_DASH.test(character)) {
    const atClauseStart = index === 0 || /[\s(]/.test(search[index - 1] ?? '');
    const clause = atClauseStart ? extractExclusionClause(search.slice(index + 1)) : undefined;
    advice =
      clause !== undefined
        ? `A search takes only printable ASCII: to exclude a clause, write NOT ${clause} (or use "-" inside a term).`
        : 'A search takes only printable ASCII: write "-" inside a term or NOT before a clause to exclude it.';
  } else {
    advice = 'A search takes only printable ASCII: remove it or put a space in its place.';
  }
  return `Search query holds ${name} at position ${index + 1}, a character no search takes, quoted or escaped. ${advice}`;
}

/* --- search delimiter balance --- */

/**
 * Shared `search` description clause, appended to every tool's own `search`
 * prose. It states the one `+` rule a caller has to know: {@link prepareSearch}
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
  let depth = 0;
  for (let i = 0; i < search.length; i += 1) {
    const char = search[i];
    const closer = closerOf(search, i);
    if (char === '\\') {
      if (i + 1 >= search.length) return 'dangling_escape';
      i += 1; // The escaped character is literal — never a delimiter.
    } else if (closer === search.length) {
      if (char === '/') return 'unterminated_regexp';
      if (isEscaped(search, closer)) return 'dangling_escape';
      return char === '"' ? 'unterminated_quote' : 'unclosed_range';
    } else if (closer !== undefined) i = closer;
    else if (char === ']' || char === '}') return 'unopened_range';
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return 'unopened_paren';
    }
  }
  return depth > 0 ? 'unclosed_paren' : undefined;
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
    'Search query leaves a range open — a "[" or "{" is never closed by "]" or "}". Close it, or write a literal bracket as \\[ (an unquoted bracket opens a range, even mid-term).',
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
  when: 'search has an unbalanced quote, group, range or regular expression, a trailing backslash, a character no search takes, a date that does not exist, or a text-field clause with no letter or digit to search for.',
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

/* --- the pipeline --- */

/**
 * Required `search` input for tools whose handler runs {@link prepareSearch}. It
 * keeps the caller's text as written, so that step can report what it rewrote.
 */
export function searchInput() {
  return nonBlankString();
}

/** Optional {@link searchInput} wrapped with {@link blankSearchAsUnset}. */
export function optionalSearchInput(tool: string) {
  return blankSearchAsUnset(nonBlankString().optional(), tool);
}

/**
 * The other names callers send `search` under, for the `inputAliases` of every
 * tool whose query input is `search`. The `_` names are declared because the
 * framework drops an undeclared `_` key as client bookkeeping, and the call then
 * answers with the unfiltered dataset.
 */
export const SEARCH_ALIASES = {
  query: 'search',
  _query: 'search',
  _search: 'search',
} as const;

/** A `search` as sent, and the rewrites a notice names. */
interface NormalizedSearch extends WordsRead {
  /** The notice on barcodes sent in the form stored, when any was. */
  barcodes?: string | undefined;
  folds: SmartPunctuationFold[];
  /** The search's other forms, where an `and` between two names was read both ways. */
  joined?: Pick<JoinedSearch, 'asAnd' | 'asNames' | 'fields'>;
  /** Each value whose single quotes were read as double quotes, as sent. */
  phrases: string[];
}

/** The steps of {@link normalizeSearch} that read a separator: URL-form `+`, and the `TO` of each range. */
const readSeparators = (search: string) => readRanges(spaceSeparatorPluses(search));

/** A search after {@link readWords}. */
interface WordsRead {
  readonly search: string;
  /** The words read as one value that a match need not hold, and the search with each as a list. */
  readonly values?: { readonly asLists: string; readonly runs: readonly JoinedRun[] } | undefined;
}

/**
 * The steps of {@link normalizeSearch} after {@link joinNames}: operator words,
 * hyphenated words, and letter case. The operator words come first, since one ends
 * the value a hyphenated word belongs to, and letter case would quote the `or` in
 * `product_code:(not or dxn)` as a value. They are read again after each step that
 * quotes a value, which settles whether the `and` beside it is an operator, so a
 * second pass over the result changes nothing.
 */
function readWords(endpoint: string, search: string): WordsRead {
  const capitalized = capitalizeOperators(endpoint, search);
  const runs = findJoinedRuns(endpoint, capitalized);
  const finish = (write: (run: JoinedRun) => string) => {
    const edits = runs.map((run) => ({ span: run.span, text: write(run) }));
    const values = edits.length === 0 ? capitalized : splice(capitalized, edits);
    const read = capitalizeOperators(endpoint, quoteJoinedTerms(values));
    const cased = rewriteLetterCase(endpoint, read);
    return cased === read ? read : capitalizeOperators(endpoint, cased);
  };
  /** The list each run would be, for those a match need not hold. */
  const lists = new Map<JoinedRun, string>();
  for (const run of runs) {
    const list = run.offerList ? separateValues({ quoted: false, words: run.words }) : [];
    if (list.length > 1) lists.set(run, `(${list.join(' OR ')})`);
  }
  return {
    search: finish(({ words }) => wholeValue(words)),
    values:
      lists.size === 0
        ? undefined
        : {
            asLists: finish((run) => lists.get(run) ?? wholeValue(run.words)),
            runs: [...lists.keys()],
          },
  };
}

/**
 * Rewrite a caller's `search` to the form openFDA reads as the caller meant it.
 *
 * A barcode on `device/udi` comes before everything but the folds: it holds
 * parentheses, `+`, and `/`, which every later step reads as syntax, and `$` or a
 * scanner's separator, which openFDA refuses.
 *
 * The next steps replace one character with one, on any endpoint: refused
 * whitespace to a space, smart punctuation to ASCII, single quotes around a value
 * to double, URL-form `+` separators to spaces, and each range's `TO` in capitals.
 * The quotes come before anything that reads a delimiter, since one inside a
 * quoted value is text. A search still holding a refused character stops there,
 * so the guard can name the position the caller wrote it at.
 *
 * The rest can change the length. The `+` beside an operator word comes first,
 * since it decides where a value ends. A comparator joins its value before the
 * date step reads it. The names an `and` joins come before the step that quotes a
 * hyphenated word, which is still a word of its name. {@link readWords} does the rest.
 *
 * Where an `and` between two names was read both ways, the steps after it also run on
 * the search with each reading alone, which gives the two the notice offers. A list of
 * three names or more goes out with each name also looked for beside its neighbours,
 * unless that makes the search longer than {@link LONGEST_SEARCH}: then it is one name
 * or separate values.
 */
export function normalizeSearch(endpoint: string, raw: string): NormalizedSearch {
  const { folds, text } = foldSmartPunctuation(raw.replace(EVERY_WHITESPACE, ' '));
  const scanned = readBarcodes(endpoint, text);
  const barcodes = barcodeNotice(scanned);
  // A refused character left in the search is named by its position, which only `blanked` keeps.
  const isRefused = SEARCH_REFUSED_CHARACTER.test(scanned.blanked);
  const quoted = readSingleQuotes(isRefused ? scanned.blanked : scanned.search);
  const separated = readSeparators(quoted.search);
  const phrases = [...quoted.phrases, ...separated.phrases];
  if (isRefused) return { folds, phrases, search: separated.search };
  let search = readOperatorPluses(endpoint, readJoinedLists(endpoint, separated.search));
  if (search !== separated.search) {
    // A value that now ends at a space can uncover a separator or a range after it.
    const uncovered = readSeparators(search);
    phrases.push(...uncovered.phrases);
    search = uncovered.search;
  }
  // A separator beside an operator may just have uncovered a standalone sign.
  search = joinSigns(search);
  search = joinComparators(endpoint, search);
  search = rewriteSearchDates(endpoint, search);
  search = rewriteGroupStoredValues(endpoint, search);
  const names = joinNames(endpoint, search);
  if (!names) return { barcodes, folds, phrases, ...readWords(endpoint, search) };
  const joined = {
    asAnd: readWords(endpoint, names.asAnd).search,
    asNames: readWords(endpoint, names.asNames).search,
    fields: names.fields,
  };
  const longest =
    names.withNeighbours === undefined ? undefined : readWords(endpoint, names.withNeighbours);
  const isSendable = longest !== undefined && encodedLength(longest.search) <= LONGEST_SEARCH;
  const sent = isSendable ? longest : readWords(endpoint, names.search);
  return { barcodes, folds, joined, phrases, ...sent };
}

/** The length of a search in the request's URL, where most marks take three characters. */
const encodedLength = (search: string) => new URLSearchParams({ '': search }).toString().length - 1;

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

/** Notice that `and` between names was read both ways, with the search that reads it each way alone. */
function joinedNamesNotice(joined: NormalizedSearch['joined']): string | undefined {
  if (!joined) return;
  const fields = listed(joined.fields.map(codeLiteral));
  return `Read ${codeLiteral('and')} in ${fields} both as AND between values and as part of a name. For AND only, write ${codeLiteral(joined.asAnd)}; for names only, ${codeLiteral(joined.asNames)}.`;
}

/** Notice that words beside other values were read as one, with the search that reads them as a list. */
function joinedRunsNotice(values: WordsRead['values']): string | undefined {
  if (!values) return;
  const texts = [...new Set(values.runs.map(({ words }) => words.join(' ')))].map(codeLiteral);
  const fields = [...new Set(values.runs.map(({ field }) => field))].map(codeLiteral);
  return `Read ${listed(texts)}${texts.length === 1 ? '' : ' each'} as one value in ${listed(fields)}. For separate values, write ${codeLiteral(values.asLists)}.`;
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
  const {
    barcodes,
    folds,
    joined,
    phrases,
    search: normalized,
    values,
  } = normalizeSearch(endpoint, search);
  assertSearchDelimitersBalanced(normalized, ctx);
  const parsed = parseSearch(normalized);
  const fault =
    impossibleDate(endpoint, normalized, parsed) ?? unsearchableValue(endpoint, normalized, parsed);
  if (fault !== undefined) throw ctx.fail('malformed_search', fault);
  const notices = [
    smartPunctuationNotice(folds),
    barcodes,
    singleQuoteNotice(phrases),
    joinedNamesNotice(joined),
    joinedRunsNotice(values),
    searchReadingNotice(endpoint, normalized, parsed),
  ].filter((notice) => notice !== undefined);
  return {
    search: normalized,
    searchNotice: notices.length > 0 ? notices.join(' ') : undefined,
  };
}

/** The words of a `field:( … )` group that is one value, or that lists only hyphenated names. */
interface GroupWords {
  /** Whether openFDA reads the words as one value. */
  readonly isOne: boolean;
  readonly quoted: boolean;
  readonly words: readonly string[];
}

/**
 * Read a group whose content is one value of several words, or several quoted
 * names of letters joined by hyphens or slashes; `undefined` for any other. Unquoted
 * words count as one value but for a `*`, which openFDA takes apart, and an operator
 * word, which {@link searchReadingNotice} already names.
 */
function groupWords(search: string, { operands }: GroupNode): GroupWords | undefined {
  const terms: { quoted: boolean; text: string }[] = [];
  for (const operand of operands) {
    const { connector, modifier, node } = operand;
    if (connector !== undefined || modifier !== undefined) return;
    if (node.kind !== 'clause' || node.explicit || node.value.kind !== 'term') return;
    if (operands.length > 1 && operatorWord(search, operand)) return;
    const { quoted, span } = node.value;
    terms.push({ quoted, text: search.slice(span.start, span.end) });
  }
  const [first] = terms;
  if (!first) return;
  const { quoted } = first;
  if (terms.length === 1) {
    const words = quoted
      ? (first.text.match(/(?:\\.|[^\\ ])+/gs) ?? [])
      : first.text.split('\\ ').filter(Boolean);
    return words.length > 1 ? { isOne: true, quoted, words } : undefined;
  }
  const words = terms.map(({ text }) => text);
  if (terms.every((term) => !term.quoted)) {
    return words.some((word) => word.includes('*')) ? undefined : { isOne: true, quoted, words };
  }
  const areNames = terms.every((term) => term.quoted && JOINED_WORDS.test(term.text));
  return areNames ? { isOne: false, quoted, words } : undefined;
}

/**
 * The values one value of several words may have been meant as: the parts between
 * its commas, `and`s, and `or`s, or each word where it has none of them.
 */
function separateValues({ quoted, words }: Pick<GroupWords, 'quoted' | 'words'>): string[] {
  const parts: string[][] = [[]];
  for (const word of words) {
    const pieces = word.split(',');
    for (const [i, text] of pieces.entries()) {
      if (i > 0) parts.push([]);
      if (!text) continue;
      if (/^(?:and|or)$/i.test(text) || !/[A-Za-z0-9*]/.test(text)) parts.push([]);
      else parts.at(-1)?.push(text);
    }
  }
  const filled = parts.filter((part) => part.length > 0);
  const values = filled.length > 1 ? filled : filled.flat().map((word) => [word]);
  return values.map((value) => writeValue(value, quoted));
}

/** Words as one value in a `field:( … )` group: bare where a single word needs no quotes. */
function writeValue(words: readonly string[], quoted: boolean): string {
  const text = words.join(' ');
  if (/^[A-Za-z0-9]+$/.test(text) && !UPPERCASE_OPERATORS.has(text)) return text;
  return quoted ? `"${text}"` : wholeValue(words);
}

/**
 * The empty-result hint for each `field:( … )` group on a field matched only as its
 * whole value whose words could have been grouped the other way, or `undefined`.
 * Words side by side are one value, where the caller can have meant a list, and
 * hyphenated names side by side are a list, where they can be one name
 * (`fam-trastuzumab deruxtecan-nxki`). Pass the search as sent.
 *
 * It says nothing of an excluded group, which cannot be why a search matched
 * nothing, or of a value the catalog lists. One with a `not` between its words gets
 * the form that leaves out the value after it.
 */
export function wholeValueHint(
  endpoint: string,
  search: string | undefined,
  total: number,
): string | undefined {
  if (search === undefined || total > 0) return;
  const hints = new Set<string>();
  const parsed = parseSearch(search);
  const roles = groupRoles(parsed);
  for (const node of parsed.groups) {
    const role = roles.get(node);
    if (role === undefined || role.excluded) continue;
    const { content, field } = node;
    if (field === undefined || !isWholeValue(endpoint, field)) continue;
    const read = groupWords(search, node);
    if (!read) continue;
    const written = codeLiteral(`${field}:(${search.slice(content.start, content.end).trim()})`);
    if (!read.isOne) {
      if (joinedWordStandsAlone(endpoint, field, read.words)) continue;
      const one = codeLiteral(`${field}:"${read.words.join(' ')}"`);
      hints.add(`${written} was matched as separate values. For one value, write ${one}.`);
      continue;
    }
    const { quoted, words } = read;
    if (caseSensitiveField(endpoint, field)?.storedValues?.includes(words.join(' '))) continue;
    const isNot = (word: string) => /^not$/i.test(word);
    const at = words.findIndex(isNot);
    if (at !== -1) {
      const [kept, excluded] = [words.slice(0, at), words.slice(at + 1)];
      if (kept.length === 0 || excluded.length === 0 || excluded.some(isNot)) continue;
      const without = `${writeValue(kept, quoted)} NOT ${writeValue(excluded, quoted)}`;
      hints.add(
        `${written} was matched as one value. To leave one value out, write ${codeLiteral(`${field}:(${without})`)}.`,
      );
      continue;
    }
    const phrase = words.join(' ');
    let start = 0,
      end = phrase.length;
    while (phrase[start] === ',' || phrase[start] === ' ') start++;
    while (end > start && (phrase[end - 1] === ',' || phrase[end - 1] === ' ')) end--;
    const clean = phrase.slice(start, end);
    if (
      clean !== phrase &&
      !clean.includes(',') &&
      clean.split(' ').some((word) => joinedTermEnd(word, 0) === word.length)
    ) {
      const value = codeLiteral(`${field}:(${writeValue(clean.split(' '), quoted)})`);
      hints.add(`${written} was matched as one value. Without the extra comma, write ${value}.`);
      continue;
    }
    const values = separateValues(read);
    if (values.length < 2) continue;
    const list = codeLiteral(`${field}:(${[...new Set(values)].join(' OR ')})`);
    hints.add(`${written} was matched as one value. For separate values, write ${list}.`);
  }
  return hints.size === 0 ? undefined : [...hints].join(' ');
}

/**
 * The empty-result hint for a search whose quoted phrase holds a `+`, or
 * `undefined` when there is nothing to say.
 *
 * {@link prepareSearch} never rewrites inside a phrase, because a phrase `+`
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
  for (let i = 0; i < search.length; i += 1) {
    const closer = closerOf(search, i);
    if (search[i] === '\\') i += 1;
    else if (closer !== undefined) {
      if (search[i] === '"') {
        const text = search.slice(i + 1, closer);
        const spaced = text.replace(/\\.|\+/gs, (at) => (at === '+' ? ' ' : at));
        if (spaced !== text) return { spaced, text };
      }
      i = closer;
    }
  }
  return;
}
