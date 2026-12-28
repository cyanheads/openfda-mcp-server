/**
 * @fileoverview Answers a query on a dataset read from files FDA publishes, in the
 * shape openFDA answers one on its own endpoints. Each dataset is held in memory
 * for a few hours, and callers who need it at once share one load.
 * @module services/fda-files/file-datasets
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { internalError, timeout } from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, logger, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import type { OpenFdaQueryParams, OpenFdaResponse } from '@/services/openfda/types.js';
import { FILE_DATASETS } from './datasets.js';
import { matchingRecords, sortRecords } from './file-search.js';
import { FileTable } from './file-table.js';
import type { FileDataset } from './types.js';

/** How long a dataset serves before its files are read again. */
const TTL_MS = 6 * 60 * 60 * 1_000;

/** Well over what the datasets hold together: the cache does not keep an entry above its budget. */
const MAX_BYTES = 32 * 1024 * 1024;

/**
 * Deadline of one load: every file the dataset needs, with their retries. It ends
 * before the deadline of the call that started it (`OPENFDA_CALL_DEADLINE_MS`), so
 * that call reports which file failed.
 */
export const FILE_LOAD_DEADLINE_MS = 45_000;

/** Run `work` on a signal that fires with `signal`, or with a `TimeoutError` after `ms`. */
async function within<T>(
  ms: number,
  signal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new DOMException('The deadline passed.', 'TimeoutError'));
  }, ms);
  try {
    return await work(signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function loadTable(dataset: FileDataset, signal: AbortSignal): Promise<FileTable> {
  const startedAt = Date.now();
  const contents = await within(FILE_LOAD_DEADLINE_MS, signal, (shared) => dataset.load(shared));
  const { endpoint } = dataset;
  logger.info(
    'Loaded a dataset from the files FDA publishes',
    requestContextService.createRequestContext({
      operation: 'loadFileDataset',
      additionalContext: {
        endpoint,
        lastUpdated: contents.lastUpdated,
        records: contents.records.length,
        durationMs: Date.now() - startedAt,
      },
    }),
  );
  return new FileTable(endpoint, contents);
}

/** The registered file datasets behind one cache. */
export class FileDatasets {
  readonly #datasets: ReadonlyMap<string, FileDataset>;
  readonly #tables = new BoundedCache<FileTable>({
    name: 'fda-files',
    maxBytes: MAX_BYTES,
    ttlMs: TTL_MS,
  });

  constructor(datasets: readonly FileDataset[] = FILE_DATASETS) {
    this.#datasets = new Map(datasets.map((dataset) => [dataset.endpoint, dataset]));
  }

  /**
   * One page of `endpoint`'s records, with the error reasons an openFDA query has:
   * `query_error`, `not_sortable`, and `upstream_error` for a file that could not
   * be read. The records are the cached ones: treat them as read-only. The call
   * settles by `deadlineAtMs`, in epoch milliseconds, and its cancellation or
   * deadline leaves a load running for the callers still waiting.
   */
  async query<T>(
    endpoint: string,
    params: OpenFdaQueryParams,
    ctx: Context,
    deadlineAtMs: number,
  ): Promise<OpenFdaResponse<T>> {
    ctx.log.debug('Querying a dataset read from an FDA file', { endpoint, params });
    const table = await this.#table(endpoint, ctx.signal, deadlineAtMs);
    const matched = sortRecords(table, matchingRecords(table, params.search), params.sort);
    // openFDA answers one record when a query names no limit.
    const { limit = 1, skip = 0 } = params;
    return {
      meta: { total: matched.length, skip, limit, lastUpdated: table.lastUpdated },
      results: matched.slice(skip, skip + limit).map((i) => table.records[i] as T),
    };
  }

  async #table(
    endpoint: string,
    signal: AbortSignal | undefined,
    deadlineAtMs: number,
  ): Promise<FileTable> {
    const dataset = this.#datasets.get(endpoint);
    if (!dataset) throw internalError(`No reader is registered for ${endpoint}.`, { endpoint });
    try {
      return await within(Math.max(0, deadlineAtMs - Date.now()), signal, (own) =>
        this.#tables.getOrLoad(endpoint, (shared) => loadTable(dataset, shared), { signal: own }),
      );
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'TimeoutError') || signal?.aborted) {
        throw error;
      }
      throw timeout(`${endpoint} reached its deadline before its file was read.`, {
        reason: 'retry_deadline_exceeded',
        endpoint,
      });
    }
  }
}
