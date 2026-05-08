import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@neatcodeai/core';
import { handleGetRules } from './get-rules.js';
import type { ServerContext } from '../context.js';

function buildCtx(db: Database, repoRoot: string): ServerContext {
  return {
    cwd: repoRoot,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    repo: { repoRoot, db },
    repoError: null,
  };
}

function seedNestRepo(db: Database): void {
  // 5 NestJS controllers — clears default thresholds
  for (const name of ['Booking', 'User', 'Event', 'Team', 'Payment']) {
    const file = `apps/api/src/${name.toLowerCase()}/${name.toLowerCase()}.controller.ts`;
    db.syncFile(
      file,
      [
        {
          kind: 'file',
          name: `${name.toLowerCase()}.controller.ts`,
          qualified_name: file,
          file_path: file,
          line_start: 1,
          line_end: 30,
        },
        {
          kind: 'class',
          name: `${name}Controller`,
          qualified_name: `${file}::${name}Controller`,
          file_path: file,
          line_start: 5,
          line_end: 25,
          extra: { decorators: ['Controller', 'ApiTags'] },
        },
      ],
      [],
    );
  }
}

function makeRepoDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'neatcode-get-rules-'));
  mkdirSync(join(dir, '.neatcode'), { recursive: true });
  return dir;
}

function parsePayload(result: { content: unknown[] }) {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('handleGetRules', () => {
  it('returns active_rules from skills.yaml + skills.local.yaml with source labels', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedNestRepo(db);
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "rule-team-a"\n    primitive: "naming-pattern"\n',
    );
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.local.yaml'),
      'rules:\n  - id: "rule-local-x"\n    primitive: "naming-pattern"\n',
    );

    const result = await handleGetRules({}, buildCtx(db, repoRoot));
    const payload = parsePayload(result);

    expect(payload.active_rules).toEqual([
      { id: 'rule-team-a', source: 'team' },
      { id: 'rule-local-x', source: 'local' },
    ]);
    db.close();
  });

  it('marks already_active candidates correctly', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedNestRepo(db);
    // Pre-populate with the suffix rule to mark it already_active
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "naming-pattern:Controller->suffix:Controller"\n    primitive: "naming-pattern"\n',
    );

    const result = await handleGetRules({}, buildCtx(db, repoRoot));
    const payload = parsePayload(result);

    const ctrlRule = payload.candidates.find(
      (c: { id: string }) =>
        c.id === 'naming-pattern:Controller->suffix:Controller',
    );
    expect(ctrlRule).toBeDefined();
    expect(ctrlRule.already_active).toBe(true);
    db.close();
  });

  it('omits rejected candidates entirely (filtered upstream by derive)', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedNestRepo(db);
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.rejected.yaml'),
      'rejected:\n  - id: "naming-pattern:Controller->suffix:Controller"\n    rejected_at: "2026-05-03T00:00:00Z"\n',
    );

    const result = await handleGetRules({}, buildCtx(db, repoRoot));
    const payload = parsePayload(result);

    const present = payload.candidates.some(
      (c: { id: string }) =>
        c.id === 'naming-pattern:Controller->suffix:Controller',
    );
    expect(present).toBe(false);
    expect(payload.rejected).toHaveLength(1);
    expect(payload.rejected[0]).toEqual({
      id: 'naming-pattern:Controller->suffix:Controller',
      rejected_at: '2026-05-03T00:00:00Z',
    });
    db.close();
  });

  it('returns sample_matches paths for each candidate', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedNestRepo(db);

    const result = await handleGetRules({}, buildCtx(db, repoRoot));
    const payload = parsePayload(result);

    const decoCand = payload.candidates.find(
      (c: { primitive: string }) => c.primitive === 'decorator-required',
    );
    expect(decoCand?.sample_matches.length).toBeGreaterThan(0);
    expect(decoCand.sample_matches[0]).toMatch(/Controller$/);

    const folderCand = payload.candidates.find(
      (c: { primitive: string }) =>
        c.primitive === 'folder-naming-convention',
    );
    if (folderCand) {
      expect(folderCand.sample_matches.length).toBeGreaterThan(0);
      for (const path of folderCand.sample_matches) {
        expect(path.endsWith(folderCand.must.file_suffix)).toBe(true);
      }
    }
    db.close();
  });

  it('detects frameworks from package.json files', async () => {
    const repoRoot = makeRepoDir();
    writeFileSync(
      join(repoRoot, 'package.json'),
      JSON.stringify({
        name: 'test',
        dependencies: {
          '@nestjs/core': '^11',
          'sequelize-typescript': '^2',
          bullmq: '^5',
        },
      }),
    );
    const db = new Database(':memory:');
    seedNestRepo(db);

    const result = await handleGetRules({}, buildCtx(db, repoRoot));
    const payload = parsePayload(result);

    expect(payload.repo_context).not.toBeNull();
    expect(payload.repo_context.frameworks_detected).toContain('nestjs');
    expect(payload.repo_context.frameworks_detected).toContain(
      'sequelize-typescript',
    );
    expect(payload.repo_context.frameworks_detected).toContain('bullmq');
    db.close();
  });

  it('omits repo_context when include_repo_context=false', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    seedNestRepo(db);

    const result = await handleGetRules(
      { include_repo_context: false },
      buildCtx(db, repoRoot),
    );
    const payload = parsePayload(result);

    expect(payload.repo_context).toBeNull();
    db.close();
  });

  it('returns errorResult when repo context is missing', async () => {
    const ctx: ServerContext = {
      cwd: '/x',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'no repo',
    };
    const result = await handleGetRules({}, ctx);
    expect(result.isError).toBe(true);
  });
});
