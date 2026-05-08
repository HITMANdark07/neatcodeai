/**
 * Pure transforms for the candidate → active-rule promotion path.
 *
 * Read/write of YAML files lives in `./files.ts`; everything here is
 * deterministic functions over in-memory data so the CLI and (later) MCP
 * write tools can share the same logic without re-implementing it.
 */

import type {
  ActiveRule,
  RejectedEntry,
  RuleScope,
  SkillCandidate,
} from './types.js';

const ACTIVE_HEADER = `Active rules for this repo. Edit freely.
- 'rules' is the source of truth for the validator.
- 'scope: new' grandfathers existing code; 'scope: all' checks everything.
- Promoted via 'neatcode skills accept <id>' from skills.candidates.yaml.`;

const REJECTED_HEADER = `Candidates the user explicitly rejected. \`neatcode skills derive\`
reads this list and skips rejected ids on every run, so stale candidates
don't keep coming back. Generated and maintained by the CLI — safe to
hand-edit.`;

/**
 * Strip candidate-only fields (`evidence`, `confidence`) and stamp the
 * given scope. The result is what gets written into `skills.yaml`.
 */
export function candidateToActiveRule(
  c: SkillCandidate,
  scope: RuleScope = 'new',
): ActiveRule {
  if (c.primitive === 'decorator-required') {
    return {
      id: c.id,
      primitive: 'decorator-required',
      description: c.description,
      when: c.when,
      must: { decorator: c.must.decorator },
      scope,
    };
  }
  if (c.primitive === 'annotation-forbidden') {
    return {
      id: c.id,
      primitive: 'annotation-forbidden',
      description: c.description,
      when: c.when,
      must: { annotation_absent: c.must.annotation_absent },
      scope,
    };
  }
  if (c.primitive === 'import-forbidden') {
    return {
      id: c.id,
      primitive: 'import-forbidden',
      description: c.description,
      when: c.when,
      must: { target_glob_forbidden: c.must.target_glob_forbidden },
      scope,
    };
  }
  if (c.primitive === 'edge-forbidden') {
    const must: {
      edge_kind_forbidden: typeof c.must.edge_kind_forbidden;
      target_kind?: typeof c.must.target_kind;
      target_decorators_include?: string[];
    } = { edge_kind_forbidden: c.must.edge_kind_forbidden };
    if (c.must.target_kind !== undefined) must.target_kind = c.must.target_kind;
    if (c.must.target_decorators_include !== undefined) {
      must.target_decorators_include = c.must.target_decorators_include;
    }
    return {
      id: c.id,
      primitive: 'edge-forbidden',
      description: c.description,
      when: c.when,
      must,
      scope,
    };
  }
  if (c.primitive === 'naming-pattern') {
    return {
      id: c.id,
      primitive: 'naming-pattern',
      description: c.description,
      when: c.when,
      must: { name_suffix: c.must.name_suffix },
      scope,
    };
  }
  return {
    id: c.id,
    primitive: 'folder-naming-convention',
    description: c.description,
    when: c.when,
    must: { file_suffix: c.must.file_suffix },
    scope,
  } as ActiveRule;
}

