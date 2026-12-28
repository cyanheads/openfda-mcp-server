/**
 * @fileoverview Startup defaults preserve deployment overrides, the server
 * instructions point at each endpoint's own product field, the framework reads
 * the blank-input setting per call, and teardown stops the scheduled mirror
 * refresh before it closes the mirrors.
 * @module tests/index
 */

import { spawnSync } from 'node:child_process';
import { tool, z } from '@cyanheads/mcp-ts-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parsedArguments } from './helpers/parsed-arguments.js';

const { closeMirrors, createApp, scheduleMirrorRefresh } = vi.hoisted(() => ({
  closeMirrors: vi.fn(),
  createApp: vi.fn(),
  scheduleMirrorRefresh: vi.fn(),
}));
vi.mock('@cyanheads/mcp-ts-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core')>()),
  createApp,
}));
vi.mock('../src/mcp-server/tools/definitions/index.js', () => ({ allToolDefinitions: [] }));
vi.mock('../src/services/openfda/openfda-service.js', () => ({ initOpenFdaService: vi.fn() }));
vi.mock('../src/services/openfda/mirror/index.js', () => ({ closeMirrors, scheduleMirrorRefresh }));

/** The `setup` and `teardown` hooks src/index.ts handed to createApp(). */
async function lifecycleHooks() {
  vi.resetModules();
  vi.spyOn(process, 'loadEnvFile').mockImplementation(() => {});
  await import('../src/index.js');
  const options = createApp.mock.lastCall?.[0] as {
    setup: (core: unknown) => Promise<void>;
    teardown: () => Promise<void>;
  };
  await options.setup({ canvas: undefined, config: { mcpTransportType: 'http' } });
  return options;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  [undefined, 'duckdb'],
  ['', 'duckdb'],
  [`\${${'CANVAS_PROVIDER_TYPE'}}`, 'duckdb'],
  ['none', 'none'],
  ['duckdb', 'duckdb'],
])('starts with canvas setting %j as %s', async (setting, expected) => {
  vi.resetModules();
  vi.stubEnv('CANVAS_PROVIDER_TYPE', setting);
  vi.spyOn(process, 'loadEnvFile').mockImplementation(() => {});
  await import('../src/index.js');
  expect(process.env.CANVAS_PROVIDER_TYPE).toBe(expected);
  expect(createApp).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessionMode: 'stateless',
      usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
    }),
  );
});

it('loads a .env-only canvas override before applying its default', async () => {
  vi.resetModules();
  vi.stubEnv('CANVAS_PROVIDER_TYPE', undefined);
  vi.spyOn(process, 'loadEnvFile').mockImplementation(() => {
    process.env.CANVAS_PROVIDER_TYPE = 'none';
  });
  await import('../src/index.js');
  expect(process.env.CANVAS_PROVIDER_TYPE).toBe('none');
});

it('instructs searching each endpoint’s own product field, not a top-level openfda block', async () => {
  vi.resetModules();
  vi.spyOn(process, 'loadEnvFile').mockImplementation(() => {});
  await import('../src/index.js');
  const options = createApp.mock.lastCall?.[0] as { instructions: string };
  const { instructions } = options;
  expect(instructions).toContain('`patient.drug.medicinalproduct:"aspirin"`');
  expect(instructions).toContain('`patient.drug.openfda.brand_name`');
  // 5,149,438 device/udi records hold `product_codes.openfda` and none a top-level block (probed 2026-12-28).
  expect(instructions).toContain('under `product_codes` on UDI records');
  // `_exists_:openfda` matches nothing on drug/orangebook, transparency/crl, or other/nsde (probed 2026-11-22).
  // The Purple Book, REMS, and AI-device files have no such column.
  expect(instructions).toContain(
    'absent from food, cosmetic, animal, tobacco, Orange Book, Complete Response Letter, NSDE, Purple Book, REMS, and AI-device records',
  );
  expect(instructions).toContain(
    'drug approvals (with Orange Book patents and exclusivities, Complete Response Letters, Purple Book biologics, and REMS programs)',
  );
  expect(instructions).not.toContain('`openfda.brand_name:"aspirin"`');
  expect(instructions).not.toContain('cross-product fields use the `openfda.*` prefix');
});

