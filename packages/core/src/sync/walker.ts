import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ignore from 'ignore';
import type { LanguageAdapter } from '../parser/language-adapter.js';
import { toRelativePosix } from '../util/paths.js';

export const DEFAULT_IGNORES: readonly string[] = [
  'node_modules/',
  '.git/',
  '.neatcode/',
  'dist/',
  'build/',
  'coverage/',
  '.next/',
  '.turbo/',
  '*.d.ts',
  '*.generated.ts',
  '*.generated.tsx',
];

export interface WalkOptions {
  repoRoot: string;
  /**
   * One or more adapters. A file is yielded iff at least one adapter's
   * `matches()` returns true. Pass a single adapter for the common case;
   * pass multiple to mix languages (TypeScript + Python, etc.).
   */
  adapter?: LanguageAdapter;
  adapters?: readonly LanguageAdapter[];
  /** Extra ignore patterns merged on top of DEFAULT_IGNORES + .neatcodeignore */
  extraIgnore?: readonly string[];
}

export async function* walkFiles(opts: WalkOptions): AsyncGenerator<string> {
  const root = resolve(opts.repoRoot);
  const ig = ignore();
  ig.add([...DEFAULT_IGNORES]);
  if (opts.extraIgnore && opts.extraIgnore.length > 0) {
    ig.add([...opts.extraIgnore]);
  }

  try {
    const content = await readFile(join(root, '.neatcodeignore'), 'utf-8');
    if (content.trim()) ig.add(content);
  } catch {
    // .neatcodeignore is optional
  }

  const adapters: readonly LanguageAdapter[] = opts.adapters
    ? opts.adapters
    : opts.adapter
      ? [opts.adapter]
      : [];

  yield* walk(root, root, ig, adapters);
}

async function* walk(
  current: string,
  root: string,
  ig: ReturnType<typeof ignore>,
  adapters: readonly LanguageAdapter[],
): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(current, entry.name);
    const relPath = toRelativePosix(fullPath, root);
    if (relPath === '') continue;

    if (entry.isDirectory()) {
      if (ig.ignores(`${relPath}/`)) continue;
      yield* walk(fullPath, root, ig, adapters);
    } else if (entry.isFile()) {
      if (ig.ignores(relPath)) continue;
      if (adapters.some((a) => a.matches(fullPath))) yield fullPath;
    }
  }
}
