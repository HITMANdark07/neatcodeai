/**
 * Type contract for heuristic-derived rule candidates.
 *
 * Mining the graph for high-coverage co-occurrences produces SkillCandidate[];
 * the user reviews them and accepts the keepers into `.neatcode/skills.yaml`.
 *
 * Each candidate is a discriminated union on `primitive` so the `must` shape
 * is type-safe per primitive.
 */

import type { EdgeKind, NodeKind } from '../schema/types.js';

export type SkillPrimitive =
  | 'decorator-required'
  | 'annotation-forbidden'
  | 'import-forbidden'
  | 'edge-forbidden'
  | 'naming-pattern'
  | 'folder-naming-convention';

export type SkillConfidence = 'high' | 'medium' | 'low';

/** "Where does this rule apply?" — a structural matcher over graph nodes. */
export interface SkillWhen {
  /** Restrict to nodes of a specific kind. */
  kind?: NodeKind;
  /** Match nodes whose `extra.decorators` array contains all of these. */
  decorators_include?: string[];
  /** Match files whose immediate parent folder basename equals this. */
  folder?: string;
  /**
   * Match files whose repo-relative path matches this glob. Used to scope
   * a folder convention to a specific subtree (e.g. `apps/api/v2/**` so the
   * `services/` rule only applies inside the NestJS API, not the webapp).
   *
   * Glob syntax: `*` = any segment chars, `**` = any path including `/`.
   */
  path_glob?: string;
  /**
   * Match nodes whose parent (e.g. the enclosing class for a method) carries
   * all of these annotations. Used to express "every method on a @Controller
   * class must have @Throttle" — set `kind: 'method'` and
   * `parent_has_annotation: ['Controller']`.
   */
  parent_has_annotation?: string[];
  /**
   * For `import-forbidden`: glob matching the file_path of the importing
   * source file. The rule fires only on imports edges whose source path
   * matches this glob.
   */
  source_glob?: string;
}

/** Evidence backing the candidate — used for review and threshold tuning. */
export interface SkillEvidence {
  /** Number of matching nodes that satisfy the rule. */
  observed_in: number;
  /** Number of nodes matched by `when`. */
  total_matches: number;
  /** observed_in / total_matches, in [0, 1]. */
  coverage: number;
  /**
   * Up to a small number of examples of nodes/files that did NOT satisfy
   * the rule. Capped to keep the candidates file readable at large repos.
   * Format:
   *   - decorator-required / naming-pattern: `qualified_name` of the violating class.
   *   - folder-naming-convention: repo-relative file path.
   */
  outliers?: string[];
}

interface SkillCandidateBase {
  /** Stable, deterministic id derived from primitive + when + must. */
  id: string;
  /** Short human-readable description. */
  description: string;
  when: SkillWhen;
  evidence: SkillEvidence;
  confidence: SkillConfidence;
}

export interface DecoratorRequiredCandidate extends SkillCandidateBase {
  primitive: 'decorator-required';
  must: {
    /** Decorator name that should be present, e.g. 'UseGuards'. */
    decorator: string;
  };
}

export interface AnnotationForbiddenCandidate extends SkillCandidateBase {
  primitive: 'annotation-forbidden';
  must: {
    /** Annotation name that must NOT be present on the matched node, e.g. 'Deprecated'. */
    annotation_absent: string;
  };
}

export interface ImportForbiddenCandidate extends SkillCandidateBase {
  primitive: 'import-forbidden';
  must: {
    /** Glob applied to the imports edge's `target_qualified`. The rule fires
     *  iff a file matching `when.source_glob` imports something whose target
     *  matches this glob. Examples: `"packages/internal/**"`,
     *  `"@nestjs/throttler"`, `"next/*"`. */
    target_glob_forbidden: string;
  };
}

