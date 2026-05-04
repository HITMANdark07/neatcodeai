import type { Database } from '../../schema/database.js';
import type { NodeRow } from '../../schema/types.js';
import type {
  NamingPatternCandidate,
  DeriveOptions,
  SkillConfidence,
} from '../types.js';
import { getDecorators } from '../decorators-util.js';
import { findStrongestSuffix } from './suffix.js';
import { stripVersionTag } from './version-tag.js';

const DEFAULT_THRESHOLD = 0.95;
const DEFAULT_MIN_POP = 5;
const MIN_SUFFIX_LEN = 3;
const OUTLIERS_CAP = 5;

/**
 * Mine `naming-pattern` (suffix-only) candidates over class/nest_module nodes.
 *
 * For each decorator A appearing on >= minPopulation classes, find the LONGEST
 * suffix S such that >= threshold of those classes' names end with S. The
 * suffix must be at least MIN_SUFFIX_LEN characters (avoid matching short
 * generic endings like "er", "ce", "ng").
 */
export function mineNamingPattern(
  db: Database,
  opts: DeriveOptions = {},
): NamingPatternCandidate[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const minPop = opts.minPopulation ?? DEFAULT_MIN_POP;

  const classes: NodeRow[] = [
    ...db.queryNodes({ kind: 'class' }),
    ...db.queryNodes({ kind: 'nest_module' }),
  ];

  const groups = new Map<string, NodeRow[]>();
  for (const cls of classes) {
    for (const d of getDecorators(cls)) {
      const arr = groups.get(d) ?? [];
      arr.push(cls);
      groups.set(d, arr);
    }
  }

  const out: NamingPatternCandidate[] = [];
  for (const [anchor, members] of groups) {
    if (members.length < minPop) continue;

    // Strip trailing version tags (e.g. `_2024_04_15`, `_v2`) so versioned
    // class names like `BookingsModule_2024_08_13` don't tank coverage of
    // the underlying convention.
    const names = members.map((m) => stripVersionTag(m.name));
    const best = findStrongestSuffix(names, threshold, MIN_SUFFIX_LEN);
    if (!best) continue;

    const outliers = members
      .filter((m) => !stripVersionTag(m.name).endsWith(best.suffix))
      .slice(0, OUTLIERS_CAP)
      .map((m) => m.qualified_name);

    out.push({
      id: `naming-pattern:${anchor}->suffix:${best.suffix}`,
      primitive: 'naming-pattern',
      description: `Classes with @${anchor} should end with "${best.suffix}"`,
      when: { kind: 'class', decorators_include: [anchor] },
      must: { name_suffix: best.suffix },
      evidence: {
        observed_in: best.count,
        total_matches: members.length,
        coverage: best.count / members.length,
        ...(outliers.length > 0 ? { outliers } : {}),
      },
      confidence: confidenceFor(best.count / members.length),
    });
  }

  return out;
}


function confidenceFor(coverage: number): SkillConfidence {
  if (coverage >= 1) return 'high';
  if (coverage >= 0.99) return 'high';
  if (coverage >= 0.95) return 'medium';
  return 'low';
}
