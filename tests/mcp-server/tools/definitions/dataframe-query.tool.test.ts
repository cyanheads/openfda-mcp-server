/**
 * @fileoverview Tests for openfda_dataframe_query — happy path, the row-cap
 * disclosure, and the mapping of DataCanvas failure reasons onto the tool's
 * declared error contract.
 * @module tests/mcp-server/tools/definitions/dataframe-query.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  assertNoSystemCatalogs,
  CanvasRegistry,
  DataCanvas,
  DEFAULT_CANVAS_REGISTRY_OPTIONS,
  DuckdbProvider,
} from '@cyanheads/mcp-ts-core/canvas';
import {
  JsonRpcErrorCode,
  type McpError,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataframeQueryTool } from '@/mcp-server/tools/definitions/dataframe-query.tool.js';
import { codeLiteralsIn, renderCommonMark } from '../../../helpers/commonmark.js';
import { textOf } from '../../../helpers/content.js';

vi.mock('@/services/canvas/canvas-accessor.js', () => {
  let _canvas: unknown;
  return {
    getCanvas: () => _canvas,
    setCanvas: (c: unknown) => {
      _canvas = c;
    },
    __setMock: (c: unknown) => {
      _canvas = c;
    },
  };
});

async function setCanvasMock(impl: unknown) {
  const mod = await import('@/services/canvas/canvas-accessor.js');
  (mod as unknown as { __setMock: (c: unknown) => void }).__setMock(impl);
}

/** Canvas whose query() rejects with the given framework error. */
async function setFailingCanvas(err: unknown, failOn: 'query' | 'acquire' = 'query') {
  const instance = { canvasId: 'cv_abc1234', query: vi.fn().mockRejectedValue(err) };
  await setCanvasMock({
    acquire:
      failOn === 'acquire' ? vi.fn().mockRejectedValue(err) : vi.fn().mockResolvedValue(instance),
  });
}

const recoveryHint = (err: { data?: unknown }) =>
  (err.data as { recovery?: { hint?: string } }).recovery?.hint ?? '';

type ErrorEnvelope = { code: number; message: string; data: Record<string, unknown> };

/**
 * Runs the tool through its contract boundary — which applies the framework's
 * declared-recovery fill, as production does — and returns the error envelope.
 */
async function contractError(args: { canvas_id: string; query: string }): Promise<ErrorEnvelope> {
  const result = await runToolContract(dataframeQueryTool, args);
  expect(result.isError).toBe(true);
  return (result.structuredContent as unknown as { error: ErrorEnvelope }).error;
}

