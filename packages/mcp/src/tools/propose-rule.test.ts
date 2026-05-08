import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@neatcodeai/core';
import { handleProposeRule } from './propose-rule.js';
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
  const dir = mkdtempSync(join(tmpdir(), 'neatcode-propose-'));
  mkdirSync(join(dir, '.neatcode'), { recursive: true });
  return dir;
}

function parsePayload(result: { content: unknown[] }) {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('handleProposeRule', () => {
  it('returns detected:false for a non-rule prompt', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    const result = await handleProposeRule(
      { prompt: 'how does authentication work?' },
      buildCtx(db, repoRoot),
    );
    const p = parsePayload(result);
    expect(p.detected).toBe(false);
    expect(p.proposed_rule).toBeNull();
    db.close();
  });

  it('extracts a decorator-required rule from a positive prompt', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    const result = await handleProposeRule(
      { prompt: 'all classes with @Controller must have @UseGuards' },
      buildCtx(db, repoRoot),
    );
    const p = parsePayload(result);
    expect(p.detected).toBe(true);
    expect(p.proposed_rule.id).toBe('decorator-required:Controller->UseGuards');
    expect(p.already_active).toBe(false);
    expect(p.previously_rejected).toBe(false);
    db.close();
  });

  it('flags already_active when the proposed rule is already in skills.yaml', async () => {
    const repoRoot = makeRepoDir();
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "decorator-required:Controller->UseGuards"\n    primitive: "decorator-required"\n',
    );
    const db = new Database(':memory:');
    const result = await handleProposeRule(
      { prompt: 'classes with @Controller must have @UseGuards' },
      buildCtx(db, repoRoot),
    );
    const p = parsePayload(result);
    expect(p.proposed_rule.id).toBe('decorator-required:Controller->UseGuards');
    expect(p.already_active).toBe(true);
    db.close();
  });

  it('flags previously_rejected when the proposed rule is in rejected.yaml', async () => {
    const repoRoot = makeRepoDir();
    writeFileSync(
      join(repoRoot, '.neatcode', 'skills.rejected.yaml'),
      'rejected:\n  - id: "decorator-required:Controller->UseGuards"\n    rejected_at: "2026-05-03T00:00:00Z"\n',
    );
    const db = new Database(':memory:');
    const result = await handleProposeRule(
      { prompt: 'classes with @Controller must have @UseGuards' },
      buildCtx(db, repoRoot),
    );
    const p = parsePayload(result);
    expect(p.previously_rejected).toBe(true);
    db.close();
  });

  it('returns detected:true with null rule when language but no pattern match', async () => {
    const repoRoot = makeRepoDir();
    const db = new Database(':memory:');
    const result = await handleProposeRule(
      { prompt: 'we should refactor this' },
      buildCtx(db, repoRoot),
    );
    const p = parsePayload(result);
    expect(p.detected).toBe(true);
    expect(p.proposed_rule).toBeNull();
    db.close();
  });
});
