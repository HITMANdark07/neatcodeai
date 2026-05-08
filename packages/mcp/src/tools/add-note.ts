import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const inputSchema = {
  content: z
    .string()
    .min(1)
    .describe(
      'The note to persist. Markdown is allowed. Will be appended under a timestamped section header.',
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  'Persist a fact, decision, constraint, or placeholder so future sessions remember it. Notes are appended (never overwritten) to .neatcode/memory/notes-YYYY-MM-DD.md, one file per UTC date. Call this when YOU OR THE USER surface context worth retaining beyond the current conversation — including: placeholder/stub code you shipped during autonomous work, judgment calls you made on your own that weren\'t in the prompt, surprising things you learned about the codebase, or anything the user explicitly says to remember. Date-based daily journal — for topic-based wiki entries use the `filing-knowledge` skill which writes one file per topic to `.neatcode/memory/<slug>.md`.';

interface AddNoteResponse {
  ok: true;
  path: string;
  bytes_written: number;
}

export async function handleAddNote(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);

  const now = new Date();
  const utcDate = now.toISOString().slice(0, 10);
  const timestamp = now.toISOString();

  const relativePath = `.neatcode/memory/notes-${utcDate}.md`;
  const memoryDir = join(ctx.repo.repoRoot, '.neatcode', 'memory');
  const targetPath = join(ctx.repo.repoRoot, '.neatcode', 'memory', `notes-${utcDate}.md`);

  const chunk = `\n## ${timestamp}\n\n${args.content}\n`;

  try {
    mkdirSync(memoryDir, { recursive: true });
    appendFileSync(targetPath, chunk);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return errorResult(msg);
  }

  const response: AddNoteResponse = {
    ok: true,
    path: relativePath,
    bytes_written: Buffer.byteLength(chunk, 'utf8'),
  };
  return jsonResult(response);
}

export const addNoteTool: ToolDefinition = {
  name: 'add_note',
  description: DESCRIPTION,
  inputSchema,
  handler: handleAddNote,
};
