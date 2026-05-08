/**
 * Collect the OverviewData payload for the REPO_OVERVIEW.md renderer.
 * Pure-ish: takes a Database + repoRoot, returns a structured object.
 *
 * Framework detection mirrors the heuristic in the get_rules MCP tool —
 * scans top-level + apps/* + packages/* package.json files.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Database } from '../schema/database.js';
import type { NodeRow } from '../schema/types.js';
import { activeExceptionKeys, readDecisions } from '../decisions/index.js';
import { decisionsPath } from '../decisions/index.js';
import { parseActiveRulesYaml } from '../skills/parse-rules.js';
import { readFileOrNull, skillsPaths } from '../skills/files.js';
import type { ActiveRule } from '../skills/types.js';
import type { Decision } from '../decisions/types.js';
import type { OverviewData } from './render.js';

const TOP_SYMBOLS_CAP = 10;
const KNOWN_FRAMEWORKS: Record<string, string> = {
  '@nestjs/core': 'nestjs',
  '@nestjs/common': 'nestjs',
  '@nestjs/swagger': 'nestjs-swagger',
  '@nestjs/sequelize': 'sequelize-typescript',
  'sequelize-typescript': 'sequelize-typescript',
  '@nestjs/bull': 'bullmq',
  '@nestjs/bullmq': 'bullmq',
  bullmq: 'bullmq',
  '@nestjs/typeorm': 'typeorm',
  typeorm: 'typeorm',
  '@prisma/client': 'prisma',
  next: 'nextjs',
  react: 'react',
  '@angular/core': 'angular',
  vue: 'vue',
  express: 'express',
  fastify: 'fastify',
  zod: 'zod',
  'class-validator': 'class-validator',
};

export function collectOverviewData(
  db: Database,
  repoRoot: string,
  generatedAt: string = new Date().toISOString(),
): OverviewData {
  const fileCount = db.allIndexedFiles().length;
  const allNodes = db.queryNodes();
  const allEdges = db.queryEdges();

  const kindMap = new Map<string, number>();
  for (const n of allNodes) kindMap.set(n.kind, (kindMap.get(n.kind) ?? 0) + 1);
  const kindCounts = Array.from(kindMap.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  });

  const targetCounts = new Map<string, number>();
  for (const e of allEdges) {
    targetCounts.set(e.target_qualified, (targetCounts.get(e.target_qualified) ?? 0) + 1);
  }
  const nodeByQualified = new Map<string, NodeRow>();
  for (const n of allNodes) nodeByQualified.set(n.qualified_name, n);

  const topSymbols: OverviewData['topSymbols'] = [];
  for (const [qualified, count] of targetCounts) {
    const node = nodeByQualified.get(qualified);
    if (!node) continue;
    topSymbols.push({
      qualified_name: node.qualified_name,
      kind: node.kind,
      file: node.file_path,
      line: node.line_start,
      refCount: count,
    });
  }
  topSymbols.sort((a, b) => b.refCount - a.refCount || a.qualified_name.localeCompare(b.qualified_name));
  const topSymbolsTrimmed = topSymbols.slice(0, TOP_SYMBOLS_CAP);

  // Top-level dirs = first segment of any path with at least 2 segments.
  // A path like "checkly.config.ts" with one segment is a top-level FILE,
  // not a folder, and shouldn't appear here.
  const dirSet = new Set<string>();
  for (const n of allNodes) {
    const segs = n.file_path.split('/');
    if (segs.length < 2) continue;
    dirSet.add(segs[0]!);
  }
  const topDirs = Array.from(dirSet).sort();

  const frameworks = detectFrameworks(repoRoot);
  const activeRules = loadActiveRules(repoRoot);
  const recentDecisions = loadRecentDecisions(repoRoot);
  const domains = detectDomains(allNodes);

  return {
    fileCount,
    nodeCount: allNodes.length,
    edgeCount: allEdges.length,
    kindCounts,
    topSymbols: topSymbolsTrimmed,
    topDirs,
    frameworks,
    domains,
    activeRules,
    recentDecisions,
    generatedAt,
  };
}

const DOMAIN_MIN_FILES = 3;
const DOMAIN_TOP_N = 8;
const DOMAIN_TOP_CLASSES_PER = 3;
/**
 * Folders we never treat as domain folders even when they contain code —
 * these are framework/test/infra folders that don't represent business
 * concerns and would just be noise in REPO_OVERVIEW.md.
 */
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

