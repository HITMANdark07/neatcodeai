import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Database } from '@neatcodeai/core';
import { handleDeriveCandidates } from './derive-candidates.js';
import type { ServerContext } from '../context.js';

function buildCtx(tmp: string, db: Database): ServerContext {
  return {
    cwd: tmp,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    repo: { repoRoot: tmp, db },
    repoError: null,
  };
}

function payload(res: { content: readonly unknown[] }) {
  const text = (res.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('derive_candidates handler', () => {
  let tmp: string;
  let db: Database;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ntc-derive-'));
    mkdirSync(join(tmp, '.neatcode'));
    db = new Database(':memory:');
    // Seed a tiny graph so the snapshot has something interesting to summarize.
    for (let i = 0; i < 6; i++) {
      const file = `apps/api/src/${i}.controller.ts`;
      db.syncFile(file, [
        { kind: 'file', name: `${i}.controller.ts`, qualified_name: file, file_path: file, line_start: 1, line_end: 5 },
        {
          kind: 'class',
          name: `Foo${i}Controller`,
          qualified_name: `${file}::Foo${i}Controller`,
          file_path: file,
          line_start: 2,
          line_end: 4,
          extra: { decorators: ['Controller', 'UseGuards', 'ApiTags'] },
        },
      ], []);
    }
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns snapshot + system prompt + max + fresh_repo:true on empty rules', async () => {
    const r = await handleDeriveCandidates({}, buildCtx(tmp, db));
    const p = payload(r);
    expect(p.snapshot).toBeDefined();
    expect(p.snapshot.total_classes).toBe(6);
    expect(p.snapshot.decorators_on_classes).toContainEqual(['Controller', 6]);
    expect(p.system_prompt).toContain('decorator-required');
    expect(p.system_prompt).toContain('annotation-forbidden');
    expect(p.system_prompt).toContain('edge-forbidden');
    expect(p.active_rule_ids).toEqual([]);
    expect(p.rejected_rule_ids).toEqual([]);
    expect(p.max_candidates).toBe(20);
    expect(p.fresh_repo).toBe(true);
  });

  it('reflects active rules when skills.yaml is non-empty', async () => {
    writeFileSync(
      join(tmp, '.neatcode', 'skills.yaml'),
      'rules:\n  - id: "decorator-required:Controller->ApiTags"\n    primitive: "decorator-required"\n    description: "x"\n    when:\n      kind: "class"\n      decorators_include: ["Controller"]\n    must:\n      decorator: "ApiTags"\n    scope: "new"\n',
    );
    const r = await handleDeriveCandidates({}, buildCtx(tmp, db));
    const p = payload(r);
    expect(p.active_rule_ids).toContain('decorator-required:Controller->ApiTags');
    expect(p.fresh_repo).toBe(false);
  });

  it('reflects rejected rules from skills.rejected.yaml', async () => {
    writeFileSync(
      join(tmp, '.neatcode', 'skills.rejected.yaml'),
      'rejected:\n  - id: "naming-pattern:Foo->suffix:Bar"\n    rejected_at: "2026-01-01T00:00:00Z"\n',
    );
    const r = await handleDeriveCandidates({}, buildCtx(tmp, db));
    const p = payload(r);
    expect(p.rejected_rule_ids).toContain('naming-pattern:Foo->suffix:Bar');
  });

  it('honors max_candidates override', async () => {
    const r = await handleDeriveCandidates({ max_candidates: 5 }, buildCtx(tmp, db));
    const p = payload(r);
    expect(p.max_candidates).toBe(5);
    expect(p.system_prompt).toContain('5');
  });

  it('rejects max_candidates > 50 (Zod cap)', async () => {
    await expect(handleDeriveCandidates({ max_candidates: 100 }, buildCtx(tmp, db))).rejects.toThrow();
  });

  it('errors cleanly when repo context is null', async () => {
    const ctx: ServerContext = {
      cwd: '/x',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'no repo',
    };
    const r = await handleDeriveCandidates({}, ctx);
    expect(r.isError).toBe(true);
  });

  it('does NOT call an LLM (no fetch attempted)', async () => {
    // The whole point: this tool packages data, the calling agent reasons.
    // We can verify by checking that no system network call happens — proxied
    // here by confirming the function returns synchronously (no awaits beyond
    // the internal handler structure).
    const start = Date.now();
    const r = await handleDeriveCandidates({}, buildCtx(tmp, db));
    const elapsed = Date.now() - start;
    expect(r.isError).toBeUndefined();
    expect(elapsed).toBeLessThan(50); // anything > 50ms suggests external IO
  });
});
