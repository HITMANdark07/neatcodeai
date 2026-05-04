import { basename, dirname } from 'node:path';
import type { Database } from '../../schema/database.js';
import type { NodeRow } from '../../schema/types.js';
import type {
  FolderNamingConventionCandidate,
  DeriveOptions,
  SkillConfidence,
} from '../types.js';
import { findCoveringSuffixes, findStrongestSuffix } from './suffix.js';

const DEFAULT_THRESHOLD = 0.95;
const DEFAULT_MIN_POP = 5;
/**
 * 7 chars chosen so we skip uninformative shared suffixes like ".ts" / ".tsx"
 * (3-4 chars) but accept framework-style suffixes like ".guard.ts" (9),
 * ".service.ts" (11), ".controller.ts" (14).
 */
const MIN_FILE_SUFFIX_LEN = 7;
const OUTLIERS_CAP = 5;

/**
 * Mine `folder-naming-convention` candidates by grouping indexed files by
 * their immediate parent folder's basename and finding common file suffixes.
 *
 * "Immediate parent basename" means many `.../controllers/` folders across
 * the repo are bucketed together, so the resulting rule applies to any
 * folder named X rather than one specific path.
 */
export function mineFolderNaming(
  db: Database,
  opts: DeriveOptions = {},
): FolderNamingConventionCandidate[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const minPop = opts.minPopulation ?? DEFAULT_MIN_POP;

  const files: NodeRow[] = db.queryNodes({ kind: 'file' });

  // Track full repo-relative paths so we can surface outliers with context.
  const groups = new Map<string, { path: string; name: string }[]>();
  for (const f of files) {
    const parent = basename(dirname(f.file_path));
    if (!parent || parent === '.') continue;
    const arr = groups.get(parent) ?? [];
    arr.push({ path: f.file_path, name: basename(f.file_path) });
    groups.set(parent, arr);
  }

  const out: FolderNamingConventionCandidate[] = [];
  for (const [folder, entries] of groups) {
    if (entries.length < minPop) continue;

    const bare = tryMineFolder(folder, entries, threshold, null);
    if (bare) {
      out.push(bare);
      continue;
    }

    // Bare-folder coverage missed threshold. Bucket by the path's top-2
    // segments (e.g. "apps/api", "apps/web", "packages/sdk") and try
    // mining each subtree separately. This catches cases like cal.com,
    // where `services/` exists in both the NestJS API (clean
    // `.service.ts`) and the webapp (mixed conventions).
    const buckets = bucketByPathPrefix(entries, 2);
    for (const [prefix, subset] of buckets) {
      if (subset.length < minPop) continue;
      const scoped = tryMineFolder(folder, subset, threshold, prefix);
      if (scoped) out.push(scoped);
    }
  }

  return out;
}

interface FolderEntry {
  path: string;
  name: string;
}

function tryMineFolder(
  folder: string,
  entries: FolderEntry[],
  threshold: number,
  pathPrefix: string | null,
): FolderNamingConventionCandidate | null {
  const names = entries.map((e) => e.name);
  const single = findStrongestSuffix(names, threshold, MIN_FILE_SUFFIX_LEN);
  let suffixes: string[];
  let observedIn: number;
  if (single) {
    suffixes = [single.suffix];
    observedIn = single.count;
  } else {
    const covering = findCoveringSuffixes(names, threshold, MIN_FILE_SUFFIX_LEN, 2);
    if (!covering) return null;
    suffixes = covering.suffixes;
    observedIn = covering.count;
  }

  const matches = (name: string) => suffixes.some((s) => name.endsWith(s));
  const outliers = entries
    .filter((e) => !matches(e.name))
    .slice(0, OUTLIERS_CAP)
    .map((e) => e.path);

  const must =
    suffixes.length === 1
      ? { file_suffix: suffixes[0]! }
      : { file_suffix: suffixes };
  const idSuffixTail =
    suffixes.length === 1 ? suffixes[0]! : `[${suffixes.join('|')}]`;
  const descSuffix =
    suffixes.length === 1
      ? `"${suffixes[0]!}"`
      : `one of ${suffixes.map((s) => `"${s}"`).join(', ')}`;

  const when: { folder: string; path_glob?: string } = { folder };
  let id: string;
  let description: string;
  if (pathPrefix) {
    when.path_glob = `${pathPrefix}/**`;
    id = `folder-naming:${pathPrefix}/${folder}->${idSuffixTail}`;
    description = `Files in ${folder}/ folders under ${pathPrefix}/ should end with ${descSuffix}`;
  } else {
    id = `folder-naming:${folder}->${idSuffixTail}`;
    description = `Files in ${folder}/ folders should end with ${descSuffix}`;
  }

  return {
    id,
    primitive: 'folder-naming-convention',
    description,
    when,
    must,
    evidence: {
      observed_in: observedIn,
      total_matches: entries.length,
      coverage: observedIn / entries.length,
      ...(outliers.length > 0 ? { outliers } : {}),
    },
    confidence: confidenceFor(observedIn / entries.length),
  };
}

/** Bucket entries by their top-`depth` path segments. */
function bucketByPathPrefix(
  entries: FolderEntry[],
  depth: number,
): Map<string, FolderEntry[]> {
  const out = new Map<string, FolderEntry[]>();
  for (const e of entries) {
    const segs = e.path.split('/').slice(0, depth);
    if (segs.length < depth) continue;
    const prefix = segs.join('/');
    const arr = out.get(prefix) ?? [];
    arr.push(e);
    out.set(prefix, arr);
  }
  return out;
}


function confidenceFor(coverage: number): SkillConfidence {
  if (coverage >= 1) return 'high';
  if (coverage >= 0.99) return 'high';
  if (coverage >= 0.95) return 'medium';
  return 'low';
}
