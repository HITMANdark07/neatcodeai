import { describe, expect, it } from 'vitest';
import { Database } from '@neatcodeai/core';
import { handleQueryGraph } from './query-graph.js';
import type { ServerContext } from '../context.js';

function buildCtx(db: Database): ServerContext {
  return {
    cwd: '/fake',
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    repo: { repoRoot: '/fake', db },
    repoError: null,
  };
}

function seedDb(): Database {
  const db = new Database(':memory:');
  db.syncFile(
    'src/billing.ts',
    [
      {
        kind: 'class',
        name: 'BillingController',
        qualified_name: 'src/billing.ts::BillingController',
        file_path: 'src/billing.ts',
        line_start: 5,
        line_end: 30,
      },
      {
        kind: 'method',
        name: 'refund',
        qualified_name: 'src/billing.ts::BillingController.refund',
        file_path: 'src/billing.ts',
        line_start: 12,
        line_end: 20,
        parent_qualified: 'src/billing.ts::BillingController',
      },
    ],
    [
      {
        kind: 'calls',
        source_qualified: 'src/billing.ts::BillingController.refund',
        target_qualified: 'src/billing.ts::BillingService.issueRefund',
        file_path: 'src/billing.ts',
        line: 15,
      },
    ],
  );
  return db;
}