describe('openfda_dataframe_query', () => {
  beforeEach(async () => {
    const mockInstance = {
      canvasId: 'cv_abc1234',
      query: vi.fn().mockResolvedValue({
        rows: [
          { classification: 'Class I', n: 42 },
          { classification: 'Class II', n: 17 },
        ],
        rowCount: 2,
      }),
    };
    await setCanvasMock({ acquire: vi.fn().mockResolvedValue(mockInstance) });
  });

  it('runs SQL against a staged canvas table', async () => {
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const input = dataframeQueryTool.input.parse({
      canvas_id: 'cv_abc1234',
      query: 'SELECT classification, COUNT(*) AS n FROM spilled_x GROUP BY classification',
    });
    const result = await dataframeQueryTool.handler(input, ctx);
    expect(result.canvas_id).toBe('cv_abc1234');
    expect(result.row_count).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.rows[0]).toMatchObject({ classification: 'Class I' });
  });

  it('throws a typed canvas_disabled error (not -32603) when canvas is not enabled', async () => {
    await setCanvasMock(undefined);
    const err = await contractError({ canvas_id: 'cv_abc1234', query: 'SELECT 1' });
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError); // typed, not InternalError (-32603)
    expect(err.data).toMatchObject({ reason: 'canvas_disabled' });
    expect(recoveryHint(err)).toContain('CANVAS_PROVIDER_TYPE');
  });

  it('formats results as a markdown table', () => {
    const blocks = dataframeQueryTool.format!({
      rows: [{ classification: 'Class I', n: 42 }],
      row_count: 1,
      truncated: false,
      canvas_id: 'cv_abc1234',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('cv_abc1234');
    expect(text).toContain('classification');
    expect(text).toContain('Class I');
  });

  it('formats an empty result gracefully', () => {
    const blocks = dataframeQueryTool.format!({
      rows: [],
      row_count: 0,
      truncated: false,
      canvas_id: 'cv_abc1234',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('0 rows');
    expect(text).toContain('No rows returned');
  });

  // #67 — every value keeps its own cell and row in content[]; structuredContent is untouched.
  it('escapes header and data cells so each value renders in its own cell and row', async () => {
    const rows = [
      {
        recall_number: 'F-0061-2017',
        literal: '<E>',
        'a|b': 'a|b',
        lines: 'x\ny',
        j: { k: 'x|y' },
      },
    ];
    await setCanvasMock({
      acquire: vi.fn().mockResolvedValue({
        canvasId: 'cv_abc1234',
        query: vi.fn().mockResolvedValue({ rows, rowCount: 1 }),
      }),
    });

    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: 'cv_abc1234',
      query: 'SELECT * FROM spilled_x',
    });

    expect((result.structuredContent as unknown as { rows: unknown }).rows).toEqual(rows);
    const text = (result.content[0] as { text: string }).text;
    expect(text.split('\n').slice(2)).toEqual([
      '| recall_number | literal | a\\|b | lines | j |',
      '| --- | --- | --- | --- | --- |',
      '| F-0061-2017 | \\<E> | a\\|b | x<br>y | {"k":"x\\|y"} |',
    ]);
  });

  // #81 — the caller's canvas_id rides as a code literal; its alphabet admits `_`.
  it('renders the caller canvas_id as a code literal in content[]', async () => {
    const canvasId = '_abcdefgh_';
    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: canvasId,
      query: 'SELECT classification, n FROM spilled_x',
    });
    expect((result.structuredContent as unknown as { canvas_id: string }).canvas_id).toBe(canvasId);
    const html = renderCommonMark((result.content[0] as { text: string }).text);
    expect(codeLiteralsIn(html)).toEqual([canvasId]);
    expect(html).not.toMatch(/<em>/);
  });
});

describe('openfda_dataframe_query — row cap disclosure (#29)', () => {
  /** Canvas holding 10,050 rows behind a 10,000-row query cap, honoring LIMIT/OFFSET. */
  function makeCappedCanvas(rowLimit = 10_000, total = 10_050) {
    const instance = {
      canvasId: 'cv_capped1',
      query: vi.fn(async (sql: string) => {
        const offset = Number(/OFFSET (\d+)/i.exec(sql)?.[1] ?? 0);
        const explicit = Number(/LIMIT (\d+)/i.exec(sql)?.[1] ?? rowLimit);
        const size = Math.min(explicit, rowLimit, Math.max(0, total - offset));
        const rows = Array.from({ length: size }, (_v, i) => ({ id: offset + i }));
        const truncated = offset + size < total && size === rowLimit;
        return { rows, rowCount: size, columns: ['id'], ...(truncated ? { truncated } : {}) };
      }),
    };
    return { acquire: vi.fn().mockResolvedValue(instance) };
  }

  it('surfaces truncated in structuredContent and content when the cap is hit', async () => {
    await setCanvasMock(makeCappedCanvas());
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const result = await dataframeQueryTool.handler(
      dataframeQueryTool.input.parse({
        canvas_id: 'cv_capped1',
        query: 'SELECT id FROM spilled_x',
      }),
      ctx,
    );

    expect(result.truncated).toBe(true);
    expect(result.row_count).toBe(10_000);

    const text = (dataframeQueryTool.format!(result)[0] as { text: string }).text;
    expect(text).toMatch(/row limit/i);
    expect(text).toContain('OFFSET 10000');
  });

  it('retrieves a follow-up page past the cap with LIMIT/OFFSET', async () => {
    await setCanvasMock(makeCappedCanvas());
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const page = await dataframeQueryTool.handler(
      dataframeQueryTool.input.parse({
        canvas_id: 'cv_capped1',
        query: 'SELECT id FROM spilled_x ORDER BY 1 LIMIT 5 OFFSET 10000',
      }),
      ctx,
    );

    expect(page.truncated).toBe(false);
    expect(page.rows).toHaveLength(5);
    expect(page.rows[0]).toMatchObject({ id: 10_000 });
  });
});

