/**
 * Validation orchestration. Two entry points:
 *
 *   validateRepo(db, rules)
 *     — current graph state vs. rules. Useful as a baseline.
 *
 *   validateDiff(db, rules, changedFiles)
 *     — virtual graph state (existing graph minus changed files plus
 *       re-parsed changed files) vs. rules, with scope:new filtering
 *       (subtract baseline violations so grandfathered code is silent).
 */

import { isAbsolute, join } from 'node:path';
import type { Database } from '../schema/database.js';
import type { LanguageAdapter, ParsedFile } from '../parser/language-adapter.js';
import type { ActiveRule } from '../skills/types.js';
import type { EdgeKind } from '../schema/types.js';
import {
  nodeView,
  validate,
  type EdgeView,
  type NodeView,
  type Violation,
} from './engine.js';

export type { Violation, NodeView, ViolationLocation, ViolationSuggestions } from './engine.js';
export { validate, nodeView } from './engine.js';

/**
 * Stable key matching exceptionKey() in the decisions module — kept here
 * so the validate package doesn't have to import from decisions/.
 */
function violationToKey(v: Violation): string {
  if (v.location.kind === 'node') {
    return `${v.rule_id}|node::${v.location.qualified_name}`;
  }
  return `${v.rule_id}|file::${v.location.file_path}`;
}

/** Strip violations whose key is in the silenced set. */
export function applyExceptions(
  violations: Violation[],
  silenced: ReadonlySet<string>,
): { kept: Violation[]; silencedCount: number } {
  if (silenced.size === 0) return { kept: violations, silencedCount: 0 };
  const kept: Violation[] = [];
  let silencedCount = 0;
  for (const v of violations) {
    if (silenced.has(violationToKey(v))) {
      silencedCount++;
      continue;
    }
    kept.push(v);
  }
  return { kept, silencedCount };
}

export interface ChangedFile {
  /** Repo-relative POSIX path. */
  path: string;
  /** New content. Undefined or null indicates deletion. */
  content: string | null;
}

export interface ValidateDiffResult {
  baseline_count: number;
  post_diff_count: number;
  /** Number of violations silenced by active exceptions. */
  silenced_count: number;
  /** Violations that exist post-diff, are not grandfathered, and are not silenced
   *  by an active exception. */
  violations: Violation[];
}

export interface ValidateRepoResult {
  raw_count: number;
  silenced_count: number;
  violations: Violation[];
}

/** Validate the current on-disk graph against the given active rules. */
export function validateRepo(
  db: Database,
  rules: ActiveRule[],
  silenced: ReadonlySet<string> = new Set(),
): ValidateRepoResult {
  const nodes = db.queryNodes().map(nodeView);
  const edges = collectEdgesFor(db, rules);
  const all = validate(nodes, rules, edges);
  const { kept, silencedCount } = applyExceptions(all, silenced);
  return { raw_count: all.length, silenced_count: silencedCount, violations: kept };
}

/** Returns the set of edge kinds the active rule set needs. Empty set means no
 *  edge-based rules; we can skip the queryEdges call entirely. */
function neededEdgeKinds(rules: ActiveRule[]): Set<EdgeKind> {
  const kinds = new Set<EdgeKind>();
  for (const r of rules) {
    if (r.primitive === 'import-forbidden') kinds.add('imports');
    if (r.primitive === 'edge-forbidden') kinds.add(r.must.edge_kind_forbidden);
  }
  return kinds;
}

function collectEdgesFor(db: Database, rules: ActiveRule[]): EdgeView[] {
  const kinds = neededEdgeKinds(rules);
  if (kinds.size === 0) return [];
  const out: EdgeView[] = [];
  for (const kind of kinds) {
    for (const e of db.queryEdges({ kind })) {
      out.push({
        kind: e.kind,
        source_qualified: e.source_qualified,
        target_qualified: e.target_qualified,
        file_path: e.file_path,
        line: e.line,
      });
    }
  }
  return out;
}

