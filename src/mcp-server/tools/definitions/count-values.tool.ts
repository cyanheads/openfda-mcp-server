/**
 * @fileoverview MCP tool for openFDA count/aggregation queries. Tallies unique
 * values for any field across any endpoint, returning ranked term-count pairs.
 * @module mcp-server/tools/definitions/count-values.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  comparisonOf,
  ENDPOINT_SEARCH_ROUTES,
  isCatalogedNonDateField,
  OBJECT_ARRAY_PATHS,
  perRecordIdGuidance,
  SINGLE_ENTRY_ARRAYS,
} from '@/mcp-server/tools/field-catalog.js';
import { codeLiteral, escapeTableCell, singleLine } from '@/mcp-server/tools/format-utils.js';
import {
  blankAsUnset,
  blankSearchNotice,
  CONJOINED_ARRAY_NOTICE_TOPIC,
  hasBlankSearch,
  nonBlankString,
  PAGE_SIZES,
  pageLimit,
  pageSizeNotice,
  queryTooLongError,
  rateLimitedError,
  resolvePageSize,
  upstreamError,
} from '@/mcp-server/tools/schema-utils.js';
import { arrayTieNotice } from '@/mcp-server/tools/search-clauses.js';
import { uncatalogedSlashDateHint } from '@/mcp-server/tools/search-dates.js';
import {
  malformedSearchError,
  optionalSearchInput,
  phrasePlusHint,
  prepareSearch,
  SEARCH_SYNTAX_NOTE,
} from '@/mcp-server/tools/search-expression.js';
import { letterCaseHint } from '@/mcp-server/tools/search-letter-case.js';
import { getOpenFdaService } from '@/services/openfda/openfda-service.js';

/** The openFDA endpoints this tool counts: the field catalog's endpoints, one for one. */
const ENDPOINTS = [
  'drug/event',
  'drug/label',
  'drug/enforcement',
  'drug/ndc',
  'drug/drugsfda',
  'drug/orangebook',
  'drug/shortages',
  'food/event',
  'food/enforcement',
  'cosmetic/event',
  'device/event',
  'device/510k',
  'device/pma',
  'device/recall',
  'device/enforcement',
  'device/classification',
  'device/registrationlisting',
  'device/udi',
  'device/covid19serology',
  'animalandveterinary/event',
  'tobacco/problem',
  'other/substance',
  'other/nsde',
  'transparency/crl',
] as const;

/** Period rollup intervals supported on date fields. */
const INTERVALS = ['month', 'quarter', 'year'] as const;
type CountInterval = (typeof INTERVALS)[number];

/** Calendar months in one period of each interval. */
const MONTHS_PER_PERIOD = { month: 1, quarter: 3, year: 12 } as const satisfies Record<
  CountInterval,
  number
>;

/** Calendar `YYYYMMDD` date as openFDA returns it in date-count `{ time, count }` buckets. */
const YYYYMMDD = /^(\d{4})(\d{2})(\d{2})$/;

/** ISO `YYYY-MM-DD` date as openFDA returns it in `meta.last_updated`. */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * The ordinal of the period a `YYYYMMDD` date falls in — consecutive periods
 * have consecutive ordinals — or `undefined` when the string is not a valid
 * calendar date.
 */
function periodOrdinal(time: string, interval: CountInterval): number | undefined {
  const [, yearStr, monthStr, dayStr] = YYYYMMDD.exec(time) ?? [];
  if (!yearStr || !monthStr || !dayStr) return undefined;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return undefined;
  }
  return Math.floor((year * 12 + month - 1) / MONTHS_PER_PERIOD[interval]);
}

/** The four-digit year and 1-based month a period ordinal starts in. */
function periodStart(ordinal: number, interval: CountInterval): { year: string; month: number } {
  const firstMonth = ordinal * MONTHS_PER_PERIOD[interval];
  return {
    year: String(Math.floor(firstMonth / 12)).padStart(4, '0'),
    month: (firstMonth % 12) + 1,
  };
}