/** Render the active-rules YAML file from scratch (used for fresh writes). */
export function renderActiveRulesYaml(rules: readonly ActiveRule[]): string {
  const lines: string[] = [];
  for (const line of ACTIVE_HEADER.split('\n')) lines.push(`# ${line}`);
  lines.push('');
  if (rules.length === 0) {
    lines.push('rules: []');
  } else {
    lines.push('rules:');
    for (const r of rules) lines.push(...renderRule(r));
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Render the file header + opening `rules:` line — used when we need to
 * create the file from scratch and immediately append rule blocks after it.
 */
export function renderActiveRulesFileHeader(): string {
  const lines: string[] = [];
  for (const line of ACTIVE_HEADER.split('\n')) lines.push(`# ${line}`);
  lines.push('');
  lines.push('rules:');
  lines.push('');
  return lines.join('\n');
}

/** Render a single rule as the indented YAML item block (no header). */
export function renderRuleBlock(rule: ActiveRule): string {
  return renderRule(rule).join('\n') + '\n';
}

/** Render the rejected YAML file from scratch. */
export function renderRejectedYaml(entries: readonly RejectedEntry[]): string {
  const lines: string[] = [];
  for (const line of REJECTED_HEADER.split('\n')) lines.push(`# ${line}`);
  lines.push('');
  if (entries.length === 0) {
    lines.push('rejected: []');
  } else {
    lines.push('rejected:');
    for (const e of entries) {
      lines.push(`  - id: ${q(e.id)}`);
      lines.push(`    rejected_at: ${q(e.rejected_at)}`);
      if (e.reason !== undefined) {
        lines.push(`    reason: ${q(e.reason)}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

function renderRule(r: ActiveRule): string[] {
  const lines: string[] = [];
  lines.push(`  - id: ${q(r.id)}`);
  lines.push(`    primitive: ${q(r.primitive)}`);
  lines.push(`    description: ${q(r.description)}`);

  lines.push(`    when:`);
  if (r.when.kind !== undefined) lines.push(`      kind: ${q(r.when.kind)}`);
  if (r.when.decorators_include !== undefined) {
    lines.push(
      `      decorators_include: [${r.when.decorators_include.map(q).join(', ')}]`,
    );
  }
  if (r.when.folder !== undefined) lines.push(`      folder: ${q(r.when.folder)}`);
  if (r.when.path_glob !== undefined) lines.push(`      path_glob: ${q(r.when.path_glob)}`);
  if (r.when.parent_has_annotation !== undefined) {
    lines.push(
      `      parent_has_annotation: [${r.when.parent_has_annotation.map(q).join(', ')}]`,
    );
  }
  if (r.when.source_glob !== undefined) {
    lines.push(`      source_glob: ${q(r.when.source_glob)}`);
  }

  lines.push(`    must:`);
  if (r.primitive === 'decorator-required') {
    lines.push(`      decorator: ${q(r.must.decorator)}`);
  } else if (r.primitive === 'annotation-forbidden') {
    lines.push(`      annotation_absent: ${q(r.must.annotation_absent)}`);
  } else if (r.primitive === 'import-forbidden') {
    lines.push(`      target_glob_forbidden: ${q(r.must.target_glob_forbidden)}`);
  } else if (r.primitive === 'edge-forbidden') {
    lines.push(`      edge_kind_forbidden: ${q(r.must.edge_kind_forbidden)}`);
    if (r.must.target_kind !== undefined) {
      lines.push(`      target_kind: ${q(r.must.target_kind)}`);
    }
    if (r.must.target_decorators_include !== undefined) {
      lines.push(
        `      target_decorators_include: [${r.must.target_decorators_include.map(q).join(', ')}]`,
      );
    }
  } else if (r.primitive === 'naming-pattern') {
    lines.push(`      name_suffix: ${q(r.must.name_suffix)}`);
  } else {
    const fs = r.must.file_suffix;
    lines.push(
      typeof fs === 'string'
        ? `      file_suffix: ${q(fs)}`
        : `      file_suffix: [${fs.map(q).join(', ')}]`,
    );
  }

  lines.push(`    scope: ${q(r.scope)}`);
  return lines;
}

/**
 * Extract just the `id:` values from any of our hand-rolled YAML files.
 * Cheap regex scan — works because we always emit ids as JSON-quoted
 * strings on lines starting with `  - id: "..."`.
 */
export function extractIds(yaml: string): string[] {
  const re = /^\s*-\s+id:\s+"((?:[^"\\]|\\.)*)"/gm;
  const ids: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(yaml)) !== null) {
    try {
      ids.push(JSON.parse(`"${m[1]}"`));
    } catch {
      ids.push(m[1] ?? '');
    }
  }
  return ids;
}

function q(s: string): string {
  return JSON.stringify(s);
}
