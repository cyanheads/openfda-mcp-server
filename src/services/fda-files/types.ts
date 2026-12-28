/**
 * @fileoverview The shape of a dataset read from files FDA publishes: its
 * records, and the object that loads them. `datasets.ts` lists the datasets.
 * @module services/fda-files/types
 */

/** One value of a field: text or a flag as FDA wrote it, a date as `YYYY-MM-DD`. */
export type FileValue = boolean | string;

/** One record. A blank cell is an absent key, and a list holds records of its own. */
export interface FileRecord {
  readonly [field: string]: FileValue | readonly FileRecord[];
}

/** What a dataset's files hold. */
export interface FileContents {
  /** What `meta.lastUpdated` reports: the month or the newest date the files cover. */
  readonly lastUpdated: string;
  /** The records in file order, which ties in a sort keep. */
  readonly records: readonly FileRecord[];
}

/** One dataset, registered in `datasets.ts`. */
export interface FileDataset {
  /** Its key in `FILE_FIELD_CATALOG`, which holds the fields its records carry. */
  readonly endpoint: string;
  /**
   * Read the dataset's files. The result serves every caller waiting on it, so
   * pass `signal` to each file read: it fires at the deadline all the files share,
   * or when no caller is left. Throw `fileError` for contents that are not what
   * FDA publishes.
   */
  load(signal: AbortSignal): Promise<FileContents>;
}