export interface EdgeForbiddenCandidate extends SkillCandidateBase {
  primitive: 'edge-forbidden';
  must: {
    /** Which edge kind is forbidden. Excludes `imports` (use
     *  `import-forbidden` instead) and `decorated-by` (use
     *  `annotation-forbidden`). */
    edge_kind_forbidden: Exclude<EdgeKind, 'imports' | 'decorated-by'>;
    /** Optional kind constraint on the edge target. */
    target_kind?: NodeKind;
    /** Optional decorator constraints on the edge target. */
    target_decorators_include?: string[];
  };
}

export interface NamingPatternCandidate extends SkillCandidateBase {
  primitive: 'naming-pattern';
  must: {
    /** Suffix the node's `name` should end with, e.g. 'Controller'. */
    name_suffix: string;
  };
}

export interface FolderNamingConventionCandidate extends SkillCandidateBase {
  primitive: 'folder-naming-convention';
  must: {
    /** Filename suffix(es) files in this folder should have. A single suffix
     *  like '.controller.ts' or an array like ['.test.ts', '.test.tsx'] —
     *  any one of which the file may end with. */
    file_suffix: string | string[];
  };
}

export type SkillCandidate =
  | DecoratorRequiredCandidate
  | AnnotationForbiddenCandidate
  | ImportForbiddenCandidate
  | EdgeForbiddenCandidate
  | NamingPatternCandidate
  | FolderNamingConventionCandidate;

export interface DeriveOptions {
  /** Minimum coverage [0, 1] for a candidate to be emitted. Default 0.95. */
  threshold?: number;
  /** Minimum population (total_matches) for a candidate to be emitted. Default 5. */
  minPopulation?: number;
  /** Hard cap on candidates returned, sorted coverage desc. Default 50. */
  maxCandidates?: number;
  /** Candidate ids the user has rejected. Filtered out before sorting + cap. */
  rejectedIds?: ReadonlySet<string>;
}

export interface DeriveResult {
  candidates: SkillCandidate[];
  /** Counts per primitive in the returned set. */
  countsByPrimitive: Record<SkillPrimitive, number>;
}

/**
 * Scope at which a promoted rule applies.
 * - `new`: only newly authored code triggers the check (existing violations
 *   are grandfathered). The PRD-locked default.
 * - `all`: every node matching `when` is checked, regardless of age.
 */
export type RuleScope = 'new' | 'all';

interface ActiveRuleBase {
  id: string;
  description: string;
  when: SkillWhen;
  scope: RuleScope;
}

export interface DecoratorRequiredRule extends ActiveRuleBase {
  primitive: 'decorator-required';
  must: { decorator: string };
}

export interface AnnotationForbiddenRule extends ActiveRuleBase {
  primitive: 'annotation-forbidden';
  must: { annotation_absent: string };
}

export interface ImportForbiddenRule extends ActiveRuleBase {
  primitive: 'import-forbidden';
  must: { target_glob_forbidden: string };
}

export interface EdgeForbiddenRule extends ActiveRuleBase {
  primitive: 'edge-forbidden';
  must: {
    edge_kind_forbidden: Exclude<EdgeKind, 'imports' | 'decorated-by'>;
    target_kind?: NodeKind;
    target_decorators_include?: string[];
  };
}

export interface NamingPatternRule extends ActiveRuleBase {
  primitive: 'naming-pattern';
  must: { name_suffix: string };
}

export interface FolderNamingConventionRule extends ActiveRuleBase {
  primitive: 'folder-naming-convention';
  must: { file_suffix: string | string[] };
}

export type ActiveRule =
  | DecoratorRequiredRule
  | AnnotationForbiddenRule
  | ImportForbiddenRule
  | EdgeForbiddenRule
  | NamingPatternRule
  | FolderNamingConventionRule;

/** A row in `.neatcode/skills.rejected.yaml`. */
export interface RejectedEntry {
  id: string;
  /** ISO 8601 UTC timestamp. */
  rejected_at: string;
  reason?: string;
}
