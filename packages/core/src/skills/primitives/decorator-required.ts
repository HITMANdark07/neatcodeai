import type { Database } from '../../schema/database.js';
import type { NodeRow } from '../../schema/types.js';
import type {
  DecoratorRequiredCandidate,
  DeriveOptions,
  SkillConfidence,
} from '../types.js';
import { getDecorators } from '../decorators-util.js';

const DEFAULT_THRESHOLD = 0.95;
const DEFAULT_MIN_POP = 5;
const OUTLIERS_CAP = 5;

/**
 * Mine `decorator-required` candidates over class/nest_module nodes.
 *
 * For every decorator A appearing on >= minPopulation classes (the "anchor"
 * group), count which other decorators B co-occur on those same classes.
 * If the co-occurrence rate is >= threshold, propose a rule "classes with @A
 * must also have @B". A == B is skipped (tautology).
 */
export function mineDecoratorRequired(
  db: Database,
  opts: DeriveOptions = {},
): DecoratorRequiredCandidate[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const minPop = opts.minPopulation ?? DEFAULT_MIN_POP;

  const classes: NodeRow[] = [
    ...db.queryNodes({ kind: 'class' }),
    ...db.queryNodes({ kind: 'nest_module' }),
  ];

  // Group classes by every decorator they have.
  const groups = new Map<string, NodeRow[]>();
  for (const cls of classes) {
    for (const d of getDecorators(cls)) {
      const arr = groups.get(d) ?? [];
      arr.push(cls);
      groups.set(d, arr);
    }
  }

  const out: DecoratorRequiredCandidate[] = [];
  for (const [anchor, members] of groups) {
    if (members.length < minPop) continue;

    // Count which other decorators co-occur on members; track members that
    // DON'T have each candidate decorator so we can surface them as outliers.
    const coOccur = new Map<string, number>();
    const missing = new Map<string, NodeRow[]>();
    for (const cls of members) {
      const seen = new Set(getDecorators(cls));
      for (const d of seen) {
        if (d === anchor) continue;
        coOccur.set(d, (coOccur.get(d) ?? 0) + 1);
      }
    }
    for (const [other] of coOccur) {
      const violators: NodeRow[] = [];
      for (const cls of members) {
        if (!getDecorators(cls).includes(other)) violators.push(cls);
      }
      missing.set(other, violators);
    }

    for (const [other, count] of coOccur) {
      const coverage = count / members.length;
      if (coverage < threshold) continue;
      const outliers = (missing.get(other) ?? [])
        .slice(0, OUTLIERS_CAP)
        .map((n) => n.qualified_name);
      out.push({
        id: `decorator-required:${anchor}->${other}`,
        primitive: 'decorator-required',
        description: `Classes with @${anchor} should also have @${other}`,
        when: { kind: 'class', decorators_include: [anchor] },
        must: { decorator: other },
        evidence: {
          observed_in: count,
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