/** Last calendar day (`YYYYMMDD`) of a period ordinal. */
function periodEndYmd(ordinal: number, interval: CountInterval): string {
  const next = periodStart(ordinal + 1, interval);
  const lastDay = new Date(Date.UTC(Number(next.year), next.month - 1, 0));
  return [
    String(lastDay.getUTCFullYear()).padStart(4, '0'),
    String(lastDay.getUTCMonth() + 1).padStart(2, '0'),
    String(lastDay.getUTCDate()).padStart(2, '0'),
  ].join('');
}

/**
 * Notice when a returned interval period contains the dataset's `lastUpdated`
 * date (or UTC today when `lastUpdated` is unknown) and ends after it, so its
 * tally is partial. Silent for periods ending on or before that date and for
 * future-dated periods beyond it.
 *
 * It names the newest of `days`, the `YYYYMMDD` dates this call counted, that
 * falls in the period on or before that date: an endpoint's records can stop
 * months before its update. A period with no such day — empty, or holding only
 * future-dated records — has no date to name, so the notice gives the update.
 */
function partialPeriodNotice(
  windowFirst: number,
  windowLast: number,
  days: readonly string[],
  interval: CountInterval,
  lastUpdated: string,
  todayIso: string,
): string | undefined {
  const isoMatch = ISO_DATE.exec(lastUpdated);
  const lastUpdatedYmd = isoMatch ? `${isoMatch[1]}${isoMatch[2]}${isoMatch[3]}` : undefined;
  const validLastUpdated =
    lastUpdatedYmd !== undefined && periodOrdinal(lastUpdatedYmd, interval) !== undefined;
  const asOfYmd = validLastUpdated ? lastUpdatedYmd : todayIso.replaceAll('-', '');
  const asOfPeriod = periodOrdinal(asOfYmd, interval);
  if (asOfPeriod === undefined || asOfPeriod < windowFirst || asOfPeriod > windowLast) return;
  if (asOfYmd >= periodEndYmd(asOfPeriod, interval)) return;
  const period = periodTerm(asOfPeriod, interval);
  let newest = '';
  for (const day of days) if (day <= asOfYmd && day > newest) newest = day;
  if (periodOrdinal(newest, interval) === asOfPeriod) {
    const updated = validLastUpdated
      ? `dataset updated ${lastUpdated}`
      : 'dataset update date unknown';
    return `The newest ${period} record counted is dated ${newest.replace(YYYYMMDD, '$1-$2-$3')} (${updated}), so its count is partial.`;
  }
  const through = validLastUpdated
    ? `the ${lastUpdated} update`
    : `${todayIso} (dataset update date unknown)`;
  return `${period} holds records only through ${through}, so its count is partial.`;
}

/** The term naming a period ordinal: `YYYY`, `YYYYQ1`–`YYYYQ4`, or `YYYY-MM`. */
function periodTerm(ordinal: number, interval: CountInterval): string {
  const { year, month } = periodStart(ordinal, interval);
  switch (interval) {
    case 'year':
      return year;
    case 'quarter':
      return `${year}Q${(month + 2) / 3}`;
    case 'month':
      return `${year}-${String(month).padStart(2, '0')}`;
  }
}

/**
 * The count term list's cap, which is openFDA's own count maximum: openFDA
 * rejects a count `limit` above it with HTTP 400, so the one-term look-ahead has
 * no room at it.
 */
const OPENFDA_MAX_COUNT_TERMS = PAGE_SIZES.count.cap;

/**
 * One openFDA count row. A field value arrives as `{ term, count }` (a number on
 * numeric fields); a date field arrives as `{ time, count }`, one bucket per
 * distinct `YYYYMMDD` date. Keyed on the row rather than the field catalog,
 * which does not type every date field openFDA buckets.
 */
const CountRowSchema = z.union([
  z.object({ term: z.union([z.string(), z.number(), z.boolean()]), count: z.number() }),
  z.object({ time: z.string(), count: z.number() }),
]);

type CountTerm = { term: string; count: number };

/** Count descending, then term ascending — chronological for `YYYYMMDD` dates. */
const byCountThenTerm = (a: CountTerm, b: CountTerm) =>
  b.count - a.count || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0);

