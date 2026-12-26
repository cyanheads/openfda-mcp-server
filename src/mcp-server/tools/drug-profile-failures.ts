/**
 * @fileoverview How `openfda_drug_profile` survives a failed sub-query: `settle` turns a
 * failure into a null section and a record of why, a global one (bad key, caller gone) is
 * kept for the handler to rethrow, and `unfilledSections` reduces the rest to one entry per
 * section the profile could not fill.
 * @module mcp-server/tools/drug-profile-failures
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import { truncate } from '@/mcp-server/tools/format-utils.js';

/** Profile sections a sub-query populates — the key degradation is reported under. */
export const SECTIONS = [
  'identity',
  'label',
  'adverse_events',
  'recalls',
  'approval',
  'shortage',
] as const;
type Section = (typeof SECTIONS)[number];

/** A sub-query that failed, kept so the caller learns the section is unknown rather than absent. */
export interface SectionFailure {
  /** Which label lookup failed, for the notice raised when another label is still shown. */
  lookup?: string;
  message: string;
  reason: string;
  section: Section;
  transient: boolean;
}

/**
 * Collects every sub-query failure of one profile run, plus the first global one
 * to rethrow, and holds the caller's signal that decides whether a failure is the
 * caller cancelling.
 */
export interface FailureSink {
  failures: SectionFailure[];
  fatal?: unknown;
  signal: AbortSignal;
}

/**
 * Failures that must never be absorbed into a best-effort null section.
 *
 * Auth, permission, and configuration failures are global — every sub-query fails
 * identically, and reporting them as "no data" describes a server misconfiguration
 * as a misspelled drug. Cancellation means the caller is already gone. Returns the
 * reason to report, or null when the failure is genuinely per-section (a rate limit,
 * a 5xx on one endpoint, a rejected query) and best-effort degradation is correct.
 */
function fatalReason(error: unknown): string | null {
  if (!(error instanceof McpError)) return null;
  if (error.code === JsonRpcErrorCode.Unauthorized) return 'unauthorized';
  if (error.code === JsonRpcErrorCode.Forbidden) return 'forbidden';
  if (error.code === JsonRpcErrorCode.ConfigurationError) return 'configuration_error';
  /**
   * fetchWithTimeout raises an abort of the caller's signal as RequestCancelled
   * tagged with this source.
   */
  if ((error.data as { errorSource?: string } | undefined)?.errorSource === 'FetchAborted') {
    return 'cancelled';
  }
  return null;
}

/**
 * Each endpoint encodes the name differently. Only its HTTP response can
 * establish whether the resulting request URI was too long.
 */
function failureReason(error: unknown): string {
  if (!(error instanceof McpError)) return 'unexpected_error';
  if (error.data?.status === 414) return 'query_too_long';
  if (error.code === JsonRpcErrorCode.Timeout) return 'timeout';
  const reason = error.data?.reason;
  return typeof reason === 'string' ? reason : 'upstream_error';
}

/**
 * Run a best-effort sub-query: resolve to its result, or null on error.
 *
 * Every failure is recorded in `failures` so the response can name the sections it
 * could not fill. A failure `fatalReason` classifies as global is additionally
 * captured in `fatal` — the handler rethrows it after the round rather than
 * rejecting mid-flight, so a second concurrent fatal never becomes an unhandled
 * rejection.
 *
 * Any failure once the caller's signal has fired is the cancellation, whatever
 * shape it arrives in: a cancel landing while `withRetry` sleeps between attempts
 * rejects with the signal's own reason, which carries no `McpError` code for
 * `fatalReason` to recognize.
 *
 * `lookup` names a label lookup, so a failure can be reported by name when
 * another label still fills the section.
 */
export async function settle<T>(
  section: Section,
  fn: () => Promise<T>,
  sink: FailureSink,
  lookup?: string,
): Promise<T | null> {
  try {
    return await fn();
  } catch (error) {
    const fatal = sink.signal.aborted ? 'cancelled' : fatalReason(error);
    if (fatal !== null) sink.fatal ??= error;
    sink.failures.push({
      section,
      reason: fatal ?? failureReason(error),
      transient: error instanceof McpError && defaultIsTransient(error),
      message: truncate(error instanceof Error ? error.message : String(error), 300),
      ...(lookup !== undefined && { lookup }),
    });
    return null;
  }
}

/**
 * The failure to report for each section the profile could not fill, in section order.
 *
 * One entry per section, not per sub-query — the three adverse-event calls share a
 * section. A retry can fill a section only if every failed lookup is transient, so a
 * permanent failure is reported over a transient one, and HTTP 414, which has its own
 * guidance, over both. `filled` names the sections another lookup filled all the same.
 */
export function unfilledSections(
  failures: readonly SectionFailure[],
  filled: ReadonlySet<Section>,
): SectionFailure[] {
  const reported = new Map<Section, SectionFailure>();
  for (const failure of failures) {
    if (filled.has(failure.section)) continue;
    const prior = reported.get(failure.section);
    if (prior?.reason === 'query_too_long' || (prior && !prior.transient && failure.transient)) {
      continue;
    }
    reported.set(failure.section, failure);
  }
  return SECTIONS.flatMap((section) => reported.get(section) ?? []);
}