describe('openfda_dataframe_query — canvas error mapping (#28)', () => {
  it('maps a non-SELECT rejection to invalid_query without naming internal canvas APIs', async () => {
    // The gate's own shape since framework 0.13.19: every non-SELECT is refused
    // before it is prepared, so statementType is always 'UNKNOWN'.
    await setFailingCanvas(
      validationError('Canvas query must be SELECT.', {
        reason: 'non_select_statement',
        statementType: 'UNKNOWN',
        recovery: {
          hint: 'Rewrite as a single SELECT — this surface is read-only and cannot create, alter, or drop tables.',
        },
      }),
    );
    const err = await contractError({
      canvas_id: 'cv_abc1234',
      query: "INSERT INTO spilled_x VALUES ('x')",
    });

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'non_select_statement',
    });
    expect(recoveryHint(err)).toContain('openfda_dataframe_describe');
    for (const internal of ['registerTable', 'drop()', 'clear()']) {
      expect(`${err.message} ${recoveryHint(err)}`).not.toContain(internal);
    }
  });

  it('maps a blocked plan operator (omitted operators) to invalid_query with writes/file-reads detail', async () => {
    await setFailingCanvas(
      validationError('Canvas query plan contains disallowed operators: READ_CSV.', {
        reason: 'plan_operator_not_allowed',
      }),
    );
    const err = await contractError({
      canvas_id: 'cv_abc1234',
      query: "SELECT * FROM read_csv('/etc/passwd')",
    });

    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'plan_operator_not_allowed',
    });
    expect(err.message).toContain('writes, file reads, or utility statements');
    expect(recoveryHint(err)).toContain('openfda_dataframe_describe');
  });

  it.each([
    ['READ_CSV', ['READ_CSV']],
    ['INOUT_FUNCTION alongside READ_CSV', ['INOUT_FUNCTION', 'READ_CSV']],
  ])(
    'preserves the writes/file-reads detail when plan_operator_not_allowed carries %s',
    async (_label, operators) => {
      await setFailingCanvas(
        validationError(`Canvas query contains disallowed operators: ${operators.join(', ')}.`, {
          reason: 'plan_operator_not_allowed',
          operators,
        }),
      );
      const err = await contractError({
        canvas_id: 'cv_abc1234',
        query: "SELECT * FROM read_csv('/etc/passwd')",
      });

      expect(err.data).toMatchObject({
        reason: 'invalid_query',
        canvas_reason: 'plan_operator_not_allowed',
      });
      expect(err.message).toContain('writes, file reads, or utility statements');
      expect(recoveryHint(err)).toContain('openfda_dataframe_describe');
    },
  );

  // #123 — lateral FROM-clause UNNEST plans as INOUT_FUNCTION only; explain it and point to SELECT-list UNNEST.
  it('maps plan_operator_not_allowed with sole INOUT_FUNCTION to a lateral-UNNEST refusal on both surfaces', async () => {
    await setFailingCanvas(
      validationError('Canvas query contains disallowed operators: INOUT_FUNCTION.', {
        reason: 'plan_operator_not_allowed',
        operators: ['INOUT_FUNCTION'],
      }),
    );
    const result = await runToolContract(dataframeQueryTool, {
      canvas_id: 'cv_abc1234',
      query:
        "SELECT json_extract_string(r, '$.reactionmeddrapt') FROM spilled_x, UNNEST(json_extract(patient, '$.reaction[*]')) AS t(r)",
    });

    expect(result.isError).toBe(true);
    const err = (result.structuredContent as unknown as { error: ErrorEnvelope }).error;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'plan_operator_not_allowed',
    });
    expect(err.message).toMatch(/lateral table functions/i);
    expect(err.message).toMatch(/FROM-clause UNNEST/);
    expect(err.message).not.toMatch(/writes|file reads|utility statements/i);
    const hint = recoveryHint(err);
    expect(hint).toMatch(/SELECT-list subquery/i);
    expect(hint).toContain('UNNEST(json_extract(');

    const text = textOf(result.content);
    expect(text).toContain(err.message);
    expect(text).toContain(
      "`FROM (SELECT UNNEST(json_extract(col, '$.arr[*]')) AS r FROM <table>)`",
    );
    expect(text).not.toMatch(/writes|file reads|utility statements/i);
    expect(codeLiteralsIn(renderCommonMark(text))).toEqual([
      "FROM (SELECT UNNEST(json_extract(col, '$.arr[*]')) AS r FROM <table>)",
    ]);
  });

  it('keeps the DuckDB binder detail when a SELECT names an unknown column', async () => {
    await setFailingCanvas(
      validationError('Canvas query failed to prepare: Referenced column "nope" not found.', {
        reason: 'invalid_sql',
        binderMessage: 'Referenced column "nope" not found.',
      }),
    );
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const err = (await Promise.resolve(
      dataframeQueryTool.handler(
        dataframeQueryTool.input.parse({
          canvas_id: 'cv_abc1234',
          query: 'SELECT nope FROM spilled_x',
        }),
        ctx,
      ),
    ).catch((e) => e)) as McpError;

    expect(err.data).toMatchObject({ reason: 'invalid_query' });
    expect(err.message).toContain('Referenced column "nope" not found');
  });

  it('maps an execution-time data error to invalid_query with the engine message and a TRY_CAST hint', async () => {
    const engine = new Error(
      "Conversion Error: Could not convert string 'Class I' to INT32 when casting from source column classification",
    );
    await setFailingCanvas(
      validationError(
        `Canvas query failed: ${engine.message}`,
        {
          reason: 'sql_execution_error',
          recovery: { hint: 'Wrap the cast in TRY_CAST, or filter out the rows first.' },
        },
        { cause: engine },
      ),
    );
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    const err = (await Promise.resolve(
      dataframeQueryTool.handler(
        dataframeQueryTool.input.parse({
          canvas_id: 'cv_abc1234',
          query: 'SELECT CAST(classification AS INTEGER) FROM spilled_x',
        }),
        ctx,
      ),
    ).catch((e) => e)) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'sql_execution_error',
    });
    expect(err.message).toContain("Could not convert string 'Class I' to INT32");
    expect(err.message).not.toContain('Canvas query failed');
    expect(recoveryHint(err)).toContain('TRY_CAST');
  });

  it('maps a missing table to the declared missing_table reason', async () => {
    await setFailingCanvas(
      notFound('Canvas table "spilled_gone" does not exist. Re-stage it or call describe().', {
        reason: 'missing_table',
        tableName: 'spilled_gone',
        recovery: { hint: 'Re-stage the table via registerTable() or call describe().' },
      }),
    );
    const err = await contractError({
      canvas_id: 'cv_abc1234',
      query: 'SELECT * FROM spilled_gone',
    });

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'missing_table', tableName: 'spilled_gone' });
    expect(recoveryHint(err)).toContain('openfda_dataframe_describe');
    expect(recoveryHint(err)).not.toContain('registerTable');
  });

  it('maps an unknown canvas to the declared canvas_not_found reason', async () => {
    await setFailingCanvas(
      notFound('Canvas not found.', {
        reason: 'canvas_not_found',
        recovery: { hint: 'Call acquire() again.' },
      }),
      'acquire',
    );
    const err = await contractError({ canvas_id: 'cv_gone001', query: 'SELECT 1' });

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toMatchObject({ reason: 'canvas_not_found' });
    expect(recoveryHint(err)).toContain('openFDA search tool');
  });

  it('lets an unrelated failure bubble unchanged', async () => {
    await setFailingCanvas(new Error('socket hang up'));
    const ctx = createMockContext({ errors: dataframeQueryTool.errors });
    await expect(
      dataframeQueryTool.handler(
        dataframeQueryTool.input.parse({ canvas_id: 'cv_abc1234', query: 'SELECT 1' }),
        ctx,
      ),
    ).rejects.toThrow('socket hang up');
  });
});

