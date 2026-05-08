import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@neatcodeai/core';
import { handleGetRepoOverview } from './get-repo-overview.js';
import type { ServerContext } from '../context.js';

function buildCtx(db: Database, repoRoot = '/fake'): ServerContext {
  return {
    cwd: repoRoot,
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    repo: { repoRoot, db },
    repoError: null,
  };
}

function makeRepoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neatcode-overview-'));
  mkdirSync(join(dir, '.neatcode'), { recursive: true });
  return dir;
}

function getText(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content[0]!.text;
}

function seedSmallDb(): Database {
  const db = new Database(':memory:');
  // File 1: src/billing.ts with a class + method
  db.syncFile(
    'src/billing.ts',
    [
      {
        kind: 'class',
        name: 'BillingController',
        qualified_name: 'src/billing.ts::BillingController',
        file_path: 'src/billing.ts',
        line_start: 5,
        line_end: 30,
      },
      {
        kind: 'method',
        name: 'refund',
        qualified_name: 'src/billing.ts::BillingController.refund',
        file_path: 'src/billing.ts',
        line_start: 12,
        line_end: 20,
        parent_qualified: 'src/billing.ts::BillingController',
      },
    ],
    [
      {
        kind: 'calls',
        source_qualified: 'src/billing.ts::BillingController.refund',
        target_qualified: 'src/billing.ts::BillingController',
        file_path: 'src/billing.ts',
        line: 15,
      },
      {
        kind: 'calls',
        source_qualified: 'src/billing.ts::BillingController.refund',
        target_qualified: 'src/billing.ts::BillingController',
        file_path: 'src/billing.ts',
        line: 16,
      },
    ],
  );
  db.recordFile('src/billing.ts', 'hash1', 'ok');

  // File 2: lib/util.ts with a function
  db.syncFile(
    'lib/util.ts',
    [
      {
        kind: 'function',
        name: 'formatMoney',
        qualified_name: 'lib/util.ts::formatMoney',
        file_path: 'lib/util.ts',
        line_start: 3,
        line_end: 8,
      },
    ],
    [
      {
        kind: 'calls',
        source_qualified: 'src/billing.ts::BillingController.refund',
        target_qualified: 'lib/util.ts::formatMoney',
        file_path: 'src/billing.ts',
        line: 17,
      },
    ],
  );
  db.recordFile('lib/util.ts', 'hash2', 'ok');

  return db;
}

