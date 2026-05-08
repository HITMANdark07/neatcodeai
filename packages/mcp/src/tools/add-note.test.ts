import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Database } from '@neatcodeai/core';
import { handleAddNote } from './add-note.js';
import type { ServerContext } from '../context.js';

function buildCtx(repoRoot: string): ServerContext {
  return {
    cwd: repoRoot,
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    repo: { repoRoot, db: null as unknown as Database },
    repoError: null,
  };
}

describe('add_note handler', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'neatcode-mcp-'));
    mkdirSync(join(tmp, '.neatcode'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('writes to .neatcode/memory/notes-YYYY-MM-DD.md', async () => {
    const ctx = buildCtx(tmp);
    const result = await handleAddNote({ content: 'first thing' }, ctx);

    const text = (result.content[0] as { type: 'text'; text: string }).text;
    const payload = JSON.parse(text);

    expect(payload.ok).toBe(true);
    const utcDate = new Date().toISOString().slice(0, 10);
    expect(payload.path).toBe(`.neatcode/memory/notes-${utcDate}.md`);

    const filePath = join(tmp, '.neatcode', 'memory', `notes-${utcDate}.md`);
    expect(existsSync(filePath)).toBe(true);

    const fileContent = readFileSync(filePath, 'utf8');
    expect(fileContent).toContain('first thing');
    expect(fileContent).toContain('## ');
  });

  it('creates .neatcode/memory/ if missing', async () => {
    const memoryDir = join(tmp, '.neatcode', 'memory');
    expect(existsSync(memoryDir)).toBe(false);

    const ctx = buildCtx(tmp);
    await handleAddNote({ content: 'creates dir' }, ctx);

    expect(existsSync(memoryDir)).toBe(true);
  });

  it('appends without overwriting', async () => {
    const ctx = buildCtx(tmp);
    await handleAddNote({ content: 'first note here' }, ctx);
    await handleAddNote({ content: 'second note here' }, ctx);

    const utcDate = new Date().toISOString().slice(0, 10);
    const filePath = join(tmp, '.neatcode', 'memory', `notes-${utcDate}.md`);
    const fileContent = readFileSync(filePath, 'utf8');

    expect(fileContent).toContain('first note here');
    expect(fileContent).toContain('second note here');
    // Two timestamped headers should be present
    const headerCount = (fileContent.match(/^## /gm) ?? []).length;
    expect(headerCount).toBe(2);
  });

  it('returns errorResult when repo is null', async () => {
    const ctx: ServerContext = {
      cwd: '/fake',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'No index found',
    };

    const result = await handleAddNote({ content: 'whatever' }, ctx);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
      'No index found',
    );
  });

  it('throws on empty content (zod validation)', async () => {
    const ctx = buildCtx(tmp);
    await expect(handleAddNote({ content: '' }, ctx)).rejects.toThrow();
  });
});
