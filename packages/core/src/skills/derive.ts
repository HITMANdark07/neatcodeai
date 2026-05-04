import type { Database } from '../schema/database.js';
import { mineDecoratorRequired } from './primitives/decorator-required.js';
import { mineAnnotationForbidden } from './primitives/annotation-forbidden.js';
import { mineNamingPattern } from './primitives/naming-pattern.js';
import { mineFolderNaming } from './primitives/folder-naming.js';
import type {
  SkillCandidate,
  SkillPrimitive,
  DeriveOptions,
  DeriveResult,
} from './types.js';

const DEFAULT_MAX_CANDIDATES = 50;

/**
 * Run every miner over the graph, sort by strength of evidence, and cap
 * the result. Strength = coverage first, then population (more evidence
 * is better when coverage ties).
 */
export function derive(db: Database, opts: DeriveOptions = {}): DeriveResult {
  const maxCandidates = opts.maxCandidates ?? DEFAULT_MAX_CANDIDATES;

  const all: SkillCandidate[] = [
    ...mineDecoratorRequired(db, opts),
    ...mineAnnotationForbidden(db, opts),
    ...mineNamingPattern(db, opts),
    ...mineFolderNaming(db, opts),
  ];

  // Filter out anything the user has rejected so stale candidates don't
  // keep reappearing on every derive.
  const rejected = opts.rejectedIds;
  const filtered =
    rejected && rejected.size > 0
      ? all.filter((c) => !rejected.has(c.id))
      : all;

  filtered.sort((a, b) => {
    if (b.evidence.coverage !== a.evidence.coverage) {
      return b.evidence.coverage - a.evidence.coverage;
    }
    return b.evidence.total_matches - a.evidence.total_matches;
  });

  const candidates = filtered.slice(0, maxCandidates);

  const countsByPrimitive: Record<SkillPrimitive, number> = {
    'decorator-required': 0,
    'annotation-forbidden': 0,
    'import-forbidden': 0,
    'edge-forbidden': 0,
    'naming-pattern': 0,
    'folder-naming-convention': 0,
  };
  for (const c of candidates) countsByPrimitive[c.primitive]++;

  return { candidates, countsByPrimitive };
}