describe('openfda_dataframe_query — system catalog refusals', () => {
  /**
   * The canvas runs the gate's own catalog layer whenever the tool asks for it,
   * so each refusal carries the gate's real `data` (`catalog` included).
   */
  beforeEach(async () => {
    const instance = {
      canvasId: 'cv_abc1234',
      query: vi.fn(async (sql: string, options?: { denySystemCatalogs?: boolean }) => {
        if (options?.denySystemCatalogs) assertNoSystemCatalogs(sql);
        return { rows: [], rowCount: 0 };
      }),
    };
    await setCanvasMock({ acquire: vi.fn().mockResolvedValue(instance) });
  });

  async function refusal(query: string) {
    const result = await runToolContract(dataframeQueryTool, { canvas_id: 'cv_abc1234', query });
    expect(result.isError).toBe(true);
    const err = (result.structuredContent as unknown as { error: ErrorEnvelope }).error;
    return { err, html: renderCommonMark(textOf(result.content)) };
  }

  it.each([
    ['a column alias', 'SELECT count(*) AS pg_class FROM spilled_x', 'pg_class'],
    ['a quoted column alias', 'SELECT count(*) AS "pg_class" FROM spilled_x', 'pg_class'],
    ['a table alias', 'SELECT pg_type.recall_number FROM spilled_x AS pg_type', 'pg_type'],
    [
      'a CTE',
      'WITH duckdb_tables AS (SELECT recall_number FROM spilled_x) SELECT count(*) AS n FROM duckdb_tables',
      'duckdb_tables',
    ],
    [
      'a CTE with a column list',
      'WITH RECURSIVE duckdb_views(n) AS (SELECT 1) SELECT n FROM duckdb_views',
      'duckdb_views',
    ],
    [
      'a MATERIALIZED CTE',
      'WITH duckdb_tables AS MATERIALIZED (SELECT 1) SELECT * FROM duckdb_tables',
      'duckdb_tables',
    ],
    [
      'a NOT MATERIALIZED CTE',
      'WITH duckdb_tables AS NOT MATERIALIZED (SELECT 1) SELECT * FROM duckdb_tables',
      'duckdb_tables',
    ],
  ])('names %s spelled like a catalog and says to rename it', async (_shape, query, name) => {
    const { err, html } = await refusal(query);

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'system_catalog_access',
      catalog: name,
    });
    expect(err.message).toBe(
      `SQL rejected: ${name} is spelled like a DuckDB system catalog, and the read-only gate refuses that name even as an alias or CTE name.`,
    );
    expect(recoveryHint(err)).toBe(
      `Rename the column alias, table alias, or CTE named ${name}, then rerun the query.`,
    );
    expect(codeLiteralsIn(html)).toEqual([name, name]);
  });

  it.each([
    ['a metadata view', 'SELECT * FROM pg_class', 'pg_class'],
    ['a catalog schema', 'SELECT table_name FROM information_schema.tables', 'information_schema'],
    ['a metadata function', 'SELECT * FROM duckdb_tables()', 'duckdb_tables'],
    [
      'a metadata view beside a CTE whose name ends in it',
      'WITH my_pg_class AS (SELECT 1) SELECT * FROM pg_class',
      'pg_class',
    ],
    [
      'a metadata view beside an alias its name begins',
      'SELECT count(*) AS pg_class_n FROM pg_class',
      'pg_class',
    ],
  ])('keeps a read of %s refused as a system catalog read', async (_shape, query, name) => {
    const { err, html } = await refusal(query);

    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'system_catalog_access',
      catalog: name,
    });
    expect(err.message).toBe(
      `SQL rejected: ${name} names a DuckDB system catalog, and system catalog tables are not queryable through this tool.`,
    );
    expect(recoveryHint(err)).toContain('openfda_dataframe_describe');
    expect(`${err.message} ${recoveryHint(err)}`).not.toMatch(/rename/i);
    expect(codeLiteralsIn(html)).toEqual([name]);
  });
});

