import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  candidateToActiveRule,
  renderActiveRulesFileHeader,
  renderActiveRulesYaml,
  renderRejectedYaml,
  renderRuleBlock,
  extractIds,
} from './promote.js';
import {
  appendRuleBlock,
  parseRejectedYaml,
  readActiveRuleIds,
  readRejectedEntries,
} from './files.js';
import type {
  AnnotationForbiddenCandidate,
  DecoratorRequiredCandidate,
  EdgeForbiddenCandidate,
  FolderNamingConventionCandidate,
  ImportForbiddenCandidate,
  NamingPatternCandidate,
  SkillCandidate,
} from './types.js';

function makeCandidate(
  primitive: SkillCandidate['primitive'],
  id: string,
  coverage = 1,
): SkillCandidate {
  if (primitive === 'decorator-required') {
    return {
      id,
      primitive,
      description: `desc for ${id}`,
      when: { kind: 'class', decorators_include: ['ApiTags'] },
      must: { decorator: 'Controller' },
      evidence: { observed_in: 8, total_matches: 8, coverage },
      confidence: 'high',
    } satisfies DecoratorRequiredCandidate;
  }
  if (primitive === 'annotation-forbidden') {
    return {
      id,
      primitive,
      description: `desc for ${id}`,
      when: { kind: 'class', decorators_include: ['Controller'] },
      must: { annotation_absent: 'Deprecated' },
      evidence: { observed_in: 8, total_matches: 8, coverage },
      confidence: 'high',
    } satisfies AnnotationForbiddenCandidate;
  }
  if (primitive === 'import-forbidden') {
    return {
      id,
      primitive,
      description: `desc for ${id}`,
      when: { source_glob: 'apps/api/**' },
      must: { target_glob_forbidden: 'packages/internal/**' },
      evidence: { observed_in: 0, total_matches: 0, coverage },
      confidence: 'low',
    } satisfies ImportForbiddenCandidate;
  }
  if (primitive === 'edge-forbidden') {
    return {
      id,
      primitive,
      description: `desc for ${id}`,
      when: { kind: 'class', decorators_include: ['Controller'] },
      must: {
        edge_kind_forbidden: 'calls',
        target_kind: 'class',
        target_decorators_include: ['Repository'],
      },
      evidence: { observed_in: 0, total_matches: 0, coverage },
      confidence: 'low',
    } satisfies EdgeForbiddenCandidate;
  }
  if (primitive === 'naming-pattern') {
    return {
      id,
      primitive,
      description: `desc for ${id}`,
      when: { kind: 'class', decorators_include: ['Module'] },
      must: { name_suffix: 'Module' },
      evidence: { observed_in: 27, total_matches: 27, coverage },
      confidence: coverage >= 0.99 ? 'high' : 'medium',
    } satisfies NamingPatternCandidate;
  }
  return {
    id,
    primitive,
    description: `desc for ${id}`,
    when: { folder: 'entities' },
    must: { file_suffix: '.entity.ts' },
    evidence: { observed_in: 13, total_matches: 13, coverage },
    confidence: 'high',
  } satisfies FolderNamingConventionCandidate;
}

describe('candidateToActiveRule', () => {
  it('strips evidence and confidence and stamps scope', () => {
    const c = makeCandidate('naming-pattern', 'naming-pattern:Module->suffix:Module');
    const r = candidateToActiveRule(c, 'new');
    expect(r).toEqual({
      id: c.id,
      primitive: 'naming-pattern',
      description: c.description,
      when: c.when,
      must: { name_suffix: 'Module' },
      scope: 'new',
    });
    expect((r as unknown as Record<string, unknown>).evidence).toBeUndefined();
    expect((r as unknown as Record<string, unknown>).confidence).toBeUndefined();
  });

  it('defaults scope to "new" per PRD', () => {
    const c = makeCandidate('decorator-required', 'decorator-required:ApiTags->Controller');
    const r = candidateToActiveRule(c);
    expect(r.scope).toBe('new');
  });

  it('preserves the per-primitive must shape', () => {
    const fr = candidateToActiveRule(
      makeCandidate('folder-naming-convention', 'folder-naming:entities->.entity.ts'),
    );
    expect(fr.primitive).toBe('folder-naming-convention');
    if (fr.primitive === 'folder-naming-convention') {
      expect(fr.must.file_suffix).toBe('.entity.ts');
    }
  });
});

