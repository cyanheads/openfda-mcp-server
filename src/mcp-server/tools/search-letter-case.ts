/**
 * @fileoverview Letter case on search values, for the fields openFDA matches only
 * as stored: sends a value in its stored case where the field catalog settles
 * that case, and names what it does not settle when a search matches nothing. Also
 * the words of a `field:( … )` group that go out as one quoted value.
 * @module mcp-server/tools/search-letter-case
 */

import {
  caseSensitiveField,
  type FieldEntry,
  isWholeValue,
  joinedWordStandsAlone,
} from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral } from '@/mcp-server/tools/format-utils.js';
import {
  type ClauseNode,
  type Operand,
  occursOf,
  type ParsedSearch,
  parseSearch,
  type QueryNode,
  type SourceSpan,
  UPPERCASE_OPERATORS,
  unescaped,
} from '@/mcp-server/tools/search-clauses.js';
import {
  isJoinedTerm,
  operatorWord,
  splice,
  wholeValue,
} from '@/mcp-server/tools/search-rewrites.js';

/** `written` in the letter case of `stored`, which it equals otherwise; escapes stay. */
function inCaseOf(written: string, stored: string): string {
  let at = 0;
  return written.replace(
    /(\\?)(.)/gs,
    (_match, backslash: string) => `${backslash}${stored[at++]}`,
  );
}

/** Whether a term holds an unescaped `*` wildcard. */
const hasUnescapedWildcard = (word: string) => word.replace(/\\./gs, '').includes('*');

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
    const wildcard = !quoted && hasUnescapedWildcard(written);
    if (wildcard || /[A-Z]/.test(written)) return written;
  }
  return field.storedCase === undefined ? written : written.toUpperCase();
}

/** Lookup table for a field's multi-word `storedValues` entries, built once per entry. */
interface MultiWordStoredIndex {
  readonly byLower: ReadonlyMap<string, string>;
  readonly firstWords: ReadonlySet<string>;
  readonly maxLen: number;
  readonly maxOps: number;
}

const MULTI_WORD_CACHE = new WeakMap<FieldEntry, MultiWordStoredIndex | null>();

/** Collapse runs of spaces to one ASCII space inside short candidate text. */
const collapseSpaces = (text: string) => text.replace(/ +/g, ' ');

/** A bare unquoted word operand inside a `field:( … )` group. */
type GroupWordOperand = Operand & {
  readonly node: ClauseNode & {
    readonly value: { readonly kind: 'term'; readonly quoted: false; readonly span: SourceSpan };
  };
};

/** Whether `operand` is a bare unquoted word inside a `field:( … )` group. */
function isGroupWord(operand: Operand): operand is GroupWordOperand {
  return (
    operand.node.kind === 'clause' &&
    !operand.node.explicit &&
    operand.node.value.kind === 'term' &&
    !operand.node.value.quoted
  );
}

/** Build or read the cached multi-word `storedValues` index for `field`. */
function multiWordStoredIndex(field: FieldEntry): MultiWordStoredIndex | null {
  const cached = MULTI_WORD_CACHE.get(field);
  if (cached !== undefined) return cached;
  if (!field.storedValues) {
    MULTI_WORD_CACHE.set(field, null);
    return null;
  }
  const byLower = new Map<string, string>();
  const firstWords = new Set<string>();
  let maxOps = 0;
  let maxLen = 0;
  for (const value of field.storedValues) {
    if (!/\s/.test(value)) continue;
    const ops = parseSearch(value).root.operands;
    if (ops.length < 2) continue;
    byLower.set(value.toLowerCase(), value);
    const first = ops[0] as Operand;
    firstWords.add(value.slice(first.span.start, first.span.end).toLowerCase());
    if (ops.length > maxOps) maxOps = ops.length;
    if (value.length > maxLen) maxLen = value.length;
  }
  const index = byLower.size === 0 ? null : { byLower, firstWords, maxLen, maxOps };
  MULTI_WORD_CACHE.set(field, index);
  return index;
}

/**
 * Find every unquoted multi-word `storedValues` match inside `field:( … )`
 * groups, longest match first so `"No information provided"` wins over `"No"`.
 * Also handles stored values with parenthesized tails such as
 * `"None (Tentative Approval)"` and `"Expedited (15-Day)"`. `covered` is sorted
 * by `start`, as {@link isCovered} needs: a group is read before the ones inside
 * it, so a match can stand before one found earlier.
 */