/**
 * Validate a planned change.
 *
 * `changedFiles` describes the files the agent intends to write (or
 * delete). We re-parse them with the adapter to derive virtual node sets,
 * splice them into the existing graph (replacing/removing prior nodes
 * for those file paths), and run the engine. For scope:new rules we
 * subtract the baseline so existing offenders don't fire.
 */
export function validateDiff(
  db: Database,
  rules: ActiveRule[],
  adapter: LanguageAdapter,
  repoRoot: string,
  changedFiles: ChangedFile[],
  silenced: ReadonlySet<string> = new Set(),
): ValidateDiffResult {
  // Baseline: pre-diff violations against the existing graph.
  const baselineNodes = db.queryNodes().map(nodeView);
  const wantedKinds = neededEdgeKinds(rules);
  const baselineEdges: EdgeView[] = collectEdgesFor(db, rules);
  const baseline = validate(baselineNodes, rules, baselineEdges);

  // Build the post-diff node set: drop nodes from the changed file paths,
  // then add the re-parsed virtual nodes from each `content`. Same drop+
  // splice for relevant edges so edge-based rules see the post-diff graph.
  const changedPaths = new Set(changedFiles.map((c) => c.path));
  const remaining = baselineNodes.filter((n) => !changedPaths.has(n.file_path));
  const remainingEdges = wantedKinds.size > 0
    ? baselineEdges.filter((e) => !changedPaths.has(e.file_path))
    : [];

  const virtualNodes: NodeView[] = [];
  const virtualEdges: EdgeView[] = [];
  for (const cf of changedFiles) {
    if (cf.content === null) continue; // deletion: nothing to add
    // The parser expects an absolute path it can convert relative to repoRoot.
    // ChangedFile.path is documented as repo-relative, so join when needed.
    const absPath = isAbsolute(cf.path) ? cf.path : join(repoRoot, cf.path);
    const parsed = adapter.parse(absPath, cf.content, repoRoot);
    for (const insert of parsed.nodes) {
      virtualNodes.push(nodeViewFromInsert(insert, cf.path));
    }
    if (wantedKinds.size > 0) {
      for (const ein of parsed.edges) {
        if (!wantedKinds.has(ein.kind)) continue;
        virtualEdges.push({
          kind: ein.kind,
          source_qualified: ein.source_qualified,
          target_qualified: ein.target_qualified,
          file_path: cf.path,
          line: ein.line ?? null,
        });
      }
    }
  }

  const post = [...remaining, ...virtualNodes];
  const postEdges = wantedKinds.size > 0 ? [...remainingEdges, ...virtualEdges] : [];
  const postViolations = validate(post, rules, postEdges);

  const baselineKey = new Set(baseline.map(grandfatherKey));
  const grandfathered: Violation[] = [];
  for (const v of postViolations) {
    if (v.scope === 'new' && baselineKey.has(grandfatherKey(v))) continue;
    grandfathered.push(v);
  }

  const { kept, silencedCount } = applyExceptions(grandfathered, silenced);

  return {
    baseline_count: baseline.length,
    post_diff_count: postViolations.length,
    silenced_count: silencedCount,
    violations: kept,
  };
}

function grandfatherKey(v: Violation): string {
  if (v.location.kind === 'node') {
    return `${v.rule_id}::node::${v.location.qualified_name}`;
  }
  return `${v.rule_id}::file::${v.location.file_path}`;
}

/** Lift a parser NodeInsert into the same NodeView shape the engine consumes. */
function nodeViewFromInsert(
  insert: ParsedFile['nodes'][number],
  filePath: string,
): NodeView {
  const decorators: string[] = [];
  if (insert.extra) {
    const d = (insert.extra as { decorators?: unknown }).decorators;
    if (Array.isArray(d)) {
      for (const v of d) if (typeof v === 'string') decorators.push(v);
    }
  }
  return {
    qualified_name: insert.qualified_name,
    kind: insert.kind,
    name: insert.name,
    file_path: filePath,
    line: insert.line_start ?? null,
    decorators,
    parent_qualified: insert.parent_qualified ?? null,
  };
}

