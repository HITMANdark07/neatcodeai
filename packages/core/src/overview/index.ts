/**
 * REPO_OVERVIEW.md generation entry point.
 *
 * `writeRepoOverview(db, repoRoot)` collects the data and atomically
 * writes `.neatcode/REPO_OVERVIEW.md`. Called from `neatcode init` and
 * `neatcode sync` after indexing completes.
 */

import { join } from 'node:path';
import type { Database } from '../schema/database.js';
import { atomicWrite } from '../skills/files.js';
import { collectOverviewData } from './collect.js';
import { renderRepoOverview } from './render.js';

export { renderRepoOverview } from './render.js';
export { collectOverviewData } from './collect.js';
export type { OverviewData } from './render.js';

export const REPO_OVERVIEW_FILENAME = 'REPO_OVERVIEW.md';

export function repoOverviewPath(repoRoot: string): string {
  return join(repoRoot, '.neatcode', REPO_OVERVIEW_FILENAME);
}

export function writeRepoOverview(db: Database, repoRoot: string): string {
  const data = collectOverviewData(db, repoRoot);
  const md = renderRepoOverview(data);
  atomicWrite(repoOverviewPath(repoRoot), md);
  return md;
}
