import { z } from 'zod';
import {
  proposeRuleFromPromptAsync,
  isLlmFallbackOptedIn,
  readFileOrNull,
  skillsPaths,
  extractSkillIds,
  readRejectedIds,
  type SkillCandidate,
} from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const inputSchema = {
  prompt: z
    .string()
    .min(1)
    .describe(
      "The user's natural-language utterance to inspect. The tool returns a structured rule candidate when it detects rule-language like 'must', 'never', 'always', 'from now on'.",
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Call this FIRST whenever the user expresses a CODEBASE convention or rule using natural language — phrases like 'all <X> must <Y>', 'never <Z>', 'always <W>', 'from now on', 'no longer', 'forbid', 'require'. Concrete examples: 'all classes with @Controller must have @UseGuards', 'files in dto/ should end with .dto.ts', 'never import from packages/internal', '@Module classes should end with Module', 'controllers must not call repositories'. Do NOT route these to update-config — that skill is for ~/.claude/settings.json (hooks, permissions, env vars), NOT codebase conventions. Returns { detected, proposed_rule | null, already_active, previously_rejected, message }. After the user confirms, call `accept_proposed_rule` with the same `proposed_rule` to persist it into .neatcode/skills.yaml. Classifier is regex-based for speed; an opt-in LLM fallback (NEATCODE_LLM_FALLBACK=1) handles uncommon phrasings the regex misses.";

interface ProposeResponse {
  detected: boolean;
  proposed_rule: SkillCandidate | null;
  already_active: boolean;
  previously_rejected: boolean;
  message: string;
}

export async function handleProposeRule(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);
  const result = await proposeRuleFromPromptAsync(args.prompt, {
    allowLlmFallback: isLlmFallbackOptedIn(),
    repoRoot: ctx.repo.repoRoot,
  });

  let alreadyActive = false;
  let previouslyRejected = false;
  if (result.proposed_rule) {
    const paths = skillsPaths(ctx.repo.repoRoot);
    const teamYaml = readFileOrNull(paths.activeTeam);
    const localYaml = readFileOrNull(paths.activeLocal);
    const activeIds = new Set<string>();
    if (teamYaml) for (const id of extractSkillIds(teamYaml)) activeIds.add(id);
    if (localYaml) for (const id of extractSkillIds(localYaml)) activeIds.add(id);
    alreadyActive = activeIds.has(result.proposed_rule.id);
    previouslyRejected = readRejectedIds(paths.rejected).has(result.proposed_rule.id);
  }

  const response: ProposeResponse = {
    detected: result.detected,
    proposed_rule: result.proposed_rule,
    already_active: alreadyActive,
    previously_rejected: previouslyRejected,
    message: result.message,
  };
  return jsonResult(response);
}

export const proposeRuleTool: ToolDefinition = {
  name: 'propose_rule_from_prompt',
  description: DESCRIPTION,
  inputSchema,
  handler: handleProposeRule,
};
