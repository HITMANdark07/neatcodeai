/**
 * Parser for the `.neatcode/skills.yaml` / `skills.local.yaml` format we
 * emit from `renderActiveRulesYaml`. We control the emitter so the
 * grammar is constrained:
 *
 *   rules:
 *     - id: "..."
 *       primitive: "..."
 *       description: "..."
 *       when:
 *         kind: "..."                       # optional
 *         decorators_include: ["...", ...]  # optional flow-style array
 *         folder: "..."                     # optional
 *       must:
 *         decorator: "..."     # for decorator-required
 *         name_suffix: "..."   # for naming-pattern
 *         file_suffix: "..."   # for folder-naming-convention
 *       scope: "..."
 *
 * Indent: 2 (list item), 4 (rule field), 6 (nested when/must field).
 * No multi-line strings, no anchors — the emitter never produces them.
 */

import type { EdgeKind, NodeKind } from '../schema/types.js';
import type {
  ActiveRule,
  RuleScope,
  SkillPrimitive,
  SkillWhen,
} from './types.js';

interface RawRule {
  id?: string;
  primitive?: string;
  description?: string;
  scope?: string;
  when: SkillWhen;
  must: Record<string, string | string[]>;
}

export interface ParseRulesIssue {
  line: number;
  message: string;
}

export interface ParseRulesResult {
  rules: ActiveRule[];
  issues: ParseRulesIssue[];
}

const VALID_PRIMITIVES: ReadonlySet<SkillPrimitive> = new Set([
  'decorator-required',
  'annotation-forbidden',
  'import-forbidden',
  'edge-forbidden',
  'naming-pattern',
  'folder-naming-convention',
]);

const VALID_EDGE_FORBIDDEN_KINDS: ReadonlySet<EdgeKind> = new Set([
  'calls', 'extends', 'implements', 'contains', 'provides', 'imports_module',
  'exports', 'injects', 'renders',
]);
const VALID_SCOPES: ReadonlySet<RuleScope> = new Set(['new', 'all']);

/** Empty result, useful when a file is missing. */
export const EMPTY_RULES: ParseRulesResult = { rules: [], issues: [] };

export function parseActiveRulesYaml(content: string): ParseRulesResult {
  const issues: ParseRulesIssue[] = [];
  const rules: ActiveRule[] = [];
  const lines = content.split('\n');

  let inRules = false;
  let currentBlock: 'when' | 'must' | null = null;
  let currentRule: RawRule | null = null;

  const flush = () => {
    if (!currentRule) return;
    const finalized = finalizeRule(currentRule, issues);
    if (finalized) rules.push(finalized);
    currentRule = null;
    currentBlock = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    if (!inRules) {
      if (trimmed === 'rules:' || trimmed === 'rules: []') {
        inRules = true;
      }
      continue;
    }

    // List item start: `  - id: "..."` (2 leading spaces, then `- `)
    const listItem = /^\s\s-\s+id:\s+(.+)$/.exec(raw);
    if (listItem) {
      flush();
      currentRule = {
        when: {},
        must: {},
        id: parseScalar(listItem[1]!) ?? undefined,
      };
      currentBlock = null;
      continue;
    }

    if (!currentRule) {
      // Stray content before the first list item — ignore.
      continue;
    }

    // Detect indent of the current line.
    const indent = raw.length - raw.trimStart().length;
    const fieldMatch = /^\s+(\w+):\s*(.*)$/.exec(raw);
    if (!fieldMatch) continue;
    const key = fieldMatch[1]!;
    const valueRaw = fieldMatch[2] ?? '';
    const lineNo = i + 1;

    if (indent === 4) {
      // Rule-level field
      currentBlock = null;
      if (key === 'when' || key === 'must') {
        // Block opener; values land on subsequent indent-6 lines.
        currentBlock = key;
        continue;
      }
      switch (key) {
        case 'primitive':
          currentRule.primitive = parseScalar(valueRaw) ?? undefined;
          break;
        case 'description':
          currentRule.description = parseScalar(valueRaw) ?? undefined;
          break;
        case 'scope':
          currentRule.scope = parseScalar(valueRaw) ?? undefined;
          break;
        case 'id':
          // Allow `id` at indent-4 too (defensive).
          currentRule.id = parseScalar(valueRaw) ?? undefined;
          break;
        default:
          // Unknown rule-level field — silently skip, forward-compatible.
          break;
      }
      continue;
    }

    if (indent === 6 && currentBlock === 'when') {
      switch (key) {
        case 'kind': {
          const v = parseScalar(valueRaw);
          if (v !== null) currentRule.when.kind = v as NodeKind;
          break;
        }
        case 'decorators_include': {
          const arr = parseFlowArray(valueRaw);
          if (arr === null) {
            issues.push({ line: lineNo, message: 'invalid decorators_include array' });
          } else {
            currentRule.when.decorators_include = arr;
          }
          break;
        }
        case 'folder': {
          const v = parseScalar(valueRaw);
          if (v !== null) currentRule.when.folder = v;
          break;
        }
        case 'path_glob': {
          const v = parseScalar(valueRaw);
          if (v !== null) currentRule.when.path_glob = v;
          break;
        }
        case 'parent_has_annotation': {
          const arr = parseFlowArray(valueRaw);
          if (arr === null) {
            issues.push({ line: lineNo, message: 'invalid parent_has_annotation array' });
          } else {
            currentRule.when.parent_has_annotation = arr;
          }
          break;
        }
        case 'source_glob': {
          const v = parseScalar(valueRaw);
          if (v !== null) currentRule.when.source_glob = v;
          break;
        }
        default:
          break;
      }
      continue;
    }

    if (indent === 6 && currentBlock === 'must') {
      // file_suffix and target_decorators_include may be flow-style arrays;
      // everything else is a scalar.
      const trimmed = valueRaw.trim();
      if (trimmed.startsWith('[')) {
        const arr = parseFlowArray(valueRaw);
        if (arr !== null) currentRule.must[key] = arr;
      } else {
        const v = parseScalar(valueRaw);
        if (v !== null) currentRule.must[key] = v;
      }
      continue;
    }
  }

  flush();
  return { rules, issues };
}

