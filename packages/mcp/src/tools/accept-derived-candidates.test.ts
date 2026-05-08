import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Database, SkillCandidate } from '@neatcodeai/core';
import { handleAcceptDerivedCandidates } from './accept-derived-candidates.js';
import type { ServerContext } from '../context.js';

function buildCtx(repoRoot: string): ServerContext {
  return {
    cwd: repoRoot,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    repo: { repoRoot, db: null as unknown as Database },
    repoError: null,
  };
}

function payload(res: { content: readonly unknown[] }) {
  const text = (res.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

function decoratorCand(id: string, trigger: string, required: string): SkillCandidate {
  return {
    id,
    primitive: 'decorator-required',
    description: `${trigger} → ${required}`,
    when: { kind: 'class', decorators_include: [trigger] },
    must: { decorator: required },
    evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
    confidence: 'low',
  };
}

function namingCand(id: string, trigger: string, suffix: string): SkillCandidate {
  return {
    id,
    primitive: 'naming-pattern',
    description: `${trigger} → ${suffix}`,
    when: { kind: 'class', decorators_include: [trigger] },
    must: { name_suffix: suffix },
    evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
    confidence: 'low',
  };
}

describe('accept_derived_candidates handler', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ntc-accept-bulk-'));
    mkdirSync(join(tmp, '.neatcode'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('persists multiple candidates in one call', async () => {
    const r = await handleAcceptDerivedCandidates(
      {
        candidates: [
          decoratorCand('decorator-required:Controller->UseGuards', 'Controller', 'UseGuards'),
          namingCand('naming-pattern:Module->suffix:Module', 'Module', 'Module'),
        ],
      },
      buildCtx(tmp),
    );
    const p = payload(r);
    expect(p.ok).toBe(true);
    expect(p.total_in).toBe(2);
    expect(p.total_written).toBe(2);
    expect(p.written).toEqual([
      'decorator-required:Controller->UseGuards',
      'naming-pattern:Module->suffix:Module',
    ]);
    expect(p.already_active).toEqual([]);
    expect(p.previously_rejected).toEqual([]);
    expect(p.path).toBe('.neatcode/skills.yaml');
    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    expect(file).toContain('decorator-required:Controller->UseGuards');
    expect(file).toContain('naming-pattern:Module->suffix:Module');
  });

  it('skips already-active ids, reports them in already_active', async () => {
    writeFileSync(
      join(tmp, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "decorator-required:Controller->UseGuards"\n    primitive: "decorator-required"\n    description: "preset"\n    when:\n      kind: "class"\n      decorators_include: ["Controller"]\n    must:\n      decorator: "UseGuards"\n    scope: "new"\n',
    );
    const r = await handleAcceptDerivedCandidates(
      {
        candidates: [
          decoratorCand('decorator-required:Controller->UseGuards', 'Controller', 'UseGuards'),
          namingCand('naming-pattern:Module->suffix:Module', 'Module', 'Module'),
        ],
      },
      buildCtx(tmp),
    );
    const p = payload(r);
    expect(p.already_active).toEqual(['decorator-required:Controller->UseGuards']);
    expect(p.written).toEqual(['naming-pattern:Module->suffix:Module']);
    expect(p.total_written).toBe(1);
  });

  it('skips previously-rejected ids', async () => {
    writeFileSync(
      join(tmp, '.neatcode', 'skills.rejected.yaml'),
      'rejected:\n  - id: "decorator-required:Controller->UseGuards"\n    rejected_at: "2026-01-01T00:00:00Z"\n',
    );
    const r = await handleAcceptDerivedCandidates(
      {
        candidates: [
          decoratorCand('decorator-required:Controller->UseGuards', 'Controller', 'UseGuards'),
        ],
      },
      buildCtx(tmp),
    );
    const p = payload(r);
    expect(p.previously_rejected).toEqual(['decorator-required:Controller->UseGuards']);
    expect(p.written).toEqual([]);
  });

  it('dedups duplicates within a single batch', async () => {
    const dup = decoratorCand('decorator-required:Controller->UseGuards', 'Controller', 'UseGuards');
    const r = await handleAcceptDerivedCandidates(
      { candidates: [dup, dup, dup] },
      buildCtx(tmp),
    );
    const p = payload(r);
    expect(p.written).toEqual(['decorator-required:Controller->UseGuards']);
    expect(p.already_active).toEqual([
      'decorator-required:Controller->UseGuards',
      'decorator-required:Controller->UseGuards',
    ]);
    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    const matches = file.match(/decorator-required:Controller->UseGuards/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it('honors target=local', async () => {
    const r = await handleAcceptDerivedCandidates(
      {
        candidates: [namingCand('naming-pattern:Module->suffix:Module', 'Module', 'Module')],
        target: 'local',
      },
      buildCtx(tmp),
    );
    const p = payload(r);
    expect(p.path).toBe('.neatcode/skills.local.yaml');
    expect(existsSync(join(tmp, '.neatcode', 'skills.local.yaml'))).toBe(true);
    expect(existsSync(join(tmp, '.neatcode', 'skills.yaml'))).toBe(false);
  });

  it('honors scope=all on the persisted rules', async () => {
    const r = await handleAcceptDerivedCandidates(
      {
        candidates: [decoratorCand('decorator-required:Controller->UseGuards', 'Controller', 'UseGuards')],
        scope: 'all',
      },
      buildCtx(tmp),
    );
    expect(payload(r).scope).toBe('all');
    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    expect(file).toContain('scope: "all"');
  });

  it('rejects schema-invalid items at the Zod boundary', async () => {
    await expect(
      handleAcceptDerivedCandidates(
        { candidates: [{ primitive: 'made-up' }] },
        buildCtx(tmp),
      ),
    ).rejects.toThrow();
  });

  it('rejects empty candidate array (Zod min(1))', async () => {
    await expect(
      handleAcceptDerivedCandidates({ candidates: [] }, buildCtx(tmp)),
    ).rejects.toThrow();
  });

  it('errors cleanly when repo context is null', async () => {
    const ctx: ServerContext = {
      cwd: '/x',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'no repo',
    };
    const r = await handleAcceptDerivedCandidates(
      { candidates: [decoratorCand('decorator-required:Controller->UseGuards', 'Controller', 'UseGuards')] },
      ctx,
    );
    expect(r.isError).toBe(true);
  });
});
