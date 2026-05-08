import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '@neatcodeai/core';

export interface Staleness {
  last_sync_at: string | null;
  seconds_since_sync: number | null;
  indexed_file_count: number;
  dirty_file_count: number;
}

/**
 * Staleness signal combining time-since-sync with a true mtime-based dirty count.
 * `dirty_file_count` is the number of indexed files whose disk mtime is newer than
 * their last_indexed_at, plus any files that have disappeared from disk. When > 0
 * the index is genuinely behind reality and `neatcode sync` should be run.
 */
export function computeStaleness(db: Database, repoRoot: string): Staleness {
  const files = db.allIndexedFiles();
  const indexed_file_count = files.length;
  const latest = db.latestSyncTimestamp();

  let dirty_file_count = 0;
  for (const f of files) {
    const abs = join(repoRoot, f.file_path);
    try {
      const mtimeSec = statSync(abs).mtimeMs / 1000;
      if (mtimeSec > f.last_indexed_at) dirty_file_count++;
    } catch {
      dirty_file_count++;
    }
  }

  if (latest === null) {
    return {
      last_sync_at: null,
      seconds_since_sync: null,
      indexed_file_count,
      dirty_file_count,
    };
  }

  const last_sync_at = new Date(latest * 1000).toISOString();
  const seconds_since_sync = Math.max(0, Math.floor(Date.now() / 1000 - latest));
  return {
    last_sync_at,
    seconds_since_sync,
    indexed_file_count,
    dirty_file_count,
  };
}
