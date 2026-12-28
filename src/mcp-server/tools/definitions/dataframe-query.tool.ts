/**
 * @fileoverview Tool: openfda_dataframe_query — read-only SQL SELECT against a
 * DataCanvas table staged by an openFDA search tool's spillover.
 * @module mcp-server/tools/definitions/dataframe-query
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  CanvasIdSchema,
  DUCKDB_ERROR_REASONS,
  type QueryResult,
  SQL_GATE_REASONS,
} from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { codeLiteral, escapeTableCell, formatCell } from '@/mcp-server/tools/format-utils.js';
import { nonBlankString } from '@/mcp-server/tools/schema-utils.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';

/**
 * How the canvas layer's own failure reasons map onto this tool's public
 * contract. The canvas messages recommend internal `registerTable()` / `drop()` /
 * `clear()` APIs that are not tools an agent can call, so the reason is
 * translated here and the message rewritten in terms of the MCP surface.
 * `invalid_sql` carries the DuckDB binder detail (the unknown column or
 * function), which is the one part of the upstream text worth keeping.
 */
const SQL_REJECTION_DETAIL: Record<string, string> = {
  [SQL_GATE_REASONS.nonSelectStatement]: 'only a single read-only SELECT statement is accepted',
  [SQL_GATE_REASONS.multiStatement]: 'only a single read-only SELECT statement is accepted',
  [SQL_GATE_REASONS.planOperatorNotAllowed]:
    'the query plan uses an operation the read-only gate blocks (writes, file reads, or utility statements)',
  [SQL_GATE_REASONS.deniedFunction]:
    'the query calls a function the read-only gate blocks (file readers, engine-setting reads, or SQL run from a string)',
  [SQL_GATE_REASONS.deniedFunctionInPlan]:
    'the query plan calls a table function that reads outside the canvas',
  [DUCKDB_ERROR_REASONS.sqlParseError]: 'the statement could not be parsed as SQL',
  [DUCKDB_ERROR_REASONS.sqlReadOnly]:
    'the statement is not read-only, or names a file where a staged table belongs',
};

/**
 * Recovery for a SELECT that prepared and then failed on a staged value. Staged
 * scalars are VARCHAR but for the REMS flags, so the common case is a CAST
 * meeting a value that does not convert — the invalid_query contract hint (check
 * names, fix the SQL) does not name that fix.
 */
const SQL_EXECUTION_HINT =
  'Staged scalars are text: wrap the conversion in TRY_CAST, or filter out the rows the message names before converting them. REMS flags are BOOLEAN: compare them with true or false.';

/**
 * Recovery when the read-only gate blocks a lateral table function (most
 * commonly `FROM <table>, UNNEST(...)`), which DuckDB plans as `INOUT_FUNCTION`.
 */
const INOUT_FUNCTION_SQL = "FROM (SELECT UNNEST(json_extract(col, '$.arr[*]')) AS r FROM <table>)";
const INOUT_FUNCTION_HINT = `Move UNNEST into a SELECT-list subquery instead of the FROM clause, e.g. ${INOUT_FUNCTION_SQL}.`;

/** Structured payload the canvas layer attaches to its `McpError`s. */
interface CanvasErrorData {
  binderMessage?: string;
  /** The system catalog name a `system_catalog_access` refusal matched. */
  catalog?: string;
  /** Disallowed physical plan operators reported by `plan_operator_not_allowed`. */
  operators?: string[];
  reason?: string;
  tableName?: string;
}

function canvasErrorData(err: unknown): CanvasErrorData {
  return err instanceof McpError ? ((err.data ?? {}) as CanvasErrorData) : {};
}

/**
 * Whether `sql` itself defines `name` — as a column, table, or subquery alias
 * (`AS name`), or as a CTE or named window (`name [(cols)] AS (`). The gate's
 * catalog scan matches names, not their role, so it refuses such an alias as it
 * refuses a catalog read. Only the refusal's wording depends on this: a name in
 * a string literal or comment can read as an alias, and a bare alias (no `AS`)
 * reads as a catalog read. `name` is a `\w+` identifier, so it needs no escaping.
 */
function definesName(sql: string, name: string): boolean {
  const id = `"?${name}"?`;
  return new RegExp(
    String.raw`\bAS\s+${id}(?![\w"])|(?<![\w."])${id}\s*(?:\([^()]*\)\s*)?AS\s*(?:(?:NOT\s+)?MATERIALIZED\s*)?\(`,
    'i',
  ).test(sql);
}

