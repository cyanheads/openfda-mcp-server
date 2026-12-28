#!/usr/bin/env node
/**
 * @fileoverview openfda-mcp-server MCP server entry point.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { normalizeEnv } from '@cyanheads/mcp-ts-core/config';
import { getServerConfig } from './config/server-config.js';
import { setCanvas } from './services/canvas/canvas-accessor.js';
import { closeMirrors, scheduleMirrorRefresh } from './services/openfda/mirror/index.js';
import type { MirrorRefreshJob } from './services/openfda/mirror/refresh-schedule.js';
import { initOpenFdaService } from './services/openfda/openfda-service.js';

// Load .env before choosing defaults; exported deployment settings still win.
try {
  process.loadEnvFile();
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
}
// DataCanvas defaults on; set CANVAS_PROVIDER_TYPE=none to disable it.
process.env.CANVAS_PROVIDER_TYPE = normalizeEnv(process.env).CANVAS_PROVIDER_TYPE ?? 'duckdb';

// Tool registration reads server configuration, so import it after loading .env.
const { allToolDefinitions } = await import('./mcp-server/tools/definitions/index.js');

/** The scheduled mirror refresh, when `setup()` registered one; teardown stops it. */
let mirrorRefresh: MirrorRefreshJob | undefined;

await createApp({
  name: 'openfda-mcp-server',
  title: 'openfda-mcp-server',
  tools: allToolDefinitions,
  // No tool calls ctx.requestInput, so no HTTP session state is needed.
  // MCP_SESSION_MODE still overrides this when it carries a meaningful value.
  sessionMode: 'stateless',
  /*
   * A getter, so the framework reads the setting on each call. Read here, an invalid
   * OPENFDA_* value would end the process on a stack trace before setup() can report it
   * in the startup banner.
   */
  input: {
    get blankAsUnset() {
      return getServerConfig().blankAsUnset;
    },
  },
  instructions:
    'Use the openfda_* tools to query openFDA and FDA data files for drugs, food, cosmetics, devices, tobacco, and animal/veterinary products: search adverse events, drug approvals (with Orange Book patents and exclusivities, Complete Response Letters, Purple Book biologics, and REMS programs), drug shortages, device clearances, classifications, and AI-enabled devices, recalls, and tobacco problem reports; look up devices by UDI barcode or model number; look up NDC codes; fetch drug labels; aggregate field counts. Queries use dotted field paths joined by AND/OR with double-quoted phrases (e.g. `patient.drug.medicinalproduct:"aspirin"`). The harmonized `openfda` block sits under `patient.drug` on drug adverse events (`patient.drug.openfda.brand_name`), under `device` on device adverse events, and under `product_codes` on UDI records, is absent from food, cosmetic, animal, tobacco, Orange Book, Complete Response Letter, NSDE, Purple Book, REMS, and AI-device records, and elsewhere exists only where openFDA linked the record to a product, so an `openfda.*` miss does not show the product is absent: also search the endpoint\'s own product field.',
  // Public catalog — serve full landing inventory without requiring auth
  landing: { requireAuth: false },
  skills: 'skills',
  // Double opt-in: nothing is sent unless the user sets MCP_USAGE_REPORTING=true.
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  async setup(core) {
    initOpenFdaService();
    // Optional DataCanvas (CANVAS_PROVIDER_TYPE=duckdb) — undefined when disabled.
    setCanvas(core.canvas);
    // No-op unless OPENFDA_MIRROR_ENABLED and a refresh cron are both set; the
    // initial harvest always runs out-of-band via `bun run mirror:init`.
    mirrorRefresh = await scheduleMirrorRefresh(core.config.mcpTransportType);
  },
  async teardown() {
    // A scheduled refresh writes to the stores, so it is stopped and settled
    // before they close. Mirrors otherwise open lazily on first lookup, and
    // nothing else holds the SQLite files.
    await mirrorRefresh?.stop();
    await closeMirrors();
  },
});
