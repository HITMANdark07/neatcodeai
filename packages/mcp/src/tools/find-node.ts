import { z } from 'zod';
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

interface FindNodeResponse {
  matches: FormattedNode[];
}

const DESCRIPTION =
  "Look up a specific node in the repository graph. Use when you already know an exact symbol/class/function name and want its file/line. For fuzzy or conceptual lookups, use query_graph instead. Provide either 'name' (returns all matches by name) or 'qualified_name' (returns a single exact match).\n\nFields on each match:\n• `decorators` — flat list of decorator NAMES on the node (e.g. [\"Controller\", \"ApiTags\"]). Use this for \"what decorators does this class have?\".\n• `effective_decorators` — only the MERGED class-symbol-argument decorators (@UseGuards/@UseInterceptors/@UsePipes/@UseFilters), in NestJS execution order, with `source: 'class' | 'method'`. Use this for \"what guards/interceptors run on this endpoint?\". Plain @Controller/@ApiTags will NOT appear here — they're in `decorators` instead. Do not re-derive from raw edges.";

const NAME_MATCH_CAP = 10;

export async function handleFindNode(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neetcode repo context.');
  }
  const args = argsSchema.parse(raw);

  if (!args.name && !args.qualified_name) {
    return errorResult('Provide either name or qualified_name.');
  }

  const db = ctx.repo.db;

  if (args.qualified_name) {
    const row = db.getNodeByQualified(args.qualified_name);
    const response: FindNodeResponse = {
      matches: row ? [formatNode(row, effectiveDecorators(db, row))] : [],
    };
    return jsonResult(response);
  }

  const name = args.name as string;
  const lower = name.toLowerCase();
  const rows = db
    .searchNodesByName(name)
    .filter((r) => r.name.toLowerCase() === lower)
    .slice(0, NAME_MATCH_CAP);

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
