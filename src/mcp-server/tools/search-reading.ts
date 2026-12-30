/**
 * @fileoverview How openFDA reads a `search` as sent, where that is not how it
 * looks: words with no field, `AND` and `OR` mixed in one group, and values that
 * can match nothing. {@link searchReadingNotice} says which clauses count and
 * writes the query that means what was likely meant. {@link unsearchableValue}
 * words the rejection.
 * @module mcp-server/tools/search-reading
 */

import {
  caseSensitiveField,
  catalogField,
  isFileEndpoint,
  isWholeValue,
  isWordIndexed,
} from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral, listed } from '@/mcp-server/tools/format-utils.js';
import {
  type Fragments,
  foldGroups,
  type GroupNode,
  joinFragments,
  type Occur,
  type Operand,
  occursOf,
  type ParsedSearch,
  shortText,
  UPPERCASE_OPERATORS,
} from '@/mcp-server/tools/search-clauses.js';
import { wordsAsStored } from '@/mcp-server/tools/search-letter-case.js';
import { escapedTerm, operatorWord, spacedSign } from '@/mcp-server/tools/search-rewrites.js';

const LETTER_OR_DIGIT = /[A-Za-z0-9]/;
const ANY_VALUE = /^\*+$/;

/* --- values that match nothing --- */

type ClauseNode = ParsedSearch['clauseNodes'][number];

/**
 * Whether a text field can match the value: one with a letter or digit, or an
 * unquoted wildcard, which reads the words as stored (`*.*` finds those with a
 * period inside).
 */
function isSearchable(search: string, { value }: ClauseNode): boolean {
  if (value.kind !== 'term') return true;
  const text = search.slice(value.span.start, value.span.end);
  return LETTER_OR_DIGIT.test(text) || (!value.quoted && text.replace(/\\./gs, '').includes('*'));
}

/** A `field:( … )` clause, the groups nested in it included. */
interface FieldGroup {
  /** Whether any value in it is searchable. */
  searchable: boolean;
}

/** The `field:( … )` clause each bare value belongs to. */
function fieldGroupOf(search: string, { groups }: ParsedSearch): Map<ClauseNode, FieldGroup> {
  const ofValue = new Map<ClauseNode, FieldGroup>();
  const ofGroup = new Map<GroupNode, FieldGroup>();
  for (const group of groups) {
    const clause = ofGroup.get(group) ?? { searchable: false };
    for (const { node } of group.operands) {
      if (node.kind === 'group' && node.field === group.field) ofGroup.set(node, clause);
      if (node.kind !== 'clause' || node.explicit) continue;
      ofValue.set(node, clause);
      clause.searchable ||= isSearchable(search, node);
    }
  }
  return ofValue;
}

/**
 * The rejection for the first `field:` clause that holds only values with no
 * letter or digit on a field the catalog lists as text, or `undefined`.
 * openFDA's analyzer leaves such a value empty, so the clause drops out and the
 * rest of the query matches without it: `recalling_firm:"..."` answers with
 * every recall. Beside a searchable value in one `field:( … )` group, dropping
 * it changes nothing: `(Smith & Nephew)` matches what `(Smith Nephew)` does.
 * `.exact` and keyword fields store punctuation and empty values, so there it is
 * a real search.
 */
export function unsearchableValue(
  endpoint: string,
  search: string,
  parsed: ParsedSearch,
): string | undefined {
  const marks = parsed.clauseNodes.filter((node) => !isSearchable(search, node));
  if (marks.length === 0) return;
  const groupOf = fieldGroupOf(search, parsed);
  for (const node of marks) {
    const { field: path, value } = node;
    if (value.kind !== 'term' || groupOf.get(node)?.searchable) continue;
    const text = search.slice(value.span.start, value.span.end);
    const field = catalogField(endpoint, path);
    if (!field || !isWordIndexed(field)) continue;
    const fixes = [
      'remove the clause',
      'search for a word',
      `write ${path}:* for any value`,
      ...(field.countable === 'exact' ? [`match punctuation as stored on ${path}.exact`] : []),
    ];
    return `${path} holds "${text}", a value with no letter or digit. This field is searched by word, so the value matches nothing, and the search can run without the clause. To fix it, ${alternatives(fixes)}.`;
  }
  return;
}

