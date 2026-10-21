import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@neatcodeai/core';
import { handleGetSource, MAX_LINES } from './get-source.js';
import type { ServerContext } from '../context.js';

const COMPOSE = [
  "import type { Context } from './context'",
  '',
  'export const compose = (middleware: unknown[]) => {',
  '  return async (context: Context) => {',
  '    return context',
  '  }',
  '}',
].join('\n');

describe('get_source handler', () => {
  let repoRoot: string;
  let outside: string;
  let db: Database;
  let ctx: ServerContext;

  beforeEach(async () => {
    repoRoot = await mkdtemp(join(tmpdir(), 'neatcode-src-'));
    outside = await mkdtemp(join(tmpdir(), 'neatcode-outside-'));
    await mkdir(join(repoRoot, 'src'), { recursive: true });
    await writeFile(join(repoRoot, 'src/compose.ts'), COMPOSE);
    await writeFile(join(repoRoot, 'src/long.ts'), Array.from({ length: 400 }, (_, i) => `const v${i + 1} = ${i + 1}`).join('\n'));
    await writeFile(join(repoRoot, '.env'), 'SECRET=1');
    await writeFile(join(outside, 'secret.ts'), 'export const s = 1');
    await symlink(join(outside, 'secret.ts'), join(repoRoot, 'src/link.ts'));
    db = new Database(':memory:');
    db.syncFile('src/compose.ts', [
      { kind: 'function', name: 'compose', qualified_name: 'src/compose.ts::compose', file_path: 'src/compose.ts', line_start: 3, line_end: 7 },
    ], []);
    db.syncFile('src/long.ts', [
      { kind: 'function', name: 'head', qualified_name: 'src/long.ts::head', file_path: 'src/long.ts', line_start: 10, line_end: 12 },
      { kind: 'function', name: 'tail', qualified_name: 'src/long.ts::tail', file_path: 'src/long.ts', line_start: 390, line_end: 395 },
    ], []);
    for (const f of ['src/compose.ts', 'src/long.ts', 'src/link.ts']) db.recordFile(f, 'h', 'ok');
    ctx = { cwd: repoRoot, log: { info: () => {}, warn: () => {}, error: () => {} }, repo: { repoRoot, db }, repoError: null };
  });

  afterEach(async () => {
    db.close();
    await rm(repoRoot, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const run = async (args: Record<string, unknown>) => {
    const r = await handleGetSource(args, ctx);
    const text = (r.content[0] as { text: string }).text;
    return { isError: r.isError === true, text, json: r.isError ? null : JSON.parse(text) };
  };

  it('returns a symbol’s lines with line numbers', async () => {
    const { json } = await run({ qualified_name: 'src/compose.ts::compose' });
    expect(json).toMatchObject({ file: 'src/compose.ts', start_line: 3, end_line: 7, total_lines: 7, truncated: false });
    expect(json.code.split('\n')[0]).toBe('3: export const compose = (middleware: unknown[]) => {');
    expect(json.code.split('\n')).toHaveLength(5);
  });

  it('returns a line range of an indexed file, clamped to the file', async () => {
    const { json } = await run({ file: 'src/compose.ts', start_line: 6, end_line: 99 });
    expect(json).toMatchObject({ start_line: 6, end_line: 7, truncated: false });
    expect(json.code).toBe('6:   }\n7: }');
  });

  it(`caps output at ${MAX_LINES} lines and says how to get the rest`, async () => {
    const { json } = await run({ file: 'src/long.ts' });
    expect(json).toMatchObject({ start_line: 1, end_line: MAX_LINES, total_lines: 400, truncated: true });
    expect(json.hint).toMatch(new RegExp(`start_line: ${MAX_LINES + 1}`));
    // Points at the symbols in the part that was cut, so the agent can read one instead of paging.
    expect(json.symbols_after).toEqual([{ qualified_name: 'src/long.ts::tail', kind: 'function', line: 390 }]);
  });

  it('suggests close symbols for an unknown qualified_name', async () => {
    const r = await run({ qualified_name: 'src/x.ts::compose' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/src\/compose\.ts::compose/);
  });

  it('refuses files that are not indexed, outside the repo, or symlinked out of it', async () => {
    for (const file of ['.env', '../secret.ts', join(outside, 'secret.ts'), 'src/link.ts', 'src/missing.ts']) {
      const r = await run({ file });
      expect(r.isError, file).toBe(true);
      expect(r.text).not.toContain('SECRET');
      expect(r.text).not.toContain('export const s');
    }
  });

  it('requires a qualified_name or a file', async () => {
    expect((await run({})).isError).toBe(true);
  });
});