describe('openfda_dataframe_query — sql input alias (#121)', () => {
  let querySpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    querySpy = vi.fn().mockResolvedValue({
      rows: [{ ok: 1 }],
      rowCount: 1,
    });
    await setCanvasMock({
      acquire: vi.fn().mockResolvedValue({
        canvasId: 'cv_abc1234',
        query: querySpy,
      }),
    });
  });

  it('accepts sql alone and returns the same result as query alone', async () => {
    const withQuery = await runToolContract(dataframeQueryTool, {
      canvas_id: 'cv_abc1234',
      query: 'SELECT 1 AS ok',
    });
    const withSql = await runToolContract(dataframeQueryTool, {
      canvas_id: 'cv_abc1234',
      sql: 'SELECT 1 AS ok',
    } as never);

    expect(withQuery.isError).toBeUndefined();
    expect(withSql.isError).toBeUndefined();
    expect(withSql.structuredContent).toEqual(withQuery.structuredContent);
    expect(textOf(withSql.content)).toBe(textOf(withQuery.content));
    expect(querySpy).toHaveBeenCalledTimes(2);
    expect(querySpy).toHaveBeenNthCalledWith(2, 'SELECT 1 AS ok', expect.any(Object));
  });

  it.each([
    ['identical values', 'SELECT 1 AS ok', 'SELECT 1 AS ok'],
    ['differing values', 'SELECT 1 AS ok', 'SELECT 2 AS ok'],
  ])(
    'rejects both sql and query (%s) with -32602 and the collision hint without running SQL',
    async (_label, query, sql) => {
      const result = await runToolContract(dataframeQueryTool, {
        canvas_id: 'cv_abc1234',
        query,
        sql,
      } as never);

      expect(result.isError).toBe(true);
      const err = (result.structuredContent as unknown as { error: ErrorEnvelope }).error;
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data).toMatchObject({ reason: 'invalid_arguments' });
      expect(recoveryHint(err)).toContain('sql is an alias of query; send one of them, not both.');
      expect(textOf(result.content)).toContain(
        'sql is an alias of query; send one of them, not both.',
      );
      expect(querySpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['neither sql nor query', { canvas_id: 'cv_abc1234' }],
    ['whitespace-only sql', { canvas_id: 'cv_abc1234', sql: '   ' }],
    ['sql with an unrecognized key', { canvas_id: 'cv_abc1234', sql: 'SELECT 1', bogus: true }],
  ])('rejects %s with -32602 invalid_arguments', async (_label, args) => {
    const result = await runToolContract(dataframeQueryTool, args as never);

    expect(result.isError).toBe(true);
    const err = (result.structuredContent as unknown as { error: ErrorEnvelope }).error;
    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.data).toMatchObject({ reason: 'invalid_arguments' });
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('keeps the advertised inputSchema unchanged (canvas_id and query only, additionalProperties: false)', () => {
    const schema = z.toJSONSchema(dataframeQueryTool.input, {
      io: 'input',
      unrepresentable: 'any',
    }) as { properties?: Record<string, unknown>; additionalProperties?: unknown };

    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(['canvas_id', 'query']);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe('openfda_dataframe_query — nested JSON array UNNEST on real DuckDB (#123)', {
  timeout: 30_000,
}, () => {
  const TENANT = 'dataframe-query-unnest';
  let realCanvas: DataCanvas | undefined;
  let canvasId = '';

  beforeEach(async () => {
    const provider = new DuckdbProvider({
      defaultRowLimit: 1000,
      exportRootPath: `/tmp/openfda-${TENANT}-test`,
      memoryLimitMb: 64,
      schemaSniffRows: 100,
    });
    realCanvas = new DataCanvas(
      provider,
      new CanvasRegistry(provider, { ...DEFAULT_CANVAS_REGISTRY_OPTIONS, sweeperIntervalMs: 0 }),
    );
    await setCanvasMock(realCanvas);

    const ctx = createMockContext({ tenantId: TENANT });
    const instance = await realCanvas.acquire(undefined, ctx);
    canvasId = instance.canvasId;
    await instance.registerTable(
      'spilled_events',
      [
        {
          safetyreportid: '1001',
          patient: JSON.stringify({
            reaction: [
              { reactionmeddrapt: 'Headache', reactionoutcome: '1' },
              { reactionmeddrapt: 'Nausea', reactionoutcome: '1' },
            ],
          }),
        },
        {
          safetyreportid: '1002',
          patient: JSON.stringify({
            reaction: [{ reactionmeddrapt: 'Headache', reactionoutcome: '6' }],
          }),
        },
        {
          safetyreportid: '1003',
          patient: null,
        },
        {
          safetyreportid: '1004',
          patient: JSON.stringify({ patientsex: '2' }),
        },
        {
          safetyreportid: '1005',
          patient: JSON.stringify({ reaction: [] }),
        },
      ],
      {
        schema: [
          { name: 'safetyreportid', type: 'VARCHAR' },
          { name: 'patient', type: 'JSON' },
        ],
      },
    );
  });

  afterEach(async () => {
    if (realCanvas) await realCanvas.shutdown(createMockContext({ tenantId: TENANT }));
    realCanvas = undefined;
    await setCanvasMock(undefined);
  });

  it('documents the SELECT-list UNNEST(json_extract(..., $.arr[*])) form on the query parameter', () => {
    const desc = dataframeQueryTool.input.shape.query.description ?? '';
    expect(desc).toContain('UNNEST(json_extract(');
    expect(desc).toContain('$.arr[*]');
    expect(desc).toMatch(/SELECT-list/i);
  });

  it('fails a query past the canvas memory limit as the declared query_out_of_memory', async () => {
    const result = await runToolContract(
      dataframeQueryTool,
      {
        canvas_id: canvasId,
        query:
          "SELECT string_agg(repeat(safetyreportid, 10000000), '') AS wide FROM spilled_events",
      },
      { context: { tenantId: TENANT } },
    );
    const { error } = result.structuredContent as unknown as { error: ErrorEnvelope };
    const declared = dataframeQueryTool.errors?.find((e) => e.reason === 'query_out_of_memory');
    expect(declared).toMatchObject({ code: error.code, thrownBy: 'service' });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.DatabaseError,
      data: { reason: 'query_out_of_memory', recovery: { hint: declared?.recovery } },
    });
  });

  it('refuses lateral FROM-clause UNNEST with the INOUT_FUNCTION hint on both surfaces', async () => {
    const result = await runToolContract(
      dataframeQueryTool,
      {
        canvas_id: canvasId,
        query:
          "SELECT json_extract_string(r, '$.reactionmeddrapt') AS reaction, COUNT(*) AS n FROM spilled_events, UNNEST(json_extract(patient, '$.reaction[*]')) AS t(r) GROUP BY reaction ORDER BY n DESC",
      },
      { context: { tenantId: TENANT } },
    );

    expect(result.isError).toBe(true);
    const err = (result.structuredContent as unknown as { error: ErrorEnvelope }).error;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({
      reason: 'invalid_query',
      canvas_reason: 'plan_operator_not_allowed',
    });
    expect(err.message).toMatch(/lateral table functions/i);
    expect(err.message).not.toMatch(/writes|file reads|utility statements/i);
    const hint = recoveryHint(err);
    expect(hint).toMatch(/SELECT-list subquery/i);
    expect(hint).toContain('UNNEST(json_extract(');
    const text = textOf(result.content);
    expect(text).toContain(
      "`FROM (SELECT UNNEST(json_extract(col, '$.arr[*]')) AS r FROM <table>)`",
    );
    expect(codeLiteralsIn(renderCommonMark(text))).toEqual([
      "FROM (SELECT UNNEST(json_extract(col, '$.arr[*]')) AS r FROM <table>)",
    ]);
  });

  it('runs the SELECT-list UNNEST subquery over rows with NULL patient and absent or empty reaction', async () => {
    const result = await runToolContract(
      dataframeQueryTool,
      {
        canvas_id: canvasId,
        query:
          "SELECT json_extract_string(r, '$.reactionmeddrapt') AS reaction, COUNT(*) AS n FROM (SELECT UNNEST(json_extract(patient, '$.reaction[*]')) AS r FROM spilled_events) GROUP BY reaction ORDER BY n DESC, reaction ASC",
      },
      { context: { tenantId: TENANT } },
    );

    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as unknown as {
      rows: Array<{ reaction: string; n: string | number }>;
      row_count: number;
    };
    expect(structured.row_count).toBe(2);
    expect(structured.rows.map((r) => ({ reaction: r.reaction, n: Number(r.n) }))).toEqual([
      { reaction: 'Headache', n: 2 },
      { reaction: 'Nausea', n: 1 },
    ]);
    const text = textOf(result.content);
    expect(text).toContain('Headache');
    expect(text).toContain('Nausea');
  });
});