/* --- one group's reading --- */

type Joined = Pick<Operand, 'connector' | 'modifier'>;

/** Whether an operand is an alternative to the one before it: a written `OR`, or a space in a group that uses `AND`. */
const isAlternative = ({ connector, modifier }: Joined, usesAnd: boolean) =>
  connector === 'or' || (connector === undefined && usesAnd && modifier === undefined);

const usesAnd = (operands: readonly Joined[]) =>
  operands.some(({ connector }) => connector === 'and');

/**
 * Whether openFDA reads the group differently from how it looks. It gives `AND`
 * and `OR` no precedence ({@link occursOf}), so an operand can be left optional
 * beside a required one, where it stops counting, and an alternative to a
 * required or excluded operand is not one.
 */
function mixesOperators(operands: readonly Joined[]): boolean {
  if (!operands.some(({ connector }) => connector !== undefined)) return false;
  const occurs = occursOf(operands);
  if (occurs.includes('must') && occurs.includes('should')) return true;
  const and = usesAnd(operands);
  return operands.some(
    (operand, i) =>
      i > 0 &&
      isAlternative(operand, and) &&
      (occurs[i] !== 'should' || occurs[i - 1] !== 'should'),
  );
}

/** One word of a run, without the quotes the server put around a hyphenated one. */
interface Word {
  readonly operator: 'and' | 'or' | 'not' | undefined;
  readonly quoted: boolean;
  readonly text: string;
}

/** An operand as a suggested form writes it: one operand, or a run of words folded into one value. */
interface Item extends Joined {
  /** The operand's index in its group, the first one's for a run. */
  readonly index: number;
  /** The run's words, or `undefined` for an operand written as it stands. */
  readonly words: readonly Word[] | undefined;
}

interface Reading {
  readonly group: GroupNode;
  readonly items: readonly Item[];
  /** Each stretch of words with no field, as written, and how many words that is in all. */
  readonly loose: { readonly count: number; readonly texts: readonly string[] };
  /** Whether the notice explains which operands count. */
  readonly mixed: boolean;
  readonly occurs: readonly Occur[];
  /** Whether a run with no field stands beside another operand with only a space between them. */
  readonly open: boolean;
  /** Unquoted multi-word runs in a whole-value field group that openFDA takes apart. */
  readonly split: readonly string[];
  /** Whether an operator beside them splits those runs, not only a `*` in one. */
  readonly splitByOperator: boolean;
  /** True when the group's field can store `AND` inside a value (`storesAnd`). */
  readonly storesAnd: boolean;
  /** Operator words openFDA searches as words between two values of a field group. */
  readonly strays: readonly string[];
  /** Per-operand word extraction, reused when merging `AND` runs on `storesAnd` fields. */
  readonly words: readonly (Word | undefined)[];
}

/** Words of letters joined by `-` or `/`, which the server quotes: still a word, where an identifier is a whole value. */
export const JOINED_WORDS = /^[A-Za-z]+(?:[-/][A-Za-z]+)+$/;

/** The word an operand is, or the unquoted value of a clause that words after it can continue. */
function wordOf(endpoint: string, search: string, operand: Operand): Word | undefined {
  const { node } = operand;
  if (node.kind === 'group' || node.value.kind !== 'term') return;
  const { quoted, span } = node.value;
  const text = search.slice(span.start, span.end);
  if (quoted ? !JOINED_WORDS.test(text) : ANY_VALUE.test(text)) return;
  if (node.kind === 'clause' && node.explicit) {
    // A comparison, a named path, and a number on a coded field are whole values.
    if (/^[<>]/.test(text) || node.field.startsWith('_')) return;
    const field = /\d/.test(text) ? catalogField(endpoint, node.field) : undefined;
    if (field && !isWordIndexed(field)) return;
  }
  return { operator: operatorWord(search, operand), quoted, text };
}

/** The field an operand names with its own `field:`, if it does. */
function clauseField({ operands }: GroupNode, index: number): string | undefined {
  const node = operands[index]?.node;
  return node?.kind === 'clause' && node.explicit ? node.field : undefined;
}

