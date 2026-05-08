import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  derive,
  extractSkillIds,
  readFileOrNull,
  readRejectedEntries,
  skillsPaths,
  type Database,
  type RejectedEntry,
  type SkillCandidate,
} from '@neatcodeai/core';
import type { ServerContext } from '../context.js';
import { errorResult, jsonResult, type ToolDefinition } from './types.js';

const inputSchema = {
  include_repo_context: z
    .boolean()
    .optional()
    .describe(
      'Include detected frameworks and package layout (default true). Skip with false if you only need curation data.',
    ),
};

const argsSchema = z.object(inputSchema);

const DESCRIPTION =
  "Curation tool for repo conventions. Returns the active rules in skills.yaml + skills.local.yaml, all unrejected candidates from the heuristic miner (each enriched with sample_matches paths and already_active / previously_rejected flags), the rejected list with timestamps, and a small repo_context (frameworks detected from package.json, top-level package layout, file counts per folder). Call this when the user wants to review or promote skill candidates — then shell out to `neatcode skills accept <id>` or `neatcode skills reject <id>` for writes. The candidates were mined deterministically from the graph; you do the judgement on which to promote.";

interface GetRulesResponse {
  active_rules: ActiveRuleSummary[];
  candidates: CandidateSummary[];
  rejected: RejectedEntry[];
  repo_context: RepoContext | null;
}

interface ActiveRuleSummary {
  id: string;
  source: 'team' | 'local';
}

type CandidateSummary = SkillCandidate & {
  already_active: boolean;
  previously_rejected: boolean;
  /** Up to 3 file paths or qualified names matching the rule, for sanity checking. */
  sample_matches: string[];
};

interface RepoContext {
  frameworks_detected: string[];
  package_layout: string[];
  file_count_by_folder: Record<string, number>;
}

const SAMPLE_LIMIT = 3;

export async function handleGetRules(
  raw: Record<string, unknown>,
  ctx: ServerContext,
) {
  if (!ctx.repo) {
    return errorResult(ctx.repoError ?? 'No neatcode repo context.');
  }
  const args = argsSchema.parse(raw);
  const includeRepoContext = args.include_repo_context ?? true;

  const repoRoot = ctx.repo.repoRoot;
  const db = ctx.repo.db;
  const paths = skillsPaths(repoRoot);

  const activeRules: ActiveRuleSummary[] = [];
  const teamYaml = readFileOrNull(paths.activeTeam);
  if (teamYaml) {
    for (const id of extractSkillIds(teamYaml)) {
      activeRules.push({ id, source: 'team' });
    }
  }
  const localYaml = readFileOrNull(paths.activeLocal);
  if (localYaml) {
    for (const id of extractSkillIds(localYaml)) {
      activeRules.push({ id, source: 'local' });
    }
  }
  const activeIdSet = new Set(activeRules.map((r) => r.id));

  const rejected = readRejectedEntries(paths.rejected);
  const rejectedIdSet = new Set(rejected.map((e) => e.id));

  // Mine at derive()'s default threshold so the candidates the agent sees
  // here mirror what's in `.neatcode/skills.candidates.yaml`. Rejected ids
  // are filtered out of derive() upstream.
  const result = derive(db, {
    maxCandidates: 200,
    rejectedIds: rejectedIdSet,
  });

  const candidates: CandidateSummary[] = result.candidates.map((c) => ({
    ...c,
    already_active: activeIdSet.has(c.id),
    previously_rejected: false, // derive already filtered these
    sample_matches: collectSampleMatches(db, c, SAMPLE_LIMIT),
  }));

  const repoContext = includeRepoContext ? buildRepoContext(repoRoot, db) : null;

  const response: GetRulesResponse = {
    active_rules: activeRules,
    candidates,
    rejected,
    repo_context: repoContext,
  };
  return jsonResult(response);
}

