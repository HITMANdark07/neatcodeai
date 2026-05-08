import { z } from 'zod';
import { ask, type Database, type EdgeRow, type NodeRow } from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { applyBudget } from '../budget.js';
import { formatHit, type FormattedHit } from '../format/hit.js';
import { effectiveDecorators } from '../format/decorators.js';
import { computeStaleness, type Staleness } from '../staleness.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const RELATION_KINDS = [
  'calls',
  'renders',
  'imports',
  'contains',
  'extends',
  'implements',
  'injects',
  'decorated-by',
  'provides',
  'imports_module',
  'exports',
] as const;

const inputSchema = {
  query: z
    .string()
    .min(1)
    .describe(
      'Search terms — symbol names, partial names, or short phrases like "auth guard" or "refund".',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe('Max number of hits to return. Default 20, hard cap 50.'),
  expand: z
    .boolean()
    .optional()
    .describe('Whether to include 1-hop neighbor edges per hit. Default true.'),
  relation: z
    .enum(RELATION_KINDS)
    .optional()
    .describe(
      'Filter neighbor edges to a single kind. "calls" → who calls this / what does this call. "renders" → which JSX components render this / what does this component render (React/JSX). "imports" → file-level dependencies (target is the resolved file\'s qualified_name when in repo, bare specifier for node_modules). "contains" → class methods / file functions. "extends"/"implements" → class hierarchy (resolved to declaration). "injects" → NestJS DI dependencies (constructor params; resolved). "provides"/"imports_module"/"exports" → NestJS @Module() providers + module imports + module exports. "decorated-by" → only emitted for class-symbol-arg decorators like @UseGuards(MyGuard) or @UseInterceptors(MyInterceptor); plain decorators (@Controller, @ApiTags, @Get) live in the node\'s `decorators` field with their args in `decorator_args`, NOT as edges. Default: no filter (all kinds).',
    ),
  direction: z
    .enum(['incoming', 'outgoing', 'both'])
    .optional()
    .describe(
      'Pair with `relation` to scope direction. "incoming" = "what points to this" (callers, importers); "outgoing" = "what does this point to" (callees, imported targets); "both" = default.',
    ),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe(
      'How many hops outward to walk from each ranked hit. Default 1 (returns the structured JSON shape). depth >= 2 switches to a graphify-style flat-text response (NODE/EDGE blocks) since deeper subgraphs are unwieldy as JSON. Useful for "show me everything around X within 3 hops" exploration.',
    ),
};

const argsSchema = z.object(inputSchema);

interface StructuredResponse {
  format: 'structured';
  query: string;
  total_hits: number;
  hits: FormattedHit[];
  truncated: boolean;
  staleness: Staleness;
  notice?: string;
}

interface FlatTextResponse {
  format: 'flat-text';
  query: string;
  depth: number;
  total_hits: number;
  truncated: boolean;
  content: string;
  staleness: Staleness;
  notice?: string;
}


const FLAT_TEXT_BUDGET_BYTES = 3000;
const FANOUT_PER_NODE = 10;
const FLAT_TEXT_TRUNCATION = '\n... (truncated to ~3KB token budget)';

const DESCRIPTION =
  'Search the repository graph for symbols matching a query. Use this as the first step when looking for "what handles X", "what calls Y", or "what depends on Z" — it is graph-aware and returns structured nodes with neighbor edges, unlike grep.\n\n• `depth: 1` (default) returns ranked hits with their 1-hop neighbors as structured JSON.\n• `depth >= 2` walks `depth` hops outward and returns a graphify-style flat-text response (NODE/EDGE list, ~3KB cap). Use for exploration like "show me everything around AuthController within 3 hops". Pair with `relation` to focus the walk to one edge kind.\n• Pass `relation` to filter neighbor edges to one kind (e.g. "calls", "imports"). Pair with `direction: "incoming"` for "what calls Y" / "outgoing" for "what does X depend on" / "both" (default).\n• `calls` edges originate from methods, not classes. Query at method-level granularity (e.g. "AuthService.login") for callers/callees, or use `find_node` with a fully-qualified name.\n• For end-to-end traces with guard/interceptor annotations per step, prefer `trace_flow` over deep query_graph.\n• To answer "what guards/interceptors run on this endpoint", read the `effective_decorators` field on the relevant class or method hit. Do NOT re-derive this from raw edges.';

export async function handleQueryGraph(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);
  const limit = args.limit ?? 20;
  const expand = args.expand ?? true;
  const relationFilter = args.relation;
  const directionFilter = args.direction ?? 'both';
  const depth = args.depth ?? 1;

  const result = ask(ctx.repo.db, args.query, { limit, expand });
  const staleness = computeStaleness(ctx.repo.db, ctx.repo.repoRoot);
  const db = ctx.repo.db;
  const noticeText =
    staleness.dirty_file_count > 0
      ? `${staleness.dirty_file_count} ${staleness.dirty_file_count === 1 ? 'file has' : 'files have'} changed since last sync — run \`neatcode sync\` for accurate results.`
      : undefined;

  if (depth === 1) {
    const response: StructuredResponse = {
      format: 'structured',
      query: result.query,
      total_hits: result.hits.length,
      hits: result.hits.map((h) => {
        const effective = effectiveDecorators(db, h.node);
        return formatHit(h, expand, effective, {
          relation: relationFilter,
          direction: directionFilter,
        });
      }),
      truncated: false,
      staleness,
    };
    if (noticeText) response.notice = noticeText;
    applyBudget(response);
    return jsonResult(response);
  }

  // Deep mode: BFS `depth` hops from each ranked hit, render flat-text
  // NODE/EDGE blocks. Tightly token-capped so we don't blow up the agent's
  // context on a busy node.
  const seedNodes = result.hits.map((h) => h.node);
  const flat = renderFlatText(db, seedNodes, depth, {
    relation: relationFilter,
    direction: directionFilter,
  });
  const response: FlatTextResponse = {
    format: 'flat-text',
    query: result.query,
    depth,
    total_hits: result.hits.length,
    truncated: flat.truncated,
    content: flat.content,
    staleness,
  };
  if (noticeText) response.notice = noticeText;
  return jsonResult(response);
}