interface DetectedDomain {
  /** Logical name (the folder basename — `auth`, `payments`). */
  name: string;
  /** Repo-relative parent path (`apps/api/src/auth`). */
  path: string;
  fileCount: number;
  /** Top class names by occurrence in this domain. */
  topClasses: string[];
}

function detectDomains(allNodes: NodeRow[]): DetectedDomain[] {
  // Bucket files by the FIRST descendant of `src/` (or `app/`) under
  // apps/<x>/ or packages/<x>/. That folder is the conventional domain unit
  // in NestJS / monorepo layouts (apps/api/src/auth/...).
  const byDomain = new Map<string, { path: string; files: Set<string>; classCounts: Map<string, number> }>();

  for (const n of allNodes) {
    const parts = n.file_path.split('/');
    // Look for the segment after `src` or `app` to be the domain name.
    const srcIdx = parts.findIndex((p) => p === 'src' || p === 'app');
    if (srcIdx === -1 || srcIdx + 1 >= parts.length - 1) continue;
    const candidate = parts[srcIdx + 1]!;
    if (!candidate || DOMAIN_SKIP.has(candidate)) continue;
    if (candidate.includes('.')) continue; // It's a file, not a folder.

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

function detectFrameworks(repoRoot: string): string[] {
  const found = new Set<string>();
  const inspect = (pkgPath: string) => {
    if (!existsSync(pkgPath)) return;
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    } catch {
      return;
    }
    for (const block of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[block];
      if (deps && typeof deps === 'object') {
        for (const dep of Object.keys(deps)) {
          const tag = KNOWN_FRAMEWORKS[dep];
          if (tag) found.add(tag);
        }
      }
    }
  };

  inspect(join(repoRoot, 'package.json'));
  for (const sub of ['apps', 'packages']) {
    const subDir = join(repoRoot, sub);
    if (!existsSync(subDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(subDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const appRoot = join(subDir, entry);
      inspect(join(appRoot, 'package.json'));
      // Cal.com-style nesting: apps/api/v2/package.json. Walk one level
      // deeper for nested workspaces — a 2-deep cap keeps this bounded.
      let nested: string[] = [];
      try {
        nested = readdirSync(appRoot);
      } catch {
        continue;
      }
      for (const inner of nested) {
        inspect(join(appRoot, inner, 'package.json'));
      }
    }
  }
  return Array.from(found).sort();
}

function loadActiveRules(repoRoot: string): ActiveRule[] {
  const paths = skillsPaths(repoRoot);
  const seen = new Set<string>();
  const rules: ActiveRule[] = [];
  for (const p of [paths.activeTeam, paths.activeLocal]) {
    const content = readFileOrNull(p);
    if (!content) continue;
    for (const r of parseActiveRulesYaml(content).rules) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rules.push(r);
    }
  }
  return rules;
}

function loadRecentDecisions(repoRoot: string): Decision[] {
  const all = readDecisions(decisionsPath(repoRoot));
  // Filter inactive exceptions out of the "recent" list; keep supersessions
  // and revokes since they're always informative.
  const activeKeys = activeExceptionKeys(all);
  const visible = all.filter((d) => {
    if (d.kind !== 'exception') return true;
    const k = `${d.rule_id}|${d.location.kind === 'node' ? `node::${d.location.qualified_name}` : `file::${d.location.file_path}`}`;
    return activeKeys.has(k);
  });
  return visible.slice().sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
}
