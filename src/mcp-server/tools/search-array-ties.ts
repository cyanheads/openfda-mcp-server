/**
 * @fileoverview The AND-ed clauses of a search that openFDA can satisfy from
 * different elements of one array of objects, since it tests each clause against
 * the whole record: which ones they are, and the notice that names them with the
 * staged route to a per-element answer.
 * @module mcp-server/tools/search-array-ties
 */

import type { Comparison } from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral, listed } from '@/mcp-server/tools/format-utils.js';
import { tieFilter, within } from '@/mcp-server/tools/search-array-filter.js';
import {
  type ClauseNode,
  foldGroups,
  type GroupNode,
  joinValueWords,
  type Occur,
  type Operand,
  occursOf,
  parseSearch,
  type QueryNode,
  shortText,
} from '@/mcp-server/tools/search-clauses.js';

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

/** Groups and clauses under `root` whose ancestor ignores them: an optional operand beside a required one. */
function ignoredNodes(root: GroupNode): ReadonlySet<QueryNode> {
  const ignored = new Set<QueryNode>();
  const pending: { inert: boolean; node: GroupNode }[] = [{ inert: false, node: root }];
  while (pending.length > 0) {
    const { inert, node } = pending.pop() as { inert: boolean; node: GroupNode };
    const occurs = occursOf(node.operands);
    const required = occurs.includes('must');
    node.operands.forEach((operand, index) => {
      const childInert = inert || (required && occurs[index] === 'should');
      if (childInert && operand.node.kind !== 'bare') ignored.add(operand.node);
      if (operand.node.kind === 'group') {
        pending.push({ inert: childInert, node: operand.node });
      }
    });
  }
  return ignored;
}

/**
 * Every conjoined pair of clauses on different fields under one listed array,
 * at most one per array per group. A pair counts at its lowest common group
 * when both sides are operands that group holds on every match
 * ({@link heldOnEveryMatch}) and both clauses are positive within it, so as
 * many negations stand over them as over the group. Optional operands that
 * openFDA ignores beside a required one (`c` in `a AND b OR c`), and any group
 * under them, neither pair inside themselves nor propagate clauses upward.
 * openFDA reads a prohibited clause, and `_missing_`, against every entry of
 * the record at once, so the entry meeting a positive clause meets those too
 * and nothing can split. An excluded group's pair splits as well: different
 * entries that meet it drop the record. The cross-operand check at each group
 * compares bounded summaries ({@link Summary}), so the walk is linear in the
 * number of clauses times the number of array paths.
 */
function findTies(
  root: GroupNode,
  arrayPaths: readonly string[],
  ignored: ReadonlySet<QueryNode>,
): Tie[] {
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
      if (ignored.has(group)) return new Map();
      const occurs = occursOf(group.operands);
      const required = occurs.includes('must');
      const held = heldOnEveryMatch(occurs);
      const seen: Summary = new Map();
      const total: Summary = new Map();
      const fired = new Set<string>();
      results.forEach((summary, index) => {
        if (required && occurs[index] === 'should') return;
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
function unmetClauses(root: GroupNode, tied: GroupNode): ReadonlySet<QueryNode> {
  const unmet = new Set<QueryNode>();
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
 * An operand as a clause that stands alone: its `NOT`, the field it takes from a
 * `field:( … )` group, and the parentheses that make several words one value.
 */
function standaloneText(search: string, operand: Operand): string {
  const { modifier, node, span } = operand;
  const inherits =
    node.kind === 'clause' ? !node.explicit : node.kind === 'group' && search[span.start] === '(';
  const field = inherits && node.kind !== 'bare' && node.field ? `${node.field}:` : '';
  const text = shortText(search, operand);
  const isRun =
    node.kind === 'clause' &&
    !node.explicit &&
    node.value.kind === 'term' &&
    !node.value.quoted &&
    /(?<!\\)\s/.test(text);
  return `${modifier === 'prohibited' ? 'NOT ' : ''}${field}${isRun ? `(${text})` : text}`;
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

/** The comparison on an endpoint with no catalog at hand. */
const widestComparison = (expression: string): Comparison =>
  expression.endsWith('.exact') ? 'value' : 'words';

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
  comparison: (path: string) => Comparison = widestComparison,
): ConjoinedArrayClauses[] {
  const splittable = arrayPaths.filter((path) => !singleEntryArrays.includes(path));
  const root = joinValueWords(search, parseSearch(search).root, (field) => {
    const compared = comparison(field);
    if (compared !== 'value' && compared !== 'whole') return 'none';
    // Only on an FDA data file does the bare field compare by `row`.
    return comparison(field.replace(/\.exact$/, '')) === 'row' ? 'every' : 'literal';
  });
  const ignored = ignoredNodes(root);
  const ties = findTies(root, splittable, ignored);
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
      const unmet = unmetClauses(excluded ? group : root, group);
      const idle =
        unmet.size === 0
          ? ignored
          : ignored.size === 0
            ? unmet
            : new Set<QueryNode>([...unmet, ...ignored]);
      const { fields, filter, unstated } = tieFilter(
        search,
        group,
        idle,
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
  comparison: (path: string) => Comparison = widestComparison,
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
        return `Each clause is tested against the whole record, so the excluded group on ${names} can also drop records where different ${codeLiteral(array)} entries meet them. To drop only records where one entry meets them together, leave that group out of search, ${stage} and compare ${entries} in openfda_dataframe_query.`;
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
      return `Each clause is tested against the whole record, so the clauses on ${names} can be met by different ${codeLiteral(array)} entries. For one entry meeting them together, ${next}.${omission}`;
    })
    .join(' ');
}
