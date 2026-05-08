/**
 * Tests for the type-resolved `calls` edges produced by indexRepo. These
 * tests use a real on-disk fixture so the shared ts-morph Project can
 * actually do cross-file symbol resolution — the whole point of the batch
 * indexing path. Resolution behaviour is covered:
 *
 *   - same-class call (this.method())
 *   - injected service call (this.svc.method())
 *   - cross-file resolution to imported method
 *   - bare function call
 *   - constructor call (new X())
 *   - call into node_modules (skipped)
 *   - unresolvable bare-name call (INFERRED fallback)
 *   - validate_diff isolated path emits NO call edges
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';

describe('call edges (batch / type-resolved)', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neatcode-calls-'));
    db = new Database(':memory:');
  });

  afterEach(async () => {
    db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function seed(files: Record<string, string>): Promise<void> {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(tmpDir, rel);
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content);
    }
  }

  function callEdges() {
    return db.queryEdges().filter((e) => e.kind === 'calls');
  }

  it('resolves same-class this.method() to ClassName.method', async () => {
    await seed({
      'src/svc.ts': `export class Svc {
  outer() { this.inner(); }
  inner() {}
}`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const edges = callEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/svc.ts::Svc.outer',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/svc.ts::Svc.inner');
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('resolves cross-file injected service call to its declaration', async () => {
    await seed({
      'src/auth/login.service.ts': `export class LoginService {
  authenticate(token: string) { return token.length > 0; }
}`,
      'src/auth/auth.controller.ts': `import { LoginService } from './login.service';
export class AuthController {
  constructor(private login: LoginService) {}
  handle(token: string) { return this.login.authenticate(token); }
}`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const edges = callEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/auth/auth.controller.ts::AuthController.handle',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe(
      'src/auth/login.service.ts::LoginService.authenticate',
    );
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('resolves a top-level function call across files', async () => {
    await seed({
      'src/lib/util.ts': `export function add(a: number, b: number) { return a + b; }`,
      'src/main.ts': `import { add } from './lib/util';
export function run() { return add(1, 2); }`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const edges = callEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/main.ts::run',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/lib/util.ts::add');
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('emits a calls edge for new X() constructors', async () => {
    await seed({
      'src/user.ts': `export class User { constructor(public name: string) {} }`,
      'src/factory.ts': `import { User } from './user';
export function make() { return new User('alice'); }`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const edges = callEdges();
    const e = edges.find(
      (x) => x.source_qualified === 'src/factory.ts::make',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/user.ts::User');
  });

  it('skips calls into node_modules / TS lib', async () => {
    await seed({
      'src/x.ts': `export function f() {
  console.log('hi');
  return Promise.resolve(1);
}`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const edges = callEdges();
    const externals = edges.filter((e) =>
      ['log', 'resolve'].includes(
        e.target_qualified.split('::').pop()?.split('.').pop() ?? '',
      ),
    );
    // Either resolved EXTRACTED to a repo file (false positive) or skipped.
    // We assert: no edge whose target is the bare name "log" or "resolve"
    // unless confidence is INFERRED (signals fallback, not resolution).
    for (const e of externals) {
      expect(e.confidence).not.toBe('EXTRACTED');
    }
  });

  it('falls back to INFERRED bare name when symbol cannot be resolved', async () => {
    await seed({
      'src/dynamic.ts': `export function f(obj: any) { obj.somethingDynamic(); }`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const edges = callEdges();
    const e = edges.find(
      (x) =>
        x.source_qualified === 'src/dynamic.ts::f' &&
        x.target_qualified === 'somethingDynamic',
    );
    expect(e).toBeDefined();
    expect(e!.confidence).toBe('INFERRED');
  });
});

describe('call edges (isolated mode — validate_diff path)', () => {
  it('does NOT emit call edges when adapter is not in batch mode', () => {
    const adapter = new TypeScriptAdapter();
    const parsed = adapter.parse(
      '/repo/src/x.ts',
      `export function f() { g(); }
       export function g() {}`,
      '/repo',
    );
    const calls = parsed.edges.filter((e) => e.kind === 'calls');
    expect(calls).toEqual([]);
  });
});
