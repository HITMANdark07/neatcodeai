/**
 * Tests for Bug #7 — @Module(...) edge emission. Without these the
 * `provides`/`imports_module` schema kinds are accepted by the validator
 * but never produced by the parser, so reverse traversal silently fails.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';

describe('@Module decorator edge emission', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neetcode-module-'));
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

  it('emits provides edges for each class in providers array', async () => {
    await seed({
      'src/audit/audit.service.ts': `export class AuditService {}`,
      'src/audit/snapshot.service.ts': `export class SnapshotService {}`,
      'src/audit/audit.module.ts': `import { AuditService } from './audit.service';
import { SnapshotService } from './snapshot.service';
function Module(_x: any) { return (t: any) => t; }
@Module({
  providers: [AuditService, SnapshotService],
})
export class AuditModule {}`,
    });
    const edges = db.queryEdges().filter((e) => e.kind === 'provides');
    const targets = edges
      .filter((e) => e.source_qualified === 'src/audit/audit.module.ts::AuditModule')
      .map((e) => e.target_qualified);
    expect(targets).toContain('src/audit/audit.service.ts::AuditService');
    expect(targets).toContain('src/audit/snapshot.service.ts::SnapshotService');
  });

  it('emits provides edges for controllers array (controllers ARE providers in NestJS DI)', async () => {
    await seed({
      'src/foo.controller.ts': `export class FooController {}`,
      'src/foo.module.ts': `import { FooController } from './foo.controller';
function Module(_x: any) { return (t: any) => t; }
@Module({ controllers: [FooController] })
export class FooModule {}`,
    });
    const edges = db.queryEdges().filter((e) => e.kind === 'provides');
    const target = edges.find(
      (e) =>
        e.source_qualified === 'src/foo.module.ts::FooModule' &&
        e.target_qualified === 'src/foo.controller.ts::FooController',
    );
    expect(target).toBeDefined();
  });

  it('emits imports_module edges for plain class refs in imports', async () => {
    await seed({
      'src/shared.module.ts': `function Module(_x: any) { return (t: any) => t; }
@Module({})
export class SharedModule {}`,
      'src/feature.module.ts': `import { SharedModule } from './shared.module';
function Module(_x: any) { return (t: any) => t; }
@Module({ imports: [SharedModule] })
export class FeatureModule {}`,
    });
    const edges = db.queryEdges().filter((e) => e.kind === 'imports_module');
    const e = edges.find(
      (x) =>
        x.source_qualified === 'src/feature.module.ts::FeatureModule' &&
        x.target_qualified === 'src/shared.module.ts::SharedModule',
    );
    expect(e).toBeDefined();
  });

  it('resolves dynamic-module call expressions like Foo.forRoot(...) → Foo', async () => {
    await seed({
      'src/sequelize.module.ts': `function Module(_x: any) { return (t: any) => t; }
export class SequelizeModule {
  static forFeature(_entities: any[]) { return SequelizeModule; }
}
@Module({})
export class SequelizeModuleExport {}`,
      'src/feature.module.ts': `import { SequelizeModule } from './sequelize.module';
function Module(_x: any) { return (t: any) => t; }
@Module({ imports: [SequelizeModule.forFeature([])] })
export class FeatureModule {}`,
    });
    const edges = db.queryEdges().filter((e) => e.kind === 'imports_module');
    const e = edges.find(
      (x) =>
        x.source_qualified === 'src/feature.module.ts::FeatureModule' &&
        x.target_qualified.endsWith('::SequelizeModule'),
    );
    expect(e).toBeDefined();
  });

  it('non-module classes do NOT emit provides/imports_module edges', async () => {
    await seed({
      'src/plain.ts': `export class PlainClass {
  things = ['a', 'b'];
}`,
    });
    const edges = db
      .queryEdges()
      .filter((e) => e.kind === 'provides' || e.kind === 'imports_module');
    expect(edges).toEqual([]);
  });
});
