/**
 * Decision-log helpers exposed to the rest of the codebase.
 *
 * The validate engine consumes `activeExceptionKeys` to filter violations.
 * Other decision kinds are audit-only.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDecisionsYaml } from './serialize.js';
import {
  exceptionKey,
  type Decision,
  type DecisionLocation,
  type Exception,
} from './types.js';

export type { Decision, DecisionLocation, Exception, Supersession, Revoke } from './types.js';
export { renderDecisionsYaml, parseDecisionsYaml } from './serialize.js';
export { exceptionKey, locationKey } from './types.js';

export const DECISIONS_FILENAME = 'decisions.yaml';

export function decisionsPath(repoRoot: string): string {
  return join(repoRoot, '.neatcode', DECISIONS_FILENAME);
}

export function readDecisions(path: string): Decision[] {
  if (!existsSync(path)) return [];
  return parseDecisionsYaml(readFileSync(path, 'utf8'));
}

/**
 * Resolve the set of currently-active exception keys (rule_id|location_key).
 * An exception is active iff:
 *   - its `recorded_at` is later than any matching revoke's `recorded_at`,
 *   - and (`expires_at` is unset OR `now < expires_at`).
 */
export function activeExceptionKeys(
  decisions: readonly Decision[],
  now: Date = new Date(),
): Set<string> {
  // Group by exception key, track latest exception and latest revoke.
  type Bucket = { exception: Exception | null; revokeAt: string | null };
  const buckets = new Map<string, Bucket>();
  const ensure = (k: string) => {
    let b = buckets.get(k);
    if (!b) {
      b = { exception: null, revokeAt: null };
      buckets.set(k, b);
    }
    return b;
  };

  for (const d of decisions) {
    if (d.kind === 'exception') {
      const k = exceptionKey(d.rule_id, d.location);
      const b = ensure(k);
      if (b.exception === null || d.recorded_at > b.exception.recorded_at) {
        b.exception = d;
      }
    } else if (d.kind === 'revoke') {
      const k = exceptionKey(d.rule_id, d.location);
      const b = ensure(k);
      if (b.revokeAt === null || d.recorded_at > b.revokeAt) {
        b.revokeAt = d.recorded_at;
      }
    }
  }

  const nowIso = now.toISOString();
  const active = new Set<string>();
  for (const [k, b] of buckets) {
    if (!b.exception) continue;
    if (b.revokeAt && b.revokeAt > b.exception.recorded_at) continue;
    if (b.exception.expires_at && nowIso >= b.exception.expires_at) continue;
    active.add(k);
  }
  return active;
}

/** Convenience: list every currently-active exception, not just keys. */
export function activeExceptions(
  decisions: readonly Decision[],
  now: Date = new Date(),
): Exception[] {
  const keys = activeExceptionKeys(decisions, now);
  // Last exception per key wins (in case of duplicates)
  const byKey = new Map<string, Exception>();
  for (const d of decisions) {
    if (d.kind !== 'exception') continue;
    const k = exceptionKey(d.rule_id, d.location);
    if (!keys.has(k)) continue;
    const prior = byKey.get(k);
    if (!prior || d.recorded_at > prior.recorded_at) byKey.set(k, d);
  }
  return Array.from(byKey.values());
}

/** Build an exception ↔ location matcher key from a violation location. */
export function violationLocationKey(loc: {
  kind: 'node' | 'file';
  qualified_name?: string;
  file_path?: string;
}): string {
  return loc.kind === 'node'
    ? `node::${loc.qualified_name ?? ''}`
    : `file::${loc.file_path ?? ''}`;
}

/** Helper: compose violation key using the same scheme as exceptionKey. */
export function violationKey(rule_id: string, loc: DecisionLocation): string {
  return exceptionKey(rule_id, loc);
}
