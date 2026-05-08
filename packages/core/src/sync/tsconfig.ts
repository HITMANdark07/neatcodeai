/**
 * Discover tsconfig.json files in a repo and route source files to the most
 * specific one that contains them.
 *
 * Many real-world TS monorepos (Cal.com, Turborepo workspaces, Nx) put one
 * tsconfig per app/package and don't have a root tsconfig. We need every
 * indexed file to be parsed against the correct tsconfig so the
 * TypeChecker sees the right `paths`/`baseUrl`/types — otherwise alias
 * imports like `@/auth/...` won't resolve and the call graph is
 * dominated by INFERRED bare-name fallbacks.
 *
 * This module discovers tsconfigs deterministically (no shelling out to
 * tsc) and exposes a routing function for callers to pick the deepest
 * matching tsconfig per file.
 */

import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const MAX_DEPTH = 3;

/**
 * Filenames we treat as a "primary" tsconfig — the one that meaningfully
 * defines a project. Variants like `tsconfig.build.json`, `tsconfig.test.json`,
 * `tsconfig.eslint.json` are skipped to avoid noise.
 */
const PRIMARY_TSCONFIG_NAMES = new Set(['tsconfig.json']);

/** Directories never recursed into. */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'coverage',
  '.neatcode',
]);

export interface DiscoveredTsConfig {
  /** Absolute path to the tsconfig.json file. */
  path: string;
  /** Absolute path to the directory containing it. */
  dir: string;
}

/**
 * Walk the repo (depth ≤ MAX_DEPTH) and return every primary tsconfig.
 * Sorted with deepest paths first so prefix-matching picks the most
 * specific config for any given file.
 */
export function discoverTsConfigs(repoRoot: string): DiscoveredTsConfig[] {
  const out: DiscoveredTsConfig[] = [];
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: resolve(repoRoot), depth: 0 },
  ];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry) || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      if (PRIMARY_TSCONFIG_NAMES.has(entry)) {
        out.push({ path: full, dir });
        continue;
      }
      if (depth >= MAX_DEPTH) continue;
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  // Deepest first so prefix-matching gets the most specific config.
  out.sort((a, b) => b.dir.length - a.dir.length);
  return out;
}

/**
 * Pick the most specific tsconfig that contains `filePath`, or null if
 * none does. `filePath` and tsconfig dirs must both be absolute.
 */
export function tsconfigForFile(
  filePath: string,
  configs: readonly DiscoveredTsConfig[],
): DiscoveredTsConfig | null {
  // configs is sorted deepest-first → first containing match wins.
  for (const cfg of configs) {
    if (filePath === cfg.dir) return cfg;
    if (filePath.startsWith(cfg.dir + sep)) return cfg;
  }
  return null;
}

/** Convenience: also tells callers whether we should bother with multi-Project at all. */
export function hasAnyTsConfig(repoRoot: string): boolean {
  return existsSync(join(repoRoot, 'tsconfig.json')) ||
    discoverTsConfigs(repoRoot).length > 0;
}

// Internal helper used in case ts-morph requires a directory hint.
export { dirname };