function finalizeRule(
  raw: RawRule,
  issues: ParseRulesIssue[],
): ActiveRule | null {
  const id = raw.id;
  const primitive = raw.primitive;
  const description = raw.description ?? '';
  const scope = raw.scope ?? 'new';

  if (!id) {
    issues.push({ line: 0, message: 'rule missing id; skipped' });
    return null;
  }
  if (!primitive || !VALID_PRIMITIVES.has(primitive as SkillPrimitive)) {
    issues.push({ line: 0, message: `rule ${id} has unknown primitive ${primitive ?? '(missing)'}; skipped` });
    return null;
  }
  if (!VALID_SCOPES.has(scope as RuleScope)) {
    issues.push({ line: 0, message: `rule ${id} has invalid scope ${scope}; defaulting to "new"` });
  }
  const safeScope: RuleScope = VALID_SCOPES.has(scope as RuleScope)
    ? (scope as RuleScope)
    : 'new';

  if (primitive === 'decorator-required') {
    const decorator = raw.must['decorator'];
    if (typeof decorator !== 'string' || !decorator) {
      issues.push({ line: 0, message: `rule ${id} missing must.decorator; skipped` });
      return null;
    }
    return {
      id,
      primitive,
      description,
      when: raw.when,
      must: { decorator },
      scope: safeScope,
    };
  }
  if (primitive === 'annotation-forbidden') {
    const annotation_absent = raw.must['annotation_absent'];
    if (typeof annotation_absent !== 'string' || !annotation_absent) {
      issues.push({ line: 0, message: `rule ${id} missing must.annotation_absent; skipped` });
      return null;
    }
    return {
      id,
      primitive,
      description,
      when: raw.when,
      must: { annotation_absent },
      scope: safeScope,
    };
  }
  if (primitive === 'import-forbidden') {
    const target_glob_forbidden = raw.must['target_glob_forbidden'];
    if (typeof target_glob_forbidden !== 'string' || !target_glob_forbidden) {
      issues.push({ line: 0, message: `rule ${id} missing must.target_glob_forbidden; skipped` });
      return null;
    }
    return {
      id,
      primitive,
      description,
      when: raw.when,
      must: { target_glob_forbidden },
      scope: safeScope,
    };
  }
  if (primitive === 'edge-forbidden') {
    const edge_kind_forbidden = raw.must['edge_kind_forbidden'];
    if (typeof edge_kind_forbidden !== 'string' || !VALID_EDGE_FORBIDDEN_KINDS.has(edge_kind_forbidden as EdgeKind)) {
      issues.push({ line: 0, message: `rule ${id} has invalid must.edge_kind_forbidden ${edge_kind_forbidden ?? '(missing)'}; skipped` });
      return null;
    }
    const target_kind_raw = raw.must['target_kind'];
    const target_kind = typeof target_kind_raw === 'string' ? (target_kind_raw as NodeKind) : undefined;
    const target_decorators = raw.must['target_decorators_include'];
    const target_decorators_include = Array.isArray(target_decorators)
      ? (target_decorators.filter((x) => typeof x === 'string') as string[])
      : undefined;
    const must: {
      edge_kind_forbidden: Exclude<EdgeKind, 'imports' | 'decorated-by'>;
      target_kind?: NodeKind;
      target_decorators_include?: string[];
    } = { edge_kind_forbidden: edge_kind_forbidden as Exclude<EdgeKind, 'imports' | 'decorated-by'> };
    if (target_kind !== undefined) must.target_kind = target_kind;
    if (target_decorators_include !== undefined) must.target_decorators_include = target_decorators_include;
    return {
      id,
      primitive,
      description,
      when: raw.when,
      must,
      scope: safeScope,
    };
  }
  if (primitive === 'naming-pattern') {
    const name_suffix = raw.must['name_suffix'];
    if (typeof name_suffix !== 'string' || !name_suffix) {
      issues.push({ line: 0, message: `rule ${id} missing must.name_suffix; skipped` });
      return null;
    }
    return {
      id,
      primitive,
      description,
      when: raw.when,
      must: { name_suffix },
      scope: safeScope,
    };
  }
  // folder-naming-convention
  const file_suffix = raw.must['file_suffix'];
  if (!file_suffix || (Array.isArray(file_suffix) && file_suffix.length === 0)) {
    issues.push({ line: 0, message: `rule ${id} missing must.file_suffix; skipped` });
    return null;
  }
  return {
    id,
    primitive: 'folder-naming-convention',
    description,
    when: raw.when,
    must: { file_suffix },
    scope: safeScope,
  };
}

/** Parse a JSON-quoted scalar like `"foo"`, returning null if malformed. */
function parseScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!trimmed.startsWith('"')) {
    // Bare scalar — accept it as-is (forward-compat with hand edits).
    return trimmed;
  }
  try {
    return JSON.parse(trimmed) as string;
  } catch {
    return null;
  }
}

/** Parse `["a", "b"]`-style flow arrays. */
function parseFlowArray(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return null;
    if (!parsed.every((x) => typeof x === 'string')) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

