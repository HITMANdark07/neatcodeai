/**
 * Interfaces are graph nodes, so `find_node Router` resolves and
 * `implements` / `extends` edges point at a real node (before 0.1.5 the
 * target was a dangling qualified name and lookups came back empty).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from './typescript.js';
import { indexRepo } from '../sync/index-repo.js';

describe('interface nodes', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neatcode-ifaces-'));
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

  it('indexes an exported interface with its file as container', async () => {
    await seed({
      'src/router.ts': `export interface Router<T> { add(method: string, path: string, handler: T): void }
interface Internal { x: number }`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const ifaces = db.queryNodes({ kind: 'interface' }).map((n) => [n.qualified_name, n.line_start]);
    expect(ifaces.sort()).toEqual([
      ['src/router.ts::Internal', 2],
      ['src/router.ts::Router', 1],
    ]);
    const contains = db
      .queryEdges()
      .filter((e) => e.kind === 'contains' && e.target_qualified === 'src/router.ts::Router');
    expect(contains.map((e) => e.source_qualified)).toEqual(['src/router.ts']);
  });

  it('points implements edges at the interface node across files', async () => {
    await seed({
      'src/router.ts': `export interface Router { match(path: string): boolean }`,
      'src/linear.ts': `import type { Router } from './router';
export class LinearRouter implements Router { match(path: string) { return path === '/'; } }`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const impl = db.queryEdges().filter((e) => e.kind === 'implements');
    expect(impl.map((e) => [e.source_qualified, e.target_qualified, e.confidence])).toEqual([
      ['src/linear.ts::LinearRouter', 'src/router.ts::Router', 'EXTRACTED'],
    ]);
    expect(db.getNodeByQualified('src/router.ts::Router')?.kind).toBe('interface');
  });

  it('records interface-to-interface extends edges', async () => {
    await seed({
      'src/types.ts': `export interface Base { id: string }
export interface Child extends Base { name: string }`,
    });
    await indexRepo({ repoRoot: tmpDir, db, adapter });
    const ext = db.queryEdges().filter((e) => e.kind === 'extends');
    expect(ext.map((e) => [e.source_qualified, e.target_qualified])).toEqual([
      ['src/types.ts::Child', 'src/types.ts::Base'],
    ]);
  });
});