/** Read one group, or `undefined` when openFDA reads it the way it looks. */
function readGroup(endpoint: string, search: string, group: GroupNode): Reading | undefined {
  const { field, operands } = group;
  if (operands.length < 2) return;
  const occurs = occursOf(operands);
  const words = operands.map((operand) => wordOf(endpoint, search, operand));
  const isExplicit = (i: number) => clauseField(group, i) !== undefined;
  /** Whether only a space joins the operand at `i` to the one before it. */
  const spaced = (i: number) => {
    const operand = operands[i];
    return i > 0 && !!operand && operand.connector === undefined && operand.modifier === undefined;
  };
  /** Punctuation alone, which matches nothing and leaves the other operands as they are. */
  const isInert = (i: number) =>
    !!words[i] && !LETTER_OR_DIGIT.test(words[i].text) && occurs[i] === 'should';
  /** A word the notice names: one with no field, or an operator word between two values of a field group. */
  const isNamed = (i: number) => {
    const word = words[i];
    if (!word || word.quoted || isExplicit(i) || !LETTER_OR_DIGIT.test(word.text)) return false;
    if (operands[i]?.modifier !== undefined) return false;
    if (field !== undefined) {
      // A sign or `NOT` can stand before the next value, but not a connector.
      const next = operands[i + 1];
      return !!word.operator && spaced(i) && !!next && next.connector === undefined;
    }
    return spaced(i) || spaced(i + 1);
  };

  const runs: number[][] = [];
  for (let i = 0; i < operands.length; i += 1) {
    const run = runs[runs.length - 1];
    if (run && spaced(i) && words[i] && !isExplicit(i) && words[i - 1]) run.push(i);
    else runs.push([i]);
  }

  const items: Item[] = [];
  const texts: string[] = [];
  const split: string[] = [];
  const strays = new Set<string>();
  let count = 0;
  let open = false;
  let splitByOperator = false;
  const wholeField = field !== undefined && isWholeValue(endpoint, field);
  for (const run of runs) {
    const first = run[0] as number;
    const named = run.filter(isNamed);
    if (named.length === 0 && run.length > 1 && wholeField) {
      // openFDA takes the word next to an `AND` or `OR`, or after a sign or `NOT`, as a value of
      // its own, and any word that holds a `*`, so a form writes the run as one value.
      const runWords = run.map((index) => words[index] as Word);
      const last = run[run.length - 1] as number;
      const besideOperator =
        operands[first]?.connector !== undefined ||
        operands[first]?.modifier !== undefined ||
        operands[last + 1]?.connector !== undefined;
      if (
        (besideOperator || (runWords.some(isWildcard) && !isFileEndpoint(endpoint))) &&
        runWords.some((word) => !word.quoted) &&
        runWords.some((word) => LETTER_OR_DIGIT.test(word.text))
      ) {
        split.push(runWords.map((word) => word.text).join(' '));
        splitByOperator ||= besideOperator;
      }
      items.push({ ...joinOf(operands[first]), index: first, words: runWords });
      continue;
    }
    if (named.length === 0) {
      for (const index of run) {
        if (!isInert(index)) items.push({ ...joinOf(operands[index]), index, words: undefined });
      }
      continue;
    }
    if (field === undefined) {
      count += named.length;
      texts.push(...namedStretches(search, operands, words, named));
    } else for (const index of named) strays.add(words[index]?.text as string);
    if (!isExplicit(first) && (spaced(first) || spaced((run[run.length - 1] as number) + 1))) {
      open = true;
    }
    const runWords = run.map((index) => words[index] as Word);
    items.push({ ...joinOf(operands[first]), index: first, words: runWords });
  }

  const live = operands.filter((_, i) => !isInert(i));
  const kept = dropDangling(items, isExplicit);
  /**
   * With every named word ignored and everything else counted as it looks, the
   * sentence on those words says it all.
   */
  const onlyLooseIgnored =
    !mixesOperators(kept) &&
    occurs.includes('must') &&
    occurs.every(
      (occur, i) => isInert(i) || (occur === 'should') === (field === undefined && isNamed(i)),
    );
  const mixed = mixesOperators(live) && !onlyLooseIgnored;
  if (count === 0 && strays.size === 0 && split.length === 0 && !mixed) return;
  const storesAnd = field !== undefined && caseSensitiveField(endpoint, field)?.storesAnd === true;
  return {
    group,
    items: kept,
    loose: { count, texts },
    mixed,
    occurs,
    open,
    split,
    splitByOperator,
    storesAnd,
    strays: [...strays],
    words,
  };
}

