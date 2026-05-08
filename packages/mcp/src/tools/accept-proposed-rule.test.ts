import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Database } from '@neatcodeai/core';
import type { SkillCandidate } from '@neatcodeai/core';
import { handleAcceptProposedRule } from './accept-proposed-rule.js';
import type { ServerContext } from '../context.js';

function buildCtx(repoRoot: string): ServerContext {
  return {
    cwd: repoRoot,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    repo: { repoRoot, db: null as unknown as Database },
    repoError: null,
  };
}

function decoratorCandidate(): SkillCandidate {
  return {
    id: 'decorator-required:Controller->UseGuards',
    primitive: 'decorator-required',
    description: 'Classes with @Controller should also have @UseGuards',
    when: { kind: 'class', decorators_include: ['Controller'] },
    must: { decorator: 'UseGuards' },
    evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
    confidence: 'low',
  };
}

function namingCandidate(): SkillCandidate {
  return {
    id: 'naming-pattern:Controller->suffix:Controller',
    primitive: 'naming-pattern',
    description: 'Classes with @Controller should end with "Controller"',
    when: { kind: 'class', decorators_include: ['Controller'] },
    must: { name_suffix: 'Controller' },
    evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
    confidence: 'low',
  };
}

function payloadOf(result: { content: readonly unknown[] }) {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('accept_proposed_rule handler', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'neatcode-mcp-accept-'));
    mkdirSync(join(tmp, '.neatcode'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('writes a rule to .neatcode/skills.yaml on a fresh repo', async () => {
    const ctx = buildCtx(tmp);
    const result = await handleAcceptProposedRule(
      { candidate: decoratorCandidate() },
      ctx,
    );

    const payload = payloadOf(result);
    expect(payload.ok).toBe(true);
    expect(payload.written).toBe(true);
    expect(payload.already_active).toBe(false);
    expect(payload.path).toBe('.neatcode/skills.yaml');
    expect(payload.id).toBe('decorator-required:Controller->UseGuards');
    expect(payload.scope).toBe('new');

    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    expect(file).toContain('decorator-required:Controller->UseGuards');
    expect(file).toContain('UseGuards');
    expect(file).toContain('scope: "new"');
  });

  it('appends to an existing skills.yaml without clobbering prior rules', async () => {
    const ctx = buildCtx(tmp);
    await handleAcceptProposedRule({ candidate: decoratorCandidate() }, ctx);
    const result = await handleAcceptProposedRule(
      { candidate: namingCandidate() },
      ctx,
    );

    const payload = payloadOf(result);
    expect(payload.written).toBe(true);

    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    expect(file).toContain('decorator-required:Controller->UseGuards');
    expect(file).toContain('naming-pattern:Controller->suffix:Controller');
  });

  it('is idempotent: re-accepting the same id returns already_active:true', async () => {
    const ctx = buildCtx(tmp);
    await handleAcceptProposedRule({ candidate: decoratorCandidate() }, ctx);
    const second = await handleAcceptProposedRule(
      { candidate: decoratorCandidate() },
      ctx,
    );

    const payload = payloadOf(second);
    expect(payload.written).toBe(false);
    expect(payload.already_active).toBe(true);
    expect(payload.ok).toBe(true);

    // File should still contain just one copy of the id (no duplicate).
    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    const matches = file.match(/decorator-required:Controller->UseGuards/g) ?? [];
    expect(matches.length).toBe(1);
  });

  it('honors target="local" by writing to skills.local.yaml', async () => {
    const ctx = buildCtx(tmp);
    const result = await handleAcceptProposedRule(
      { candidate: decoratorCandidate(), target: 'local' },
      ctx,
    );

    const payload = payloadOf(result);
    expect(payload.path).toBe('.neatcode/skills.local.yaml');

    expect(existsSync(join(tmp, '.neatcode', 'skills.local.yaml'))).toBe(true);
    expect(existsSync(join(tmp, '.neatcode', 'skills.yaml'))).toBe(false);
  });

  it('honors scope="all" in the persisted rule', async () => {
    const ctx = buildCtx(tmp);
    const result = await handleAcceptProposedRule(
      { candidate: decoratorCandidate(), scope: 'all' },
      ctx,
    );

    const payload = payloadOf(result);
    expect(payload.scope).toBe('all');

    const file = readFileSync(join(tmp, '.neatcode', 'skills.yaml'), 'utf8');
    expect(file).toContain('scope: "all"');
  });

  it('detects already_active when the id is already in skills.yaml from a prior session', async () => {
    // Simulate a pre-existing file written by a previous `skills accept` run.
    const seed =
      '# preset\nrules:\n  - id: "decorator-required:Controller->UseGuards"\n    primitive: "decorator-required"\n    description: "preset"\n    when:\n      kind: "class"\n      decorators_include: ["Controller"]\n    must:\n      decorator: "UseGuards"\n    scope: "new"\n';
    writeFileSync(join(tmp, '.neatcode', 'skills.yaml'), seed);

    const ctx = buildCtx(tmp);
    const result = await handleAcceptProposedRule(
      { candidate: decoratorCandidate() },
      ctx,
    );

    const payload = payloadOf(result);
    expect(payload.written).toBe(false);
    expect(payload.already_active).toBe(true);
  });

  it('returns errorResult when ctx.repo is null', async () => {
    const ctx: ServerContext = {
      cwd: '/fake',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'No index found',
    };

    const result = await handleAcceptProposedRule(
      { candidate: decoratorCandidate() },
      ctx,
    );
    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
      'No index found',
    );
  });

  it('throws on missing candidate (zod validation)', async () => {
    const ctx = buildCtx(tmp);
    await expect(handleAcceptProposedRule({}, ctx)).rejects.toThrow();
  });

  it('throws on candidate with unknown primitive (zod discriminated union)', async () => {
    const ctx = buildCtx(tmp);
    await expect(
      handleAcceptProposedRule(
        {
          candidate: {
            id: 'x',
            primitive: 'not-a-real-primitive',
            description: '',
            when: {},
            must: {},
            evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
            confidence: 'low',
          },
        },
        ctx,
      ),
    ).rejects.toThrow();
  });
});
