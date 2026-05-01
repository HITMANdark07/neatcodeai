import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '@neetcode/core';

export function openReadOnlyDb(repoRoot: string): Database {
  const dbPath = join(repoRoot, '.neetcode', 'graph.db');
  if (!existsSync(dbPath)) {
    throw new Error(
      `No neetcode index at ${dbPath}. Run 'neetcode sync' to create one.`,
    );
  }
  return new Database(dbPath, { readonly: true });
}