const joinOf = (operand: Operand | undefined): Joined => ({
  connector: operand?.connector,
  modifier: operand?.modifier,
});

/** The named words as written, consecutive ones as one stretch. */
function namedStretches(
  search: string,
  operands: readonly Operand[],
  words: readonly (Word | undefined)[],
  named: readonly number[],
): string[] {
  const stretches: { end: number; last: number; start: number }[] = [];
  for (const index of named) {
    const { start, end } = (operands[index] as Operand).span;
    const stretch = stretches[stretches.length - 1];
    const between = stretch ? words.slice(stretch.last + 1, index) : [];
    // Punctuation between two words is part of the stretch; a quoted value is not.
    if (stretch && between.every((word) => word && !word.quoted)) {
      stretch.end = end;
      stretch.last = index;
    } else stretches.push({ start, end, last: index });
  }
  return stretches.map(({ start, end }) => search.slice(start, end));
}

/**
 * Leave out a run of nothing but operator words (`a:1 and`): with nothing to
 * join, no form of it says anything. Its connector passes to the item after it.
 */
function dropDangling(items: readonly Item[], isExplicit: (index: number) => boolean): Item[] {
  const kept: Item[] = [];
  let connector: Joined['connector'];
  for (const item of items) {
    const dangling =
      item.words?.every(({ operator }) => operator !== undefined) && !isExplicit(item.index);
    if (dangling) {
      connector ??= kept.length > 0 ? item.connector : undefined;
      continue;
    }
    kept.push(connector && !item.connector ? { ...item, connector } : item);
    connector = undefined;
  }
  return kept.length > 0 ? kept : [...items];
}

/* --- the sentences --- */

const be = (items: readonly string[]) => (items.length === 1 ? 'is' : 'are');
const allOf = (items: readonly string[]) => (items.length === 2 ? 'both' : 'all');

