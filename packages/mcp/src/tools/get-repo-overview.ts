import type { ServerContext } from '../context.js';
import { buildOverview } from '../format/overview.js';
import { computeStaleness } from '../staleness.js';
import { errorResult, textResult, type ToolDefinition } from './types.js';

const inputSchema = {};

const DESCRIPTION =
  'Call this once at the start of a session to understand what kind of repo this is. Returns a Markdown summary including file count, node counts by kind, the most-referenced symbols, and top-level directory layout. Helpful as a one-shot orientation before deeper queries.';

export async function handleGetRepoOverview(
  _raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neetcode repo context.');
  }
  const markdown = buildOverview(ctx.repo.db, ctx.repo.repoRoot);
  const staleness = computeStaleness(ctx.repo.db, ctx.repo.repoRoot);
  const footer = formatStalenessFooter(staleness);
  return textResult(`${markdown}\n\n${footer}`);
}

function formatStalenessFooter(s: {
  last_sync_at: string | null;
  seconds_since_sync: number | null;
  indexed_file_count: number;
  dirty_file_count: number;
}): string {
  if (s.last_sync_at === null) {
    return `---\n_Index empty — run \`neetcode sync\` to populate._`;
  }
  const ago = humanDuration(s.seconds_since_sync ?? 0);
  const base = `_Last sync: ${s.last_sync_at} (${ago} ago) · ${s.indexed_file_count} files indexed_`;
  if (s.dirty_file_count > 0) {
    const noun = s.dirty_file_count === 1 ? 'file' : 'files';
    return `---\n${base}\n\n**Notice:** ${s.dirty_file_count} ${noun} changed since last sync — run \`neetcode sync\` for accurate results.`;
  }
  return `---\n${base}`;
}

function humanDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export const getRepoOverviewTool: ToolDefinition = {
  name: 'get_repo_overview',
  description: DESCRIPTION,
  inputSchema,
  handler: handleGetRepoOverview,
};
