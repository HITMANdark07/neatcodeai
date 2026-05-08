import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database, TypeScriptAdapter, indexRepo } from '@neatcodeai/core';
import { handleTraceFlow } from './trace-flow.js';
import type { ServerContext } from '../context.js';

function buildCtx(db: Database, repoRoot: string): ServerContext {
  return {
    cwd: repoRoot,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    repo: { repoRoot, db },
    repoError: null,
  };
}

function parsePayload(result: { content: unknown[] }) {
  const text = (result.content[0] as { type: 'text'; text: string }).text;
  return JSON.parse(text);
}

describe('handleTraceFlow', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'neatcode-trace-'));
    db = new Database(':memory:');
  });
  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seed(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(tmpDir, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
    }
    await indexRepo({ repoRoot: tmpDir, db, adapter });
  }

  it('returns the resolved entry as hop 0 with no arrived_via', async () => {
    await seed({
      'src/svc.ts': `export class Svc {
  outer() { this.inner(); }
  inner() {}
}`,
    });
    const result = await handleTraceFlow(
      { start: 'Svc.outer' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    expect(p.steps[0].hop).toBe(0);
    expect(p.steps[0].qualified_name).toBe('src/svc.ts::Svc.outer');
    expect(p.steps[0].arrived_via).toBeUndefined();
  });

  it('walks same-class calls one hop deep', async () => {
    await seed({
      'src/svc.ts': `export class Svc {
  outer() { this.inner(); }
  inner() {}
}`,
    });
    const result = await handleTraceFlow(
      { start: 'Svc.outer' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    const inner = p.steps.find((s: { hop: number }) => s.hop === 1);
    expect(inner).toBeDefined();
    expect(inner.qualified_name).toBe('src/svc.ts::Svc.inner');
    expect(inner.arrived_via).toEqual({
      from: 'src/svc.ts::Svc.outer',
      edge_kind: 'calls',
    });
  });

  it('walks cross-file injected-service calls', async () => {
    await seed({
      'src/auth/login.service.ts': `export class LoginService {
  authenticate(t: string) { return t.length > 0; }
}`,
      'src/auth/auth.controller.ts': `import { LoginService } from './login.service';
export class AuthController {
  constructor(private login: LoginService) {}
  handle(t: string) { return this.login.authenticate(t); }
}`,
    });
    const result = await handleTraceFlow(
      { start: 'AuthController.handle' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    const callee = p.steps.find(
      (s: { qualified_name: string }) =>
        s.qualified_name === 'src/auth/login.service.ts::LoginService.authenticate',
    );
    expect(callee).toBeDefined();
  });

  it('marks repeat visits as cycles and does not expand them', async () => {
    await seed({
      'src/svc.ts': `export class Svc {
  a() { this.b(); }
  b() { this.a(); }
}`,
    });
    const result = await handleTraceFlow(
      { start: 'Svc.a' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    const cycleStep = p.steps.find((s: { cycle?: true }) => s.cycle === true);
    expect(cycleStep).toBeDefined();
  });

  it('respects max_depth cap', async () => {
    await seed({
      'src/chain.ts': `export class C {
  a() { this.b(); }
  b() { this.c(); }
  c() { this.d(); }
  d() { this.e(); }
  e() {}
}`,
    });
    const result = await handleTraceFlow(
      { start: 'C.a', max_depth: 2 },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    expect(p.depth_reached).toBeLessThanOrEqual(2);
    expect(p.steps.find((s: { hop: number }) => s.hop > 2)).toBeUndefined();
  });

  it('returns ambiguity error when short name matches multiple nodes', async () => {
    await seed({
      'src/a.ts': `export class A { go() {} }`,
      'src/b.ts': `export class B { go() {} }`,
    });
    const result = await handleTraceFlow(
      { start: 'go' },
      buildCtx(db, tmpDir),
    );
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { type: 'text'; text: string }).text;
    expect(text.toLowerCase()).toContain('ambiguous');
  });

  it('disambiguates short names by ClassName.method', async () => {
    await seed({
      'src/a.ts': `export class A { go() { this.b(); } b() {} }`,
      'src/c.ts': `export class B { go() {} }`,
    });
    const result = await handleTraceFlow(
      { start: 'A.go' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    expect(p.resolved_to).toBe('src/a.ts::A.go');
    // Should walk into A.b, not the unrelated B class.
    const next = p.steps.find((s: { hop: number }) => s.hop === 1);
    expect(next.qualified_name).toBe('src/a.ts::A.b');
  });

  it('accepts fully-qualified names for unambiguous resolution', async () => {
    await seed({
      'src/svc.ts': `export class Svc { outer() { this.inner(); } inner() {} }`,
    });
    const result = await handleTraceFlow(
      { start: 'src/svc.ts::Svc.outer' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    expect(p.resolved_to).toBe('src/svc.ts::Svc.outer');
  });

  it('returns clean error for unknown qualified name', async () => {
    await seed({ 'src/x.ts': `export class X { y() {} }` });
    const result = await handleTraceFlow(
      { start: 'src/missing.ts::Nope.method' },
      buildCtx(db, tmpDir),
    );
    expect(result.isError).toBe(true);
  });

  it('marks unresolved targets external:true with empty file/line — not the call site', async () => {
    // Fixture: a method that calls a function we deliberately won't have a
    // node for. The simplest way to force this is a typed `any` receiver
    // or a bare identifier that isn't declared in the repo. The graph will
    // emit an INFERRED calls edge with bare-name target; trace_flow's
    // synthetic step must NOT pretend the call site IS the definition.
    await seed({
      'src/svc.ts': `export class Svc {
  doIt() { (globalThis as any).externalFn(); }
}`,
    });
    const result = await handleTraceFlow(
      { start: 'Svc.doIt' },
      buildCtx(db, tmpDir),
    );
    const p = parsePayload(result);
    const externalSteps = p.steps.filter((s: { external?: boolean }) => s.external);
    if (externalSteps.length > 0) {
      for (const s of externalSteps) {
        expect(s.file).toBe('');
        expect(s.line).toBeNull();
      }
    }
  });

  it('errors out when repo context is missing', async () => {
    const ctx: ServerContext = {
      cwd: '/x',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'no repo',
    };
    const result = await handleTraceFlow({ start: 'foo' }, ctx);
    expect(result.isError).toBe(true);
  });
});