/** `a or b`, or `a, b, or c`. */
const alternatives = (items: readonly string[]) =>
  items.length <= 2
    ? items.join(' or ')
    : `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;

/** What a search does with words that have no field. */
function looseSentence({ group, loose, mixed, occurs }: Reading): string {
  const one = loose.count === 1;
  const them = one ? 'it' : 'them';
  const optional = occurs.filter((occur) => occur === 'should').length;
  let effect = '';
  if (!mixed && occurs.includes('must')) effect = ` and ignores ${them} here`;
  else if (!mixed && optional > 1) {
    effect =
      group.depth === 0 && !occurs.includes('must_not')
        ? ` and matches any record holding ${one ? 'it' : 'one'}`
        : ` as ${one ? 'an alternative' : 'alternatives'}`;
  }
  return `${listed(loose.texts.map(codeLiteral))} ${one ? 'has' : 'have'} no field, so the search looks for ${them} in every field${effect}.`;
}

function straySentence({ group, strays }: Reading): string {
  const one = strays.length === 1;
  return `${listed(strays.map(codeLiteral))} ${one ? 'is searched as a word' : 'are searched as words'} in ${codeLiteral(group.field as string)}, not read as ${one ? 'an operator' : 'operators'}.`;
}

function splitSentence({ group, split, splitByOperator }: Reading): string {
  return `The search splits ${listed(split.map(codeLiteral))} into separate values${splitByOperator ? ' beside an operator' : ''} in ${codeLiteral(group.field as string)}.`;
}

/** Which operands of a mixed group count, as {@link occursOf} reads them. */
function mixedSentence(search: string, { group, occurs }: Reading): string {
  const named = (occur: Occur) =>
    group.operands
      .filter((_, i) => occurs[i] === occur)
      .map((operand) => codeLiteral(shortText(search, operand)));
  const required = named('must');
  const excluded = named('must_not');
  const optional = named('should');
  const exclusion = excluded.length > 0 ? [`${listed(excluded)} ${be(excluded)} excluded`] : [];
  const lead = 'AND and OR have no precedence: here ';
  const join = (clauses: readonly string[]) =>
    clauses.length === 1
      ? clauses[0]
      : `${clauses.slice(0, -1).join(', ')}, and ${clauses[clauses.length - 1]}`;

  if (required.length > 0 && optional.length > 0) {
    return `${lead}${join([`${listed(required)} ${be(required)} required`, ...exclusion, `${listed(optional)} ${be(optional)} ignored`])}.`;
  }
  // Nothing is ignored, so an alternative counts as one more condition.
  const or = group.operands.some(({ connector }) => connector === 'or') ? 'OR' : 'a space';
  if (required.length > 0) {
    const requirement = `${listed(required)} ${be(required)}${excluded.length > 0 ? '' : ` ${allOf(required)}`} required`;
    return `${lead}${join([requirement, ...exclusion])}, so ${or} acts as AND.`;
  }
  if (optional.length === 0) {
    return `${lead}${listed(excluded)} are ${allOf(excluded)} excluded, so ${or} acts as AND.`;
  }
  if (optional.length === 1) {
    return `${lead}${join([`${optional[0]} is required`, ...exclusion])}, so ${or} acts as AND.`;
  }
  return `${lead}${join([`at least one of ${listed(optional)} is required`, ...exclusion])}, so ${or} acts as AND beside ${excluded.length === 1 ? 'it' : 'them'}.`;
}

/* --- the suggested forms --- */

/** A boolean expression over query text, rendered with every grouping written out. */
type Expression =
  | { readonly kind: 'text'; readonly text: Fragments }
  | { readonly kind: 'not'; readonly of: Expression }
  | { readonly kind: 'and' | 'or'; readonly of: readonly Expression[] };

const text = (fragments: Fragments): Expression => ({ kind: 'text', text: fragments });

function combine(kind: 'and' | 'or', of: readonly Expression[]): Expression {
  const flat = of.flatMap((part) => (part.kind === kind ? part.of : [part]));
  return flat.length === 1 ? (flat[0] as Expression) : { kind, of: flat };
}

function render(expression: Expression): Fragments {
  if (expression.kind === 'text') return expression.text;
  if (expression.kind === 'not') {
    const { of } = expression;
    return ['NOT ', of.kind === 'text' ? of.text : ['(', render(of), ')']];
  }
  const { kind, of } = expression;
  return of.map((part, i) => {
    // An excluded alternative needs its own group: openFDA excludes it from the whole match otherwise.
    const enclosed = part.kind === 'text' || (kind === 'and' && part.kind === 'not');
    const written = enclosed ? render(part) : ['(', render(part), ')'];
    return i === 0 ? written : [kind === 'and' ? ' AND ' : ' OR ', written];
  });
}

/** Operands joined by `joins[i]` before each but the first, the operator `inner` binding first. */
function grouped(
  operands: readonly Expression[],
  joins: readonly ('and' | 'or')[],
  inner: 'and' | 'or',
): Expression {
  const runs: Expression[][] = [];
  operands.forEach((operand, i) => {
    const run = runs[runs.length - 1];
    if (run && joins[i] === inner) run.push(operand);
    else runs.push([operand]);
  });
  return combine(
    inner === 'and' ? 'or' : 'and',
    runs.map((run) => combine(inner, run)),
  );
}

/** An unquoted word without the single quotes at its ends, which could pair up with others once it moves. */
const withoutSingleQuotes = (word: string) => word.replace(/^'+(?=.)|(?<=.)'+$/g, '');

const isWildcard = (word: Word) => !word.quoted && word.text.replace(/\\./gs, '').includes('*');

/**
 * Words as one value: a quoted phrase. Quotes would turn a wildcard to text, so
 * around one the phrases are joined by `AND`, or the words are one escaped term
 * where the field matches only its `whole` value, which no part of it does.
 */
function phraseOf(words: readonly Word[], whole: boolean): Expression {
  if (whole && words.length > 1 && words.some(isWildcard)) {
    return text(escapedTerm(words.map((word) => word.text)));
  }
  const parts: Word[][] = [];
  let open = false;
  for (const word of words) {
    const wildcard = isWildcard(word);
    if (open && !wildcard) parts[parts.length - 1]?.push(word);
    else parts.push([word]);
    open = !wildcard;
  }
  const phrases = parts.flatMap((part) => {
    const phrase = part.map((word) => word.text).join(' ');
    if (parts.length > 1 && !LETTER_OR_DIGIT.test(phrase)) return [];
    if (part.length > 1 || part[0]?.quoted || UPPERCASE_OPERATORS.has(phrase)) {
      return [text(`"${phrase}"`)];
    }
    return [text(withoutSingleQuotes(phrase))];
  });
  return combine('and', phrases);
}

/** Words with each `and`, `or`, and `not` between them read as an operator, `AND` binding first. */
function operatorsOf(
  words: readonly Word[],
  toValue: (words: readonly Word[]) => Expression,
): Expression {
  const values: { negated: boolean; words: Word[] }[] = [];
  const joins: ('and' | 'or')[] = [];
  let join: 'and' | 'or' = 'and';
  let negated = false;
  let open = false;
  for (const word of words) {
    if (word.operator) {
      open = false;
      negated = word.operator === 'not';
      if (word.operator !== 'not') join = word.operator;
    } else if (open) values[values.length - 1]?.words.push(word);
    else {
      values.push({ negated, words: [word] });
      joins.push(join);
      join = 'and';
      negated = false;
      open = true;
    }
  }
  // Punctuation alone is no operand: `Acme or &` is `Acme`.
  const searchable = values.map((value) =>
    value.words.some((word) => LETTER_OR_DIGIT.test(word.text)),
  );
  if (!searchable.includes(true)) return toValue(words);
  const operands = values.map((value): Expression => {
    const phrase = toValue(value.words);
    return value.negated ? { kind: 'not', of: phrase } : phrase;
  });
  return grouped(
    operands.filter((_, i) => searchable[i]),
    joins.filter((_, i) => searchable[i]),
    'and',
  );
}

/** One way to write the query: which operator binds first, and how a run's words read. */
interface Variant {
  /** Merge adjacent unquoted word items joined by `AND` into one value on a `storesAnd` field. */
  readonly andAsText?: true;
  /** The first form joins alternatives before `AND`, and reads a space beside a loose word as `AND`. */
  readonly first: boolean;
  /** Whether a value typed in mixed case stays so on a field that stores a few such values. */
  readonly keepMixed?: true;
  /** Whether operator words in a run are operators, not words of the value. */
  readonly operators: boolean;
}

/** The unquoted words an item in a field group stands for, or `undefined` when it is closed or explicit. */
function unquotedItemWords(reading: Reading, item: Item): readonly Word[] | undefined {
  if (clauseField(reading.group, item.index) !== undefined) return;
  if (item.words !== undefined) return item.words;
  const word = reading.words[item.index];
  return word && !word.quoted ? [word] : undefined;
}

/** Merge adjacent unquoted word items joined by `AND` on a `storesAnd` field. */
function mergeAndItems(reading: Reading): readonly Item[] {
  const merged: Item[] = [];
  let currentWords: Word[] | undefined;
  for (const item of reading.items) {
    const prev = merged[merged.length - 1];
    const nextWords =
      item.connector === 'and' && item.modifier === undefined
        ? unquotedItemWords(reading, item)
        : undefined;
    if (prev && nextWords) {
      const prevWords = currentWords ?? unquotedItemWords(reading, prev);
      if (prevWords) {
        if (!currentWords) {
          currentWords = [...prevWords];
          merged[merged.length - 1] = { ...prev, words: currentWords };
        }
        currentWords.push({ operator: 'and', quoted: false, text: 'AND' }, ...nextWords);
        continue;
      }
    }
    currentWords = undefined;
    merged.push(item);
  }
  return merged;
}

/** Whether a `storesAnd` reading splits an unquoted name at `AND`. */
function hasStoresAndSplit(reading: Reading): boolean {
  if (!reading.storesAnd) return false;
  return reading.items.some(
    (item, i) =>
      i > 0 &&
      item.connector === 'and' &&
      item.modifier === undefined &&
      unquotedItemWords(reading, reading.items[i - 1] as Item) !== undefined &&
      unquotedItemWords(reading, item) !== undefined,
  );
}

/** A group's content as a form writes it, and whether it is one quoted value that needs no parentheses. */
interface Written {
  readonly bare: boolean;
  readonly changed: boolean;
  readonly text: Fragments;
}

/**
 * The words of one value on `path` in its stored letter case. A value typed after
 * `field:` had only its first word sent in that case. One in a `field:( … )` group
 * had them all, and stays in mixed case as the single words beside it do.
 */
function inStoredCase(
  endpoint: string,
  path: string | undefined,
  words: readonly Word[],
  keepMixed: boolean,
): readonly Word[] {
  if (path === undefined) return words;
  const texts = words.map((word) => word.text);
  const stored = wordsAsStored(endpoint, path, texts, keepMixed);
  return words.map((word, i) => ({ ...word, text: stored[i] as string }));
}

/** A group with a reading, rewritten as `variant` has it. */
function writeItems(
  endpoint: string,
  reading: Reading,
  variant: Variant,
  operandText: (index: number) => Fragments,
): Omit<Written, 'changed'> {
  const { group, open } = reading;
  const items = variant.andAsText && reading.storesAnd ? mergeAndItems(reading) : reading.items;
  const expressions = items.map(({ index, modifier, words }): Expression => {
    const field = clauseField(group, index);
    const written = operandText(index);
    let expression = text(
      typeof written === 'string' && field === undefined ? withoutSingleQuotes(written) : written,
    );
    if (words) {
      const path = field ?? group.field;
      const whole = path !== undefined && isWholeValue(endpoint, path);
      const keepMixed = variant.keepMixed ?? field === undefined;
      const toValue = (value: readonly Word[]) =>
        phraseOf(inStoredCase(endpoint, path, value, keepMixed), whole);
      expression = variant.operators ? operatorsOf(words, toValue) : toValue(words);
      if (field !== undefined) {
        const value = render(expression);
        const enclosed = expression.kind === 'text' ? value : ['(', value, ')'];
        expression = text([field, ':', enclosed]);
      }
    }
    return modifier === 'prohibited' ? { kind: 'not', of: expression } : expression;
  });

  const mixes = mixesOperators(items);
  if (mixes || open) {
    // A space is an alternative unless a modifier follows. Beside a loose word it may stand for AND.
    const joins = items.map(({ connector, modifier }): 'and' | 'or' => {
      if (connector) return connector;
      return modifier !== undefined || (!mixes && variant.first) ? 'and' : 'or';
    });
    const written = grouped(expressions, joins, mixes && !variant.first ? 'and' : 'or');
    return { bare: false, text: render(written) };
  }

  const [only] = expressions;
  if (expressions.length === 1 && only) {
    const written = render(only);
    return { bare: typeof written === 'string' && written.startsWith('"'), text: written };
  }
  return {
    bare: false,
    text: expressions.map((expression, i) => {
      const { connector, modifier } = items[i] as Item;
      const joiner = connector ? ` ${connector.toUpperCase()} ` : ' ';
      // A run read as operators is one operand here, so it needs its own group.
      const enclosed = expression.kind !== 'text' && modifier !== 'prohibited';
      const written = render(expression);
      return [
        i === 0 ? '' : joiner,
        modifier === 'required' ? '+' : '',
        enclosed ? ['(', written, ')'] : written,
      ];
    }),
  };
}

/**
 * The whole query with every group in `readings` written one way. Groups fold
 * bottom-up without recursion, and their text is joined once, so a deeply nested
 * query costs what a flat one does.
 */
function writeForm(
  endpoint: string,
  search: string,
  root: GroupNode,
  readings: ReadonlyMap<GroupNode, Reading>,
  variant: Variant,
): string {
  const { text: form } = foldGroups<undefined, Written>(root, undefined, {
    enter: () => undefined,
    leaf: ({ span }) => ({
      bare: false,
      changed: false,
      text: search.slice(span.start, span.end),
    }),
    exit: (group, _context, results) => {
      const operandText = (index: number): Fragments => {
        const { node, span } = group.operands[index] as Operand;
        const written = results[index] as Written;
        if (node.kind !== 'group') return written.text;
        const opener = search.slice(span.start, node.content.start);
        return written.bare
          ? [opener.slice(0, -1), written.text]
          : [opener, written.text, search.slice(node.content.end, span.end)];
      };
      const reading = readings.get(group);
      if (reading) return { ...writeItems(endpoint, reading, variant, operandText), changed: true };
      const { content } = group;
      if (!results.some(({ changed }) => changed)) {
        return { bare: false, changed: false, text: search.slice(content.start, content.end) };
      }
      let copiedTo = content.start;
      const pieces = group.operands.map(({ span }, index) => {
        const gap = search.slice(copiedTo, span.start);
        copiedTo = span.end;
        return [gap, operandText(index)];
      });
      return {
        bare: false,
        changed: true,
        text: [pieces, search.slice(copiedTo, content.end)],
      };
    },
  });
  return joinFragments(form);
}

/* --- the notice --- */

/**
 * The notice on how openFDA reads `search` where that differs from how it looks,
 * or `undefined`: words with no field, which it searches in every one; operator
 * words left as words in a field group; and groups that mix `AND` and `OR`
 * ({@link mixesOperators}). It explains each such group, outermost first, then
 * writes the whole query the ways it was likely meant. A form sent back raises
 * no notice. The query itself goes out as written, since either form, or
 * neither, can be the one meant.
 *
 * Pass the query as sent, with its parse.
 */
export function searchReadingNotice(
  endpoint: string,
  search: string,
  { groups, root }: ParsedSearch,
): string | undefined {
  const readings = groups.flatMap((group) => readGroup(endpoint, search, group) ?? []);
  const signs = new Set<string>();
  if (search.includes('- ') || search.includes('+ ')) {
    for (const { operands } of groups) {
      for (const i of operands.keys()) {
        const sign = spacedSign(search, operands, i);
        if (sign) signs.add(sign);
      }
    }
  }
  const advice = [...signs].map((sign) =>
    sign === 'stacked'
      ? 'The search combines modifiers. Use one modifier per clause, such as `-field:value` to exclude it or `+field:value` to require it.'
      : `A space after ${codeLiteral(sign)} leaves it as text. To ${sign === '-' ? 'exclude' : 'require'} the next word, attach the sign to it.`,
  );
  if (readings.length === 0) return advice.length ? advice.join(' ') : undefined;
  const byGroup = new Map(readings.map((reading) => [reading.group, reading]));
  const sentences = readings
    .toSorted((a, b) => a.group.depth - b.group.depth)
    .flatMap((reading) => [
      ...(reading.loose.count > 0 ? [looseSentence(reading)] : []),
      ...(reading.strays.length > 0 ? [straySentence(reading)] : []),
      ...(reading.split.length > 0 ? [splitSentence(reading)] : []),
      ...(reading.mixed ? [mixedSentence(search, reading)] : []),
    ]);

  const holdsOperatorWord = readings.some(({ items }) =>
    items.some(({ words }) => words?.some(({ operator }) => operator !== undefined)),
  );
  const storesAndSplit = readings.some(hasStoresAndSplit);
  const variants: Variant[] = [
    { first: true, operators: false },
    { first: false, operators: false },
    { first: true, keepMixed: true, operators: false },
    ...(holdsOperatorWord ? [{ first: true, operators: true }] : []),
    ...(storesAndSplit
      ? [
          { andAsText: true as const, first: true, operators: false },
          { andAsText: true as const, first: false, operators: false },
        ]
      : []),
  ];
  const forms = new Set(
    variants.map((variant) => writeForm(endpoint, search, root, byGroup, variant)),
  );
  forms.delete(search);
  if (forms.size > 0) {
    const splitOnly = readings.every(
      (reading) =>
        reading.split.length > 0 &&
        reading.loose.count === 0 &&
        reading.strays.length === 0 &&
        !reading.mixed,
    );
    const splitCount = splitOnly
      ? readings.reduce((sum, reading) => sum + reading.split.length, 0)
      : 0;
    const lead = splitOnly
      ? splitCount === 1
        ? 'For one value, write'
        : 'To keep each as one value, write'
      : 'Write';
    sentences.push(`${lead} ${alternatives([...forms].map(codeLiteral))}.`);
  }
  return [...advice, ...sentences].join(' ');
}
