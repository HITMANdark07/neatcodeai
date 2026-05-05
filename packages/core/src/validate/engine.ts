/**
 * Pure validation engine. Given a set of `nodes` (representing some graph
 * state — could be the current graph or a hypothetical post-diff state)
 * and a list of active `rules`, return every violation.
 *
 * The engine has zero coupling to disk, ts-morph, or SQLite. Callers feed
 * it nodes and rules; it returns Violation[]. This makes it trivially
 * usable for both the whole-repo path (`validateRepo`) and the diff
 * path (`validateDiff`).
 */

import type { EdgeKind, NodeRow } from '../schema/types.js';
import type {
  ActiveRule,
  EdgeForbiddenRule,
  ImportForbiddenRule,
  RuleScope,
} from '../skills/types.js';
import { stripVersionTag } from '../skills/primitives/version-tag.js';

export type ViolationLocation =
  | { kind: 'node'; qualified_name: string; file_path: string; line: number | null }
  | { kind: 'file'; file_path: string };

export interface ViolationSuggestions {
  /** Record a one-shot exception in `.neetcode/decisions/`. */
  exception: string;
  /** Record an exception that auto-expires (e.g. 14d). */
  time_bounded: string;
  /** Replace the rule with a new one (the conflict is the new normal). */
  supersede: string;
  /** Abort the planned change. */
  abort: string;
}

export interface Violation {
  rule_id: string;
  primitive: ActiveRule['primitive'];
  scope: RuleScope;
  location: ViolationLocation;
  message: string;
  suggestions: ViolationSuggestions;
}

/** Anything we can read from a NodeRow plus the parsed decorators. */
interface NodeView {
  qualified_name: string;
  kind: NodeRow['kind'];
  name: string;
  file_path: string;
  line: number | null;
  decorators: string[];
  /** Repo-relative qualified_name of the enclosing parent (e.g. the class
   *  containing a method). Null for top-level nodes. */
  parent_qualified: string | null;
}

/**
 * Lift a SQLite NodeRow to a NodeView (parses `extra` JSON for decorators).
 * Exported so callers building virtual nodes for the diff path can produce
 * the same view shape.
 */
export function nodeView(row: NodeRow): NodeView {
  let decorators: string[] = [];
  try {
    const parsed = JSON.parse(row.extra) as { decorators?: unknown };
    if (Array.isArray(parsed.decorators)) {
      decorators = parsed.decorators.filter((d): d is string => typeof d === 'string');
    }
  } catch {
    // ignore — extra is best-effort
  }
  return {
    qualified_name: row.qualified_name,
    kind: row.kind,
    name: row.name,
    file_path: row.file_path,
    line: row.line_start,
    decorators,
    parent_qualified: row.parent_qualified,
  };
}

/**
 * Lightweight projection of any graph edge for the engine. Edge-based
 * rules (`import-forbidden`, `edge-forbidden`) walk this list rather than
 * the node set; the handler filters by `kind` internally.
 */
export interface EdgeView {
  kind: EdgeKind;
  source_qualified: string;
  target_qualified: string;
  file_path: string;
  line: number | null;
}

/** @deprecated Use `EdgeView`. Kept as an alias for one release. */
export type ImportEdgeView = EdgeView;

/**
 * Run every rule over every node (and edge) and collect violations.
 *
 * The caller is responsible for deciding what "nodes" represents — pass
 * the existing graph for whole-repo checks, or a merged pre+virtual set
 * for diff checks. `edges` is optional and used only by edge-based
 * primitives (currently `import-forbidden`); pass `[]` if not needed.
 */
export function validate(
  nodes: NodeView[],
  rules: ActiveRule[],
  edges: EdgeView[] = [],
): Violation[] {
  const byQname = new Map<string, NodeView>();
  for (const n of nodes) byQname.set(n.qualified_name, n);

  const out: Violation[] = [];
  for (const rule of rules) {
    if (rule.primitive === 'import-forbidden') {
      for (const v of checkImportForbidden(rule, edges)) out.push(v);
      continue;
    }
    if (rule.primitive === 'edge-forbidden') {
      for (const v of checkEdgeForbidden(rule, edges, byQname)) out.push(v);
      continue;
    }
    for (const node of nodes) {
      const v = checkRuleAgainstNode(rule, node, byQname);
      if (v) out.push(v);
    }
  }
  return out;
}

function checkImportForbidden(
  rule: ImportForbiddenRule,
  edges: EdgeView[],
): Violation[] {
  const out: Violation[] = [];
  for (const e of edges) {
    if (e.kind !== 'imports') continue;
    if (rule.when.source_glob && !globMatch(rule.when.source_glob, e.source_qualified)) {
      continue;
    }
    if (!globMatch(rule.must.target_glob_forbidden, e.target_qualified)) {
      continue;
    }
    out.push(
      mkViolation(
        rule,
        { kind: 'node', qualified_name: e.source_qualified, file_path: e.file_path, line: e.line },
        `${e.source_qualified} imports "${e.target_qualified}" but the rule forbids any target matching "${rule.must.target_glob_forbidden}".`,
      ),
    );
  }
  return out;
}

