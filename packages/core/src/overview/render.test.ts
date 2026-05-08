import { describe, expect, it } from 'vitest';
import { renderRepoOverview, type OverviewData } from './render.js';
import type { ActiveRule } from '../skills/types.js';
import type { Decision } from '../decisions/types.js';

const moduleRule: ActiveRule = {
  id: 'naming-pattern:Module->suffix:Module',
  primitive: 'naming-pattern',
  description: 'Classes with @Module should end with "Module"',
  when: { kind: 'class', decorators_include: ['Module'] },
  must: { name_suffix: 'Module' },
  scope: 'new',
};

const sampleException: Decision = {
  kind: 'exception',
  rule_id: 'naming-pattern:Controller->suffix:Controller',
  location: { kind: 'node', qualified_name: 'apps/legacy/handler.ts::OldThing' },
  recorded_at: '2026-05-03T01:00:00Z',
  reason: 'legacy code',
};

const baseData: OverviewData = {
  fileCount: 4957,
  nodeCount: 12054,
  edgeCount: 32449,
  kindCounts: [
    ['file', 4957],
    ['class', 5121],
    ['method', 1976],
  ],
  topSymbols: [
    {
      qualified_name: 'apps/api/v2/src/auth/auth.module.ts::AuthModule',
      kind: 'class',
      file: 'apps/api/v2/src/auth/auth.module.ts',
      line: 12,
      refCount: 87,
    },
  ],
  topDirs: ['apps', 'packages'],
  frameworks: ['nestjs', 'react', 'sequelize-typescript'],
  domains: [
    {
      name: 'auth',
      path: 'apps/api/src/auth',
      fileCount: 12,
      topClasses: ['AuthService', 'AuthController', 'JwtStrategy'],
    },
    {
      name: 'bookings',
      path: 'apps/api/src/bookings',
      fileCount: 8,
      topClasses: ['BookingsService', 'BookingsController'],
    },
  ],
  activeRules: [moduleRule],
  recentDecisions: [sampleException],
  generatedAt: '2026-05-03T03:30:00Z',
};

describe('renderRepoOverview', () => {
  it('starts with the heading and includes totals', () => {
    const md = renderRepoOverview(baseData);
    expect(md.startsWith('# Repo Overview')).toBe(true);
    expect(md).toContain('**Files indexed:** 4957');
    expect(md).toContain('**Nodes:** 12054 · **Edges:** 32449');
    expect(md).toContain('**Generated:** 2026-05-03T03:30:00Z');
  });

  it('renders detected frameworks in a single line', () => {
    const md = renderRepoOverview(baseData);
    expect(md).toMatch(/## Frameworks detected\n`nestjs`, `react`, `sequelize-typescript`/);
  });

  it('lists active conventions with id and description', () => {
    const md = renderRepoOverview(baseData);
    expect(md).toContain('## Active conventions');
    expect(md).toContain('1 active rule:');
    expect(md).toContain('`naming-pattern:Module->suffix:Module`');
    expect(md).toContain('Classes with @Module should end with');
  });

  it('renders recent decisions newest-first', () => {
    const md = renderRepoOverview({
      ...baseData,
      recentDecisions: [
        { ...sampleException, recorded_at: '2026-05-01T00:00:00Z' },
        { ...sampleException, recorded_at: '2026-05-03T01:00:00Z' },
      ],
    });
    const idx1 = md.indexOf('2026-05-03T01:00:00Z');
    const idx2 = md.indexOf('2026-05-01T00:00:00Z');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx2).toBeGreaterThan(idx1);
  });

  it('shows guidance when there are no active rules', () => {
    const md = renderRepoOverview({ ...baseData, activeRules: [] });
    expect(md).toContain('None yet');
    expect(md).toContain('skills accept --all');
  });

  it('omits the recent-decisions section when empty', () => {
    const md = renderRepoOverview({ ...baseData, recentDecisions: [] });
    expect(md).not.toContain('## Recent decisions');
  });

  it('renders domain section with paths, file counts, top classes', () => {
    const md = renderRepoOverview(baseData);
    expect(md).toContain('## Domains');
    expect(md).toContain('apps/api/src/auth');
    expect(md).toContain('12 files');
    expect(md).toContain('`AuthService`');
    expect(md).toContain('`AuthController`');
  });

  it('omits Domains section when none detected', () => {
    const md = renderRepoOverview({ ...baseData, domains: [] });
    expect(md).not.toContain('## Domains');
  });

  it('lists where-to-look pointers at the end', () => {
    const md = renderRepoOverview(baseData);
    expect(md).toContain('`.neatcode/skills.yaml`');
    expect(md).toContain('`.neatcode/skills.candidates.yaml`');
    expect(md).toContain('`.neatcode/decisions.yaml`');
  });

  it('keeps output under ~2 KB for a typical repo', () => {
    const md = renderRepoOverview(baseData);
    expect(Buffer.byteLength(md, 'utf8')).toBeLessThan(2048);
  });
});
