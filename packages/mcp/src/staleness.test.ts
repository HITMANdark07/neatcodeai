import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Database } from '@neatcodeai/core';
import { computeStaleness } from './staleness.js';

describe('computeStaleness', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'neatcode-staleness-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('returns null timing fields and zero dirty count when no files indexed', () => {
    const db = new Database(':memory:');
    const s = computeStaleness(db, workDir);
    expect(s.last_sync_at).toBeNull();
    expect(s.seconds_since_sync).toBeNull();
    expect(s.indexed_file_count).toBe(0);
    expect(s.dirty_file_count).toBe(0);
    db.close();
  });

  it('returns ISO timestamp and dirty=0 when files on disk are not newer than index', () => {
    const db = new Database(':memory:');
    mkdirSync(join(workDir, 'src'), { recursive: true });
    writeFileSync(join(workDir, 'src', 'a.ts'), 'export const a = 1;');
    writeFileSync(join(workDir, 'src', 'b.ts'), 'export const b = 2;');
    // Backdate mtimes so disk is older than the recordFile timestamp
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(workDir, 'src', 'a.ts'), past, past);
    utimesSync(join(workDir, 'src', 'b.ts'), past, past);

    db.recordFile('src/a.ts', 'h1', 'ok');
    db.recordFile('src/b.ts', 'h2', 'ok');

    const s = computeStaleness(db, workDir);
    expect(s.indexed_file_count).toBe(2);
    expect(s.dirty_file_count).toBe(0);
    expect(s.last_sync_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(s.seconds_since_sync!).toBeGreaterThanOrEqual(0);
    db.close();
  });

  it('counts files as dirty when their mtime is newer than last_indexed_at', () => {
    const db = new Database(':memory:');
    mkdirSync(join(workDir, 'src'), { recursive: true });
    writeFileSync(join(workDir, 'src', 'a.ts'), 'export const a = 1;');
    writeFileSync(join(workDir, 'src', 'b.ts'), 'export const b = 2;');
    // Backdate both before recording, so neither is dirty by default.
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(workDir, 'src', 'a.ts'), past, past);
    utimesSync(join(workDir, 'src', 'b.ts'), past, past);

    db.recordFile('src/a.ts', 'h1', 'ok');
    db.recordFile('src/b.ts', 'h2', 'ok');

    // Now bump only a.ts forward
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(workDir, 'src', 'a.ts'), future, future);

    const s = computeStaleness(db, workDir);
    expect(s.indexed_file_count).toBe(2);
    expect(s.dirty_file_count).toBe(1);
    db.close();
  });

  it('counts missing files as dirty', () => {
    const db = new Database(':memory:');
    db.recordFile('src/gone.ts', 'h1', 'ok');
    db.recordFile('src/also-gone.ts', 'h2', 'ok');

    const s = computeStaleness(db, workDir);
    expect(s.indexed_file_count).toBe(2);
    expect(s.dirty_file_count).toBe(2);
    db.close();
  });
});
