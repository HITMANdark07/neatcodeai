import { z } from 'zod';
import {
  buildAgentSystemPrompt,
  buildGraphSnapshot,
  extractSkillIds,
  formatAgentSnapshot,
  readFileOrNull,
  readRejectedIds,
  skillsPaths,
  type GraphSnapshot,
} from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const DEFAULT_MAX = 20;
const ABSOLUTE_MAX = 50;

const inputSchema = {
  max_candidates: z
    .number()
    .int()
    .min(1)
    .max(ABSOLUTE_MAX)
    .optional()
    .describe(
      `Cap on how many candidates the calling agent should propose. Default ${DEFAULT_MAX}, max ${ABSOLUTE_MAX}. Larger numbers cost more tokens; the user reviews each one before accepting.`,
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Mine the indexed graph for candidate convention rules. Returns a compact graph snapshot (decorator histograms, co-occurrence pairs, folder layout, name suffixes) plus a system prompt enumerating the six rule primitives. The CALLING AGENT (you) reads the snapshot, reasons through it, and produces a JSON array of SkillCandidate objects in your response. This tool does NOT call an LLM itself — you are the LLM. After the user confirms which candidates to accept, call `accept_proposed_rule` per item OR `accept_derived_candidates` for bulk persist. Use this when the user asks 'what conventions exist here?', after a fresh `neatcode init` with no rules captured yet, or whenever the rule set looks empty/stale and you want to surface what the codebase suggests.";

interface DeriveCandidatesResponse {
  /** Compact graph stats — top decorators, co-occurrence pairs, folder layout, name suffixes. */
  snapshot: GraphSnapshot;
  /** System prompt that names the six primitives + their JSON shapes. The agent
   *  uses this as the contract for its output. */
  system_prompt: string;
  /** Rule ids already present in `.neatcode/skills.yaml` + `skills.local.yaml`.
   *  The agent should not re-propose these. */
  active_rule_ids: string[];
  /** Rule ids the user has previously rejected. The agent should not re-propose
   *  these. */
  rejected_rule_ids: string[];
  /** Cap on candidate count the agent should respect. */
  max_candidates: number;
  /** Whether the repo currently has zero active rules — useful for the agent
   *  to know if this is a fresh-repo orientation pass. */
  fresh_repo: boolean;
}

export async function handleDeriveCandidates(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);
  const maxCandidates = args.max_candidates ?? DEFAULT_MAX;

  const paths = skillsPaths(ctx.repo.repoRoot);
  const teamYaml = readFileOrNull(paths.activeTeam) ?? '';
  const localYaml = readFileOrNull(paths.activeLocal) ?? '';
  const activeIds = new Set<string>();
  for (const id of extractSkillIds(teamYaml)) activeIds.add(id);
  for (const id of extractSkillIds(localYaml)) activeIds.add(id);
  const rejectedIds = readRejectedIds(paths.rejected);

  const snapshot = buildGraphSnapshot(ctx.repo.db);
  const systemPrompt = buildAgentSystemPrompt(maxCandidates);

  // Render the snapshot as text too, for agents that want a one-shot
  // human-readable view rather than walking the structured form themselves.
  // We keep the structured `snapshot` object as the primary contract and
  // include the text rendering as a sibling field for convenience.
  const snapshotText = formatAgentSnapshot(snapshot);

  const response: DeriveCandidatesResponse & { snapshot_text: string } = {
    snapshot,
    snapshot_text: snapshotText,
    system_prompt: systemPrompt,
    active_rule_ids: [...activeIds].sort(),
    rejected_rule_ids: [...rejectedIds].sort(),
    max_candidates: maxCandidates,
    fresh_repo: activeIds.size === 0,
  };
  return jsonResult(response);
}

export const deriveCandidatesTool: ToolDefinition = {
  name: 'derive_candidates',
  description: DESCRIPTION,
  inputSchema,
  handler: handleDeriveCandidates,
};
