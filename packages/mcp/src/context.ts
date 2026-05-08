import { join } from 'node:path';
import type { Database } from '@neatcodeai/core';
import type { Logger } from './log.js';
import { createLogger } from './log.js';
import { openReadOnlyDb } from './db.js';
import { findRepoRoot } from './repo.js';

export interface RepoContext {
  repoRoot: string;
  db: Database;
}

export interface ServerContext {
  cwd: string;
  log: Logger;
  repo: RepoContext | null;
  repoError: string | null;
}

export function buildContext(cwd: string): ServerContext {
  const repoRoot = findRepoRoot(cwd);
  if (!repoRoot) {
    const log = createLogger();
    const repoError = `No .neatcode/ directory found by walking up from ${cwd}. Run 'neatcode init' first.`;
    log.warn('repo not found', { cwd });
    return { cwd, log, repo: null, repoError };
  }
  const log = createLogger({ filePath: join(repoRoot, '.neatcode', 'mcp.log') });
  try {
    const db = openReadOnlyDb(repoRoot);
    log.info('repo opened', { repoRoot });
    return { cwd, log, repo: { repoRoot, db }, repoError: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.error('failed to open db', { error: msg });
    return { cwd, log, repo: null, repoError: msg };
  }
}
