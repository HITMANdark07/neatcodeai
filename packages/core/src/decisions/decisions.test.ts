import { describe, expect, it } from 'vitest';
import {
  activeExceptionKeys,
  activeExceptions,
  parseDecisionsYaml,
  renderDecisionsYaml,
} from './index.js';
import type { Decision } from './types.js';

const ex1: Decision = {
  kind: 'exception',
  rule_id: 'naming-pattern:Controller->suffix:Controller',
  location: { kind: 'node', qualified_name: 'src/legacy.ts::OldHandler' },
  recorded_at: '2026-05-03T01:00:00Z',
  reason: 'legacy code, refactor planned',
};

const ex2: Decision = {
  kind: 'exception',
  rule_id: 'folder-naming:dto->.dto.ts',
  location: { kind: 'file', file_path: 'apps/api/src/auth/login.ts' },
  recorded_at: '2026-05-03T02:00:00Z',
  expires_at: '2026-05-04T00:00:00Z',
};

describe('renderDecisionsYaml + parseDecisionsYaml', () => {
  it('round-trips exception with reason', () => {
    const yaml = renderDecisionsYaml([ex1]);
    const parsed = parseDecisionsYaml(yaml);
    expect(parsed).toEqual([ex1]);
  });

  it('round-trips exception with expires_at and file location', () => {
    const yaml = renderDecisionsYaml([ex2]);
    const parsed = parseDecisionsYaml(yaml);
    expect(parsed).toEqual([ex2]);
  });

  it('round-trips a mixed log', () => {
    const log: Decision[] = [
      ex1,
      ex2,
      {
        kind: 'supersession',
        rule_id: 'naming-pattern:Controller->suffix:Controller',
        recorded_at: '2026-05-03T03:00:00Z',
        note: 'replaced with naming-pattern:Controller->suffix:Handler',
      },
      {
        kind: 'revoke',
        rule_id: ex1.rule_id,
        location: ex1.location,
        recorded_at: '2026-05-03T04:00:00Z',
      },
    ];
    const yaml = renderDecisionsYaml(log);
    const parsed = parseDecisionsYaml(yaml);
    expect(parsed).toEqual(log);
  });

  it('renders flow-style empty list', () => {
    expect(renderDecisionsYaml([])).toContain('decisions: []');
    expect(parseDecisionsYaml('decisions: []\n')).toEqual([]);
  });
});

describe('activeExceptionKeys', () => {
  it('returns the key for an active exception', () => {
    const keys = activeExceptionKeys([ex1]);
    expect(keys.size).toBe(1);
    expect(keys.has(`${ex1.rule_id}|node::src/legacy.ts::OldHandler`)).toBe(true);
  });

  it('omits expired exceptions', () => {
    const expired: Decision = {
      ...ex2,
      expires_at: '2020-01-01T00:00:00Z',
    } as Decision;
    expect(activeExceptionKeys([expired]).size).toBe(0);
  });

  it('respects an explicit "now" param for time-bounded checks', () => {
    const farPast = new Date('2026-05-03T00:00:00Z');
    const farFuture = new Date('2099-01-01T00:00:00Z');
    expect(activeExceptionKeys([ex2], farPast).size).toBe(1);
    expect(activeExceptionKeys([ex2], farFuture).size).toBe(0);
  });

  it('revoke after exception cancels it', () => {
    const log: Decision[] = [
      ex1,
      {
        kind: 'revoke',
        rule_id: ex1.rule_id,
        location: ex1.location,
        recorded_at: '2026-05-03T02:00:00Z',
      },
    ];
    expect(activeExceptionKeys(log).size).toBe(0);
  });

  it('exception after a prior revoke re-activates', () => {
    const log: Decision[] = [
      ex1,
      {
        kind: 'revoke',
        rule_id: ex1.rule_id,
        location: ex1.location,
        recorded_at: '2026-05-03T02:00:00Z',
      },
      {
        ...ex1,
        recorded_at: '2026-05-03T03:00:00Z',
      },
    ];
    expect(activeExceptionKeys(log).size).toBe(1);
  });

  it('isolates exceptions by rule_id and location', () => {
    const log: Decision[] = [
      ex1,
      ex2,
      {
        kind: 'revoke',
        rule_id: ex1.rule_id,
        location: ex1.location,
        recorded_at: '2026-05-03T05:00:00Z',
      },
    ];
    // ex1 is revoked; ex2 still active (assuming "now" is before ex2 expires)
    const keys = activeExceptionKeys(log, new Date('2026-05-03T03:00:00Z'));
    expect(keys.size).toBe(1);
    expect(keys.has(`${ex2.rule_id}|file::${(ex2 as { location: { file_path: string } }).location.file_path}`)).toBe(true);
  });
});

describe('activeExceptions', () => {
  it('returns the exception objects matching active keys', () => {
    const list = activeExceptions([ex1, ex2], new Date('2026-05-03T01:00:00Z'));
    expect(list).toHaveLength(2);
  });
});