describe('query_graph handler', () => {
  it('returns matching hits as JSON content', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    const result = await handleQueryGraph({ query: 'refund' }, ctx);
    const text = (result.content[0] as { type: 'text'; text: string }).text;
    const payload = JSON.parse(text);

    expect(payload.query).toBe('refund');
    expect(payload.total_hits).toBeGreaterThan(0);
    expect(payload.hits[0]).toMatchObject({
      qualified_name: expect.stringContaining('refund'),
      kind: 'method',
      name: 'refund',
    });
    db.close();
  });

  it('respects expand=false (omits edges)', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    const result = await handleQueryGraph(
      { query: 'refund', expand: false },
      ctx,
    );
    const text = (result.content[0] as { type: 'text'; text: string }).text;
    const payload = JSON.parse(text);

    expect(payload.hits[0].edges).toBeUndefined();
    db.close();
  });

  it('returns effective_decorators on both class and method hits', async () => {
    const db = new Database(':memory:');
    db.syncFile(
      'src/bookings.controller.ts',
      [
        {
          kind: 'class',
          name: 'BookingsController',
          qualified_name: 'src/bookings.controller.ts::BookingsController',
          file_path: 'src/bookings.controller.ts',
          line_start: 5,
          line_end: 50,
        },
        {
          kind: 'method',
          name: 'createBooking',
          qualified_name:
            'src/bookings.controller.ts::BookingsController.createBooking',
          file_path: 'src/bookings.controller.ts',
          line_start: 10,
          line_end: 20,
          parent_qualified: 'src/bookings.controller.ts::BookingsController',
        },
      ],
      [
        {
          kind: 'decorated-by',
          source_qualified: 'src/bookings.controller.ts::BookingsController',
          target_qualified: 'PermissionsGuard',
          file_path: 'src/bookings.controller.ts',
          line: 4,
          confidence: 'INFERRED',
          extra: { decorator: 'UseGuards' },
        },
        {
          kind: 'decorated-by',
          source_qualified:
            'src/bookings.controller.ts::BookingsController.createBooking',
          target_qualified: 'OptionalApiAuthGuard',
          file_path: 'src/bookings.controller.ts',
          line: 9,
          confidence: 'INFERRED',
          extra: { decorator: 'UseGuards' },
        },
      ],
    );
    const ctx = buildCtx(db);

    const methodResult = await handleQueryGraph({ query: 'createBooking' }, ctx);
    const methodPayload = JSON.parse(
      (methodResult.content[0] as { type: 'text'; text: string }).text,
    );
    const methodHit = methodPayload.hits.find(
      (h: { kind: string }) => h.kind === 'method',
    );
    expect(methodHit.effective_decorators).toEqual([
      { decorator: 'UseGuards', target: 'PermissionsGuard', source: 'class' },
      {
        decorator: 'UseGuards',
        target: 'OptionalApiAuthGuard',
        source: 'method',
      },
    ]);

    const classResult = await handleQueryGraph({ query: 'BookingsController' }, ctx);
    const classPayload = JSON.parse(
      (classResult.content[0] as { type: 'text'; text: string }).text,
    );
    const classHit = classPayload.hits.find(
      (h: { kind: string }) => h.kind === 'class',
    );
    expect(classHit.effective_decorators).toEqual([
      { decorator: 'UseGuards', target: 'PermissionsGuard', source: 'class' },
    ]);
    db.close();
  });

  it('relation filter restricts edges to one kind', async () => {
    const db = seedDb();
    // Add another edge of a different kind so we can verify filtering.
    db.syncFile(
      'src/orders.ts',
      [],
      [
        {
          kind: 'imports',
          source_qualified: 'src/billing.ts::BillingController.refund',
          target_qualified: 'src/orders.ts',
          file_path: 'src/billing.ts',
          line: 1,
        },
      ],
    );
    const ctx = buildCtx(db);
    const result = await handleQueryGraph(
      { query: 'refund', relation: 'calls' },
      ctx,
    );
    const payload = JSON.parse(
      (result.content[0] as { type: 'text'; text: string }).text,
    );
    const edges = payload.hits[0].edges as Array<{ kind: string }>;
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.every((e) => e.kind === 'calls')).toBe(true);
    db.close();
  });

  it('direction filter narrows to incoming or outgoing only', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);

    const out = await handleQueryGraph(
      { query: 'refund', relation: 'calls', direction: 'outgoing' },
      ctx,
    );
    const outPayload = JSON.parse(
      (out.content[0] as { type: 'text'; text: string }).text,
    );
    const outEdges = outPayload.hits[0].edges as Array<{ direction: string }>;
    expect(outEdges.every((e) => e.direction === 'out')).toBe(true);

    const inResult = await handleQueryGraph(
      { query: 'refund', relation: 'calls', direction: 'incoming' },
      ctx,
    );
    const inPayload = JSON.parse(
      (inResult.content[0] as { type: 'text'; text: string }).text,
    );
    const inEdges = inPayload.hits[0].edges as Array<{ direction: string }>;
    // No incoming edges seeded → empty
    expect(inEdges.every((e) => e.direction === 'in')).toBe(true);
    db.close();
  });

  it('depth=1 (default) preserves the structured JSON shape', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);
    const result = await handleQueryGraph({ query: 'refund' }, ctx);
    const payload = JSON.parse(
      (result.content[0] as { type: 'text'; text: string }).text,
    );
    expect(payload.format).toBe('structured');
    expect(payload.hits).toBeDefined();
    expect(payload.content).toBeUndefined();
    db.close();
  });

  it('depth>=2 returns flat-text format with NODE/EDGE blocks', async () => {
    const db = seedDb();
    const ctx = buildCtx(db);
    const result = await handleQueryGraph(
      { query: 'refund', depth: 2 },
      ctx,
    );
    const payload = JSON.parse(
      (result.content[0] as { type: 'text'; text: string }).text,
    );
    expect(payload.format).toBe('flat-text');
    expect(payload.depth).toBe(2);
    expect(payload.content).toContain('NODE ');
    expect(payload.hits).toBeUndefined();
    db.close();
  });

  it('flat-text content honors relation+direction filter', async () => {
    const db = seedDb();
    // Add an imports edge so we can verify it's filtered out.
    db.syncFile(
      'src/orders.ts',
      [],
      [
        {
          kind: 'imports',
          source_qualified: 'src/billing.ts::BillingController.refund',
          target_qualified: 'src/orders.ts',
          file_path: 'src/billing.ts',
          line: 1,
        },
      ],
    );
    const ctx = buildCtx(db);
    const result = await handleQueryGraph(
      { query: 'refund', depth: 2, relation: 'calls', direction: 'outgoing' },
      ctx,
    );
    const payload = JSON.parse(
      (result.content[0] as { type: 'text'; text: string }).text,
    );
    expect(payload.format).toBe('flat-text');
    expect(payload.content).toContain('--calls');
    expect(payload.content).not.toContain('--imports');
    db.close();
  });

  it('returns error when repo is missing', async () => {
    const ctx: ServerContext = {
      cwd: '/fake',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      repo: null,
      repoError: 'No index found',
    };

    const result = await handleQueryGraph({ query: 'anything' }, ctx);
    expect(result.isError).toBe(true);
    expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
      'No index found',
    );
  });
});
