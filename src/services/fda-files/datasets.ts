/**
 * @fileoverview The datasets read from files FDA publishes. Add one here to
 * register it: its fields come from `FILE_FIELD_CATALOG`, and
 * `OpenFdaService.query()` answers its endpoint name from then on.
 * @module services/fda-files/datasets
 */

import { aiEnabledDevices } from './ai-enabled-devices.js';
import { purpleBook } from './purple-book.js';
import { rems } from './rems.js';
import type { FileDataset } from './types.js';

export const FILE_DATASETS: readonly FileDataset[] = [aiEnabledDevices, purpleBook, rems];
