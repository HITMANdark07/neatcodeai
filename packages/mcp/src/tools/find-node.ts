import { z } from 'zod';
import type { Database } from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { formatNode, type FormattedNode } from '../format/node.js';
import { effectiveDecorators } from '../format/decorators.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const inputSchema = {
  name: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Exact symbol name like `BillingService`. Returns all nodes whose name matches case-insensitively.',
    ),
  qualified_name: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Repo-relative qualified name like `src/billing.ts::BillingController.refund`. Returns the single matching node or empty array.',
    ),
};

const argsSchema = z.object(inputSchema);

interface Suggestion {
  qualified_name: string;
  kind: string;
  file: string;
  line: number | null;
}

interface FindNodeResponse {
  matches: FormattedNode[];
  /** Only when nothing matched exactly: the closest symbols, so the agent has a next step. */
  suggestions?: Suggestion[];
  hint?: string;
}

const SUGGESTION_CAP = 5;
const NO_MATCH_HINT =
  'No exact match. `suggestions` lists the closest symbols by name (retry find_node with one of their qualified_name values); for a conceptual search use query_graph.';

/** The bare symbol name in a lookup: `src/a.ts::Cls.method` -> `method`, `Router` -> `Router`. */
export function lookupTerm(nameOrQualified: string): string {
  const afterFile = nameOrQualified.includes('::') ? nameOrQualified.slice(nameOrQualified.lastIndexOf('::') + 2) : nameOrQualified;
  return afterFile.includes('.') ? afterFile.slice(afterFile.lastIndexOf('.') + 1) : afterFile;
}

/** Closest symbols by name: names starting with the term first, symbols before files, test files last, then shorter names. */
export function suggest(db: Database, term: string): Suggestion[] {
  const lower = term.toLowerCase();
  const isTest = (path: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);
  return db
    .searchNodesByName(term)
    .filter((r) => r.name.toLowerCase().includes(lower))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(lower)) - Number(!b.name.toLowerCase().startsWith(lower)) ||
        Number(a.kind === 'file') - Number(b.kind === 'file') ||
        Number(isTest(a.file_path)) - Number(isTest(b.file_path)) ||
        a.name.length - b.name.length ||
        a.qualified_name.localeCompare(b.qualified_name),
    )
    .slice(0, SUGGESTION_CAP)
    .map((r) => ({ qualified_name: r.qualified_name, kind: r.kind, file: r.file_path, line: r.line_start ?? null }));
}

function noMatch(db: Database, lookup: string): FindNodeResponse {
  return { matches: [], suggestions: suggest(db, lookupTerm(lookup)), hint: NO_MATCH_HINT };
}

const DESCRIPTION =
  "Look up a specific node in the repository graph. Use when you already know an exact symbol/class/function name and want its file/line. For fuzzy or conceptual lookups, use query_graph instead. Provide either 'name' (returns all matches by name) or 'qualified_name' (returns a single exact match).\n\nFields on each match:\n• `decorators` — flat list of decorator NAMES on the node (e.g. [\"Controller\", \"ApiTags\"]). Use this for \"what decorators does this class have?\".\n• `effective_decorators` — only the MERGED class-symbol-argument decorators (@UseGuards/@UseInterceptors/@UsePipes/@UseFilters), in NestJS execution order, with `source: 'class' | 'method'`. Use this for \"what guards/interceptors run on this endpoint?\". Plain @Controller/@ApiTags will NOT appear here — they're in `decorators` instead. Do not re-derive from raw edges.";

const NAME_MATCH_CAP = 10;

export async function handleFindNode(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);

  if (!args.name && !args.qualified_name) {
    return errorResult('Provide either name or qualified_name.');
  }

  const db = ctx.repo.db;

  if (args.qualified_name) {
    const row = db.getNodeByQualified(args.qualified_name);
    if (!row) return jsonResult(noMatch(db, args.qualified_name));
    const response: FindNodeResponse = { matches: [formatNode(row, effectiveDecorators(db, row))] };
    return jsonResult(response);
  }

  const name = args.name as string;
  const lower = name.toLowerCase();
  const rows = db
    .searchNodesByName(name)
    .filter((r) => r.name.toLowerCase() === lower)
    .slice(0, NAME_MATCH_CAP);

  if (rows.length === 0) return jsonResult(noMatch(db, name));
  const response: FindNodeResponse = {
    matches: rows.map((r) => formatNode(r, effectiveDecorators(db, r))),
  };
  return jsonResult(response);
}

export const findNodeTool: ToolDefinition = {
  name: 'find_node',
  description: DESCRIPTION,
  inputSchema,
  handler: handleFindNode,
};