describe('the OPENFDA_BLANK_AS_UNSET setting handed to the framework (#186)', () => {
  /** The argument-handling switches src/index.ts gave createApp(), and the config cache it reads. */
  async function startedInput() {
    vi.resetModules();
    vi.spyOn(process, 'loadEnvFile').mockImplementation(() => {});
    await import('../src/index.js');
    const options = createApp.mock.lastCall?.[0] as { input: { blankAsUnset: boolean } };
    const { resetServerConfig } = await import('../src/config/server-config.js');
    return { input: options.input, resetServerConfig };
  }

  /** A read-only tool with one optional input, whose own schema refuses `""`. */
  const page = tool('openfda_test_page', {
    description: 'Reads a page.',
    annotations: { readOnlyHint: true },
    input: z.object({ limit: z.number().optional().describe('Records per page.') }),
    output: z.object({}),
    handler: () => ({}),
  });

  it('is read when a call arrives, not once at startup', async () => {
    const { input, resetServerConfig } = await startedInput();
    for (const [setting, answered] of [
      ['false', false],
      ['true', true],
      ['false', false],
    ] as const) {
      vi.stubEnv('OPENFDA_BLANK_AS_UNSET', setting);
      resetServerConfig();
      const call = parsedArguments(page, { limit: '' }, input);
      if (answered) expect(await call).toEqual({});
      else await expect(call).rejects.toThrow(/^invalid_arguments: .*limit/s);
    }
  });

  it('leaves an invalid value unread until setup(), which reports it', async () => {
    vi.stubEnv('OPENFDA_BLANK_AS_UNSET', 'maybe');
    const { input } = await startedInput();
    expect(() => input.blankAsUnset).toThrow(/OPENFDA_BLANK_AS_UNSET/);
  });

  /*
   * Reading the setting while src/index.ts builds the createApp() options would
   * end the process on an uncaught error with its stack, before the framework
   * can print the banner. Run from source under Bun, which the server requires.
   */
  it.each(['OPENFDA_BLANK_AS_UNSET', 'OPENFDA_CLAMP_LIMITS'])(
    'prints the startup banner for an invalid %s',
    { timeout: 30_000 },
    (name) => {
      const started = spawnSync('bun', ['src/index.ts'], {
        encoding: 'utf8',
        env: { ...process.env, MCP_TRANSPORT_TYPE: 'stdio', [name]: 'maybe' },
        input: '',
      });
      const output = started.stdout + started.stderr;

      expect(started.status).not.toBe(0);
      expect(output).toContain('Configuration error — server failed to start');
      expect(output).toContain(`  - ${name} (`);
      expect(output).not.toMatch(/^\s+at .*index\.ts/m);
    },
  );
});

it('stops the scheduled mirror refresh and lets it settle before closing the mirrors', async () => {
  const order: string[] = [];
  const settled = Promise.withResolvers<void>();
  scheduleMirrorRefresh.mockResolvedValueOnce({
    stop: () => {
      order.push('stop');
      return settled.promise;
    },
  });
  closeMirrors.mockImplementationOnce(async () => {
    order.push('close');
  });
  const { teardown } = await lifecycleHooks();
  expect(scheduleMirrorRefresh).toHaveBeenLastCalledWith('http');

  const tearingDown = teardown();
  // The stores stay open while the refresh is still settling.
  expect(order).toEqual(['stop']);
  settled.resolve();
  await tearingDown;
  expect(order).toEqual(['stop', 'close']);
});

it('closes the mirrors at teardown when no refresh was scheduled', async () => {
  scheduleMirrorRefresh.mockResolvedValueOnce(undefined);
  closeMirrors.mockClear();
  const { teardown } = await lifecycleHooks();

  await teardown();
  expect(closeMirrors).toHaveBeenCalledOnce();
});
