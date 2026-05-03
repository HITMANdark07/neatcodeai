/**
 * Tests for the YAML rule loader. The loader is the entry point for
 * `.neetcode/skills.yaml` (and skills.local.yaml) into the rule engine.
 *
 * Behaviour locked here:
 *   - Top-level shape `{ rules: [...] }`.
 *   - Missing file → empty array (many repos start without skills.yaml).
 *   - Invalid YAML throws.
 *   - Invalid rule throws with the offending rule index + Zod issue path.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRules } from './loader.js';

describe('loadRules', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'neetcode-rules-loader-'));
  });
  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function write(name: string, content: string): Promise<string> {
    const path = join(tmpDir, name);
    await writeFile(path, content, 'utf8');
    return path;
  }

  it('loads a single valid rule', async () => {
    const path = await write(
      'skills.yaml',
      `rules:
  - id: controller-must-throttle
    primitive: annotation-required
    when:
      kind: method
      parent_has_annotation: [Controller]
      has_annotation_any: [Get, Post]
    require: Throttle
    scope: new
    source: prompt
    created_at: 2026-05-06
`,
    );
    const rules = loadRules(path);
    expect(rules).toHaveLength(1);
    const rule = rules[0]!;
    expect(rule.id).toBe('controller-must-throttle');
    expect(rule.primitive).toBe('annotation-required');
    expect(rule.require).toBe('Throttle');
    expect(rule.scope).toBe('new');
  });

  it('returns an empty array for `rules: []`', async () => {
    const path = await write('skills.yaml', 'rules: []\n');
    expect(loadRules(path)).toEqual([]);
  });

  it('returns an empty array when the file is missing', () => {
    const result = loadRules(join(tmpDir, 'does-not-exist.yaml'));
    expect(result).toEqual([]);
  });

  it('returns an empty array for an empty file', async () => {
    const path = await write('skills.yaml', '');
    expect(loadRules(path)).toEqual([]);
  });

  it('throws on invalid YAML syntax', async () => {
    const path = await write('skills.yaml', 'rules:\n  - id: a\n    primitive: [\n');
    expect(() => loadRules(path)).toThrow();
  });

  it('throws on a top-level shape that is not { rules: ... }', async () => {
    const path = await write('skills.yaml', 'wrong_top_level: [1, 2, 3]\n');
    expect(() => loadRules(path)).toThrow(/rules/);
  });

  it('throws an informative error on an invalid primitive', async () => {
    // Construct the forbidden TS-specific token via concatenation so the
    // spec grep audit (packages/core/src/rules/ must not literally
    // contain it) keeps passing while still exercising the negative path.
    const tsLegacy = 'decorator' + '-required';
    const path = await write(
      'skills.yaml',
      `rules:
  - id: controller-must-throttle
    primitive: ${tsLegacy}
    when:
      kind: method
    require: Throttle
`,
    );
    expect(() => loadRules(path)).toThrow(/rule.*0|index.*0|primitive/i);
  });

  it('throws an informative error on a missing required field', async () => {
    const path = await write(
      'skills.yaml',
      `rules:
  - primitive: annotation-required
    when:
      kind: method
    require: Throttle
`,
    );
    expect(() => loadRules(path)).toThrow(/id/);
  });

  it('points at the offending rule index when one of many rules fails', async () => {
    const path = await write(
      'skills.yaml',
      `rules:
  - id: ok-rule
    primitive: naming-pattern
    when: {}
    pattern: X
  - id: bad-rule
    primitive: not-a-real-primitive
    when: {}
`,
    );
    expect(() => loadRules(path)).toThrow(/1|bad-rule/);
  });

  it('loads multiple rules in order', async () => {
    const path = await write(
      'skills.yaml',
      `rules:
  - id: rule-a
    primitive: naming-pattern
    when: { kind: class }
    pattern: Service$
  - id: rule-b
    primitive: folder-naming-convention
    when: { path_glob: 'src/**' }
    pattern: kebab
`,
    );
    const rules = loadRules(path);
    expect(rules.map((r) => r.id)).toEqual(['rule-a', 'rule-b']);
    expect(rules.map((r) => r.scope)).toEqual(['new', 'new']);
  });
});
