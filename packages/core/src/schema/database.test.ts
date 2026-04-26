import { describe, it, expect } from 'vitest';
import { Database } from './database.js';

describe('Database', () => {
  it('creates schema and reports version 1 on first open', () => {
    const db = new Database(':memory:');
    expect(db.schemaVersion()).toBe(1);
    db.close();
  });

  it('persists nodes and edges via syncFile', () => {
    const db = new Database(':memory:');
    db.syncFile(
      'src/auth/auth.service.ts',
      [
        {
          kind: 'class',
          name: 'AuthService',
          qualified_name: 'src/auth/auth.service.ts::AuthService',
          file_path: 'src/auth/auth.service.ts',
          line_start: 1,
          line_end: 10,
          extra: { decorators: ['Injectable'] },
        },
      ],
      [
        {
          kind: 'contains',
          source_qualified: 'src/auth/auth.service.ts',
          target_qualified: 'src/auth/auth.service.ts::AuthService',
          file_path: 'src/auth/auth.service.ts',
        },
      ],
    );

    const classes = db.queryNodes({ kind: 'class' });
    expect(classes).toHaveLength(1);
    expect(classes[0]!.name).toBe('AuthService');
    expect(JSON.parse(classes[0]!.extra)).toEqual({ decorators: ['Injectable'] });

    const containsEdges = db.queryEdges({ kind: 'contains' });
    expect(containsEdges).toHaveLength(1);
    expect(containsEdges[0]!.confidence).toBe('EXTRACTED');

    db.close();
  });

  it('replaces stale nodes/edges when re-syncing the same file', () => {
    const db = new Database(':memory:');

    db.syncFile(
      'a.ts',
      [{ kind: 'class', name: 'A', qualified_name: 'a.ts::A', file_path: 'a.ts' }],
      [],
    );
    expect(db.queryNodes({ kind: 'class' })).toHaveLength(1);

    db.syncFile(
      'a.ts',
      [{ kind: 'class', name: 'B', qualified_name: 'a.ts::B', file_path: 'a.ts' }],
      [],
    );
    const classes = db.queryNodes({ kind: 'class' });
    expect(classes).toHaveLength(1);
    expect(classes[0]!.name).toBe('B');

    db.close();
  });

  it('rejects invalid confidence via CHECK constraint', () => {
    const db = new Database(':memory:');
    expect(() => {
      db.syncFile(
        'a.ts',
        [
          {
            kind: 'class',
            name: 'A',
            qualified_name: 'a.ts::A',
            file_path: 'a.ts',
            // @ts-expect-error testing CHECK at runtime
            confidence: 'BOGUS',
          },
        ],
        [],
      );
    }).toThrow();
    db.close();
  });
});
