import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, sep } from 'node:path';
import { z } from 'zod';
import type { ServerContext } from '../context.js';
import { lookupTerm, suggest } from './find-node.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

/** Most lines one call returns; longer symbols or ranges are cut and the response says how to continue. */
export const MAX_LINES = 150;
const SYMBOLS_AFTER_CAP = 20;

const inputSchema = {
  qualified_name: z
    .string()
    .min(1)
    .optional()
    .describe('A node from find_node / query_graph, e.g. `src/compose.ts::compose`. Returns that symbol’s lines.'),
  file: z
    .string()
    .min(1)
    .optional()
    .describe('Repo-relative path of an indexed file, e.g. `src/hono-base.ts`. Use with start_line / end_line.'),
  start_line: z.number().int().positive().optional().describe('First line (1-based) when reading by file. Default 1.'),
  end_line: z.number().int().positive().optional().describe('Last line (inclusive) when reading by file.'),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  `Read source code from the indexed repository: the lines of one symbol (pass qualified_name from find_node or query_graph) or a line range of an indexed file (pass file, start_line, end_line). Use it to confirm an answer from the graph instead of guessing. Returns at most ${MAX_LINES} lines, each prefixed with its line number. Only files NeatCode indexed can be read.`;

export async function handleGetSource(raw: Record<string, unknown>, ctx: ServerContext) {
  if (!ctx.repo) return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  const args = argsSchema.parse(raw);
  const { db, repoRoot } = ctx.repo;

  let file: string;
  let start: number;
  let end: number | undefined;
  if (args.qualified_name) {
    const node = db.getNodeByQualified(args.qualified_name);
    if (!node) {
      const close = suggest(db, lookupTerm(args.qualified_name))
        .map((s) => `${s.qualified_name} (${s.kind}, ${s.file}${s.line ? `:${s.line}` : ''})`)
        .join('; ');
      return errorResult(`No symbol ${args.qualified_name}.${close ? ` Closest: ${close}.` : ''} Use find_node or query_graph to find one.`);
    }
    file = node.file_path;
    start = node.line_start ?? 1;
    end = node.line_end ?? undefined;
  } else if (args.file) {
    file = args.file;
    start = args.start_line ?? 1;
    end = args.end_line;
  } else {
    return errorResult('Provide qualified_name, or file with optional start_line / end_line.');
  }

  // Only repo-relative paths of files the index knows, resolved (symlinks included) inside the repo.
  const normalized = posix.normalize(file.replaceAll('\\', '/'));
  if (isAbsolute(file) || normalized.startsWith('../') || normalized === '..' || db.getFileHash(normalized) === undefined) {
    return errorResult(`${file} is not an indexed file in this repository.`);
  }
  let text: string;
  try {
    const root = await realpath(repoRoot);
    const full = await realpath(join(root, normalized));
    if (!full.startsWith(root + sep)) return errorResult(`${file} is not an indexed file in this repository.`);
    text = await readFile(full, 'utf8');
  } catch {
    return errorResult(`${file} could not be read; re-index with \`neatcode init\` if it moved.`);
  }

  const lines = text.split('\n');
  const total = lines.length;
  if (start > total) return errorResult(`${normalized} has ${total} lines; start_line ${start} is past the end.`);
  let last = Math.min(end ?? total, total);
  if (last < start) last = start;
  const truncated = last - start + 1 > MAX_LINES;
  if (truncated) last = start + MAX_LINES - 1;

  // When cut, list the symbols defined after the cut so the agent can read the one it needs instead of paging.
  const symbolsAfter = truncated
    ? db
        .queryNodes({ file_path: normalized })
        .filter((n) => n.kind !== 'file' && (n.line_start ?? 0) > last && (end === undefined || (n.line_start ?? 0) <= end))
        .sort((a, b) => (a.line_start ?? 0) - (b.line_start ?? 0))
        .slice(0, SYMBOLS_AFTER_CAP)
        .map((n) => ({ qualified_name: n.qualified_name, kind: n.kind, line: n.line_start }))
    : [];

  return jsonResult({
    file: normalized,
    start_line: start,
    end_line: last,
    total_lines: total,
    truncated,
    ...(truncated
      ? {
          hint: `Cut at ${MAX_LINES} lines. To read one symbol, call get_source with a qualified_name from symbols_after; for the next lines, file: "${normalized}", start_line: ${last + 1}.`,
          symbols_after: symbolsAfter,
        }
      : {}),
    code: lines
      .slice(start - 1, last)
      .map((l, i) => `${start + i}: ${l}`)
      .join('\n'),
  });
}

export const getSourceTool: ToolDefinition = {
  name: 'get_source',
  description: DESCRIPTION,
  inputSchema,
  handler: handleGetSource,
};