describe('renderActiveRulesYaml', () => {
  it('renders header + flow-style empty list when no rules', () => {
    const yaml = renderActiveRulesYaml([]);
    expect(yaml).toMatch(/^# Active rules/);
    expect(yaml).toContain('rules: []');
  });

  it('emits rules with scope and without evidence/confidence', () => {
    const r = candidateToActiveRule(makeCandidate('naming-pattern', 'naming-pattern:Module->suffix:Module'));
    const yaml = renderActiveRulesYaml([r]);
    expect(yaml).toContain('- id: "naming-pattern:Module->suffix:Module"');
    expect(yaml).toContain('scope: "new"');
    expect(yaml).not.toContain('evidence:');
    expect(yaml).not.toContain('confidence:');
    expect(yaml).toContain('name_suffix: "Module"');
  });
});

describe('extractIds', () => {
  it('finds all ids regardless of indentation', () => {
    const yaml = `rules:
  - id: "rule-a"
    primitive: "naming-pattern"
  - id: "rule-b"
    primitive: "decorator-required"
`;
    expect(extractIds(yaml)).toEqual(['rule-a', 'rule-b']);
  });

  it('returns empty for empty list', () => {
    expect(extractIds('rules: []\n')).toEqual([]);
  });

  it('round-trips ids that contain quotes', () => {
    const id = 'tricky:has "quotes" inside';
    const yaml = renderActiveRulesYaml([
      candidateToActiveRule({
        ...makeCandidate('naming-pattern', id),
      }),
    ]);
    expect(extractIds(yaml)).toEqual([id]);
  });
});

describe('appendRuleBlock', () => {
  function tmpFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'neatcode-promote-'));
    return join(dir, 'skills.yaml');
  }

  it('creates the file with header on first write', () => {
    const path = tmpFile();
    const r = candidateToActiveRule(makeCandidate('naming-pattern', 'naming-pattern:Module->suffix:Module'));
    appendRuleBlock(path, renderRuleBlock(r), renderActiveRulesFileHeader);

    const content = readFileSync(path, 'utf8');
    expect(content).toMatch(/^# Active rules/);
    expect(content).toContain('rules:\n  - id: "naming-pattern:Module->suffix:Module"');
    expect(readActiveRuleIds(path)).toEqual(new Set(['naming-pattern:Module->suffix:Module']));
  });

  it('appends to an existing file with `rules:` line', () => {
    const path = tmpFile();
    const r1 = candidateToActiveRule(makeCandidate('naming-pattern', 'rule-a'));
    const r2 = candidateToActiveRule(makeCandidate('decorator-required', 'rule-b'));
    appendRuleBlock(path, renderRuleBlock(r1), renderActiveRulesFileHeader);
    appendRuleBlock(path, renderRuleBlock(r2), renderActiveRulesFileHeader);

    const ids = readActiveRuleIds(path);
    expect(ids.has('rule-a')).toBe(true);
    expect(ids.has('rule-b')).toBe(true);
  });

  it('handles a file that starts as `rules: []`', () => {
    const path = tmpFile();
    writeFileSync(path, renderActiveRulesYaml([]));
    expect(readActiveRuleIds(path).size).toBe(0);

    const r = candidateToActiveRule(makeCandidate('naming-pattern', 'rule-a'));
    appendRuleBlock(path, renderRuleBlock(r), renderActiveRulesFileHeader);
    expect(readActiveRuleIds(path)).toEqual(new Set(['rule-a']));
  });
});

describe('rejected file round-trip', () => {
  function tmpFile(): string {
    const dir = mkdtempSync(join(tmpdir(), 'neatcode-rejected-'));
    return join(dir, 'skills.rejected.yaml');
  }

  it('renders and parses entries with and without reason', () => {
    const yaml = renderRejectedYaml([
      { id: 'a', rejected_at: '2026-05-03T00:00:00Z' },
      { id: 'b', rejected_at: '2026-05-03T00:01:00Z', reason: 'sdk uses .test.ts intentionally' },
    ]);
    expect(yaml).toContain('rejected:');
    expect(yaml).toContain('- id: "a"');
    expect(yaml).toContain('reason: "sdk uses .test.ts intentionally"');

    const parsed = parseRejectedYaml(yaml);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toEqual({
      id: 'b',
      rejected_at: '2026-05-03T00:01:00Z',
      reason: 'sdk uses .test.ts intentionally',
    });
  });

  it('readRejectedEntries returns [] for missing file', () => {
    const path = tmpFile();
    expect(existsSync(path)).toBe(false);
    expect(readRejectedEntries(path)).toEqual([]);
  });

  it('handles flow-style empty list', () => {
    expect(parseRejectedYaml('rejected: []\n')).toEqual([]);
  });
});
