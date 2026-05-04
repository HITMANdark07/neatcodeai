import type { Database } from '../../schema/database.js';
import type { NodeRow } from '../../schema/types.js';
import type {
  AnnotationForbiddenCandidate,
  DeriveOptions,
  SkillConfidence,
} from '../types.js';
import { getDecorators } from '../decorators-util.js';

const DEFAULT_THRESHOLD = 0.95;
const DEFAULT_MIN_POP = 5;
const OUTLIERS_CAP = 5;

/**
 * Mine `annotation-forbidden` candidates over class/nest_module nodes.
 *
 * Inverse of `mineDecoratorRequired`: for every anchor decorator A, find
 * decorators B that NEVER co-occur with A (or co-occur in <(1 - threshold)
 * of A's group), and propose "classes with @A must not also carry @B".
 *
 * The threshold semantics flip — `threshold=0.95` means "B is absent on at
 * least 95% of @A classes". `coverage` in evidence is the fraction of @A
 * classes that satisfy the rule (i.e., do NOT carry B).
 */
export function mineAnnotationForbidden(
  db: Database,
  opts: DeriveOptions = {},
): AnnotationForbiddenCandidate[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const minPop = opts.minPopulation ?? DEFAULT_MIN_POP;

  const classes: NodeRow[] = [
    ...db.queryNodes({ kind: 'class' }),
    ...db.queryNodes({ kind: 'nest_module' }),
  ];

  // Group classes by every decorator they have (the anchor).
  const groups = new Map<string, NodeRow[]>();
  for (const cls of classes) {
    for (const d of getDecorators(cls)) {
      const arr = groups.get(d) ?? [];
      arr.push(cls);
      groups.set(d, arr);
    }
  }

  // Universe of decorators to test for absence on each anchor group.
  const allDecorators = new Set<string>(groups.keys());

  const out: AnnotationForbiddenCandidate[] = [];
  for (const [anchor, members] of groups) {
    if (members.length < minPop) continue;

    for (const candidate of allDecorators) {
      if (candidate === anchor) continue;
      // Count how many anchor-members carry the candidate decorator.
      const violators: NodeRow[] = [];
      let withCandidate = 0;
      for (const cls of members) {
        if (getDecorators(cls).includes(candidate)) {
          withCandidate++;
          violators.push(cls);
        }
      }
      // Coverage of the rule = fraction of anchor-members WITHOUT the candidate.
      const absentIn = members.length - withCandidate;
      const coverage = absentIn / members.length;
      if (coverage < threshold) continue;
      // If candidate never appears anywhere in the repo, it's not a meaningful
      // rule. Require ≥1 actual occurrence somewhere in the broader graph.
      const candidateGroup = groups.get(candidate);
      if (!candidateGroup || candidateGroup.length === 0) continue;

      const outliers = violators
        .slice(0, OUTLIERS_CAP)
        .map((n) => n.qualified_name);
      out.push({
        id: `annotation-forbidden:${anchor}>>!${candidate}`,
        primitive: 'annotation-forbidden',
        description: `Classes with @${anchor} should not also carry @${candidate}`,
        when: { kind: 'class', decorators_include: [anchor] },
        must: { annotation_absent: candidate },
        evidence: {
          observed_in: absentIn,
          total_matches: members.length,
          coverage,
          ...(outliers.length > 0 ? { outliers } : {}),
        },
        confidence: confidenceFor(coverage),
      });
    }
  }

  return out;
}

function confidenceFor(coverage: number): SkillConfidence {
  if (coverage >= 1) return 'high';
  if (coverage >= 0.99) return 'high';
  if (coverage >= 0.95) return 'medium';
  return 'low';
}
