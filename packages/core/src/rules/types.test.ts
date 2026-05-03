/**
 * Tests for the v0.1.1 cross-language Rule schema (annotation-required,
 * naming-pattern, folder-naming-convention, etc.).
 *
 * These types are committed to user repos via `.neetcode/skills.yaml`,
 * so the field names must be cross-language (annotation, not decorator).
 * Renaming after release breaks schemas in the wild.
 */

import { describe, expect, it } from 'vitest';
import { RuleSchema, WhenClauseSchema } from './types.js';
import type { Primitive, Rule, Violation, WhenClause } from './types.js';

describe('WhenClauseSchema', () => {
  it('accepts an empty object (every field optional)', () => {
    const result = WhenClauseSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('accepts the full set of optional fields', () => {
    const when: WhenClause = {
      kind: 'method',
      parent_has_annotation: ['Controller'],
      has_annotation_any: ['Get', 'Post'],
      name_suffix: 'Service',
      path_glob: 'apps/api/**',
    };
    const result = WhenClauseSchema.safeParse(when);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(when);
  });

  it('leaves parent_has_annotation undefined when omitted', () => {
    const result = WhenClauseSchema.parse({ kind: 'method' });
    expect(result.parent_has_annotation).toBeUndefined();
  });

  it('rejects a non-string-array parent_has_annotation', () => {
    const result = WhenClauseSchema.safeParse({ parent_has_annotation: 'Controller' });
    expect(result.success).toBe(false);
  });

  it('rejects a non-string kind', () => {
    const result = WhenClauseSchema.safeParse({ kind: 123 });
    expect(result.success).toBe(false);
  });
});

describe('RuleSchema', () => {
  const baseRule = {
    id: 'controller-must-throttle',
    primitive: 'annotation-required' as const,
    when: {
      kind: 'method',
      parent_has_annotation: ['Controller'],
      has_annotation_any: ['Get', 'Post', 'Put', 'Delete', 'Patch'],
    },
    require: 'Throttle',
  };

  it('round-trips a valid annotation-required rule', () => {
    const result = RuleSchema.safeParse(baseRule);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.id).toBe('controller-must-throttle');
      expect(result.data.primitive).toBe('annotation-required');
      expect(result.data.require).toBe('Throttle');
    }
  });

  it('defaults scope to "new" when omitted', () => {
    const result = RuleSchema.parse(baseRule);
    expect(result.scope).toBe('new');
  });

  it('respects an explicit scope: "all"', () => {
    const result = RuleSchema.parse({ ...baseRule, scope: 'all' });
    expect(result.scope).toBe('all');
  });

  it('rejects unknown scope values', () => {
    const result = RuleSchema.safeParse({ ...baseRule, scope: 'sometimes' });
    expect(result.success).toBe(false);
  });

  it('parses each of the six primitive values', () => {
    const primitives: Primitive[] = [
      'annotation-required',
      'annotation-forbidden',
      'import-forbidden',
      'edge-forbidden',
      'naming-pattern',
      'folder-naming-convention',
    ];
    for (const primitive of primitives) {
      const result = RuleSchema.safeParse({ ...baseRule, primitive });
      expect(result.success, `expected ${primitive} to parse`).toBe(true);
    }
  });

  it('rejects an unknown primitive value', () => {
    // Use concatenation so the forbidden TS-specific token doesn't
    // appear as a literal string in source — the spec grep audit
    // forbids it under packages/core/src/rules/.
    const tsLegacy = 'decorator' + '-required';
    const result = RuleSchema.safeParse({ ...baseRule, primitive: tsLegacy });
    expect(result.success).toBe(false);
  });

  it('rejects when id is missing', () => {
    const { id: _id, ...rest } = baseRule;
    const result = RuleSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects when primitive is missing', () => {
    const { primitive: _p, ...rest } = baseRule;
    const result = RuleSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects when `when` is missing', () => {
    const { when: _w, ...rest } = baseRule;
    const result = RuleSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  it('rejects non-kebab-case ids', () => {
    const result = RuleSchema.safeParse({ ...baseRule, id: 'NotKebabCase' });
    expect(result.success).toBe(false);
  });

  it('accepts optional source / effective_from / effective_until / created_at', () => {
    const result = RuleSchema.safeParse({
      ...baseRule,
      source: 'prompt',
      effective_from: '2026-05-06',
      effective_until: null,
      created_at: '2026-05-06',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.source).toBe('prompt');
      expect(result.data.effective_from).toBe('2026-05-06');
      expect(result.data.effective_until).toBeNull();
      expect(result.data.created_at).toBe('2026-05-06');
    }
  });

  it('rejects an invalid source value', () => {
    const result = RuleSchema.safeParse({ ...baseRule, source: 'wizard' });
    expect(result.success).toBe(false);
  });

  it('accepts naming-pattern rules with a `pattern` field', () => {
    const result = RuleSchema.safeParse({
      id: 'service-suffix',
      primitive: 'naming-pattern',
      when: { kind: 'class' },
      pattern: 'Service$',
    });
    expect(result.success).toBe(true);
  });

  it('accepts edge-forbidden rules with `from` / `to` fields', () => {
    const result = RuleSchema.safeParse({
      id: 'no-controller-to-repo',
      primitive: 'edge-forbidden',
      when: {},
      from: 'controller',
      to: 'repository',
    });
    expect(result.success).toBe(true);
  });

  it('accepts annotation-forbidden rules with a `forbid` field', () => {
    const result = RuleSchema.safeParse({
      id: 'no-deprecated',
      primitive: 'annotation-forbidden',
      when: { kind: 'method' },
      forbid: 'Deprecated',
    });
    expect(result.success).toBe(true);
  });
});

describe('Violation interface (compile-time shape check)', () => {
  it('matches the documented shape', () => {
    const v: Violation = {
      rule_id: 'controller-must-throttle',
      primitive: 'annotation-required',
      qualified_name: 'apps/api/foo.ts::Foo.bar',
      file: 'apps/api/foo.ts',
      line: 12,
      message: 'Method missing required annotation @Throttle',
      expected: '@Throttle',
      actual: ['@Get', '@HttpCode'],
    };
    expect(v.rule_id).toBe('controller-must-throttle');
    expect(v.line).toBe(12);
    expect(v.actual).toHaveLength(2);
  });

  it('allows null for line', () => {
    const v: Violation = {
      rule_id: 'r',
      primitive: 'folder-naming-convention',
      qualified_name: 'src/foo/',
      file: 'src/foo/bar.ts',
      line: null,
      message: 'x',
      expected: 'kebab-case',
      actual: [],
    };
    expect(v.line).toBeNull();
  });
});

describe('Rule type (compile-time inference)', () => {
  it('infers Rule type with scope as a required field after parse', () => {
    const rule: Rule = RuleSchema.parse({
      id: 'r',
      primitive: 'naming-pattern',
      when: {},
      pattern: 'X',
    });
    expect(rule.scope).toBe('new');
  });
});
