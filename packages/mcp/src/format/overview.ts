import type { Database, NodeRow } from '@neatcodeai/core';
import {
  extractSkillIds,
  readFileOrNull,
  readRejectedEntries,
  skillsPaths,
} from '@neatcodeai/core';

const MAX_BYTES = 6144;
const TRUNCATION_MARKER = '\n_…truncated_';
const TOP_SYMBOLS_LIMIT = 20;

interface SymbolEntry {
  qualified_name: string;
  kind: string;
  file: string;
  line: number | null;
  count: number;
}

interface SkillsCounts {
  active: number;
  candidates: number;
  rejected: number;
  unreviewed: number;
}

function readSkillsCounts(repoRoot: string): SkillsCounts {
  const paths = skillsPaths(repoRoot);
  const team = readFileOrNull(paths.activeTeam);
  const local = readFileOrNull(paths.activeLocal);
  const candidatesYaml = readFileOrNull(paths.candidates);
  const rejected = readRejectedEntries(paths.rejected);

  const activeIds = new Set<string>();
  if (team) for (const id of extractSkillIds(team)) activeIds.add(id);
  if (local) for (const id of extractSkillIds(local)) activeIds.add(id);

  const candidateIds = candidatesYaml ? extractSkillIds(candidatesYaml) : [];
  const rejectedIds = new Set(rejected.map((e) => e.id));

  let unreviewed = 0;
  for (const id of candidateIds) {
    if (!activeIds.has(id) && !rejectedIds.has(id)) unreviewed++;
  }

  return {
    active: activeIds.size,
    candidates: candidateIds.length,
    rejected: rejectedIds.size,
    unreviewed,
  };
}

function formatSkillsSection(counts: SkillsCounts): string {
  const lines: string[] = [];
  lines.push('## Skills');
  lines.push(`- active: ${counts.active}`);
  lines.push(`- candidates: ${counts.candidates}`);
  lines.push(`- rejected: ${counts.rejected}`);
  lines.push(`- unreviewed: ${counts.unreviewed}`);
  if (counts.unreviewed > 0) {
    lines.push('');
    lines.push(
      `_There are ${counts.unreviewed} unreviewed candidate${counts.unreviewed === 1 ? '' : 's'} in \`.neatcode/skills.candidates.yaml\`. Promote with \`neatcode skills accept <id>\` or use the \`get_rules\` tool to inspect them._`,
    );
  }
  return lines.join('\n');
}

function byteLength(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function formatSymbolLine(s: SymbolEntry): string {
  const loc = s.line === null ? s.file : `${s.file}:${s.line}`;
  return `- \`${s.qualified_name}\` (${s.kind}, ${loc}) — ${s.count} refs`;
}

interface DetectedDomain {
  name: string;
  path: string;
  fileCount: number;
  topClasses: string[];
}

const DOMAIN_MIN_FILES = 3;
const DOMAIN_TOP_N = 8;
const DOMAIN_TOP_CLASSES_PER = 3;
const DOMAIN_SKIP = new Set([
  'src',
  'lib',
  'dist',
  'build',
  'common',
  'utils',
  'helpers',
  'shared',
  'types',
  'config',
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  'node_modules',
]);

function detectDomains(allNodes: NodeRow[]): DetectedDomain[] {
  const byDomain = new Map<
    string,
    { path: string; files: Set<string>; classCounts: Map<string, number> }
  >();
  for (const n of allNodes) {
    const parts = n.file_path.split('/');
    const srcIdx = parts.findIndex((p) => p === 'src' || p === 'app');
    if (srcIdx === -1 || srcIdx + 1 >= parts.length - 1) continue;
    const candidate = parts[srcIdx + 1];
    if (!candidate || DOMAIN_SKIP.has(candidate)) continue;
    if (candidate.includes('.')) continue;
    const path = parts.slice(0, srcIdx + 2).join('/');
    let bucket = byDomain.get(path);
    if (!bucket) {
      bucket = { path, files: new Set(), classCounts: new Map() };
      byDomain.set(path, bucket);
    }
    if (n.kind === 'file') bucket.files.add(n.file_path);
    if (n.kind === 'class' || n.kind === 'nest_module') {
      bucket.classCounts.set(n.name, (bucket.classCounts.get(n.name) ?? 0) + 1);
    }
  }
  const out: DetectedDomain[] = [];
  for (const bucket of byDomain.values()) {
    if (bucket.files.size < DOMAIN_MIN_FILES) continue;
    const topClasses = Array.from(bucket.classCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, DOMAIN_TOP_CLASSES_PER)
      .map(([name]) => name);
    const segments = bucket.path.split('/');
    out.push({
      name: segments[segments.length - 1]!,
      path: bucket.path,
      fileCount: bucket.files.size,
      topClasses,
    });
  }
  out.sort((a, b) => b.fileCount - a.fileCount || a.path.localeCompare(b.path));
  return out.slice(0, DOMAIN_TOP_N);
}

function formatDomainsSection(domains: DetectedDomain[]): string {
  const lines: string[] = ['## Domains'];
  for (const d of domains) {
    const classes =
      d.topClasses.length > 0
        ? ` — ${d.topClasses.map((c) => `\`${c}\``).join(', ')}`
        : '';
    lines.push(`- \`${d.path}/\` (${d.fileCount} files)${classes}`);
  }
  return lines.join('\n');
}