function checkEdgeForbidden(
  rule: EdgeForbiddenRule,
  edges: EdgeView[],
  byQname: Map<string, NodeView>,
): Violation[] {
  const out: Violation[] = [];
  for (const e of edges) {
    if (e.kind !== rule.must.edge_kind_forbidden) continue;
    const source = byQname.get(e.source_qualified);
    const target = byQname.get(e.target_qualified);
    // Source must satisfy when.kind + when.decorators_include.
    if (!source) continue;
    if (rule.when.kind && rule.when.kind !== source.kind) {
      // Kind:class permissive (matches nest_module too).
      if (!(rule.when.kind === 'class' && source.kind === 'nest_module')) continue;
    }
    const triggers = rule.when.decorators_include;
    if (triggers && triggers.length > 0) {
      let ok = true;
      for (const d of triggers) {
        if (!source.decorators.includes(d)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    // Target must satisfy must.target_kind + must.target_decorators_include.
    if (!target) continue;
    if (rule.must.target_kind && rule.must.target_kind !== target.kind) {
      if (!(rule.must.target_kind === 'class' && target.kind === 'nest_module')) continue;
    }
    const targetTriggers = rule.must.target_decorators_include;
    if (targetTriggers && targetTriggers.length > 0) {
      let ok = true;
      for (const d of targetTriggers) {
        if (!target.decorators.includes(d)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }
    out.push(
      mkViolation(
        rule,
        { kind: 'node', qualified_name: e.source_qualified, file_path: e.file_path, line: e.line },
        `${source.name} ${rule.must.edge_kind_forbidden} ${target.name}, but the rule forbids that edge from ${describeSourceMatch(rule)} to ${describeTargetMatch(rule)}.`,
      ),
    );
  }
  return out;
}

function describeSourceMatch(rule: EdgeForbiddenRule): string {
  const parts: string[] = [];
  if (rule.when.kind) parts.push(rule.when.kind);
  for (const d of rule.when.decorators_include ?? []) parts.push(`@${d}`);
  return parts.length > 0 ? parts.join(' ') : 'any source';
}

function describeTargetMatch(rule: EdgeForbiddenRule): string {
  const parts: string[] = [];
  if (rule.must.target_kind) parts.push(rule.must.target_kind);
  for (const d of rule.must.target_decorators_include ?? []) parts.push(`@${d}`);
  return parts.length > 0 ? parts.join(' ') : 'any target';
}

function checkRuleAgainstNode(
  rule: ActiveRule,
  node: NodeView,
  byQname: Map<string, NodeView>,
): Violation | null {
  // Edge-based primitives are handled outside the per-node loop.
  if (rule.primitive === 'import-forbidden') return null;
  if (rule.primitive === 'edge-forbidden') return null;
  if (!matchesWhen(rule, node, byQname)) return null;

  if (rule.primitive === 'decorator-required') {
    if (node.decorators.includes(rule.must.decorator)) return null;
    return mkViolation(rule, locFromNode(node), violationMessage(rule, node));
  }

  if (rule.primitive === 'annotation-forbidden') {
    // Inverse of decorator-required: flag iff the forbidden annotation IS present.
    if (!node.decorators.includes(rule.must.annotation_absent)) return null;
    return mkViolation(rule, locFromNode(node), violationMessage(rule, node));
  }

  if (rule.primitive === 'naming-pattern') {
    // Match against the version-tag-stripped name so versioned classes
    // (e.g. BookingsModule_2024_08_13) honor the underlying convention.
    if (stripVersionTag(node.name).endsWith(rule.must.name_suffix)) return null;
    return mkViolation(rule, locFromNode(node), violationMessage(rule, node));
  }

  // folder-naming-convention — applies to files only
  if (node.kind !== 'file') return null;
  if (matchesAnyFileSuffix(node.name, rule.must.file_suffix)) return null;
  return mkViolation(
    rule,
    { kind: 'file', file_path: node.file_path },
    violationMessage(rule, node),
  );
}

function matchesAnyFileSuffix(name: string, suffix: string | string[]): boolean {
  if (typeof suffix === 'string') return name.endsWith(suffix);
  return suffix.some((s) => name.endsWith(s));
}

function matchesWhen(
  rule: ActiveRule,
  node: NodeView,
  byQname: Map<string, NodeView>,
): boolean {
  // import-forbidden / edge-forbidden never reach here (handled in validate()), but be defensive.
  if (rule.primitive === 'import-forbidden') return false;
  if (rule.primitive === 'edge-forbidden') return false;
  if (rule.primitive === 'folder-naming-convention') {
    if (node.kind !== 'file') return false;
    const folder = rule.when.folder;
    if (!folder) return false;
    if (!inFolder(node.file_path, folder)) return false;
    // Optional path scoping: rule only applies inside this subtree.
    if (rule.when.path_glob && !globMatch(rule.when.path_glob, node.file_path)) {
      return false;
    }
    return true;
  }

  // class-style primitives: decorator-required, naming-pattern.
  // Default scope is class-like nodes; widening to method/function happens
  // when the rule uses parent_has_annotation (a parent-scoped predicate).
  const parentTriggers = rule.when.parent_has_annotation;
  const isParentScoped = parentTriggers !== undefined && parentTriggers.length > 0;
  if (isParentScoped) {
    if (node.kind !== 'method' && node.kind !== 'function') return false;
  } else {
    if (node.kind !== 'class' && node.kind !== 'nest_module') return false;
  }
  // `kind: 'class'` is treated permissively to also match `nest_module` nodes —
  // a NestJS @Module() class is structurally a class with a marker decorator.
  // The classifier always emits `kind: 'class'` for class-style rules; the
  // user-intent distinction is via `decorators_include`, not kind. Other kinds
  // (method, function) are matched strictly.
  if (rule.when.kind) {
    if (rule.when.kind === 'class') {
      if (node.kind !== 'class' && node.kind !== 'nest_module') return false;
    } else if (rule.when.kind !== node.kind) {
      return false;
    }
  }

  const triggers = rule.when.decorators_include;
  if (triggers && triggers.length > 0) {
    for (const d of triggers) {
      if (!node.decorators.includes(d)) return false;
    }
  }

  if (isParentScoped) {
    if (!node.parent_qualified) return false;
    const parent = byQname.get(node.parent_qualified);
    if (!parent) return false;
    for (const d of parentTriggers!) {
      if (!parent.decorators.includes(d)) return false;
    }
  }

  return true;
}

/**
 * Minimal glob matcher: supports `*` (any chars except `/`) and `**` (any
 * chars including `/`). No braces, no character classes — we only need
 * subtree-style scoping for `apps/api/v2/**` style globs.
 */
function globMatch(glob: string, path: string): boolean {
  // Convert to regex: escape regex meta, then translate ** and * back.
  const sentinel1 = '';
  const sentinel2 = '';
  const escaped = glob
    .replace(/\*\*/g, sentinel1)
    .replace(/\*/g, sentinel2)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(new RegExp(sentinel1, 'g'), '.*')
    .replace(new RegExp(sentinel2, 'g'), '[^/]*');
  return new RegExp('^' + escaped + '$').test(path);
}

function inFolder(filePath: string, folder: string): boolean {
  // Match repo-relative paths whose parent directory basename equals folder.
  // Examples: "src/dto/foo.ts" matches folder="dto"; "x/y/dto/z/q.ts" matches.
  // We use path-segment matching, not substring, so "audit" does not match "audited".
  const segs = filePath.split('/');
  if (segs.length < 2) return false;
  // The file lives in segs[segs.length-1]; its parent folder is segs[segs.length-2].
  const parent = segs[segs.length - 2];
  return parent === folder;
}

function locFromNode(node: NodeView): ViolationLocation {
  return {
    kind: 'node',
    qualified_name: node.qualified_name,
    file_path: node.file_path,
    line: node.line,
  };
}

function violationMessage(rule: ActiveRule, node: NodeView): string {
  if (rule.primitive === 'decorator-required') {
    const triggers = rule.when.decorators_include?.map((d) => '@' + d).join(', ') ?? 'matching';
    return `${node.name} is ${triggers} but missing required @${rule.must.decorator}.`;
  }
  if (rule.primitive === 'annotation-forbidden') {
    const triggers = rule.when.decorators_include?.map((d) => '@' + d).join(', ') ?? 'matching';
    return `${node.name} is ${triggers} but carries forbidden @${rule.must.annotation_absent}.`;
  }
  if (rule.primitive === 'naming-pattern') {
    const triggers = rule.when.decorators_include?.map((d) => '@' + d).join(', ') ?? 'matching';
    return `${node.name} is ${triggers} but does not end with "${rule.must.name_suffix}".`;
  }
  if (rule.primitive === 'import-forbidden' || rule.primitive === 'edge-forbidden') {
    // Should never be reached — both primitives compose their own messages.
    return `${node.name} violates ${rule.id}.`;
  }
  const suffix = rule.must.file_suffix;
  const expected = typeof suffix === 'string'
    ? `"${suffix}"`
    : `one of [${suffix.map((s) => `"${s}"`).join(', ')}]`;
  return `${node.file_path} lives in /${rule.when.folder ?? '?'}/ but does not end with ${expected}.`;
}

function mkViolation(
  rule: ActiveRule,
  location: ViolationLocation,
  message: string,
): Violation {
  return {
    rule_id: rule.id,
    primitive: rule.primitive,
    scope: rule.scope,
    location,
    message,
    suggestions: {
      exception: `Record a one-shot exception for this change in .neetcode/decisions/.`,
      time_bounded: `Record a time-bounded exception (e.g. 14 days) — flag will return after the window.`,
      supersede: `If this conflict is the new norm, supersede rule ${rule.id} with an updated definition.`,
      abort: `Abort the planned change and keep ${rule.id} as-is.`,
    },
  };
}

export type { NodeView };