describe('get_repo_overview handler', () => {
  it('output starts with heading and contains all sections', async () => {
    const db = seedSmallDb();
    const ctx = buildCtx(db);

    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    expect(text.startsWith('# Repo Overview')).toBe(true);
    expect(text).toContain('## Node counts by kind');
    expect(text).toContain('## Top symbols by incoming references');
    expect(text).toContain('## Top-level directories');
    db.close();
  });

  it('reports correct counts', async () => {
    const db = seedSmallDb();
    const ctx = buildCtx(db);

    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    // 2 files indexed
    expect(text).toContain('**Files indexed:** 2');
    // 3 nodes total (BillingController, refund, formatMoney), 3 edges total
    expect(text).toContain('**Nodes:** 3 | **Edges:** 3');
    // Kind counts: class:1, function:1, method:1 (sorted: count desc then kind asc)
    expect(text).toContain('- class: 1');
    expect(text).toContain('- function: 1');
    expect(text).toContain('- method: 1');
    // Directories: lib, src
    expect(text).toContain('- lib');
    expect(text).toContain('- src');
    db.close();
  });

  it('formats top symbol entries with qualified_name, kind, and edge count, ordered by count desc', async () => {
    const db = seedSmallDb();
    const ctx = buildCtx(db);

    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    // BillingController has 2 incoming, formatMoney has 1
    const billingLine =
      '- `src/billing.ts::BillingController` (class, src/billing.ts:5) — 2 refs';
    const formatLine =
      '- `lib/util.ts::formatMoney` (function, lib/util.ts:3) — 1 refs';

    expect(text).toContain(billingLine);
    expect(text).toContain(formatLine);

    // BillingController must appear before formatMoney
    const billingIdx = text.indexOf(billingLine);
    const formatIdx = text.indexOf(formatLine);
    expect(billingIdx).toBeGreaterThan(-1);
    expect(formatIdx).toBeGreaterThan(billingIdx);
    db.close();
  });

  it('appends a dirty-index notice when indexed files are missing on disk', async () => {
    const db = seedSmallDb();
    const ctx = buildCtx(db);

    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    // /fake doesn't exist → both seeded files count as dirty
    expect(text).toContain('**Notice:**');
    expect(text).toContain('2 files changed since last sync');
    expect(text).toContain('`neatcode sync`');
    db.close();
  });

  it('returns error when repo is missing', async () => {
    const ctx: ServerContext = {
      cwd: '/fake',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'No index found',
    };

    const result = await handleGetRepoOverview({}, ctx);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
      'No index found',
    );
  });

  it('shows Skills section with active/candidates/rejected/unreviewed counts', async () => {
    const repoRoot = makeRepoDir();
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "active-a"\n    primitive: "naming-pattern"\n',
    );
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.candidates.yaml'),
      'candidates:\n  - id: "active-a"\n  - id: "rejected-b"\n  - id: "fresh-c"\n',
    );
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.rejected.yaml'),
      'rejected:\n  - id: "rejected-b"\n    rejected_at: "2026-05-03T00:00:00Z"\n',
    );

    const db = seedSmallDb();
    const ctx = buildCtx(db, repoRoot);
    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    expect(text).toContain('## Skills');
    expect(text).toContain('- active: 1');
    expect(text).toContain('- candidates: 3');
    expect(text).toContain('- rejected: 1');
    expect(text).toContain('- unreviewed: 1');
    expect(text).toContain('1 unreviewed candidate');
    db.close();
  });

  it('omits the unreviewed prompt when everything has been reviewed', async () => {
    const repoRoot = makeRepoDir();
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "x"\n    primitive: "naming-pattern"\n',
    );
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.candidates.yaml'),
      'candidates:\n  - id: "x"\n',
    );

    const db = seedSmallDb();
    const ctx = buildCtx(db, repoRoot);
    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    expect(text).toContain('## Skills');
    expect(text).toContain('- unreviewed: 0');
    expect(text).not.toContain('unreviewed candidate');
    db.close();
  });

  it('truncates output to <= 6144 bytes and appends marker', async () => {
    const db = new Database(':memory:');

    // Seed many files, each in its own top-level directory, with long
    // qualified_names so that the resulting Markdown blob exceeds 6144 bytes.
    // 50 files -> 50 top-level directories -> "Top-level directories" section
    // alone will be quite large. Plus 50 nodes for "Top symbols" content.
    const NUM_FILES = 80;
    for (let i = 0; i < NUM_FILES; i++) {
      const dir = `directory_with_a_reasonably_long_name_number_${i.toString().padStart(3, '0')}`;
      const file = `${dir}/some_module/sub_module/file_with_long_name.ts`;
      const className = `VeryLongClassNameForTestingTruncation${i.toString().padStart(3, '0')}`;
      const methodName = `aMethodWithAReasonablyLongName${i.toString().padStart(3, '0')}`;
      const classQualified = `${file}::${className}`;
      const methodQualified = `${file}::${className}.${methodName}`;

      db.syncFile(
        file,
        [
          {
            kind: 'class',
            name: className,
            qualified_name: classQualified,
            file_path: file,
            line_start: 10,
            line_end: 100,
          },
          {
            kind: 'method',
            name: methodName,
            qualified_name: methodQualified,
            file_path: file,
            line_start: 20,
            line_end: 50,
            parent_qualified: classQualified,
          },
        ],
        // Many edges target the class, varying counts so ordering is stable
        Array.from({ length: NUM_FILES - i }, (_, k) => ({
          kind: 'calls' as const,
          source_qualified: methodQualified,
          target_qualified: classQualified,
          file_path: file,
          line: 21 + k,
        })),
      );
      db.recordFile(file, `hash${i}`, 'ok');
    }

    const ctx = buildCtx(db);
    const result = await handleGetRepoOverview({}, ctx);
    const text = getText(result as { content: Array<{ type: string; text: string }> });

    // Body cap is 6144; staleness footer adds ~200 bytes after
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(6500);
    expect(text).toContain('_…truncated_');
    db.close();
  });
});
