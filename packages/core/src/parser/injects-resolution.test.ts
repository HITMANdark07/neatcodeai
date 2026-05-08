/**
 * Tests for Bug #8 — `injects` edge target should be a fully qualified
 * name resolved via the TypeChecker, not the bare type-text string.
 * Without this, reverse traversal ("who injects X?") returns nothing
 * because targets are bare names while reverse queries match qualified.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';

describe('injects edge target resolution', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neatcode-injects-'));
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

  it('resolves injects target to its declaration qualified_name', async () => {
    await seed({
      'src/services/user.service.ts': `export class UserService {}`,
      'src/auth/auth.service.ts': `import { UserService } from '../services/user.service';
export class AuthService {
  constructor(private user: UserService) {}
}`,
    });
    const edges = db.queryEdges().filter((e) => e.kind === 'injects');
    const e = edges.find(
      (x) => x.source_qualified === 'src/auth/auth.service.ts::AuthService',
    );
    expect(e).toBeDefined();
    expect(e!.target_qualified).toBe('src/services/user.service.ts::UserService');
    expect(e!.confidence).toBe('EXTRACTED');
  });

  it('reverse-traversal: incoming injects on a service finds all callers', async () => {
    await seed({
      'src/services/db.service.ts': `export class DbService {}`,
      'src/feature-a.service.ts': `import { DbService } from './services/db.service';
export class FeatureAService { constructor(private db: DbService) {} }`,
      'src/feature-b.service.ts': `import { DbService } from './services/db.service';
export class FeatureBService { constructor(private db: DbService) {} }`,
      'src/feature-c.service.ts': `import { DbService } from './services/db.service';
export class FeatureCService { constructor(private db: DbService) {} }`,
    });
    const target = 'src/services/db.service.ts::DbService';
    const incoming = db
      .queryEdges({ target_qualified: target })
      .filter((e) => e.kind === 'injects');
    const sources = incoming.map((e) => e.source_qualified).sort();
    expect(sources).toEqual([
      'src/feature-a.service.ts::FeatureAService',
      'src/feature-b.service.ts::FeatureBService',
      'src/feature-c.service.ts::FeatureCService',
    ]);
  });

  it('falls back to INFERRED bare-name target when type cannot be resolved', async () => {
    await seed({
      // Untyped param — can happen in JS-friendly code or with `any`.
      'src/foo.service.ts': `export class FooService {
  constructor(private dynamic: any) {}
}`,
    });
    // any-typed param produces no Type symbol, so we may emit INFERRED
    // bare-name OR skip. Either is acceptable; just make sure we don't
    // emit a confident-but-wrong EXTRACTED edge.
    const injects = db.queryEdges().filter((e) => e.kind === 'injects');
    for (const e of injects) {
      if (e.source_qualified === 'src/foo.service.ts::FooService') {
        expect(e.confidence).not.toBe('EXTRACTED');
      }
    }
  });
});
