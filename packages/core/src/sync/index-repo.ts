import { readFile } from 'node:fs/promises';
import { walkFiles } from './walker.js';
import { hashContent } from './hash.js';
import { toRelativePosix } from '../util/paths.js';
import type {
  BatchInput,
  LanguageAdapter,
  ParsedFile,
} from '../parser/language-adapter.js';
import type { Database } from '../schema/database.js';

export interface IndexResult {
  filesScanned: number;
  filesIndexed: number;
  filesSkipped: number;
  filesFailed: number;
  nodes: number;
  edges: number;
  durationMs: number;
}

export interface IndexOptions {
  repoRoot: string;
  db: Database;
  /**
   * One or more language adapters. Each file is routed to the first
   * adapter whose `matches()` returns true. Pass a single adapter for the
   * common TypeScript-only case; pass multiple to mix languages.
   */
  adapter: LanguageAdapter | LanguageAdapter[];
  /** Force re-parse even if file hash unchanged */
  force?: boolean;
  /** Called after every file is processed */
  onProgress?: (filesScanned: number, currentFile: string) => void;
}

/**
 * Walk the repo, parse each file via its matching adapter, and persist
 * nodes + edges to the graph DB.
 *
 * Adapters that need cross-file resolution (TypeScript with multi-tsconfig
 * Projects, future Python with Pyright session, etc.) implement
 * `parseBatch`. indexRepo collects all files an adapter claims and hands
 * them off as a batch. Adapters without batch needs use the default
 * per-file `parse()` path.
 *
 * Files unchanged since the last sync (same content hash) are skipped.
 */
export async function indexRepo(opts: IndexOptions): Promise<IndexResult> {
  const start = Date.now();
  const result: IndexResult = {
    filesScanned: 0,
    filesIndexed: 0,
    filesSkipped: 0,
    filesFailed: 0,
    nodes: 0,
    edges: 0,
    durationMs: 0,
  };

  const adapters: LanguageAdapter[] = Array.isArray(opts.adapter)
    ? opts.adapter
    : [opts.adapter];

  // Per-adapter buckets: changed files (to parse) and skipped files (loaded
  // for cross-file resolution context but already up-to-date in the DB).
  const buckets = new Map<
    LanguageAdapter,
    {
      toParse: Array<{ fullPath: string; relPath: string; source: string; hash: string }>;
      contextOnly: BatchInput[]; // unchanged files; inform resolution but we won't re-emit edges
    }
  >();
  for (const a of adapters) buckets.set(a, { toParse: [], contextOnly: [] });

  function adapterFor(path: string): LanguageAdapter | null {
    for (const a of adapters) if (a.matches(path)) return a;
    return null;
  }

  // Phase 1 — walk + bucket. We collect everything first so adapters can
  // batch (and load full project context for cross-file resolution).
  for await (const fullPath of walkFiles({
    repoRoot: opts.repoRoot,
    adapters,
  })) {
    result.filesScanned += 1;
    const relPath = toRelativePosix(fullPath, opts.repoRoot);
    const adapter = adapterFor(fullPath);
    if (!adapter) {
      // walkFiles only yields files some adapter matches, but defensive.
      continue;
    }

    let source: string;
    try {
      source = await readFile(fullPath, 'utf-8');
    } catch {
      result.filesFailed += 1;
      opts.onProgress?.(result.filesScanned, relPath);
      continue;
    }

    const hash = hashContent(source);
    const bucket = buckets.get(adapter)!;

    if (!opts.force) {
      const existingHash = opts.db.getFileHash(relPath);
      if (existingHash === hash) {
        result.filesSkipped += 1;
        opts.onProgress?.(result.filesScanned, relPath);
        bucket.contextOnly.push({ path: fullPath, source });
        continue;
      }
    }

    bucket.toParse.push({ fullPath, relPath, source, hash });
  }

  // Phase 2 — per adapter, dispatch through parseBatch (if implemented) or
  // a per-file loop. parseBatch sees BOTH changed files and unchanged
  // context files so its TypeChecker has full project visibility, but only
  // changed files actually have their nodes/edges persisted.
  for (const adapter of adapters) {
    const bucket = buckets.get(adapter)!;
    if (bucket.toParse.length === 0) continue;

    const allInputs: BatchInput[] = [
      ...bucket.toParse.map((f) => ({ path: f.fullPath, source: f.source })),
      ...bucket.contextOnly,
    ];

    let parsed: Map<string, ParsedFile> | null = null;
    if (adapter.parseBatch) {
      try {
        parsed = adapter.parseBatch(opts.repoRoot, allInputs);
      } catch (err) {
        // Whole-batch failure — fall through to per-file. Rare.
        parsed = null;
        const msg = err instanceof Error ? err.message : String(err);
        for (const f of bucket.toParse) {
          opts.db.recordFile(f.relPath, f.hash, 'failed', msg);
          result.filesFailed += 1;
          opts.onProgress?.(result.filesScanned, f.relPath);
        }
        continue;
      }
    }

    for (const f of bucket.toParse) {
      let fileResult: ParsedFile | undefined;
      if (parsed) {
        fileResult = parsed.get(f.fullPath);
        if (!fileResult) {
          // parseBatch dropped this file — treat as failure.
          opts.db.recordFile(f.relPath, f.hash, 'failed', 'parse failed in batch');
          result.filesFailed += 1;
          opts.onProgress?.(result.filesScanned, f.relPath);
          continue;
        }
      } else {
        try {
          fileResult = adapter.parse(f.fullPath, f.source, opts.repoRoot);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          opts.db.recordFile(f.relPath, f.hash, 'failed', msg);
          result.filesFailed += 1;
          opts.onProgress?.(result.filesScanned, f.relPath);
          continue;
        }
      }
      opts.db.syncFile(f.relPath, fileResult.nodes, fileResult.edges);
      opts.db.recordFile(f.relPath, f.hash, 'ok');
      result.filesIndexed += 1;
      result.nodes += fileResult.nodes.length;
      result.edges += fileResult.edges.length;
      opts.onProgress?.(result.filesScanned, f.relPath);
    }
  }

  result.durationMs = Date.now() - start;
  return result;
}