function collectSampleMatches(
  db: Database,
  c: SkillCandidate,
  limit: number,
): string[] {
  if (c.primitive === 'decorator-required') {
    const trigger = c.when.decorators_include?.[0];
    if (!trigger) return [];
    const required = c.must.decorator;
    return classLikeNodes(db)
      .filter((n) => {
        const decos = parseDecorators(n.extra);
        return decos.includes(trigger) && decos.includes(required);
      })
      .slice(0, limit)
      .map((n) => n.qualified_name);
  }

  if (c.primitive === 'naming-pattern') {
    const trigger = c.when.decorators_include?.[0];
    const suffix = c.must.name_suffix;
    return classLikeNodes(db)
      .filter((n) => {
        if (!n.name.endsWith(suffix)) return false;
        if (trigger) {
          const decos = parseDecorators(n.extra);
          if (!decos.includes(trigger)) return false;
        }
        return true;
      })
      .slice(0, limit)
      .map((n) => n.qualified_name);
  }

  // The new forbidden primitives don't have a "matching example" semantic
  // the way the required/positive ones do — they fire only on offenders, not
  // on conformers. Skip sampling for them; the candidates pipeline doesn't
  // mine them by default anyway.
  if (
    c.primitive === 'annotation-forbidden' ||
    c.primitive === 'import-forbidden' ||
    c.primitive === 'edge-forbidden'
  ) {
    return [];
  }

  // folder-naming-convention
  const folder = c.when.folder ?? '';
  const fileSuffix = c.must.file_suffix;
  if (!folder) return [];
  const seg = `/${folder}/`;
  const altSeg = `${folder}/`;
  const matchesSuffix = (path: string): boolean =>
    typeof fileSuffix === 'string'
      ? path.endsWith(fileSuffix)
      : fileSuffix.some((s: string) => path.endsWith(s));
  return db
    .queryNodes({ kind: 'file' })
    .filter((n) => {
      const path = n.file_path;
      const inFolder = path.includes(seg) || path.startsWith(altSeg);
      return inFolder && matchesSuffix(path);
    })
    .slice(0, limit)
    .map((n) => n.file_path);
}

function classLikeNodes(db: Database) {
  return [
    ...db.queryNodes({ kind: 'class' }),
    ...db.queryNodes({ kind: 'nest_module' }),
  ];
}

function parseDecorators(extraJson: string): string[] {
  try {
    const e = JSON.parse(extraJson) as { decorators?: unknown };
    return Array.isArray(e.decorators) ? (e.decorators as string[]) : [];
  } catch {
    return [];
  }
}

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

function buildRepoContext(repoRoot: string, db: Database): RepoContext {
  const frameworks = new Set<string>();
  const packageLayout: string[] = [];

  const rootPkg = readPackageJson(join(repoRoot, 'package.json'));
  if (rootPkg) {
    for (const dep of allDeps(rootPkg)) {
      const tag = KNOWN_FRAMEWORKS[dep];
      if (tag) frameworks.add(tag);
    }
    packageLayout.push('.');
  }

  for (const sub of ['apps', 'packages']) {
    const subDir = join(repoRoot, sub);
    if (!existsSync(subDir)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(subDir);
    } catch {
      // ignore
    }
    for (const entry of entries) {
      const pkgPath = join(subDir, entry, 'package.json');
      const pkg = readPackageJson(pkgPath);
      if (pkg) {
        packageLayout.push(`${sub}/${entry}`);
        for (const dep of allDeps(pkg)) {
          const tag = KNOWN_FRAMEWORKS[dep];
          if (tag) frameworks.add(tag);
        }
      }
    }
  }

  const fileCountByFolder: Record<string, number> = {};
  for (const n of db.queryNodes({ kind: 'file' })) {
    const top = n.file_path.split('/')[0];
    if (!top) continue;
    fileCountByFolder[top] = (fileCountByFolder[top] ?? 0) + 1;
  }

  return {
    frameworks_detected: Array.from(frameworks).sort(),
    package_layout: packageLayout,
    file_count_by_folder: fileCountByFolder,
  };
}

function readPackageJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const content = readFileSync(path, 'utf8');
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function allDeps(pkg: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = pkg[key];
    if (block && typeof block === 'object') {
      for (const dep of Object.keys(block)) out.push(dep);
    }
  }
  return out;
}

export const getRulesTool: ToolDefinition = {
  name: 'get_rules',
  description: DESCRIPTION,
  inputSchema,
  handler: handleGetRules,
};