function renderFlatText(
  db: Database,
  seeds: NodeRow[],
  depth: number,
  filter: { relation?: (typeof RELATION_KINDS)[number]; direction: 'incoming' | 'outgoing' | 'both' },
): { content: string; truncated: boolean } {
  const visitedNodes = new Set<string>();
  const orderedNodes: NodeRow[] = [];
  const orderedEdges: EdgeRow[] = [];
  const seenEdgeKeys = new Set<string>();

  for (const seed of seeds) {
    if (!visitedNodes.has(seed.qualified_name)) {
      visitedNodes.add(seed.qualified_name);
      orderedNodes.push(seed);
    }
  }

  let frontier: NodeRow[] = seeds.slice();
  for (let hop = 0; hop < depth; hop++) {
    const next: NodeRow[] = [];
    for (const node of frontier) {
      const edges = collectEdges(db, node, filter).slice(0, FANOUT_PER_NODE);
      for (const e of edges) {
        const key = `${e.kind}|${e.source_qualified}->${e.target_qualified}`;
        if (seenEdgeKeys.has(key)) continue;
        seenEdgeKeys.add(key);
        orderedEdges.push(e);

        const otherEnd =
          e.source_qualified === node.qualified_name
            ? e.target_qualified
            : e.source_qualified;
        if (visitedNodes.has(otherEnd)) continue;
        visitedNodes.add(otherEnd);
        const row = db.getNodeByQualified(otherEnd);
        if (row) {
          orderedNodes.push(row);
          next.push(row);
        }
      }
    }
    frontier = next;
  }

  const lines: string[] = [];
  lines.push(
    `Depth ${depth} traversal · ${orderedNodes.length} nodes · ${orderedEdges.length} edges` +
      (filter.relation ? ` · relation=${filter.relation}` : '') +
      (filter.direction !== 'both' ? ` · direction=${filter.direction}` : ''),
  );
  lines.push('');
  for (const n of orderedNodes) {
    const loc = n.line_start ? `${n.file_path}:${n.line_start}` : n.file_path;
    lines.push(`NODE ${n.qualified_name} [kind=${n.kind} src=${loc}]`);
  }
  lines.push('');
  for (const e of orderedEdges) {
    const conf = e.confidence === 'EXTRACTED' ? '' : ` [${e.confidence}]`;
    lines.push(
      `EDGE ${e.source_qualified} --${e.kind}${conf}--> ${e.target_qualified}`,
    );
  }

  let content = lines.join('\n');
  let truncated = false;
  if (Buffer.byteLength(content, 'utf8') > FLAT_TEXT_BUDGET_BYTES) {
    // Cut at the previous newline for clean truncation.
    let cap = FLAT_TEXT_BUDGET_BYTES;
    while (cap > 0 && content[cap] !== '\n') cap--;
    content = content.slice(0, cap) + FLAT_TEXT_TRUNCATION;
    truncated = true;
  }
  return { content, truncated };
}

function collectEdges(
  db: Database,
  node: NodeRow,
  filter: { relation?: (typeof RELATION_KINDS)[number]; direction: 'incoming' | 'outgoing' | 'both' },
): EdgeRow[] {
  const out: EdgeRow[] = [];
  if (filter.direction === 'incoming' || filter.direction === 'both') {
    const incoming = db.queryEdges({ target_qualified: node.qualified_name });
    for (const e of incoming) {
      if (filter.relation && e.kind !== filter.relation) continue;
      out.push(e);
    }
  }
  if (filter.direction === 'outgoing' || filter.direction === 'both') {
    const outgoing = db.queryEdges({ source_qualified: node.qualified_name });
    for (const e of outgoing) {
      if (filter.relation && e.kind !== filter.relation) continue;
      out.push(e);
    }
  }
  return out;
}

export const queryGraphTool: ToolDefinition = {
  name: 'query_graph',
  description: DESCRIPTION,
  inputSchema,
  handler: handleQueryGraph,
};
