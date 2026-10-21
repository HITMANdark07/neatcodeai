import { performance } from 'node:perf_hooks';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ServerContext } from '../context.js';
import type { ToolDefinition } from './types.js';
import { queryGraphTool } from './query-graph.js';
import { findNodeTool } from './find-node.js';
import { addNoteTool } from './add-note.js';
import { getRepoOverviewTool } from './get-repo-overview.js';
import { getRulesTool } from './get-rules.js';
import { validateDiffTool } from './validate-diff.js';
import { proposeRuleTool } from './propose-rule.js';
import { acceptProposedRuleTool } from './accept-proposed-rule.js';
import { deriveCandidatesTool } from './derive-candidates.js';
import { acceptDerivedCandidatesTool } from './accept-derived-candidates.js';
import { traceFlowTool } from './trace-flow.js';
import { getSourceTool } from './get-source.js';

export const ALL_TOOLS: ToolDefinition[] = [
  queryGraphTool,
  findNodeTool,
  addNoteTool,
  getRepoOverviewTool,
  getRulesTool,
  validateDiffTool,
  proposeRuleTool,
  acceptProposedRuleTool,
  deriveCandidatesTool,
  acceptDerivedCandidatesTool,
  traceFlowTool,
  getSourceTool,
];

/**
 * Wrap a tool handler with structured invocation logging. Logs the tool name
 * + latency_ms + is_error on every call. Args content is NEVER logged — it
 * may contain prompts, code, or other sensitive material. Telemetry value
 * is in frequencies and outcomes, not contents.
 */
function instrumentHandler(
  ctx: ServerContext,
  tool: ToolDefinition,
): ToolDefinition['handler'] {
  return async (args, _ctx) => {
    const start = performance.now();
    ctx.log.info('tool invoked', { name: tool.name });
    try {
      const result = await tool.handler(args, _ctx);
      const latency_ms = Math.round(performance.now() - start);
      ctx.log.info('tool completed', {
        name: tool.name,
        latency_ms,
        is_error: result.isError === true,
      });
      return result;
    } catch (e) {
      const latency_ms = Math.round(performance.now() - start);
      ctx.log.error('tool failed', {
        name: tool.name,
        latency_ms,
        error: e instanceof Error ? e.message : String(e),
      });
      throw e;
    }
  };
}

export function registerAll(
  server: McpServer,
  ctx: ServerContext,
  tools: ToolDefinition[] = ALL_TOOLS,
): void {
  for (const tool of tools) {
    const handler = instrumentHandler(ctx, tool);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      (args) => handler(args as Record<string, unknown>, ctx),
    );
    ctx.log.info('tool registered', { name: tool.name });
  }
}
