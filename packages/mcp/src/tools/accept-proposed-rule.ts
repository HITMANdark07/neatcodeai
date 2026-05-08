import { z } from 'zod';
import {
  candidateToActiveRule,
  renderActiveRulesFileHeader,
  renderRuleBlock,
  skillsPaths,
  readActiveRuleIds,
  appendRuleBlock,
  type RuleScope,
  type SkillCandidate,
} from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const skillWhenSchema = z.object({
  kind: z.string().optional(),
  decorators_include: z.array(z.string()).optional(),
  folder: z.string().optional(),
  path_glob: z.string().optional(),
  parent_has_annotation: z.array(z.string()).optional(),
  source_glob: z.string().optional(),
});

const skillEvidenceSchema = z.object({
  observed_in: z.number(),
  total_matches: z.number(),
  coverage: z.number(),
  outliers: z.array(z.string()).optional(),
});

const candidateBase = {
  id: z.string().min(1),
  description: z.string(),
  when: skillWhenSchema,
  evidence: skillEvidenceSchema,
  confidence: z.enum(['high', 'medium', 'low']),
};

const decoratorRequiredCandidateSchema = z.object({
  ...candidateBase,
  primitive: z.literal('decorator-required'),
  must: z.object({ decorator: z.string().min(1) }),
});

const annotationForbiddenCandidateSchema = z.object({
  ...candidateBase,
  primitive: z.literal('annotation-forbidden'),
  must: z.object({ annotation_absent: z.string().min(1) }),
});

const importForbiddenCandidateSchema = z.object({
  ...candidateBase,
  primitive: z.literal('import-forbidden'),
  must: z.object({ target_glob_forbidden: z.string().min(1) }),
});

const edgeForbiddenCandidateSchema = z.object({
  ...candidateBase,
  primitive: z.literal('edge-forbidden'),
  must: z.object({
    edge_kind_forbidden: z.enum([
      'calls', 'extends', 'implements', 'contains', 'provides',
      'imports_module', 'exports', 'injects', 'renders',
    ]),
    target_kind: z.string().optional(),
    target_decorators_include: z.array(z.string()).optional(),
  }),
});

const namingPatternCandidateSchema = z.object({
  ...candidateBase,
  primitive: z.literal('naming-pattern'),
  must: z.object({ name_suffix: z.string().min(1) }),
});

const folderNamingCandidateSchema = z.object({
  ...candidateBase,
  primitive: z.literal('folder-naming-convention'),
  must: z.object({
    file_suffix: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  }),
});

const candidateSchema = z.discriminatedUnion('primitive', [
  decoratorRequiredCandidateSchema,
  annotationForbiddenCandidateSchema,
  importForbiddenCandidateSchema,
  edgeForbiddenCandidateSchema,
  namingPatternCandidateSchema,
  folderNamingCandidateSchema,
]);

const inputSchema = {
  candidate: candidateSchema.describe(
    'The structured rule candidate returned by `propose_rule_from_prompt`. Pass the entire `proposed_rule` object back verbatim.',
  ),
  scope: z
    .enum(['new', 'all'])
    .optional()
    .describe(
      "Rule scope. 'new' (default) grandfathers existing violators; 'all' enforces the rule against every matching node.",
    ),
  target: z
    .enum(['team', 'local'])
    .optional()
    .describe(
      "Where to persist the rule. 'team' (default) writes to .neatcode/skills.yaml (committed). 'local' writes to .neatcode/skills.local.yaml (gitignored, personal).",
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Persist a rule the user just confirmed into the active rules file. Call this AFTER the user agrees to a proposal returned by `propose_rule_from_prompt` — pass the same `proposed_rule` object back as `candidate`. Defaults: target='team' (writes to .neatcode/skills.yaml, gets committed and shared with the team), scope='new' (existing violators are grandfathered). Use target='local' for personal preferences. Idempotent: re-accepting an already-active id is a no-op and returns `already_active: true`.";

interface AcceptResponse {
  ok: true;
  /** True iff this call wrote a new rule. False when the id was already active. */
  written: boolean;
  already_active: boolean;
  /** Repo-relative path of the file that owns the rule. */
  path: string;
  id: string;
  scope: RuleScope;
}

export async function handleAcceptProposedRule(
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

  // The Zod-parsed shape is structurally a SkillCandidate; cast for the
  // pure-transform helpers in core which expect the canonical type.
  const candidate = args.candidate as SkillCandidate;

  const existingIds = readActiveRuleIds(targetPath);
  if (existingIds.has(candidate.id)) {
    const response: AcceptResponse = {
      ok: true,
      written: false,
      already_active: true,
      path: relativePath,
      id: candidate.id,
      scope,
    };
    return jsonResult(response);
  }

  try {
    const rule = candidateToActiveRule(candidate, scope);
    const block = renderRuleBlock(rule);
    appendRuleBlock(targetPath, block, renderActiveRulesFileHeader);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return errorResult(msg);
  }

  const response: AcceptResponse = {
    ok: true,
    written: true,
    already_active: false,
    path: relativePath,
    id: candidate.id,
    scope,
  };
  return jsonResult(response);
}

export const acceptProposedRuleTool: ToolDefinition = {
  name: 'accept_proposed_rule',
  description: DESCRIPTION,
  inputSchema,
  handler: handleAcceptProposedRule,
};
