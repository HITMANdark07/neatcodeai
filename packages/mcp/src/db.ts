import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from '@neatcodeai/core';

export function openReadOnlyDb(repoRoot: string): Database {
  const dbPath = join(repoRoot, '.neatcode', 'graph.db');
  if (!existsSync(dbPath)) {
    throw new Error(
      `No neatcode index at ${dbPath}. Run 'neatcode sync' to create one.`,
    );
  }
  return new Database(dbPath, { readonly: true });
}
