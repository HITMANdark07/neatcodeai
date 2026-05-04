import { describe, expect, it } from 'vitest';
import { parseActiveRulesYaml } from './parse-rules.js';
import {
  candidateToActiveRule,
  renderActiveRulesYaml,
} from './promote.js';
import type {
  DecoratorRequiredCandidate,
  FolderNamingConventionCandidate,
  NamingPatternCandidate,
} from './types.js';

const namingCandidate: NamingPatternCandidate = {
  id: 'naming-pattern:Module->suffix:Module',
  primitive: 'naming-pattern',
  description: 'Classes with @Module should end with "Module"',
  when: { kind: 'class', decorators_include: ['Module'] },
  must: { name_suffix: 'Module' },
  evidence: { observed_in: 27, total_matches: 27, coverage: 1 },
  confidence: 'high',
};

const decoratorCandidate: DecoratorRequiredCandidate = {
  id: 'decorator-required:ApiTags->Controller',
  primitive: 'decorator-required',
  description: 'Classes with @ApiTags should also have @Controller',
  when: { kind: 'class', decorators_include: ['ApiTags'] },
  must: { decorator: 'Controller' },
  evidence: { observed_in: 8, total_matches: 8, coverage: 1 },
  confidence: 'high',
};

const folderCandidate: FolderNamingConventionCandidate = {
  id: 'folder-naming:entities->.entity.ts',
  primitive: 'folder-naming-convention',
  description: 'Files in entities/ folders should end with ".entity.ts"',
  when: { folder: 'entities' },
  must: { file_suffix: '.entity.ts' },
  evidence: { observed_in: 13, total_matches: 13, coverage: 1 },
  confidence: 'high',
};

describe('parseActiveRulesYaml', () => {
  it('round-trips a single naming-pattern rule', () => {
    const r = candidateToActiveRule(namingCandidate);
    const yaml = renderActiveRulesYaml([r]);
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rules).toEqual([r]);
  });

  it('round-trips a mixed rule set', () => {
    const rules = [
      candidateToActiveRule(namingCandidate),
      candidateToActiveRule(decoratorCandidate),
      candidateToActiveRule(folderCandidate, 'all'),
    ];
    const yaml = renderActiveRulesYaml(rules);
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rules).toEqual(rules);
  });

  it('returns empty for `rules: []` files', () => {
    const yaml = renderActiveRulesYaml([]);
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.rules).toEqual([]);
    expect(parsed.issues).toEqual([]);
  });

  it('returns empty when no `rules:` key is present', () => {
    expect(parseActiveRulesYaml('# just a comment\n').rules).toEqual([]);
  });

  it('skips rules with unknown primitive and reports an issue', () => {
    const yaml = `rules:
  - id: "bad-rule"
    primitive: "made-up"
    description: "x"
    when:
      kind: "class"
    must:
      decorator: "Whatever"
    scope: "new"
`;
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.rules).toEqual([]);
    expect(parsed.issues.length).toBeGreaterThan(0);
    expect(parsed.issues[0]!.message).toContain('made-up');
  });

  it('skips decorator-required missing must.decorator', () => {
    const yaml = `rules:
  - id: "x"
    primitive: "decorator-required"
    description: "x"
    when:
      kind: "class"
      decorators_include: ["A"]
    must: {}
    scope: "new"
`;
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.rules).toEqual([]);
    expect(parsed.issues.some((i) => i.message.includes('must.decorator'))).toBe(true);
  });

  it('round-trips an annotation-forbidden rule', () => {
    const cand = {
      id: 'annotation-forbidden:Controller>>!Deprecated',
      primitive: 'annotation-forbidden' as const,
      description: 'Controllers must not be Deprecated',
      when: { kind: 'class' as const, decorators_include: ['Controller'] },
      must: { annotation_absent: 'Deprecated' },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low' as const,
    };
    const r = candidateToActiveRule(cand);
    const yaml = renderActiveRulesYaml([r]);
    expect(yaml).toContain('annotation-forbidden');
    expect(yaml).toContain('annotation_absent: "Deprecated"');
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rules).toEqual([r]);
  });

  it('skips annotation-forbidden missing must.annotation_absent', () => {
    const yaml = `rules:
  - id: "x"
    primitive: "annotation-forbidden"
    description: "x"
    when:
      kind: "class"
      decorators_include: ["A"]
    must: {}
    scope: "new"
`;
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.rules).toEqual([]);
    expect(parsed.issues.some((i) => i.message.includes('annotation_absent'))).toBe(true);
  });

  it('round-trips a decorator-required rule with parent_has_annotation', () => {
    const cand: DecoratorRequiredCandidate = {
      id: 'decorator-required:method:Controller>>Throttle',
      primitive: 'decorator-required',
      description: 'Methods of @Controller classes must have @Throttle',
      when: { kind: 'method', parent_has_annotation: ['Controller'] },
      must: { decorator: 'Throttle' },
      evidence: { observed_in: 0, total_matches: 0, coverage: 0 },
      confidence: 'low',
    };
    const r = candidateToActiveRule(cand);
    const yaml = renderActiveRulesYaml([r]);
    expect(yaml).toContain('parent_has_annotation: ["Controller"]');
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.issues).toEqual([]);
    expect(parsed.rules).toEqual([r]);
  });

  it('defaults scope to "new" when missing or invalid', () => {
    const yaml = `rules:
  - id: "x"
    primitive: "naming-pattern"
    description: "x"
    when:
      kind: "class"
      decorators_include: ["Foo"]
    must:
      name_suffix: "Foo"
`;
    const parsed = parseActiveRulesYaml(yaml);
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.rules[0]!.scope).toBe('new');
  });
});
