import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@neatcodeai/core';
import { handleValidateDiff } from './validate-diff.js';
import type { ServerContext } from '../context.js';

function buildCtx(db: Database, repoRoot: string): ServerContext {
  return {
    cwd: repoRoot,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    repo: { repoRoot, db },
    repoError: null,
  };
}

function makeRepoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neatcode-validate-'));
  mkdirSync(join(dir, '.neatcode'), { recursive: true });
  return dir;
}

function writeRules(repoRoot: string): void {
  writeFileSync(
    join(repoRoot, '.neatcode', 'skills.yaml'),
    `rules:
  - id: "naming-pattern:Controller->suffix:Controller"
    primitive: "naming-pattern"
    description: "@Controller classes end in Controller"
    when:
      kind: "class"
      decorators_include: ["Controller"]
    must:
      name_suffix: "Controller"
    scope: "new"
`,
  );
}

function parsePayload(result: { content: unknown[] }) {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('handleValidateDiff', () => {
  it('returns no violations when no rules are configured', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    const result = await handleValidateDiff({}, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.rule_count).toBe(0);
    expect(p.violations).toEqual([]);
    db.close();
  });

  it('runs whole-repo baseline when no changes provided', async () => {
    const repoRoot = makeRepoDir();
    writeRules(repoRoot);
    const db = new Database(':memory:');
    db.syncFile(
      'src/auth.ts',
      [
        {
          kind: 'class',
          name: 'AuthHandler',
          qualified_name: 'src/auth.ts::AuthHandler',
          file_path: 'src/auth.ts',
          line_start: 1,
          line_end: 5,
          extra: { decorators: ['Controller'] },
        },
      ],
      [],
    );

    const result = await handleValidateDiff({}, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.mode).toBe('repo');
    expect(p.violations).toHaveLength(1);
    expect(p.violations[0].rule_id).toBe(
      'naming-pattern:Controller->suffix:Controller',
    );
    db.close();
  });

  it('flags new violations from a planned diff and grandfathers existing ones', async () => {
    const repoRoot = makeRepoDir();
    writeRules(repoRoot);
    const db = new Database(':memory:');
    // Pre-existing offender that survives the diff
    db.syncFile(
      'src/auth.ts',
      [
        {
          kind: 'class',
          name: 'AuthHandler',
          qualified_name: 'src/auth.ts::AuthHandler',
          file_path: 'src/auth.ts',
          line_start: 1,
          line_end: 5,
          extra: { decorators: ['Controller'] },
        },
      ],
      [],
    );

    const newFile = `import { Controller } from '@nestjs/common';
@Controller()
export class BookingThing {}
`;
    const result = await handleValidateDiff(
      { changes: [{ path: 'src/booking.ts', content: newFile }] },
      buildCtx(db, repoRoot),
    );
    const p = parsePayload(result);
    expect(p.mode).toBe('diff');
    expect(p.baseline_count).toBe(1);
    // The new file introduces a new offender; pre-existing AuthHandler is grandfathered.
    expect(p.violations.length).toBeGreaterThanOrEqual(1);
    const ids = p.violations.map((v: { rule_id: string }) => v.rule_id);
    expect(ids).toContain('naming-pattern:Controller->suffix:Controller');
    // The pre-existing offender should not surface.
    const offenders = p.violations.map(
      (v: { location: { qualified_name?: string } }) =>
        v.location.qualified_name,
    );
    expect(offenders).not.toContain('src/auth.ts::AuthHandler');
    db.close();
  });

  it('includes the four-option suggestions block', async () => {
    const repoRoot = makeRepoDir();
    writeRules(repoRoot);
    const db = new Database(':memory:');
    const result = await handleValidateDiff({}, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.options).toMatchObject({
      exception: expect.any(String),
      time_bounded: expect.any(String),
      supersede: expect.any(String),
      abort: expect.any(String),
    });
    db.close();
  });
});

describe('handleValidateDiff: pagination (fix for S30)', () => {
  function seedManyOffenders(repoRoot: string, db: Database, count: number): void {
    writeRules(repoRoot);
    const files: { kind: 'class'; name: string; qualified_name: string; file_path: string; line_start: number; line_end: number; extra: { decorators: string[] } }[] = [];
    for (let i = 0; i < count; i++) {
      const file = `src/auth-${i}.ts`;
      db.syncFile(file, [
        {
          kind: 'class',
          name: `AuthHandler${i}`,
          qualified_name: `${file}::AuthHandler${i}`,
          file_path: file,
          line_start: 1,
          line_end: 5,
          extra: { decorators: ['Controller'] },
        },
      ], []);
    }
    return undefined as unknown as void;
    void files;
  }

  it('returns total_violations + truncated:false when under default limit (50)', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedManyOffenders(repoRoot, db, 10);
    const result = await handleValidateDiff({}, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.violations).toHaveLength(10);
    expect(p.total_violations).toBe(10);
    expect(p.truncated).toBe(false);
    db.close();
  });

  it('truncates violations to default 50 when total exceeds limit', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedManyOffenders(repoRoot, db, 200);
    const result = await handleValidateDiff({}, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.violations).toHaveLength(50);
    expect(p.total_violations).toBe(200);
    expect(p.truncated).toBe(true);
    db.close();
  });

  it('honors explicit limit override', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedManyOffenders(repoRoot, db, 200);
    const result = await handleValidateDiff({ limit: 25 }, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.violations).toHaveLength(25);
    expect(p.total_violations).toBe(200);
    expect(p.truncated).toBe(true);
    db.close();
  });

  it('rejects limit > 500 (Zod max)', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedManyOffenders(repoRoot, db, 10);
    await expect(
      handleValidateDiff({ limit: 999 }, buildCtx(db, repoRoot)),
    ).rejects.toThrow();
    db.close();
  });

  it('honors max limit of 500 exactly', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedManyOffenders(repoRoot, db, 10);
    const result = await handleValidateDiff({ limit: 500 }, buildCtx(db, repoRoot));
    const p = parsePayload(result);
    expect(p.violations).toHaveLength(10);
    expect(p.truncated).toBe(false);
    db.close();
  });
});
