import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walkFiles } from './walker.js';
import { TypeScriptAdapter } from '../parser/typescript.js';
import { toRelativePosix } from '../util/paths.js';

describe('walkFiles', () => {
  let tmpDir: string;
  const adapter = new TypeScriptAdapter();

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neetcode-walk-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function collect(): Promise<string[]> {
    const found: string[] = [];
    for await (const f of walkFiles({ repoRoot: tmpDir, adapter })) {
      found.push(toRelativePosix(f, tmpDir));
    }
    return found.sort();
  }

  it('finds .ts and .tsx files but skips .d.ts and .js', async () => {
    await mkdir(join(tmpDir, 'src'), { recursive: true });
    await writeFile(join(tmpDir, 'a.ts'), '');
    await writeFile(join(tmpDir, 'b.tsx'), '');
    await writeFile(join(tmpDir, 'c.js'), '');
    await writeFile(join(tmpDir, 'd.d.ts'), '');
    await writeFile(join(tmpDir, 'src/e.ts'), '');

    expect(await collect()).toEqual(['a.ts', 'b.tsx', 'src/e.ts']);
  });

  it('skips node_modules by default', async () => {
    await mkdir(join(tmpDir, 'node_modules/foo'), { recursive: true });
    await writeFile(join(tmpDir, 'node_modules/foo/index.ts'), '');
    await writeFile(join(tmpDir, 'real.ts'), '');

    expect(await collect()).toEqual(['real.ts']);
  });

  it('skips .git and .neetcode by default', async () => {
    await mkdir(join(tmpDir, '.git'), { recursive: true });
    await mkdir(join(tmpDir, '.neetcode'), { recursive: true });
    await writeFile(join(tmpDir, '.git/HEAD.ts'), '');
    await writeFile(join(tmpDir, '.neetcode/foo.ts'), '');
    await writeFile(join(tmpDir, 'real.ts'), '');

    expect(await collect()).toEqual(['real.ts']);
  });

  it('honours .neetcodeignore patterns', async () => {
    await mkdir(join(tmpDir, 'generated'), { recursive: true });
    await writeFile(join(tmpDir, 'a.ts'), '');
    await writeFile(join(tmpDir, 'generated/b.ts'), '');
    await writeFile(join(tmpDir, '.neetcodeignore'), 'generated/\n');

    expect(await collect()).toEqual(['a.ts']);
  });
});
