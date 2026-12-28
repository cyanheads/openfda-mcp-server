/**
 * @fileoverview The one licensed block in openFDA's data, and what this server
 * does with it. GMDN term codes, names, and definitions belong to The GMDN
 * Agency, and openFDA excepts them from the CC0 dedication the rest of its data
 * carries (https://open.fda.gov/license/). `device/udi` holds them in
 * `gmdn_terms`, so no record leaves the service with the block, and no sort puts
 * one of its values in a `next_cursor`. A `search` on the block filters, and a
 * count of it tallies, as on any other field. The bulk mirror keeps the same
 * content off disk by its own check (`mirror/datasets.ts`).
 * @module services/openfda/gmdn-terms
 */

import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';

/** The endpoint whose records carry the block, and the block's key on each. */
const GMDN_ENDPOINT = 'device/udi';
const GMDN_BLOCK = 'gmdn_terms';

/** Whether a dotted record path is the block or beneath it. No other endpoint has a field of that name. */
export function isGmdnPath(path: string): boolean {
  return path === GMDN_BLOCK || path.startsWith(`${GMDN_BLOCK}.`);
}

/** `rows` as openFDA answered them, less the block on each `device/udi` record. */
export function withoutGmdnTerms(
  endpoint: string,
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (endpoint !== GMDN_ENDPOINT) return rows;
  return rows.map(({ [GMDN_BLOCK]: _licensed, ...row }) => row);
}

/**
 * The `not_sortable` error for a `device/udi` sort whose `keys` name the block,
 * or `undefined`. Taking the block off the records does not cover this: openFDA
 * links the next page by the last record's sort values, so `next_cursor` would
 * hold the term itself.
 */
export function gmdnSortRefusal(endpoint: string, keys: readonly string[]): McpError | undefined {
  if (endpoint !== GMDN_ENDPOINT) return;
  const field = keys.find(isGmdnPath);
  if (field === undefined) return;
  const hint = `Sort on a different field; openfda_describe_fields for ${endpoint} lists each field's sortAs expression.`;
  return validationError(
    `This server does not sort ${endpoint} by "${field}": GMDN terms are licensed, and next_cursor would carry the one a page ends on. ${hint}`,
    { reason: 'not_sortable', endpoint, field, recovery: { hint } },
  );
}
