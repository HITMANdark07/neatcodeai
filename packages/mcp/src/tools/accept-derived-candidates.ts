import { z } from 'zod';
import {
  appendRuleBlock,
  candidateToActiveRule,
  readActiveRuleIds,
  readRejectedIds,
  renderActiveRulesFileHeader,
  renderRuleBlock,
  skillsPaths,
  SKILL_CANDIDATE_SCHEMA,
  type RuleScope,
  type SkillCandidate,
} from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const inputSchema = {
  candidates: z
    .array(SKILL_CANDIDATE_SCHEMA)
    .min(1)
    .max(50)
    .describe(
      'Array of structured rule candidates to persist in one batch. Each must conform to the SkillCandidate shape (the same shape `derive_candidates` instructs you to produce).',
    ),
  scope: z
    .enum(['new', 'all'])
    .optional()
    .describe(
      "Rule scope applied to ALL accepted candidates in this batch. 'new' (default) grandfathers existing violators; 'all' enforces against every match.",
    ),
  target: z
    .enum(['team', 'local'])
    .optional()
    .describe(
      "Where to persist. 'team' (default) writes to .neatcode/skills.yaml; 'local' writes to .neatcode/skills.local.yaml (gitignored, personal).",
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Bulk-accept multiple candidate rules in one call. Use AFTER `derive_candidates` returns a snapshot and you've produced a structured candidate set for the user to review. The user picks which to accept; pass that subset here. Each candidate is validated, deduplicated against active rules, and persisted via the same path as `accept_proposed_rule`. Returns a summary with counts: written, already_active, rejected (previously rejected by user). Use `accept_proposed_rule` for one-at-a-time interactive flows; use this when the user OK's a batch.";

interface AcceptDerivedResponse {
  ok: true;
  /** Newly persisted candidate ids. */
  written: string[];
  /** Candidate ids skipped because the rule is already in skills.yaml. */
  already_active: string[];
  /** Candidate ids skipped because the user previously rejected them. */
  previously_rejected: string[];
  /** Candidate ids that resolved to a self-rule and were dropped (e.g. trigger == required). Always empty in practice — the schema doesn't allow it — kept for symmetry. */
  invalid: string[];
  /** Repo-relative path of the file that received the writes. */
  path: string;
  scope: RuleScope;
  /** Total candidates in the request. */
  total_in: number;
  /** Total written = written.length. */
  total_written: number;
}

export async function handleAcceptDerivedCandidates(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);
  const scope: RuleScope = args.scope ?? 'new';
  const target = args.target ?? 'team';

  const paths = skillsPaths(ctx.repo.repoRoot);
  const targetPath = target === 'local' ? paths.activeLocal : paths.activeTeam;
  const relativePath =
    target === 'local' ? '.neatcode/skills.local.yaml' : '.neatcode/skills.yaml';

  const activeIds = readActiveRuleIds(targetPath);
  const rejectedIds = readRejectedIds(paths.rejected);

  const written: string[] = [];
  const alreadyActive: string[] = [];
  const previouslyRejected: string[] = [];
  const invalid: string[] = [];

  for (const cand of args.candidates as SkillCandidate[]) {
    if (rejectedIds.has(cand.id)) {
      previouslyRejected.push(cand.id);
      continue;
    }
    if (activeIds.has(cand.id)) {
      alreadyActive.push(cand.id);
      continue;
    }
    try {
      const rule = candidateToActiveRule(cand, scope);
      const block = renderRuleBlock(rule);
      appendRuleBlock(targetPath, block, renderActiveRulesFileHeader);
      // Track in-memory so a duplicate id within the same batch still dedups.
      activeIds.add(cand.id);
      written.push(cand.id);
    } catch {
      invalid.push(cand.id);
    }
  }

  const response: AcceptDerivedResponse = {
    ok: true,
    written,
    already_active: alreadyActive,
    previously_rejected: previouslyRejected,
    invalid,
    path: relativePath,
    scope,
    total_in: args.candidates.length,
    total_written: written.length,
  };
  return jsonResult(response);
}

export const acceptDerivedCandidatesTool: ToolDefinition = {
  name: 'accept_derived_candidates',
  description: DESCRIPTION,
  inputSchema,
  handler: handleAcceptDerivedCandidates,
};