function collectGroupStoredValueEdits(
  endpoint: string,
  search: string,
  parsed: ParsedSearch,
): { edits: { span: SourceSpan; text: string }[]; covered: SourceSpan[] } {
  const edits: { span: SourceSpan; text: string }[] = [];
  const covered: SourceSpan[] = [];
  /** The groups a match took as its parenthesized tail. No stored value nests one inside another. */
  const tails = new Set<QueryNode>();

  for (const group of parsed.groups) {
    if (tails.has(group)) continue;
    const { field: path, operands } = group;
    if (path === undefined || operands.length < 2) continue;
    const field = caseSensitiveField(endpoint, path);
    const index = field && multiWordStoredIndex(field);
    if (!index) continue;

    const maxOperandLen = index.maxLen * 2;
    let i = 0;
    while (i < operands.length) {
      const first = operands[i] as Operand;
      if (!isGroupWord(first) || first.span.end - first.span.start > maxOperandLen) {
        i += 1;
        continue;
      }
      const firstText = search.slice(first.span.start, first.span.end);
      if (!index.firstWords.has(firstText.toLowerCase())) {
        i += 1;
        continue;
      }

      const parts = [firstText];
      let j = i + 1;
      while (j < operands.length && parts.length < index.maxOps) {
        const next = operands[j] as Operand;
        if (next.connector !== undefined || next.modifier !== undefined) break;
        if (next.span.end - next.span.start > maxOperandLen) break;
        const isGroupTail =
          next.node.kind === 'group' &&
          next.node.field === path &&
          search[next.span.start] === '(' &&
          search[next.span.end - 1] === ')';
        if (!isGroupWord(next) && !isGroupTail) break;
        const raw = search.slice(next.span.start, next.span.end);
        parts.push(isGroupTail ? collapseSpaces(raw) : raw);
        j += 1;
      }

      let matched = 0;
      for (let len = parts.length; len >= 2; len -= 1) {
        const candidate = parts.slice(0, len).join(' ').toLowerCase();
        const canonical = index.byLower.get(candidate);
        if (canonical !== undefined) {
          const words = operands.slice(i, i + len);
          const span = runSpan(words);
          edits.push({ span, text: `"${canonical}"` });
          covered.push(span);
          for (const { node } of words) if (node.kind === 'group') tails.add(node);
          matched = len;
          break;
        }
      }
      i += matched > 0 ? matched : 1;
    }
  }
  return { edits, covered: covered.toSorted((a, b) => a.start - b.start) };
}

/**
 * Quote settled multi-word `storedValues` entries written unquoted inside
 * `field:( … )` groups (`status:(To Be Discontinued OR Current)`,
 * `patient.sequence_number_outcome:(death or not applicable)`). Runs before
 * `quoteJoinedTerms` and `capitalizeOperators` so values opening with `not` or
 * holding parenthesized hyphenated tails (`Expedited (15-Day)`) settle intact.
 */
export function rewriteGroupStoredValues(endpoint: string, search: string): string {
  if (!search.includes('(')) return search;
  const { edits } = collectGroupStoredValueEdits(endpoint, search, parseSearch(search));
  return edits.length === 0 ? search : splice(search, edits);
}

/** The span from the first operand of a run to the end of its last. */
const runSpan = (run: readonly Operand[]): SourceSpan => ({
  start: (run[0] as Operand).span.start,
  end: (run.at(-1) as Operand).span.end,
});

