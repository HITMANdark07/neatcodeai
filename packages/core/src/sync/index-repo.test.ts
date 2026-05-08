import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../schema/database.js';
import { TypeScriptAdapter } from '../parser/typescript.js';
import { indexRepo } from './index-repo.js';

describe('indexRepo', () => {
  let tmpDir: string;
  let db: Database;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neatcode-index-'));
    db = new Database(':memory:');
  });

  afterEach(async () => {
    db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('indexes all matching files in a fresh repo', async () => {
    await mkdir(join(tmpDir, 'src/auth'), { recursive: true });
    await writeFile(
      join(tmpDir, 'src/auth/auth.service.ts'),
      `import { Injectable } from '@nestjs/common';
@Injectable()
export class AuthService {}`,
    );
    await writeFile(
      join(tmpDir, 'src/util.ts'),
      `export function add(a: number, b: number) { return a + b; }`,
    );

    const result = await indexRepo({ repoRoot: tmpDir, db, adapter });

    expect(result.filesIndexed).toBe(2);
    expect(result.filesFailed).toBe(0);
    expect(result.nodes).toBeGreaterThanOrEqual(3); // 2 files + class + function

    const classes = db.queryNodes({ kind: 'class' });
    expect(classes.find((n) => n.name === 'AuthService')).toBeDefined();
  });

  it('skips unchanged files on re-index via hash cache', async () => {
    await writeFile(join(tmpDir, 'a.ts'), 'export const X = 1;');

    const r1 = await indexRepo({ repoRoot: tmpDir, db, adapter });
    expect(r1.filesIndexed).toBe(1);
    expect(r1.filesSkipped).toBe(0);

    const r2 = await indexRepo({ repoRoot: tmpDir, db, adapter });
    expect(r2.filesIndexed).toBe(0);
    expect(r2.filesSkipped).toBe(1);
  });

  it('re-indexes a file whose contents changed', async () => {
    await writeFile(join(tmpDir, 'a.ts'), 'export const X = 1;');
    await indexRepo({ repoRoot: tmpDir, db, adapter });

    await writeFile(join(tmpDir, 'a.ts'), 'export const Y = 2;');
    const r2 = await indexRepo({ repoRoot: tmpDir, db, adapter });

    expect(r2.filesIndexed).toBe(1);
    expect(r2.filesSkipped).toBe(0);
  });

  it('respects .neatcodeignore', async () => {
    await mkdir(join(tmpDir, 'generated'), { recursive: true });
    await writeFile(join(tmpDir, 'a.ts'), 'export const X = 1;');
    await writeFile(join(tmpDir, 'generated/b.ts'), 'export const Y = 2;');
    await writeFile(join(tmpDir, '.neatcodeignore'), 'generated/\n');

    const result = await indexRepo({ repoRoot: tmpDir, db, adapter });
    expect(result.filesIndexed).toBe(1);
  });
});
