import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parsedArguments } from '../helpers/parsed-arguments.js';

/*
 * Each test re-imports the config module after `vi.resetModules()`, and the first
 * import transforms its whole dependency graph: up to ~330 ms alone, past the
 * 5 s default when the full suite saturates the machine.
 */
describe('getServerConfig', { timeout: 20_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it('applies defaults when no env vars are set', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    const { getServerConfig } = await import('@/config/server-config.js');
    const config = getServerConfig();
    expect(config.baseUrl).toBe('https://api.fda.gov');
    expect(config.apiKey).toBeUndefined();
  });

  it('reads env vars', async () => {
    vi.stubEnv('OPENFDA_API_KEY', 'test-key-123');
    vi.stubEnv('OPENFDA_BASE_URL', 'https://custom.fda.test');
    const { getServerConfig } = await import('@/config/server-config.js');
    const config = getServerConfig();
    expect(config.apiKey).toBe('test-key-123');
    expect(config.baseUrl).toBe('https://custom.fda.test');
  });

  it('reads an unsubstituted placeholder as unset', async () => {
    vi.stubEnv('OPENFDA_API_KEY', `\${${'user_config.openfda_api_key'}}`);
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().apiKey).toBeUndefined();
  });

  it('caches after first call', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    const { getServerConfig } = await import('@/config/server-config.js');
    const first = getServerConfig();
    vi.stubEnv('OPENFDA_API_KEY', 'changed');
    const second = getServerConfig();
    expect(second).toBe(first);
    expect(second.apiKey).toBeUndefined();
  });

  it('leaves the bulk mirror off with live fallback on by default', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    const { getServerConfig } = await import('@/config/server-config.js');
    const config = getServerConfig();
    expect(config.mirrorEnabled).toBe(false);
    expect(config.mirrorFallbackLive).toBe(true);
    expect(config.mirrorPath).toBe('./data/openfda-mirror');
    expect(config.mirrorRefreshCron).toBeUndefined();
  });

  it('reads the mirror env vars', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_MIRROR_ENABLED', 'true');
    vi.stubEnv('OPENFDA_MIRROR_PATH', '/srv/openfda');
    vi.stubEnv('OPENFDA_MIRROR_REFRESH_CRON', '0 4 * * *');
    vi.stubEnv('OPENFDA_MIRROR_FALLBACK_LIVE', 'false');
    vi.stubEnv('OPENFDA_MIRROR_REFRESH_TIMEOUT_MS', '600000');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig()).toMatchObject({
      mirrorEnabled: true,
      mirrorPath: '/srv/openfda',
      mirrorRefreshCron: '0 4 * * *',
      mirrorFallbackLive: false,
      mirrorRefreshTimeoutMs: 600_000,
    });
  });

  it('leaves openfda_dataframe_drop off by default', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().dataframeDropEnabled).toBe(false);
  });

  it('reads OPENFDA_DATAFRAME_DROP_ENABLED', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_DATAFRAME_DROP_ENABLED', 'true');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().dataframeDropEnabled).toBe(true);
  });

  // #92 — the limit clamp is on unless an operator turns it off.
  it('clamps limits by default', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().clampLimits).toBe(true);
  });

  it.each([
    ['false', false],
    ['0', false],
    ['true', true],
  ])('reads OPENFDA_CLAMP_LIMITS=%s strictly as %s', async (value, expected) => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_CLAMP_LIMITS', value);
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().clampLimits).toBe(expected);
  });

  it('rejects an OPENFDA_CLAMP_LIMITS value that is not a boolean word', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_CLAMP_LIMITS', 'maybe');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(() => getServerConfig()).toThrow(/OPENFDA_CLAMP_LIMITS/);
  });

  // #148 — empty optional strings are treated as unset by default unless turned off.
  it('treats blank optional inputs as unset by default', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().blankAsUnset).toBe(true);
  });

  it.each([
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', true],
  ])('reads OPENFDA_BLANK_AS_UNSET=%s strictly as %s', async (value, expected) => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_BLANK_AS_UNSET', value);
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(getServerConfig().blankAsUnset).toBe(expected);
  });

  it('rejects an OPENFDA_BLANK_AS_UNSET value that is not a boolean word', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_BLANK_AS_UNSET', 'maybe');
    const { getServerConfig } = await import('@/config/server-config.js');
    expect(() => getServerConfig()).toThrow(/OPENFDA_BLANK_AS_UNSET/);
  });

  it('rejects "" on optional string inputs when OPENFDA_BLANK_AS_UNSET=false (#148)', async () => {
    vi.stubEnv('OPENFDA_API_KEY', '');
    vi.stubEnv('OPENFDA_BLANK_AS_UNSET', 'false');
    const { searchRecallsTool } = await import(
      '@/mcp-server/tools/definitions/search-recalls.tool.js'
    );
    const { countValuesTool } = await import('@/mcp-server/tools/definitions/count-values.tool.js');
    const { searchDrugApprovalsTool } = await import(
      '@/mcp-server/tools/definitions/search-drug-approvals.tool.js'
    );
    const { getServerConfig } = await import('@/config/server-config.js');
    // As src/index.ts hands it to createApp(): the framework reads "" as unset by itself.
    const input = { blankAsUnset: getServerConfig().blankAsUnset };

    for (const [tool, args] of [
      [searchRecallsTool, { category: 'drug', search: '' }],
      [searchRecallsTool, { category: 'drug', sort: '' }],
      [searchRecallsTool, { category: 'drug', cursor: '' }],
      [searchRecallsTool, { category: 'drug', canvas_id: '' }],
      [searchRecallsTool, { category: 'drug', endpoint: '' }],
      [countValuesTool, { endpoint: 'drug/event', count: 'receivedate', interval: '' }],
      [searchDrugApprovalsTool, { dataset: '' }],
    ] as const) {
      await expect(parsedArguments(tool, args, input), JSON.stringify(args)).rejects.toThrow(
        /^invalid_arguments/,
      );
    }
  });
});