/** The DuckDB engine message behind a canvas execution failure, without the canvas prefix. */
function engineMessage(err: unknown): string {
  const cause = err instanceof Error ? err.cause : undefined;
  if (cause instanceof Error) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

export const dataframeQueryTool = tool('openfda_dataframe_query', {
  description:
    "Run a read-only SQL SELECT against a DataCanvas table staged by an openFDA search tool (stage=true returns canvas_id + canvas_table). Supports GROUP BY, aggregates, time-series, and joins without re-paging. Call openfda_dataframe_describe first for exact table and column names. Results cap at the canvas row limit — when truncated is true, page with ORDER BY plus LIMIT/OFFSET. Scalars are text (CAST for math), REMS flags BOOLEAN; nested objects/arrays are JSON — read with json_extract_string(openfda, '$.brand_name[0]'). Only SELECT is allowed — DDL, DML, COPY, and file readers are blocked.",
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  inputAliases: { sql: 'query' },
  input: z.object({
    canvas_id: CanvasIdSchema.describe(
      'Canvas ID from the canvas_id field of an openFDA search tool response (openfda_search_* or openfda_lookup_ndc), present when the search ran with stage=true.',
    ),
    query: nonBlankString().describe(
      "SQL SELECT against a table from openfda_dataframe_describe, e.g. SELECT classification, COUNT(*) AS n FROM spilled_ab12cd34 GROUP BY classification ORDER BY n DESC. Expand nested JSON arrays in a SELECT-list subquery: FROM (SELECT UNNEST(json_extract(col, '$.arr[*]')) AS r FROM <table>).",
    ),
  }),
  output: z.object({
    rows: z
      .array(
        z
          .record(z.string(), z.unknown())
          .describe('A result row — keys are the SELECT column names, values the computed data.'),
      )
      .describe('Rows returned by the query (capped at the canvas row limit).'),
    row_count: z
      .number()
      .describe(
        'Number of rows in this response. Equals the canvas row limit when truncated is true.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when the result hit the canvas row limit and rows beyond it were dropped. Page the rest with ORDER BY plus LIMIT/OFFSET.',
      ),
    canvas_id: z.string().describe('Canvas ID that was queried — reuse for follow-up queries.'),
  }),
  errors: [
    {
      reason: 'canvas_disabled',
      code: JsonRpcErrorCode.ValidationError,
      when: 'DataCanvas is disabled — CANVAS_PROVIDER_TYPE=none.',
      recovery:
        'Set CANVAS_PROVIDER_TYPE=duckdb to enable DataCanvas SQL, or use an openFDA search tool directly (its inline results need no canvas).',
    },
    {
      reason: 'canvas_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The canvas_id does not correspond to an active canvas session.',
      recovery:
        'Re-run the openFDA search tool to stage a fresh canvas, then use the new canvas_id.',
    },
    {
      reason: 'missing_table',
      code: JsonRpcErrorCode.NotFound,
      when: 'The SQL references a table that is not on the canvas — dropped, expired, or mistyped.',
      recovery:
        'Call openfda_dataframe_describe for the tables currently on this canvas, or re-run the search tool with stage=true to stage a fresh one.',
    },
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The SQL is not a valid SELECT, references an unknown column, uses a blocked operation, or fails on a staged value (a CAST that does not convert).',
      recovery:
        'Call openfda_dataframe_describe to verify table and column names, then correct the SQL. Only a single read-only SELECT is permitted.',
    },
    {
      reason: 'query_out_of_memory',
      code: JsonRpcErrorCode.DatabaseError,
      when: 'The query needs more memory than the canvas has free.',
      recovery:
        'Filter rows before unnesting or aggregating, select fewer or narrower columns, or aggregate in stages. Queries running at once share the memory, so a small query may only need a retry.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const canvas = getCanvas();
    if (!canvas) {
      throw ctx.fail(
        'canvas_disabled',
        'DataCanvas is not enabled. Set CANVAS_PROVIDER_TYPE=duckdb to use openfda_dataframe_query.',
      );
    }

    // The canvas layer raises its own reasons (non_select_statement, missing_table,
    // plan_operator_not_allowed, ...) with recovery text pointing at internal APIs.
    // Translate them onto this tool's declared contract at the boundary.
    let result: QueryResult;
    try {
      const instance = await canvas.acquire(input.canvas_id, ctx);
      result = await instance.query(input.query, {
        signal: ctx.signal,
        denySystemCatalogs: true,
      });
    } catch (err) {
      const { reason, binderMessage, tableName, catalog, operators } = canvasErrorData(err);
      if (reason === 'canvas_not_found') {
        throw ctx.fail(
          'canvas_not_found',
          `Canvas "${input.canvas_id}" is not an active session: it expired, was closed to make room for another, or never existed.`,
        );
      }
      if (reason === 'missing_table') {
        throw ctx.fail(
          'missing_table',
          `Table ${tableName ? `"${tableName}" ` : ''}is not on canvas "${input.canvas_id}".`,
          tableName ? { tableName } : undefined,
        );
      }
      if (reason === SQL_GATE_REASONS.invalidSql) {
        throw ctx.fail(
          'invalid_query',
          `SQL rejected: ${binderMessage ?? 'the query failed to prepare'}.`,
          { canvas_reason: reason },
        );
      }
      if (reason === DUCKDB_ERROR_REASONS.sqlExecutionError) {
        throw ctx.fail('invalid_query', `SQL failed on the staged data: ${engineMessage(err)}`, {
          recovery: { hint: SQL_EXECUTION_HINT },
          canvas_reason: reason,
        });
      }
      if (
        reason === SQL_GATE_REASONS.planOperatorNotAllowed &&
        Array.isArray(operators) &&
        operators.length === 1 &&
        operators[0] === 'INOUT_FUNCTION'
      ) {
        throw ctx.fail(
          'invalid_query',
          'SQL rejected: lateral table functions (such as FROM-clause UNNEST) are blocked by the read-only gate.',
          {
            recovery: { hint: INOUT_FUNCTION_HINT },
            canvas_reason: reason,
          },
          { literals: [INOUT_FUNCTION_SQL] },
        );
      }
      if (reason === SQL_GATE_REASONS.systemCatalogAccess && typeof catalog === 'string') {
        if (definesName(input.query, catalog)) {
          throw ctx.fail(
            'invalid_query',
            `SQL rejected: ${catalog} is spelled like a DuckDB system catalog, and the read-only gate refuses that name even as an alias or CTE name.`,
            {
              recovery: {
                hint: `Rename the column alias, table alias, or CTE named ${catalog}, then rerun the query.`,
              },
              canvas_reason: reason,
              catalog,
            },
            { literals: [catalog] },
          );
        }
        throw ctx.fail(
          'invalid_query',
          `SQL rejected: ${catalog} names a DuckDB system catalog, and system catalog tables are not queryable through this tool.`,
          { canvas_reason: reason, catalog },
          { literals: [catalog] },
        );
      }
      if (reason && reason in SQL_REJECTION_DETAIL) {
        throw ctx.fail('invalid_query', `SQL rejected: ${SQL_REJECTION_DETAIL[reason]}.`, {
          canvas_reason: reason,
        });
      }
      throw err;
    }

    ctx.log.info('DataCanvas query complete', {
      canvasId: input.canvas_id,
      rowCount: result.rowCount,
      truncated: result.truncated === true,
    });

    return {
      rows: result.rows,
      row_count: result.rowCount,
      truncated: result.truncated === true,
      canvas_id: input.canvas_id,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `**${result.row_count} rows** | Canvas: ${codeLiteral(result.canvas_id)}\n`,
    ];
    if (result.truncated) {
      lines.push(
        `> Truncated: capped at the canvas row limit — ${result.rows.length} rows returned and more matched. ` +
          `Read the rest a page at a time with a deterministic sort, e.g. \`... ORDER BY 1 LIMIT ${result.rows.length} OFFSET ${result.rows.length}\`.\n`,
      );
    }
    if (result.rows.length === 0) {
      lines.push('_No rows returned._');
    } else {
      // Union the keys across rows — a SELECT over sparse staged records can omit
      // a key from the first row that a later row carries.
      const headers = [...new Set(result.rows.flatMap((row) => Object.keys(row)))];
      if (headers.length > 0) {
        lines.push(`| ${headers.map(escapeTableCell).join(' | ')} |`);
        lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
        for (const row of result.rows) {
          lines.push(`| ${headers.map((h) => formatCell(row[h])).join(' | ')} |`);
        }
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
