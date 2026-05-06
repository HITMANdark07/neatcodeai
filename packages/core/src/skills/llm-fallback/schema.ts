/**
 * Zod schema for the canonical `SkillCandidate` shape, used to validate
 * LLM-produced JSON before it reaches the rest of the system.
 *
 * Mirrors `packages/core/src/skills/types.ts`. Kept in a separate file so
 * the runtime cost of parsing the schema is paid only on the LLM path.
 */

import { z } from 'zod';

const SkillEvidenceSchema = z.object({
  observed_in: z.number(),
  total_matches: z.number(),
  coverage: z.number(),
  outliers: z.array(z.string()).optional(),
});

const SkillWhenSchema = z.object({
  kind: z.string().optional(),
  decorators_include: z.array(z.string()).optional(),
  folder: z.string().optional(),
  path_glob: z.string().optional(),
  parent_has_annotation: z.array(z.string()).optional(),
  source_glob: z.string().optional(),
});

const ConfidenceSchema = z.enum(['high', 'medium', 'low']);

const Base = {
  id: z.string().min(1),
  description: z.string(),
  when: SkillWhenSchema,
  evidence: SkillEvidenceSchema,
  confidence: ConfidenceSchema,
};

const DecoratorRequired = z.object({
  ...Base,
  primitive: z.literal('decorator-required'),
  must: z.object({ decorator: z.string().min(1) }),
});

const AnnotationForbidden = z.object({
  ...Base,
  primitive: z.literal('annotation-forbidden'),
  must: z.object({ annotation_absent: z.string().min(1) }),
});

const ImportForbidden = z.object({
  ...Base,
  primitive: z.literal('import-forbidden'),
  must: z.object({ target_glob_forbidden: z.string().min(1) }),
});

const EdgeForbidden = z.object({
  ...Base,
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

const NamingPattern = z.object({
  ...Base,
  primitive: z.literal('naming-pattern'),
  must: z.object({ name_suffix: z.string().min(1) }),
});

const FolderNamingConvention = z.object({
  ...Base,
  primitive: z.literal('folder-naming-convention'),
  must: z.object({
    file_suffix: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  }),
});

export const SKILL_CANDIDATE_SCHEMA = z.discriminatedUnion('primitive', [
  DecoratorRequired,
  AnnotationForbidden,
  ImportForbidden,
  EdgeForbidden,
  NamingPattern,
  FolderNamingConvention,
]);
