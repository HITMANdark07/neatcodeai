/**
 * v0.1.1 cross-language Rule schema.
 *
 * These types live in `.neatcode/skills.yaml` in user repos. The naming is
 * deliberately language-neutral (`annotation`, not `decorator`) — a rule
 * authored against a TypeScript repo with `@Throttle` decorators describes
 * the same concept as a Python rule against `@throttle` annotations or a
 * Java rule against `@Throttle` annotations. Renaming after release would
 * break user-committed schemas, so the names are locked.
 *
 * Per spec §0 + LOCK 4 the six primitives are:
 *   - annotation-required        (v0.1.1 ships)
 *   - naming-pattern             (v0.1.1 ships)
 *   - folder-naming-convention   (v0.1.1 ships)
 *   - annotation-forbidden       (v0.1.2 — schema slot reserved)
 *   - import-forbidden           (v0.1.2 — schema slot reserved)
 *   - edge-forbidden             (v0.1.2 — schema slot reserved)
 *
 * The schema accepts all six even though only three checkers ship in
 * v0.1.1 — this lets users author forward-looking rules without having
 * to migrate the file when v0.1.2 lands.
 */

import { z } from 'zod';

/**
 * The six rule primitives. Cross-language by design (per spec §3 LOCK 4):
 * `annotation-required` covers TypeScript decorators, Python decorators,
 * Java annotations, etc. — any per-language adapter maps its concrete
 * concept to the abstract "annotation".
 */
export type Primitive =
  | 'annotation-required'
  | 'annotation-forbidden'
  | 'import-forbidden'
  | 'edge-forbidden'
  | 'naming-pattern'
  | 'folder-naming-convention';

const PrimitiveSchema = z.enum([
  'annotation-required',
  'annotation-forbidden',
  'import-forbidden',
  'edge-forbidden',
  'naming-pattern',
  'folder-naming-convention',
]);

/**
 * Selector for "where does this rule apply?" — every field optional. The
 * matcher AND-combines whatever fields are set. An empty `when` matches
 * every node (rare but legal — useful for catch-all naming rules).
 *
 * Field naming is cross-language: `parent_has_annotation` is correct;
 * the TypeScript-specific equivalent is forbidden by spec LOCK 4.
 * Per-adapter helpers translate these abstract names to concrete
 * language concepts.
 */
export const WhenClauseSchema = z.object({
  /** Exact match against `node.kind` (e.g. `'method'`, `'class'`, `'function'`). */
  kind: z.string().optional(),
  /**
   * Match nodes whose parent (looked up by `parent_qualified`) carries any
   * of these annotations. Empty array = no parent constraint enforced
   * (treat as "no annotations required on parent"); typically authors omit
   * the field entirely instead.
   */
  parent_has_annotation: z.array(z.string()).optional(),
  /** Match nodes carrying any of these annotations directly. */
  has_annotation_any: z.array(z.string()).optional(),
  /** Match nodes whose `name` ends with this string. */
  name_suffix: z.string().optional(),
  /** Match nodes whose `file_path` matches this glob (`**` allowed). */
  path_glob: z.string().optional(),
});

export type WhenClause = z.infer<typeof WhenClauseSchema>;

/**
 * Rule id constraint: kebab-case, alphanumeric segments separated by `-`.
 * Examples: `controller-must-throttle`, `service-suffix`, `no-deprecated`.
 * Rejected: `ControllerMustThrottle`, `controller_must_throttle`.
 */
const KEBAB_CASE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * ISO 8601 date in YYYY-MM-DD form. We don't accept full datetimes here —
 * decisions and rule effective dates are day-grained, and a stricter
 * regex catches typos earlier than `z.string()` would.
 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The full rule schema. Primitive-specific fields (`require`, `forbid`,
 * `from`, `to`, `pattern`) are all optional at the schema level — each
 * checker enforces what it needs at validation time. This keeps the
 * Zod schema simple at the cost of pushing one more layer of validation
 * into the per-primitive checker (acceptable: the rules system has
 * exactly six primitives, so there's no combinatorial blow-up).
 *
 * `scope` defaults to `'new'` per LOCK 5 — existing code is grandfathered
 * unless the rule author explicitly opts into `'all'`.
 */
export const RuleSchema = z.object({
  id: z
    .string()
    .min(1, 'rule id must be non-empty')
    .regex(KEBAB_CASE_RE, 'rule id must be kebab-case (lowercase, digits, single hyphens)'),
  primitive: PrimitiveSchema,
  when: WhenClauseSchema,

  // Primitive-specific fields. Each is optional at the schema level; the
  // per-primitive checker enforces presence when it runs.
  /** annotation-required: the annotation that must be present. */
  require: z.string().optional(),
  /** annotation-forbidden: the annotation that must NOT be present. */
  forbid: z.string().optional(),
  /** edge-forbidden: source kind / layer label. */
  from: z.string().optional(),
  /** edge-forbidden: target kind / layer label. */
  to: z.string().optional(),
  /** naming-pattern, folder-naming-convention: regex/suffix/case pattern. */
  pattern: z.string().optional(),

  scope: z.enum(['new', 'all']).default('new'),
  source: z.enum(['prompt', 'heuristic', 'agent']).optional(),

  // Effective-date fields. ISO YYYY-MM-DD. `effective_until` is nullable
  // (explicit `null` means "no end date" — clearer than omitting in YAML).
  effective_from: z.string().regex(ISO_DATE_RE, 'expected ISO date YYYY-MM-DD').optional(),
  effective_until: z
    .string()
    .regex(ISO_DATE_RE, 'expected ISO date YYYY-MM-DD')
    .nullable()
    .optional(),
  created_at: z.string().regex(ISO_DATE_RE, 'expected ISO date YYYY-MM-DD').optional(),
});

export type Rule = z.infer<typeof RuleSchema>;

/**
 * Output of a rule check. Plain TypeScript interface (not a Zod schema)
 * because Violations are produced by checkers and serialized only once
 * at the MCP boundary — no need to validate them on read.
 *
 * `line` is nullable because folder-level rules don't have a meaningful
 * line number. `actual` is the list of annotations / values observed
 * (may be empty when nothing is observed).
 */
export interface Violation {
  /** The rule that fired. */
  rule_id: string;
  /** Primitive of the rule that fired (denormalized for MCP consumers). */
  primitive: string;
  /** The qualified name of the offending node, or the file path for folder rules. */
  qualified_name: string;
  /** Repo-relative POSIX path of the offending file. */
  file: string;
  /** Source line number, or null for non-line-anchored rules. */
  line: number | null;
  /** Human-readable message. The MCP layer may template the agent prompt off this. */
  message: string;
  /** What the rule expected (e.g. `'@Throttle'`, `'kebab-case'`). */
  expected: string;
  /** What was observed (e.g. `['@Get', '@HttpCode']`). May be empty. */
  actual: string[];
}