/** Whether `pos` falls inside any span in `covered` (sorted by `start`, disjoint). */
function isCovered(covered: readonly SourceSpan[], pos: number): boolean {
  let lo = 0;
  let hi = covered.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = covered[mid] as SourceSpan;
    if (pos < span.start) hi = mid - 1;
    else if (pos >= span.end) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Contiguous runs of bare unquoted words inside a `field:( … )` group, skipping
 * any operand already covered by a settled multi-word `storedValues` match.
 */
function groupWordRuns(
  operands: readonly Operand[],
  covered: readonly SourceSpan[],
): GroupWordOperand[][] {
  const runs: GroupWordOperand[][] = [];
  let current: GroupWordOperand[] | undefined;
  for (const operand of operands) {
    if (!isGroupWord(operand) || isCovered(covered, operand.span.start)) {
      current = undefined;
      continue;
    }
    if (current && operand.connector === undefined && operand.modifier === undefined) {
      current.push(operand);
    } else {
      current = [operand];
      runs.push(current);
    }
  }
  return runs;
}

/**
 * The words of one unquoted run in uppercase, or `undefined` where the catalog does
 * not settle that `field` stores them so. A `never-lower` field stores a few values
 * in mixed case, so there a run typed with an uppercase letter stays as it is, unless
 * it is a bare path and only an `and` is in lowercase. So does a run with a lowercase
 * wildcard and an operator word.
 */
function runAsStored(
  field: FieldEntry,
  path: string,
  words: readonly string[],
): readonly string[] | undefined {
  const stored = words.map((word) => word.toUpperCase());
  if (field.storedCase === 'upper') return stored;
  if (field.storedCase !== 'never-lower') return;
  const onlyLowercaseAnd =
    !path.endsWith('.exact') &&
    words.some((word) => word.toLowerCase() === 'and' && word !== 'AND') &&
    words.every((word) => word.toLowerCase() === 'and' || !/[a-z]/.test(word));
  if (words.some((word) => /[A-Z]/.test(word)) && !onlyLowercaseAnd) return;
  const splitsWildcard =
    stored.some((word) => UPPERCASE_OPERATORS.has(word)) &&
    words.some((word) => /[a-z]/.test(word) && hasUnescapedWildcard(word));
  return splitsWildcard ? undefined : stored;
}

/** Unquoted words side by side in a `field:( … )` group that are one value, a hyphenated or slashed one among them. */
export interface JoinedRun {
  readonly field: string;
  /**
   * Whether every match has to hold the value. Then a total of 0 gets the empty-result
   * hint and any other shows that the value is stored, so nothing else need say how the
   * words were read.
   */
  readonly isRequired: boolean;
  readonly span: SourceSpan;
  /** The words in their stored letter case where the catalog settles it. */
  readonly words: readonly string[];
}

/** The groups every match has to meet: alone in the group around them, or required there, up to the whole search. */
function requiredGroups({ groups, root }: ParsedSearch): ReadonlySet<QueryNode> {
  const required = new Set<QueryNode>([root]);
  for (const group of groups) {
    if (!required.has(group)) continue;
    const occurs = occursOf(group.operands);
    group.operands.forEach(({ node }, i) => {
      const isMet = occurs[i] === 'must' || (occurs[i] === 'should' && group.operands.length === 1);
      if (isMet && node.kind === 'group') required.add(node);
    });
  }
  return required;
}

/**
 * Find the unquoted words side by side in a `field:( … )` group that are one value
 * where one of them is hyphenated or slashed and the field matches its whole stored
 * text: `reactions.exact:(non-cardiac chest pain)`. {@link quoteJoinedTerms} would
 * quote `non-cardiac` alone, and openFDA then looks for it and `chest pain` as two
 * values. Run it before that step, on a query whose operator words are in capitals,
 * which end a run.
 *
 * Four kinds of run stay as they are: words that are all hyphenated or slashed
 * (`product_ndc:(0002-1433 0002-1434)`), words on a field where such a word stands
 * alone ({@link joinedWordStandsAlone}), words beside a lone `*`, and words after a
 * sign, which openFDA gives only the first of them: `(-fatigue covid-19)` asks for
 * one reaction without the other, and as one value it would leave out nothing.
 * A run that keeps an `and`, `or`, or `not` whose letter case is open is left for
 * the notice that names the word.
 */
export function findJoinedRuns(endpoint: string, search: string): JoinedRun[] {
  if (!search.includes('(') || !/[-/]/.test(search)) return [];
  const found: JoinedRun[] = [];
  const parsed = parseSearch(search);
  const required = requiredGroups(parsed);
  for (const group of parsed.groups) {
    const { field: path, operands } = group;
    if (path === undefined || operands.length < 2) continue;
    if (!isWholeValue(endpoint, path) || joinedWordStandsAlone(endpoint, path)) continue;
    const field = caseSensitiveField(endpoint, path);
    for (const run of groupWordRuns(operands, [])) {
      const joined = run.filter((operand) => isJoinedTerm(search, operand)).length;
      if (joined === 0 || joined === run.length) continue;
      const span = runSpan(run);
      if (/[+-]/.test(search[span.start - 1] ?? '')) continue;
      const words = run.map((word) => search.slice(word.span.start, word.span.end));
      if (words.some((word) => /^\*+$/.test(word))) continue;
      const stored = field && runAsStored(field, path, words);
      if (!stored && run.some((operand) => operatorWord(search, operand))) continue;
      const isRequired =
        required.has(group) && run.length === operands.length && run[0]?.modifier === undefined;
      found.push({ field: path, isRequired, span, words: stored ?? words });
    }
  }
  return found;
}

/**
 * Send each term on a field that matches only as stored in its stored letter
 * case, where the catalog settles it. Only a value that can match nothing as
 * written changes. Multi-word `storedValues` in a `field:( … )` group rewrite
 * to their quoted stored form, and a multi-word run uppercased with an operator
 * word (`AND`, `OR`, `NOT`, `TO`) quotes the whole run instead of one word alone
 * (`TELMISARTAN "AND" HYDROCHLOROTHIAZIDE`). Ranges, regular expressions, and
 * existence clauses go out as written: `application_number:<nda` matches every
 * application, `<NDA` only some. One parse and one pass, and a second call
 * changes nothing.
 */
export function rewriteLetterCase(endpoint: string, search: string): string {
  const parsed = parseSearch(search);
  const hasFieldGroup = parsed.groups.length > 1;
  const { edits, covered } = hasFieldGroup
    ? collectGroupStoredValueEdits(endpoint, search, parsed)
    : { edits: [] as { span: SourceSpan; text: string }[], covered: [] as SourceSpan[] };
  const handled = new Set<ClauseNode>();

  if (hasFieldGroup) {
    for (const group of parsed.groups) {
      const { field: path, operands } = group;
      if (path === undefined) continue;
      const field = caseSensitiveField(endpoint, path);
      if (!field || (field.storedCase !== 'upper' && field.storedCase !== 'never-lower')) continue;

      for (const run of groupWordRuns(operands, covered)) {
        if (run.length < 2) continue;
        const writtenWords = run.map((op) => search.slice(op.span.start, op.span.end));
        const storedWords = runAsStored(field, path, writtenWords);
        if (!storedWords) {
          for (const op of run) handled.add(op.node);
          continue;
        }
        if (!storedWords.some((word) => UPPERCASE_OPERATORS.has(word))) continue;
        if (storedWords.every((word, idx) => word === writtenWords[idx])) continue;
        for (const op of run) handled.add(op.node);
        edits.push({ span: runSpan(run), text: wholeValue(storedWords) });
      }
    }
  }

  for (const node of parsed.clauseNodes) {
    if (handled.has(node)) continue;
    const { field: path, value } = node;
    if (value.kind !== 'term') continue;
    if (covered.length > 0 && isCovered(covered, value.span.start)) continue;
    const field = caseSensitiveField(endpoint, path);
    if (!field) continue;
    const { quoted, span } = value;
    const written = search.slice(span.start, span.end);
    const stored = storedForm(written, quoted, field);
    if (stored === written) continue;
    const reserved = !quoted && UPPERCASE_OPERATORS.has(stored);
    edits.push({ span, text: reserved ? `"${stored}"` : stored });
  }
  return edits.length === 0 ? search : splice(search, edits);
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
  const isMixed = () =>
    words.some((word) => /[A-Z]/.test(word)) &&
    words.some((word, i) => (i === 0 ? /[a-z]/ : /[A-Z]/).test(word));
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
  const add = (how: string, clause: string) => {
    const clauses = clausesByCase.get(how) ?? new Set();
    clauses.add(codeLiteral(clause));
    clausesByCase.set(how, clauses);
  };

  for (const { field: groupPath, operands } of parseSearch(search).groups) {
    const groupField =
      groupPath !== undefined ? caseSensitiveField(endpoint, groupPath) : undefined;
    let i = 0;
    while (i < operands.length) {
      const operand = operands[i] as Operand;
      if (groupField && groupPath !== undefined && isGroupWord(operand)) {
        let endIdx = i;
        while (endIdx + 1 < operands.length) {
          const next = operands[endIdx + 1] as Operand;
          if (next.connector !== undefined || next.modifier !== undefined || !isGroupWord(next)) {
            break;
          }
          endIdx += 1;
        }
        if (endIdx > i) {
          const runText = search.slice(operand.span.start, (operands[endIdx] as Operand).span.end);
          if (caseUnsettled([runText], true, groupField)) {
            add(matchingCase(groupField, false), `${groupPath}:(${runText})`);
          }
          i = endIdx + 1;
          continue;
        }
      }

      const { node, span } = operand;
      i += 1;
      if (node.kind !== 'clause' || node.value.kind === 'group') continue;
      const field = caseSensitiveField(endpoint, node.field);
      if (!field) continue;
      const { value } = node;
      const spans = value.kind === 'range' ? value.bounds.map((bound) => bound.span) : [value.span];
      const texts = spans.map(({ start, end }) => search.slice(start, end));
      if (!caseUnsettled(texts, value.kind === 'term', field)) continue;

      const written = search.slice(span.start, span.end);
      add(
        matchingCase(field, value.kind === 'regexp'),
        node.explicit ? written : `${node.field}:${written}`,
      );
    }
  }
  if (clausesByCase.size === 0) return;
  return [...clausesByCase]
    .map(
      ([how, clauses]) =>
        `${LIST.format(clauses)} ${clauses.size === 1 ? 'matches' : 'match'} only ${how}.`,
    )
    .join(' ');
}
