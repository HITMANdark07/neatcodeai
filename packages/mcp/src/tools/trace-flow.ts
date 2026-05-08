/**
 * trace_flow — walk the call graph from a starting method and produce an
 * end-to-end trace annotated with the guards / interceptors / pipes /
 * filters in scope at each step.
 *
 * This is the question developers actually ask when navigating a repo:
 * "what happens when X is invoked?". query_graph gives them a 1-hop
 * view; trace_flow gives them the whole chain. NestJS-aware via
 * `effective_decorators` attached at every method node.
 *
 * Walks `calls` edges only. Cycles are stopped by a visited-set; when we
 * hit a previously-seen node we mark it `(cycle)` and don't expand.
 * EXTERNAL targets (resolved into node_modules) never make it into the
 * graph, so they're naturally excluded.
 */

import { z } from 'zod';
import type { NodeRow } from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { effectiveDecorators, type EffectiveDecorator } from '../format/decorators.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const DEFAULT_DEPTH = 5;
const MAX_DEPTH = 8;
const FANOUT_CAP_PER_STEP = 8;
const TOTAL_STEPS_CAP = 80;

const inputSchema = {
  start: z
    .string()
    .min(1)
    .describe(
      'Starting node. Either a fully-qualified name (e.g. `apps/api/src/auth/auth.controller.ts::AuthController.login`) or a short `ClassName.method` form. Short names that match multiple nodes return an error with disambiguation hints.',
    ),
  max_depth: z
    .number()
    .int()
    .min(1)
    .max(MAX_DEPTH)
    .optional()
    .describe(
      `How many hops outward to walk along \`calls\` edges. Default ${DEFAULT_DEPTH}, hard cap ${MAX_DEPTH}.`,
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Trace the execution flow from a method outward through `calls` edges. Returns a step-by-step chain annotated with the guards/interceptors/pipes/filters in scope at each method (via `effective_decorators`). Use this for `what happens when X is invoked?`, `walk me through the request lifecycle`, `what does this controller actually call?`. Pass `start` as either a fully-qualified name (`apps/api/.../foo.ts::Foo.bar`) or a short `ClassName.method` form. Default depth 5. Cycles are detected; visited nodes are not expanded twice. Steps tagged `external: true` represent calls into SDK/library code that isn't indexed in the graph — their `file`/`line` is empty because the target's definition isn't visible. Use for traversal where `query_graph` is for search.";

interface TraceStep {
  /** 0 = entry, 1 = first hop, etc. */
  hop: number;
  /** Method/function being entered at this step. */
  qualified_name: string;
  name: string;
  /** Empty string when external (target isn't indexed). */
  file: string;
  /** Null for entry rows or external targets. */
  line: number | null;
  /** Guards/interceptors/pipes/filters in scope at this step. Empty for non-method nodes. */
  effective_decorators: EffectiveDecorator[];
  /** How we got here. Null for the entry. */
  arrived_via?: { from: string; edge_kind: 'calls' };
  /** True when this node was already visited and we stopped expanding here. */
  cycle?: true;
  /**
   * True when the call target couldn't be resolved to a node in the graph
   * (e.g. an SDK method, a node_modules call, or a dynamic dispatch).
   * `file` and `line` are NOT the definition site — they're empty/null.
   * Don't read these as provenance for the target.
   */
  external?: true;
}

interface TraceResponse {
  start: string;
  resolved_to: string;
  max_depth: number;
  depth_reached: number;
  truncated: boolean;
  steps: TraceStep[];
  /** Leaves of the BFS — nodes we stopped at without expanding further. */
  exit_points: string[];
}

export async function handleTraceFlow(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);
  const maxDepth = args.max_depth ?? DEFAULT_DEPTH;
  const db = ctx.repo.db;

  const startNode = resolveStart(db, args.start);
  if (!startNode.ok) {
    return errorResult(startNode.message);
  }
  const root = startNode.node;

  // BFS over `calls` edges.
  const visited = new Set<string>([root.qualified_name]);
  const steps: TraceStep[] = [];
  const exitPoints = new Set<string>();
  let truncated = false;
  let depthReached = 0;

  steps.push({
    hop: 0,
    qualified_name: root.qualified_name,
    name: root.name,
    file: root.file_path,
    line: root.line_start,
    effective_decorators: effectiveDecorators(db, root),
  });

  type Frontier = { node: NodeRow; depth: number };
  let frontier: Frontier[] = [{ node: root, depth: 0 }];

  while (frontier.length > 0 && steps.length < TOTAL_STEPS_CAP) {
    const next: Frontier[] = [];
    for (const cur of frontier) {
      if (cur.depth >= maxDepth) {
        // We won't expand from here — this is a leaf at max depth.
        exitPoints.add(cur.node.qualified_name);
        continue;
      }

      const outgoing = db
        .queryEdges({ source_qualified: cur.node.qualified_name })
        .filter((e) => e.kind === 'calls')
        .slice(0, FANOUT_CAP_PER_STEP);

      if (outgoing.length === 0) {
        // Leaf — nothing further to call.
        exitPoints.add(cur.node.qualified_name);
        continue;
      }

      for (const edge of outgoing) {
        if (steps.length >= TOTAL_STEPS_CAP) {
          truncated = true;
          break;
        }

        const nextDepth = cur.depth + 1;
        depthReached = Math.max(depthReached, nextDepth);

        if (visited.has(edge.target_qualified)) {
          // Cycle to an already-visited target. We do KNOW the file/line of
          // the prior step (it's in `steps`), but the cycle row's job is
          // just "we hit this again here" — the call-site info isn't
          // useful provenance, so leave file/line empty.
          steps.push({
            hop: nextDepth,
            qualified_name: edge.target_qualified,
            name: shortName(edge.target_qualified),
            file: '',
            line: null,
            effective_decorators: [],
            arrived_via: { from: cur.node.qualified_name, edge_kind: 'calls' },
            cycle: true,
          });
          continue;
        }
        visited.add(edge.target_qualified);

        const targetRow = db.getNodeByQualified(edge.target_qualified);
        if (!targetRow) {
          // INFERRED-confidence call where the target couldn't be resolved
          // to a graph node (SDK method, node_modules call, dynamic
          // dispatch). The call HAPPENS at edge.file_path:edge.line, but
          // that's the call SITE, not the definition. Marking external:true
          // and leaving file/line empty prevents agents from misreading
          // the synthesized step as provenance.
          steps.push({
            hop: nextDepth,
            qualified_name: edge.target_qualified,
            name: shortName(edge.target_qualified),
            file: '',
            line: null,
            effective_decorators: [],
            arrived_via: { from: cur.node.qualified_name, edge_kind: 'calls' },
            external: true,
          });
          exitPoints.add(edge.target_qualified);
          continue;
        }

        steps.push({
          hop: nextDepth,
          qualified_name: targetRow.qualified_name,
          name: targetRow.name,
          file: targetRow.file_path,
          line: targetRow.line_start,
          effective_decorators: effectiveDecorators(db, targetRow),
          arrived_via: { from: cur.node.qualified_name, edge_kind: 'calls' },
        });
        next.push({ node: targetRow, depth: nextDepth });
      }
      if (truncated) break;
    }
    if (truncated) break;
    frontier = next;
  }

  if (steps.length >= TOTAL_STEPS_CAP) {
    truncated = true;
  }

  const response: TraceResponse = {
    start: args.start,
    resolved_to: root.qualified_name,
    max_depth: maxDepth,
    depth_reached: depthReached,
    truncated,
    steps,
    exit_points: Array.from(exitPoints).sort(),
  };
  return jsonResult(response);
}

interface ResolvedOK {
  ok: true;
  node: NodeRow;
}
interface ResolvedFail {
  ok: false;
  message: string;
}

/**
 * Resolve `start` to a single NodeRow.
 *
 *   - Contains `::` → treat as fully-qualified, exact lookup.
 *   - Otherwise → treat as `ClassName.method` (or just method name) and
 *     match by name. Multiple matches return an ambiguity error so the
 *     agent surfaces the choice rather than silently picking one.
 */
function resolveStart(
  db: { getNodeByQualified: (q: string) => NodeRow | undefined; searchNodesByName: (n: string) => NodeRow[] },
  start: string,
): ResolvedOK | ResolvedFail {
  const trimmed = start.trim();
  if (trimmed.includes('::')) {
    const row = db.getNodeByQualified(trimmed);
    if (!row) {
      return {
        ok: false,
        message: `No node with qualified_name ${JSON.stringify(trimmed)}. Try \`find_node\` to discover the exact path.`,
      };
    }
    return { ok: true, node: row };
  }

  // Short-name form: "ClassName.method" or just "method"
  const dotIdx = trimmed.lastIndexOf('.');
  const methodName = dotIdx >= 0 ? trimmed.slice(dotIdx + 1) : trimmed;
  const classNameHint = dotIdx >= 0 ? trimmed.slice(0, dotIdx) : null;

  const matches = db
    .searchNodesByName(methodName)
    .filter((r) => r.name.toLowerCase() === methodName.toLowerCase())
    .filter((r) => {
      if (!classNameHint) return true;
      // qualified_name shape is `<file>::<Class>.<method>` for methods,
      // `<file>::<fn>` for top-level functions. Filter by parent class.
      const qn = r.qualified_name;
      const classPart = qn.includes('::')
        ? qn.split('::').pop()!.split('.').slice(0, -1).join('.')
        : '';
      return classPart === classNameHint;
    });

  if (matches.length === 0) {
    return {
      ok: false,
      message: `No node matching ${JSON.stringify(trimmed)}. Try \`find_node\` to discover the right name.`,
    };
  }
  if (matches.length > 1) {
    const sample = matches.slice(0, 5).map((m) => m.qualified_name).join('\n  - ');
    return {
      ok: false,
      message: `Ambiguous: ${matches.length} matches for ${JSON.stringify(trimmed)}. Pass a fully-qualified name to disambiguate. First few:\n  - ${sample}`,
    };
  }
  return { ok: true, node: matches[0]! };
}

function shortName(qualified: string): string {
  const last = qualified.split('::').pop() ?? qualified;
  return last.split('.').pop() ?? last;
}

export const traceFlowTool: ToolDefinition = {
  name: 'trace_flow',
  description: DESCRIPTION,
  inputSchema,
  handler: handleTraceFlow,
};