function buildSections(
  fileCount: number,
  nodeTotal: number,
  edgeTotal: number,
  kindCounts: Array<[string, number]>,
  topSymbols: SymbolEntry[],
  topDirs: string[],
  domainsSection: string | null,
  skillsSection: string | null,
): string {
  const parts: string[] = [];
  parts.push('# Repo Overview');
  parts.push('');
  parts.push(`**Files indexed:** ${fileCount}`);
  parts.push('');
  parts.push(`**Nodes:** ${nodeTotal} | **Edges:** ${edgeTotal}`);
  parts.push('');
  parts.push('## Node counts by kind');
  if (kindCounts.length === 0) {
    parts.push('_(none)_');
  } else {
    for (const [kind, count] of kindCounts) {
      parts.push(`- ${kind}: ${count}`);
    }
  }
  parts.push('');
  parts.push('## Top symbols by incoming references');
  if (topSymbols.length === 0) {
    parts.push('_(none)_');
  } else {
    for (const s of topSymbols) {
      parts.push(formatSymbolLine(s));
    }
  }
  parts.push('');
  parts.push('## Top-level directories');
  if (topDirs.length === 0) {
    parts.push('_(none)_');
  } else {
    for (const d of topDirs) {
      parts.push(`- ${d}`);
    }
  }
  if (domainsSection !== null) {
    parts.push('');
    parts.push(domainsSection);
  }
  if (skillsSection !== null) {
    parts.push('');
    parts.push(skillsSection);
  }
  return parts.join('\n');
}

export function buildOverview(db: Database, repoRoot?: string): string {
  const fileCount = db.allIndexedFiles().length;
  const allNodes = db.queryNodes();
  const allEdges = db.queryEdges();

  // Node counts by kind: sorted by count desc, then kind asc
  const kindMap = new Map<string, number>();
  for (const n of allNodes) {
    kindMap.set(n.kind, (kindMap.get(n.kind) ?? 0) + 1);
  }
  const kindCounts = Array.from(kindMap.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  });

  // Aggregate edges by target_qualified
  const targetCounts = new Map<string, number>();
  for (const e of allEdges) {
    targetCounts.set(
      e.target_qualified,
      (targetCounts.get(e.target_qualified) ?? 0) + 1,
    );
  }

  // Build node lookup
  const nodeByQualified = new Map<string, NodeRow>();
  for (const n of allNodes) {
    nodeByQualified.set(n.qualified_name, n);
  }

  // Build symbol entries (skip unresolved targets)
  const symbolEntries: SymbolEntry[] = [];
  for (const [qualified, count] of targetCounts) {
    const node = nodeByQualified.get(qualified);
    if (!node) continue;
    symbolEntries.push({
      qualified_name: node.qualified_name,
      kind: node.kind,
      file: node.file_path,
      line: node.line_start,
      count,
    });
  }
  symbolEntries.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.qualified_name.localeCompare(b.qualified_name);
  });
  let topSymbols = symbolEntries.slice(0, TOP_SYMBOLS_LIMIT);

  // Top-level directories
  const dirSet = new Set<string>();
  for (const n of allNodes) {
    const path = n.file_path;
    const first = path.split('/')[0];
    if (first && first.length > 0) {
      dirSet.add(first);
    }
  }
  let topDirs = Array.from(dirSet).sort();

  const domains = detectDomains(allNodes);
  const domainsSection = domains.length > 0 ? formatDomainsSection(domains) : null;
  const skillsSection = repoRoot ? formatSkillsSection(readSkillsCounts(repoRoot)) : null;

  // Build initial output
  let output = buildSections(
    fileCount,
    allNodes.length,
    allEdges.length,
    kindCounts,
    topSymbols,
    topDirs,
    domainsSection,
    skillsSection,
  );

  if (byteLength(output) <= MAX_BYTES) {
    return output;
  }

  // We need to trim. Reserve room for the truncation marker.
  let truncated = true;

  // Drop top symbols from the bottom until under cap (keep at least 1 if possible)
  while (
    byteLength(output) + byteLength(TRUNCATION_MARKER) > MAX_BYTES &&
    topSymbols.length > 1
  ) {
    topSymbols = topSymbols.slice(0, -1);
    output = buildSections(
      fileCount,
      allNodes.length,
      allEdges.length,
      kindCounts,
      topSymbols,
      topDirs,
      domainsSection,
      skillsSection,
    );
  }

  // If still over, trim top-level directories from the bottom
  while (
    byteLength(output) + byteLength(TRUNCATION_MARKER) > MAX_BYTES &&
    topDirs.length > 0
  ) {
    topDirs = topDirs.slice(0, -1);
    output = buildSections(
      fileCount,
      allNodes.length,
      allEdges.length,
      kindCounts,
      topSymbols,
      topDirs,
      domainsSection,
      skillsSection,
    );
  }

  if (truncated) {
    output = output + TRUNCATION_MARKER;
  }

  return output;
}