export const countValuesTool = tool('openfda_count_values', {
  description:
    'Aggregate and tally unique values for any field across any openFDA endpoint. Returns ranked term-count pairs sorted by count descending; a date field tallies YYYYMMDD dates ranked the same way, or chronologically by period when interval is set. Pair with openfda_search_adverse_events, openfda_search_drug_approvals, openfda_search_device_clearances, openfda_search_recalls, openfda_get_drug_label, or openfda_lookup_ndc when sample records help interpret the aggregates.',
  annotations: { readOnlyHint: true },
  inputAliases: { field: 'count' },

  input: z.object({
    endpoint: z
      .enum(ENDPOINTS)
      .describe('Full openFDA endpoint path (e.g. "drug/event", "device/classification")'),
    count: nonBlankString().describe(
      'Field to count. For cataloged fields (openfda_describe_fields), bare or .exact both work — the server applies the verified countAs form (null = not countable). Otherwise: append .exact for free-text fields, count keyword identifiers bare, and count date fields bare (one YYYYMMDD term per day).',
    ),
    search: optionalSearchInput('openfda_count_values').describe(
      `Filter query to scope the count (e.g. patient.drug.medicinalproduct:"metformin"). Omit to count across every record in the endpoint. ${SEARCH_SYNTAX_NOTE}`,
    ),
    interval: blankAsUnset(z.enum(INTERVALS).optional(), {
      field: 'interval',
      tool: 'openfda_count_values',
    }).describe(
      'Date-field rollup: sum daily buckets by month (YYYY-MM), quarter (YYYYQ1-YYYYQ4), or year (YYYY), ascending from the first period with records to the last, an empty one as 0 (keeps newest limit periods; flags a partial period with the newest date counted in it).',
    ),
    limit: pageLimit(
      'count',
      `Number of top terms to return. truncated reports whether more distinct terms exist beyond it, except at ${OPENFDA_MAX_COUNT_TERMS} — openFDA's own count maximum — where openFDA offers no way to tell. A date field is the exception: openFDA sends every date, so the tool ranks them all and truncated is exact at any limit; scope search to at most limit dates to list each one.`,
    ),
  }),

  output: z.object({
    meta: z
      .object({
        lastUpdated: z.string().describe('Dataset last updated date'),
      })
      .describe('Response metadata'),
    results: z
      .array(
        z
          .object({
            term: z
              .string()
              .describe('Field value; on a date field, YYYYMMDD or the rolled-up interval period'),
            count: z.number().describe('Number of occurrences'),
          })
          .describe('A single term-count pair'),
      )
      .describe(
        'Term-count pairs sorted by count descending, or ascending by period with interval',
      ),
    interval: z
      .enum(INTERVALS)
      .optional()
      .describe('Period rollup applied when interval was requested; omitted otherwise.'),
  }),

  enrichment: {
    termCount: z.number().describe('Number of distinct terms returned'),
    effectiveQuery: z
      .string()
      .optional()
      .describe('Search filter applied to the count, as submitted to openFDA'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when at least one more distinct term exists beyond the limit. Absent when the list is complete, and at the 1000-term maximum, where openFDA cannot show whether more exist (notice says so). Exact at any limit on a date field, where every date arrives.',
      ),
    shown: z.number().optional().describe('Number of terms returned in this response.'),
    cap: z.number().optional().describe('The limit applied to the term list.'),
    truncationCeiling: z
      .number()
      .optional()
      .describe(
        'Count of the lowest-ranked term returned — omitted terms fall at or below it (absent on interval rollups).',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance for this tally: why it is empty and how to widen it, how to reach terms past limit, the ${OPENFDA_MAX_COUNT_TERMS}-term maximum, count rows left out, limit clamp, per-record ID route, ${CONJOINED_ARRAY_NOTICE_TOPIC}. Absent when nothing needs saying.`,
      ),
  },

  errors: [
    rateLimitedError,
    upstreamError,
    queryTooLongError,
    malformedSearchError,
    {
      reason: 'query_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The search or count query was rejected by openFDA (malformed field name, invalid syntax).',
      recovery:
        'Verify field names using the openFDA field reference and correct boolean operators (AND/OR, quoted phrases).',
      thrownBy: 'service',
    },
    {
      reason: 'not_aggregatable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'openFDA cannot aggregate the field: it has no countable form, or an uncataloged field was passed in the wrong form.',
      recovery:
        'For cataloged fields, bare and .exact both work; pick another field when countAs is null in openfda_describe_fields. For uncataloged fields, add .exact on analyzed text or drop .exact on keyword identifiers.',
      thrownBy: 'service',
    },
    {
      reason: 'interval_requires_date_field',
      code: JsonRpcErrorCode.ValidationError,
      when: 'interval was requested on a field that does not return date buckets.',
      recovery:
        'Omit interval to count non-date fields, or pass a date field (openfda_describe_fields marks date fields).',
    },
  ],

  async handler(input, ctx) {
    const { search, searchNotice } = prepareSearch(input.endpoint, input.search, ctx);
    if (input.interval !== undefined && isCatalogedNonDateField(input.endpoint, input.count)) {
      throw ctx.fail(
        'interval_requires_date_field',
        `interval "${input.interval}" requires a date field, but "${input.count}" on ${input.endpoint} does not return date buckets.`,
      );
    }
    const size = resolvePageSize(input.limit, 'count', ctx);
    const limit = size.limit;

    /**
     * openFDA count responses carry no distinct-term total, so one term past the
     * limit is the only completeness signal: it arrives only when more exist. At
     * the count maximum there is no room for it, and completeness is unknowable.
     * Date buckets are the exception: openFDA ignores `limit` on them and sends
     * every bucket in ascending date order, so they are ranked or rolled up here
     * and the cut is exact.
     */
    const svc = getOpenFdaService();
    const response = await svc.query(
      input.endpoint,
      {
        search,
        count: input.count,
        limit: Math.min(limit + 1, OPENFDA_MAX_COUNT_TERMS),
      },
      ctx,
    );

    const effectiveCount = response.rewrittenCount?.to ?? input.count;
    const countRewriteNote = response.rewrittenCount
      ? `Counted "${response.rewrittenCount.to}": openFDA aggregates this field only in that form.`
      : undefined;

    ctx.log.info('Count query completed', {
      endpoint: input.endpoint,
      count: effectiveCount,
      terms: response.results.length,
      ...(input.interval !== undefined ? { interval: input.interval } : {}),
    });

    const rows = response.results.map((row) => CountRowSchema.safeParse(row).data);
    const dated = rows.some((row) => row !== undefined && 'time' in row);
    const interval = input.interval;

    /** Distinct terms counted; on an interval rollup, calendar periods. */
    let counted: number;
    let results: CountTerm[];
    let moreExist: boolean;
    let unreadable: number;
    /** Explain a future window and offer a usable upper bound when possible. */
    let futureNote: string | undefined;
    /** Flag a returned period that holds meta.lastUpdated (or today if unknown) and ends after it. */
    let partialNote: string | undefined;

    if (interval !== undefined) {
      if (!dated && rows.some((row) => row !== undefined && 'term' in row)) {
        throw ctx.fail(
          'interval_requires_date_field',
          `interval "${interval}" requires a date field, but "${input.count}" on ${input.endpoint} does not return date buckets.`,
        );
      }

      const totals = new Map<number, number>();
      const now = new Date();
      const todayIso = now.toISOString().slice(0, 10);
      const today = todayIso.replaceAll('-', '');
      /** Every readable date openFDA sent, one per non-empty day. */
      const days: string[] = [];
      let hasDayThroughToday = false;
      let first = Number.POSITIVE_INFINITY;
      let last = Number.NEGATIVE_INFINITY;
      for (const row of rows) {
        if (row === undefined || !('time' in row)) continue;
        const period = periodOrdinal(row.time, interval);
        if (period === undefined) continue;
        // A day in the current period can still be in the future.
        hasDayThroughToday ||= row.time <= today;
        days.push(row.time);
        totals.set(period, (totals.get(period) ?? 0) + row.count);
        first = Math.min(first, period);
        last = Math.max(last, period);
      }
      /**
       * Every period from the first to the last with records, an empty one as 0:
       * openFDA sends every non-empty day of a date count, so a period it sent no
       * day for had no records. None is added beyond either end, which only the
       * caller's search could bound. Only the kept window is built.
       */
      counted = days.length > 0 ? last - first + 1 : 0;
      moreExist = counted > limit;
      const kept = Math.min(counted, limit);
      const windowFirst = last - kept + 1;
      results = Array.from({ length: kept }, (_, i) => {
        const period = windowFirst + i;
        return { term: periodTerm(period, interval), count: totals.get(period) ?? 0 };
      });
      unreadable = rows.length - days.length;
      if (kept > 0) {
        partialNote = partialPeriodNotice(
          windowFirst,
          last,
          days,
          interval,
          response.meta.lastUpdated,
          todayIso,
        );
      }
      /**
       * The window ends at the newest period with records, so one record dated in
       * the future (`drug/event` `receiptdate` holds stray values centuries ahead)
       * fills it with empty periods past the real series. The recipe is the whole
       * search to send back, the caller's own clauses grouped before the bound.
       */
      const current = Math.floor(
        (now.getUTCFullYear() * 12 + now.getUTCMonth()) / MONTHS_PER_PERIOD[interval],
      );
      if (moreExist && last > current) {
        const windowEnd = `The newest period with records, ${periodTerm(last, interval)}, is after today, so the window ends there.`;
        if (hasDayThroughToday) {
          const start = periodStart(first, interval);
          const bound = `${effectiveCount}:[${start.year}${String(start.month).padStart(2, '0')}01 TO ${today}]`;
          const bounded = search ? `(${search}) AND ${bound}` : bound;
          futureNote = `${windowEnd} To end it at today, search ${codeLiteral(bounded)}.`;
        } else {
          futureNote = `${windowEnd} All readable dates are in the future.`;
        }
      }
    } else {
      const considered = dated ? rows : rows.slice(0, limit);
      const tally = considered.flatMap((row) =>
        row === undefined
          ? []
          : [{ term: 'time' in row ? row.time : String(row.term), count: row.count }],
      );
      if (dated) tally.sort(byCountThenTerm);
      counted = tally.length;
      results = tally.slice(0, limit);
      moreExist = dated ? counted > limit : response.results.length > limit;
      unreadable = considered.length - counted;
    }

    const unreadableNote =
      unreadable > 0
        ? `openFDA returned ${unreadable} count ${unreadable === 1 ? 'row' : 'rows'} with ${interval !== undefined ? 'an invalid date' : 'no value'} or no numeric count; ${unreadable === 1 ? 'it is' : 'they are'} left out of the tally.`
        : undefined;
    const idNote =
      results.length > 0
        ? perRecordIdGuidance(input.endpoint, effectiveCount, { search, markdown: true })
        : undefined;
    /**
     * Conjoined clauses under one array of objects can be met by different
     * entries. Silent on an empty tally: the records where one entry
     * meets them are among those the whole record matches, so a tally empty
     * under one reading is empty under the other.
     */
    const arrays = OBJECT_ARRAY_PATHS[input.endpoint];
    const searchRoute = ENDPOINT_SEARCH_ROUTES[input.endpoint];
    const tieNote =
      arrays && searchRoute
        ? arrayTieNotice(
            search,
            results.length,
            arrays,
            { kind: 'search_tool', tool: searchRoute.tool, selector: searchRoute.selector },
            SINGLE_ENTRY_ARRAYS[input.endpoint],
            (path) => comparisonOf(input.endpoint, path),
          )
        : undefined;
    /**
     * `notice` is last-wins, and the per-record ID, clamp, and tie notes hold on
     * every branch they apply to, so each branch sends its own text joined with
     * them.
     */
    const blankSearchNote = blankSearchNotice(hasBlankSearch(input), 'count');
    const clampNote = pageSizeNotice(size);
    const withNotes = (...texts: (string | undefined)[]) =>
      [blankSearchNote, searchNotice, countRewriteNote, ...texts, idNote, clampNote, tieNote]
        .filter(Boolean)
        .join(' ');

    // Caller text in a notice rides as a code literal, so it reads back as sent.
    const field = codeLiteral(effectiveCount);
    const quotedSearch = search && codeLiteral(search);

    ctx.enrich({ termCount: results.length });
    if (search) ctx.enrich.echo(search);
    if (response.meta.nothingToCount) {
      ctx.enrich.notice(
        withNotes(
          `${field} is countable on ${input.endpoint}, but the records matching search: ${quotedSearch} carry no value for it, so the tally is empty. Count across a broader search, or count a different field (openfda_describe_fields lists the endpoint's countable fields).`,
        ),
      );
    } else if (results.length === 0) {
      const matched = response.results.length;
      ctx.enrich.notice(
        withNotes(
          unreadableNote ??
            `${field} is countable on ${input.endpoint}, but nothing matched${quotedSearch ? ` search: ${quotedSearch}` : ''}. Broaden or drop the search filter; call openfda_describe_fields for the endpoint field list.`,
          letterCaseHint(input.endpoint, search, matched),
          phrasePlusHint(search, matched),
          uncatalogedSlashDateHint(input.endpoint, search, matched),
        ),
      );
    } else if (moreExist) {
      // Raising limit lists every date or period only while at most the maximum were counted.
      const raise = limit < OPENFDA_MAX_COUNT_TERMS && counted <= OPENFDA_MAX_COUNT_TERMS;
      if (interval !== undefined) {
        const shownLabel = limit === 1 ? interval : `${interval}s`;
        ctx.enrich.truncated({
          shown: results.length,
          cap: limit,
          guidance: withNotes(
            `Showing the most recent ${limit} ${shownLabel} of the ${counted} ${interval}s counted. ${raise ? `Raise limit (max ${OPENFDA_MAX_COUNT_TERMS}) or narrow` : 'Narrow'} search to at most ${limit} ${shownLabel} to list every one.`,
            partialNote,
            futureNote,
            unreadableNote,
          ),
        });
      } else {
        const lowestCount = results.at(-1)?.count;
        const noun = dated ? 'date' : 'term';
        const shownLabel = limit === 1 ? noun : `${noun}s`;
        ctx.enrich.truncated({
          shown: results.length,
          cap: limit,
          ...(lowestCount !== undefined ? { ceiling: lowestCount } : {}),
          guidance: withNotes(
            dated
              ? `Showing the ${limit} ${shownLabel} with the most records of the ${counted} distinct dates counted. ${raise ? `Raise limit (max ${OPENFDA_MAX_COUNT_TERMS}) or narrow` : 'Narrow'} search to at most ${limit} ${shownLabel} to list every one.`
              : `Showing the top ${limit} ${shownLabel} by count; more distinct values exist. Raise limit (max ${OPENFDA_MAX_COUNT_TERMS}) or narrow with search.`,
            unreadableNote,
          ),
        });
      }
    } else if (interval === undefined && !dated && results.length === OPENFDA_MAX_COUNT_TERMS) {
      ctx.enrich.notice(
        withNotes(
          `The term list reached openFDA's ${OPENFDA_MAX_COUNT_TERMS}-term maximum for a count, so openFDA cannot show whether more distinct values exist. Narrow with search to rank a smaller population.`,
          unreadableNote,
        ),
      );
    } else if (
      blankSearchNote ||
      searchNotice ||
      countRewriteNote ||
      partialNote ||
      unreadableNote ||
      idNote ||
      clampNote ||
      tieNote
    ) {
      ctx.enrich.notice(withNotes(partialNote, unreadableNote));
    }

    return {
      meta: { lastUpdated: response.meta.lastUpdated },
      results,
      ...(interval !== undefined ? { interval } : {}),
    };
  },

  format: (result) => {
    const totalCount = result.results.reduce((sum, r) => sum + r.count, 0);
    const intervalTag = result.interval ? ` | Interval: ${result.interval}` : '';
    const header = `${singleLine(`**${result.results.length} ${result.results.length === 1 ? 'term' : 'terms'}** (total occurrences: ${totalCount})${intervalTag} | Data updated: ${result.meta.lastUpdated}`)}\n`;
    if (result.results.length === 0) {
      return [{ type: 'text' as const, text: `${header}\nNo count results.` }];
    }

    const lines: string[] = [header, '| # | Term | Count |', '|---|------|-------|'];

    for (const [i, r] of result.results.entries()) {
      lines.push(`| ${i + 1} | ${escapeTableCell(r.term)} | ${r.count} |`);
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
