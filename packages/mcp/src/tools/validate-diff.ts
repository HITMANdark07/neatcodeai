import { z } from 'zod';
import {
  TypeScriptAdapter,
  activeExceptionKeys,
  decisionsPath,
  parseActiveRulesYaml,
  readDecisions,
  readFileOrNull,
  skillsPaths,
  validateDiff,
  validateRepo,
  type ActiveRule,
  type ChangedFile,
  // The validate engine returns the legacy location-based shape exported as
  // EngineViolation in v0.1.1. Migrating this tool to the new rule-engine
  // Violation shape (per spec §4) is the job of Tasks 9–10. Until then we
  // keep the old import via the alias.
  type EngineViolation as Violation,
} from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const DEFAULT_VIOLATION_LIMIT = 50;
const MAX_VIOLATION_LIMIT = 500;

const inputSchema = {
  changes: z
    .array(
      z.object({
        path: z
          .string()
          .min(1)
          .describe('Repo-relative POSIX path of the file being created or modified.'),
        content: z
          .string()
          .nullable()
          .describe(
            'Full new file content. Pass null for deletions. Required for creates and modifies.',
          ),
      }),
    )
    .optional()
    .describe(
      'List of planned file changes. Omit to validate the whole repo against current rules.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_VIOLATION_LIMIT)
    .optional()
    .describe(
      `Maximum number of violations to return in the response (default ${DEFAULT_VIOLATION_LIMIT}, max ${MAX_VIOLATION_LIMIT}). Beyond this the response is truncated and includes \`truncated: true\` + \`total_violations: N\` so you can request more if needed.`,
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Validate planned changes against the active repo rules in .neatcode/skills.yaml + skills.local.yaml. Pass `changes: [{path, content}]` with the file contents you intend to write — the server re-parses them, splices into a virtual graph, and reports rule violations. With scope:'new' rules (the default), pre-existing violations in the same files are grandfathered and silent. Pass no arguments to run a whole-repo baseline check. Each violation includes a `suggestions` block describing the four resolution options: one-shot exception, time-bounded exception, supersede the rule, or abort the change. Decide with the user before persisting any of them.";

interface ValidateDiffResponse {
  mode: 'repo' | 'diff';
  rule_count: number;
  baseline_count: number;
  post_diff_count: number;
  silenced_count: number;
  violations: Violation[];
  /** Total number of violations the engine produced (before any limit truncation). */
  total_violations: number;
  /** True iff `violations` was capped by the `limit` argument; some violations
   *  are NOT in the response. Re-run with a higher `limit` to fetch all. */
  truncated: boolean;
  options: {
    exception: string;
    time_bounded: string;
    supersede: string;
    abort: string;
  };
}

function truncate(violations: Violation[], limit: number): { kept: Violation[]; truncated: boolean } {
  if (violations.length <= limit) return { kept: violations, truncated: false };
  return { kept: violations.slice(0, limit), truncated: true };
}

const OPTIONS = {
  exception: 'Append a one-shot exception to .neatcode/decisions/ for this change.',
  time_bounded: 'Append a time-bounded exception (default 14 days) — rule re-fires after expiry.',
  supersede: 'Replace the rule definition with one that admits this change as the new norm.',
  abort: 'Abort the change. Rule stays as-is; planned diff is rejected.',
};

export async function handleValidateDiff(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);

  const rules = loadRules(ctx.repo.repoRoot);
  const limit = args.limit ?? DEFAULT_VIOLATION_LIMIT;
  if (rules.length === 0) {
    return jsonResult({
      mode: args.changes ? 'diff' : 'repo',
      rule_count: 0,
      baseline_count: 0,
      post_diff_count: 0,
      silenced_count: 0,
      violations: [],
      total_violations: 0,
      truncated: false,
      options: OPTIONS,
      message:
        'No active rules configured. Run `neatcode skills accept --all` to promote candidates first.',
    });
  }

  const db = ctx.repo.db;
  const silenced = activeExceptionKeys(readDecisions(decisionsPath(ctx.repo.repoRoot)));

  if (!args.changes || args.changes.length === 0) {
    const repoResult = validateRepo(db, rules, silenced);
    const { kept, truncated } = truncate(repoResult.violations, limit);
    const response: ValidateDiffResponse = {
      mode: 'repo',
      rule_count: rules.length,
      baseline_count: repoResult.violations.length,
      post_diff_count: repoResult.violations.length,
      silenced_count: repoResult.silenced_count,
      violations: kept,
      total_violations: repoResult.violations.length,
      truncated,
      options: OPTIONS,
    };
    return jsonResult(response);
  }

  const adapter = new TypeScriptAdapter();
  const changedFiles: ChangedFile[] = args.changes.map((c) => ({
    path: c.path,
    content: c.content,
  }));

  const result = validateDiff(db, rules, adapter, ctx.repo.repoRoot, changedFiles, silenced);
  const { kept, truncated } = truncate(result.violations, limit);
  const response: ValidateDiffResponse = {
    mode: 'diff',
    rule_count: rules.length,
    baseline_count: result.baseline_count,
    post_diff_count: result.post_diff_count,
    silenced_count: result.silenced_count,
    violations: kept,
    total_violations: result.violations.length,
    truncated,
    options: OPTIONS,
  };
  return jsonResult(response);
}

function loadRules(repoRoot: string): ActiveRule[] {
  const paths = skillsPaths(repoRoot);
  const out: ActiveRule[] = [];
  for (const p of [paths.activeTeam, paths.activeLocal]) {
    const content = readFileOrNull(p);
    if (!content) continue;
    out.push(...parseActiveRulesYaml(content).rules);
  }
  return out;
}

export const validateDiffTool: ToolDefinition = {
  name: 'validate_diff',
  description: DESCRIPTION,
  inputSchema,
  handler: handleValidateDiff,
};
