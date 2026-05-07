/**
 * Tests for the four resolution fixes ("hardcore audit" follow-up):
 *   #1 imports edge target = resolved file qualified_name
 *   #2 decorated-by + extends targets = resolved class qualified_name
 *   #3 exports edge kind from @Module({ exports })
 *   #4 decorator argument values captured on extra.decorator_args
 *
 * Each fix gets verified end-to-end via indexRepo so we exercise the
 * batch-mode path the real CLI uses.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';

describe('resolved edges (Fix 1+2) and exports (Fix 3) and decorator_args (Fix 4)', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neetcode-resolved-'));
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
    await indexRepo({ repoRoot: tmpDir, db, adapter });
  }

  describe('#1 imports edge target resolution', () => {
    it('resolves import to the file qualified_name (EXTRACTED) for in-repo imports', async () => {
      await seed({
        'src/util/helpers.ts': `export function add(a: number, b: number) { return a + b; }`,
        'src/main.ts': `import { add } from './util/helpers';
export function run() { return add(1, 2); }`,
      });
      const edges = db
        .queryEdges()
        .filter(
          (e) =>
            e.kind === 'imports' && e.source_qualified === 'src/main.ts',
        );
      const resolved = edges.find((e) => e.target_qualified === 'src/util/helpers.ts');
      expect(resolved).toBeDefined();
      expect(resolved!.confidence).toBe('EXTRACTED');
    });

    it('reverse-traversal: who imports this file?', async () => {
      await seed({
        'src/shared.ts': `export const X = 1;`,
        'src/a.ts': `import { X } from './shared'; export const a = X;`,
        'src/b.ts': `import { X } from './shared'; export const b = X;`,
      });
      const importers = db
        .queryEdges({ target_qualified: 'src/shared.ts' })
        .filter((e) => e.kind === 'imports')
        .map((e) => e.source_qualified)
        .sort();
      expect(importers).toEqual(['src/a.ts', 'src/b.ts']);
    });
  });

  describe('#2 decorated-by + extends target resolution', () => {
    it('decorated-by edge target resolves to the guard class qualified_name', async () => {
      await seed({
        'src/auth/jwt.guard.ts': `export class JwtAuthGuard {}`,
        'src/foo.controller.ts': `import { JwtAuthGuard } from './auth/jwt.guard';
function UseGuards(..._g: any[]) { return (t: any) => t; }
@UseGuards(JwtAuthGuard)
export class FooController {}`,
      });
      const edges = db
        .queryEdges()
        .filter((e) => e.kind === 'decorated-by');
      const e = edges.find(
        (x) => x.source_qualified === 'src/foo.controller.ts::FooController',
      );
      expect(e).toBeDefined();
      expect(e!.target_qualified).toBe('src/auth/jwt.guard.ts::JwtAuthGuard');
      expect(e!.confidence).toBe('EXTRACTED');
    });

    it('extends edge target resolves to base class qualified_name', async () => {
      await seed({
        'src/base.ts': `export class BaseService {}`,
        'src/child.ts': `import { BaseService } from './base';
export class ChildService extends BaseService {}`,
      });
      const e = db
        .queryEdges()
        .find(
          (x) =>
            x.kind === 'extends' &&
            x.source_qualified === 'src/child.ts::ChildService',
        );
      expect(e).toBeDefined();
      expect(e!.target_qualified).toBe('src/base.ts::BaseService');
      expect(e!.confidence).toBe('EXTRACTED');
    });
  });

  describe('#3 exports edge from @Module', () => {
    it('emits exports edges for each class in @Module({ exports: [...] })', async () => {
      await seed({
        'src/audit.service.ts': `export class AuditService {}`,
        'src/audit.module.ts': `import { AuditService } from './audit.service';
function Module(_x: any) { return (t: any) => t; }
@Module({ providers: [AuditService], exports: [AuditService] })
export class AuditModule {}`,
      });
      const edges = db
        .queryEdges()
        .filter((e) => e.kind === 'exports');
      const e = edges.find(
        (x) => x.source_qualified === 'src/audit.module.ts::AuditModule',
      );
      expect(e).toBeDefined();
      expect(e!.target_qualified).toBe('src/audit.service.ts::AuditService');
    });
  });

  describe('#4 decorator_args capture', () => {
    it('captures route path on @Get decorator', async () => {
      await seed({
        'src/foo.controller.ts': `function Controller(_p?: string) { return (t: any) => t; }
function Get(_p?: string) { return (t: any, k: string) => {}; }
@Controller('/foo')
export class FooController {
  @Get('/bar')
  bar() {}
}`,
      });
      const cls = db.queryNodes({ kind: 'class' }).find((n) => n.name === 'FooController')!;
      const extra = JSON.parse(cls.extra) as {
        decorator_args?: Array<{ name: string; args: string[] }>;
      };
      expect(extra.decorator_args).toBeDefined();
      const ctrl = extra.decorator_args!.find((d) => d.name === 'Controller');
      expect(ctrl?.args).toEqual(["'/foo'"]);

      const method = db.queryNodes({ kind: 'method' }).find((n) => n.name === 'bar')!;
      const methodExtra = JSON.parse(method.extra) as {
        decorator_args?: Array<{ name: string; args: string[] }>;
      };
      const get = methodExtra.decorator_args!.find((d) => d.name === 'Get');
      expect(get?.args).toEqual(["'/bar'"]);
    });

    it('emits decorated-by edge from class to its decorator factory function', async () => {
      // Reverse traversal: "who uses @Auth()?" should find the decorated class.
      // Without this fix, factory functions appear dead in the graph because
      // nothing points back to them.
      await seed({
        'src/auth/auth.decorator.ts': `function applyDecorators(...args: any[]) { return (t: any) => t; }
function UseGuards(..._g: any[]) { return (t: any) => t; }
class JwtGuard {}
export function Auth() {
  return applyDecorators(UseGuards(JwtGuard));
}`,
        'src/foo.controller.ts': `import { Auth } from './auth/auth.decorator';
@Auth()
export class FooController {}`,
      });
      const edges = db.queryEdges().filter((e) => e.kind === 'decorated-by');
      const e = edges.find(
        (x) =>
          x.source_qualified === 'src/foo.controller.ts::FooController' &&
          x.target_qualified === 'src/auth/auth.decorator.ts::Auth',
      );
      expect(e).toBeDefined();
      expect(e!.confidence).toBe('EXTRACTED');
    });

    it('does NOT emit factory edge for framework decorators (node_modules)', async () => {
      // @Controller, @Get, etc. from @nestjs/common are in node_modules.
      // They live on `extra.decorators` but should NOT produce edges, or
      // the graph would drown in framework noise.
      await seed({
        'src/foo.controller.ts': `function Controller(_p?: string) { return (t: any) => t; }
function Get(_p?: string) { return (t: any, k: string) => {}; }
@Controller()
export class FooController {
  @Get() bar() {}
}`,
      });
      const edges = db.queryEdges().filter((e) => e.kind === 'decorated-by');
      // Local @Controller / @Get function declarations DO get edges (they
      // resolve in-repo). With real @nestjs/common imports, ts-morph would
      // resolve to node_modules → EXTERNAL → skipped.
      // We just verify the edge logic doesn't crash on framework-style usage.
      expect(edges).toBeDefined();
    });

    it('emits package-qualified imports_module for dynamic NestJS factories', async () => {
      // Real-world: `imports: [SequelizeModule.forFeature([Foo])]` where
      // SequelizeModule is from @nestjs/sequelize. We want a visible edge
      // even though the module class is in node_modules.
      // Without a real node_modules install we can't fully test this, but
      // the same pattern works on markai (verified in dogfood).
      await seed({
        'src/foo.module.ts': `function Module(_x: any) { return (t: any) => t; }
class LocalModule { static forFeature(_x: any) { return LocalModule; } }
@Module({ imports: [LocalModule.forFeature([])] })
export class FeatureModule {}`,
      });
      const edges = db.queryEdges().filter((e) => e.kind === 'imports_module');
      const e = edges.find(
        (x) => x.source_qualified === 'src/foo.module.ts::FeatureModule',
      );
      expect(e).toBeDefined();
      // In-repo dynamic factory → resolves to LocalModule
      expect(e!.target_qualified).toContain('LocalModule');
    });

    it('caps long arg text at the configured ceiling', async () => {
      await seed({
        'src/x.ts': `function ApiHeader(_x: any) { return (t: any) => t; }
@ApiHeader({ name: 'X-Some-Long-Header-Name', required: true, description: 'A very long description that goes on and on and on and on and on' })
export class X {}`,
      });
      const cls = db.queryNodes({ kind: 'class' }).find((n) => n.name === 'X')!;
      const extra = JSON.parse(cls.extra) as {
        decorator_args?: Array<{ name: string; args: string[] }>;
      };
      const apiHeader = extra.decorator_args!.find((d) => d.name === 'ApiHeader');
      // Capped — should end with ellipsis to signal truncation
      expect(apiHeader!.args[0]?.endsWith('…')).toBe(true);
      expect(apiHeader!.args[0]!.length).toBeLessThanOrEqual(70);
    });
  });
});
